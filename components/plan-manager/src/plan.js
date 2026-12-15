/**
 * Plan — план с шагами.
 * Управляет своим состоянием, включает атомарное сохранение на диск
 * и методы работы со всеми шагами (включая вложенные подпланы).
 */

import { readFile, writeFile, mkdir, rename, unlink, copyFile, open, stat, rm } from 'fs/promises';
import fs from 'fs';
import { join, dirname, resolve } from 'path';
import { randomUUID } from 'crypto';
import { AsyncLocalStorage } from 'async_hooks';
import { PlanStep } from './planstep.js';

// Типы статусов (JSDoc)
/** @typedef {'planning'|'approved'|'executing'|'completed'|'archived'} PlanStatus */

/** @returns {number} Тайм-аут захвата лока (мс). Переопределяется env PLAN_MANAGER_LOCK_TIMEOUT_MS. */
function lockTimeoutMs() {
  const v = Number(process.env.PLAN_MANAGER_LOCK_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 5000;
}

/** @returns {number} TTL «протухшего» file-lock'а (мс). Env PLAN_MANAGER_LOCK_STALE_MS. */
function lockStaleMs() {
  const v = Number(process.env.PLAN_MANAGER_LOCK_STALE_MS);
  return Number.isFinite(v) && v > 0 ? v : 30000;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- Блокировка внутри процесса: reentrant promise-chain mutex ------------
// WP-9: spin-wait (setTimeout(5) без тайм-аута) заменён на очередь
// promise'ов по каждому ключу + AsyncLocalStorage для reentrancy — вложенные
// save() из той же async-цепочки (addStep → save, setStepStatus → step.save)
// не дедлокаются, а переиспользуют уже удерживаемый лок.
const lockContext = new AsyncLocalStorage();
/** @type {Map<string, Promise>} key -> tail promise очереди */
const lockChains = new Map();
const TIMEOUT_MARK = Symbol('lock-timeout');

/**
 * Выполнить fn под эксклюзивным локом `key` (в пределах процесса).
 * Reentrant: если текущая async-цепочка уже держит этот лок — просто вызываем fn.
 * При ожидании дольше lockTimeoutMs() — явная ошибка с именем ключа (файла),
 * а не вечное ожидание.
 * @param {string} key
 * @param {() => any} fn
 */
async function runExclusive(key, fn) {
  const ctx = lockContext.getStore();
  if (ctx && ctx.has(key)) return fn();

  const inner = new Set(ctx || []);
  inner.add(key);

  const prev = lockChains.get(key) || Promise.resolve();
  let releaseTurn;
  const turn = new Promise(r => { releaseTurn = r; });
  lockChains.set(key, turn);

  // Ждём предыдущего держателя с тайм-аутом
  let timer;
  const raced = await Promise.race([
    prev.then(() => null),
    new Promise(r => { timer = setTimeout(() => r(TIMEOUT_MARK), lockTimeoutMs()); })
  ]);
  clearTimeout(timer);

  if (raced === TIMEOUT_MARK) {
    // Освобождаем очередь от себя, чтобы следующие ждавшие не зависли,
    // и сообщаем вызывающему, какой файл занят и слишком долго.
    releaseTurn();
    if (lockChains.get(key) === turn) lockChains.delete(key);
    throw new Error(`[plan] Lock timeout after ${lockTimeoutMs()}ms on "${key}" — another writer holds it (stuck or slow)`);
  }

  try {
    return await lockContext.run(inner, fn);
  } finally {
    releaseTurn();
    if (lockChains.get(key) === turn) lockChains.delete(key);
  }
}

// --- Блокировка между процессами: atomic lockfile -------------------------
// WP-9: open(path, 'wx') — атомарный create; EEXIST → retry с интервалом до
// тайм-аута; «протухший» лок (старше lockStaleMs) отбирается принудительно.
// Без новых npm-зависимостей.
async function acquireFileLock(lockPath, timeoutMs, staleAfterMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fh = await open(lockPath, 'wx');
      try {
        await fh.writeFile(`${process.pid}\n`, 'utf-8');
      } finally {
        await fh.close();
      }
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Протухший лок (держатель умер) — отбираем и повторяем попытку
      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > staleAfterMs) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch { /* лок исчез между проверкой и stat — обычный retry */ }
      if (Date.now() >= deadline) {
        throw new Error(`[plan] File-lock timeout after ${timeoutMs}ms on "${lockPath}" — another process holds it`);
      }
      await sleep(25);
    }
  }
}

async function releaseFileLock(lockPath) {
  await unlink(lockPath).catch(err => {
    console.warn(`[plan] Failed to release lock "${lockPath}":`, err.message);
  });
}

/**
 * Класс Plan — план с шагами.
 */
export class Plan {
  /**
   * @param {object} data
   * @param {string} data.id - UUID плана
   * @param {string} data.title - Название плана
   * @param {string} [data.description] - Описание цели и контекста
   * @param {string} data.createdBy - ID агента, создавшего план
   * @param {number} data.createdAt - Timestamp создания
   * @param {PlanStatus} data.status
   * @param {PlanStep[]} data.steps
   * @param {string} [data.filePath] - Путь к файлу на диске
   */
  constructor(data) {
    this.id = data.id;
    this.title = data.title;
    this.description = data.description;
    this.createdBy = data.createdBy;
    this.createdAt = data.createdAt || Date.now();
    this.status = data.status || 'planning';
    this.steps = data.steps || [];
    this.filePath = data.filePath || null;
  }

  /**
   * Проверка валидности всего плана (рекурсивная).
   * @returns {boolean}
   */
  isValid() {
    const errors = this.getValidationErrors();
    return errors.length === 0;
  }

  /**
   * Получить список ошибок валидации плана.
   * @returns {Array<{stepId?: string, error: string}>}
   */
  getValidationErrors() {
    const errors = [];

    if (!this.id || typeof this.id !== 'string' || this.id.trim() === '') {
      errors.push({ error: 'Missing or empty plan id' });
    }
    if (!this.title || typeof this.title !== 'string' || this.title.trim() === '') {
      errors.push({ error: 'Missing or empty plan title' });
    }
    if (!this.createdBy || typeof this.createdBy !== 'string' || this.createdBy.trim() === '') {
      errors.push({ error: 'Missing or empty createdBy' });
    }
    if (typeof this.status !== 'string' || !['planning', 'approved', 'executing', 'completed', 'archived'].includes(this.status)) {
      errors.push({ error: `Invalid plan status: ${this.status}` });
    }

    // Валидация шагов
    for (const step of this.steps) {
      if (step && step.getValidationErrors) {
        errors.push(...step.getValidationErrors());
      } else {
        errors.push({ error: 'Invalid step structure in plan' });
      }
    }

    return errors;
  }

  /**
   * Сериализация в объект.
   */
  toJSON() {
    return {
      id: this.id,
      title: this.title,
      description: this.description,
      createdBy: this.createdBy,
      createdAt: this.createdAt,
      status: this.status,
      steps: this.steps.map(s => s.toJSON())
    };
  }

  async detailed() {
    return {
      id: this.id,
      title: this.title,
      description: this.description,
      createdBy: this.createdBy,
      createdAt: this.createdAt,
      status: this.status,
      steps: await Promise.all(this.steps.map(async s => s.detailed()))
    };
  }

  /** Ключ блокировки этого плана: путь к файлу (или id, если файла нет). */
  _lockKey() {
    return this.filePath ? resolve(this.filePath) : `plan:${this.id}`;
  }

  /**
   * Атомарное сохранение плана на диск.
   * WP-9: под reentrant-локом (promise-chain mutex в процессе) + file-lock
   * для multi-process. Бэкап делается КОПИЕЙ, а не rename — при падении на
   * финальном rename основной файл остаётся на месте; .prev удаляется после
   * успеха и не «воскрешается» fallback'ом загрузки; temp-файл убирается в
   * finally при любой ошибке записи.
   */
  async save() {
    if (!this.filePath) {
      throw new Error(`Cannot save plan ${this.id}: filePath is not set`);
    }
    return runExclusive(this._lockKey(), () => this._saveLocked());
  }

  /**
   * Реальная запись — вызывается уже под runExclusive(_lockKey()).
   * @private
   */
  async _saveLocked() {
    const filePath = resolve(this.filePath);
    const backupFilePath = `${filePath}.prev`;
    const lockFilePath = `${filePath}.lock`;
    // Уникальный суффикс для временного файла, чтобы избежать конфликтов при параллельных операциях
    const uniqueSuffix = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const tempFilePath = `${filePath}.tmp-${uniqueSuffix}`;

    // 1. Сериализация в JSON
    const content = JSON.stringify(this.toJSON(), null, 2);

    await mkdir(dirname(filePath), { recursive: true });

    await acquireFileLock(lockFilePath, lockTimeoutMs(), lockStaleMs());
    try {
      let renamed = false;
      try {
        // 2. Запись во временный файл
        await writeFile(tempFilePath, content, 'utf-8');

        // 3. Проверка целостности — читаем обратно и парсим
        const verifyContent = await readFile(tempFilePath, 'utf-8');
        JSON.parse(verifyContent);

        // 4. Резервная копия ТЕКУЩЕЙ версии — copy, а не rename: основной
        //    файл физически не двигается до успешного финального rename.
        //    Стариый .prev затирается (rm force = без existsSync-гонки).
        if (fs.existsSync(filePath)) {
          try {
            await rm(backupFilePath, { force: true });
            await copyFile(filePath, backupFilePath);
          } catch (backupErr) {
            console.warn(`[plan] Failed to create backup for ${this.id}:`, backupErr.message);
          }
        }

        // 5. Атомарное переименование временного файла в основной
        await rename(tempFilePath, filePath);
        renamed = true;
      } finally {
        // При любой ошибке записи временный файл не остаётся мусором
        if (!renamed) {
          await unlink(tempFilePath, { force: true }).catch(() => {});
        }
      }

      // Успех → удаляем .prev: stale-бэкап не должен «воскрешаться»
      // fallback'ом в planmanager._loadFromPath после последующих успешных
      // сохранений. (Fallback остаётся лишь для окна между copy и rename.)
      if (fs.existsSync(backupFilePath)) {
        await unlink(backupFilePath).catch(err => {
          console.warn(`[plan] Failed to remove stale backup "${backupFilePath}":`, err.message);
        });
      }
    } finally {
      await releaseFileLock(lockFilePath);
    }
  }

  /**
   * Добавить новый шаг к плану.
   * @param {string} task - Задача (строка)
   * @param {number} [index] - Позиция в массиве (по умолчанию в конец)
   * @returns {PlanStep}
   */
  /**
   * Создать Plan из сырых JSON данных.
   * @param {object} data - Сырые данные плана из файла
   * @param {string} filePath - Путь к файлу плана
   * @returns {Plan}
   */
  static fromJSON(data, filePath) {
    const plan = new Plan({ ...data, steps: [], filePath });
    for (const stepData of (data.steps || [])) {
      const step = plan._deserializeStep(stepData);
      // Добавляем шаг напрямую в массив (без создания нового через addStep)
      plan.steps.push(step);
    }
    return plan;
  }

  /**
   * Десериализовать PlanStep из сырых данных.
   * @param {object} data - Сырые данные шага
   * @param {Plan|PlanStep} [parent] - Родитель (Plan для верхнеуровневых шагов,
   *   PlanStep для вложенных). WP-8/C4: раньше рекурсия использовала `this = Plan`
   *   на всех уровнях, поэтому у подшагов parentPlan указывал на корневой Plan
   *   вместо родительского шага.
   * @returns {PlanStep}
   */
  _deserializeStep(data, parent) {
    const { steps: childData, ...rest } = data;
    const step = new PlanStep(rest);
    step._steps = (childData || []).map(s => this._deserializeStep(s, step));
    step.parentPlan = parent !== undefined ? parent : this;
    return step;
  }

  async addStep(task, index) {
    return runExclusive(this._lockKey(), async () => {
      const newStep = new PlanStep({ id: randomUUID(), task, status: 'pending' });
      newStep.parentPlan = this;

      if (index !== undefined && index >= 0 && index <= this.steps.length) {
        this.steps.splice(index, 0, newStep);
      } else {
        this.steps.push(newStep);
      }

      // Сохраняем изменения (save reentrant — лок уже удерживается)
      await this.save();

      return newStep;
    });
  }

  /**
   * Добавить подзадачу к существующему шагу.
   * @param {string} stepId - ID родительского шага
   * @param {string} task - Описание подзадачи
   * @param {number} [index] - Позиция в массиве (по умолчанию в конец)
   * @returns {PlanStep}
   */
  async addSubStep(stepId, task, index) {
    const step = await this.findStepById(stepId);
    if (!step) throw new Error(`STEP_NOT_FOUND: ${stepId}`);

    return await step.addStep(task, index);
  }

  /**
   * Встроить готовый план как шаг с сохранением в файл.
   * @param {Plan} plan - Объект плана для встраивания
   * @param {number} [index] - Позиция в массиве (по умолчанию в конец)
   * @returns {PlanStep}
   */
  async addPlan(plan, index) {
    return runExclusive(this._lockKey(), async () => {
      // Сохраняем подплан в файл
      const planFile = join(this.plansDir, `${plan.id}.json`);

      // Создаём шаг для встроенного плана
      const newStep = new PlanStep({
        id: randomUUID(),
        task: plan.title,
        status: 'pending',
        planFile: planFile
      });
      newStep._plan = plan; // Кэшируем объект плана

      if (index !== undefined && index >= 0 && index <= this.steps.length) {
        this.steps.splice(index, 0, newStep);
      } else {
        this.steps.push(newStep);
      }

      await this.save();
      return newStep;
    });
  }

  /**
   * Обновить статус шага (рекурсивно для вложенных планов).
   * @param {string} stepId - ID шага
   * @param {string} status
   */
  async setStepStatus(stepId, status) {
    return runExclusive(this._lockKey(), async () => {
      const step = await this.findStepById(stepId);
      if (!step) throw new Error(`STEP_NOT_FOUND: ${stepId}`);

      step.status = status;
      await step.save();
    });
  }

  /**
   * Обновить описание задачи шага (рекурсивно для вложенных планов).
   * @param {string} stepId - ID шага
   * @param {string} task - Новое описание задачи
   */
  async setStepTask(stepId, task) {
    return runExclusive(this._lockKey(), async () => {
      const step = await this.findStepById(stepId);
      if (!step) throw new Error(`STEP_NOT_FOUND: ${stepId}`);

      step.task = task;
      await step.save();
    });
  }

  /**
   * Найти шаг по ID (включая вложенные подпланы).
   * @param {string} stepId
   * @returns {Promise<PlanStep|null>}
   */
  async findStepById(stepId) {
    for (const step of this.steps) {
      step.parentPlan = this;
      if (step.id === stepId) return step;
    }
    for (const step of this.steps) {
      const nested = await step.findStepById(stepId);
      if (nested) return nested;
    }
    return null;
  }

  /**
   * Удалить шаг и все его подзадачи.
   * @param {string} stepId - ID шага
   */
  async removeStep(stepId) {
    return runExclusive(this._lockKey(), async () => {
      const idx = this.steps.findIndex(s => s.id === stepId);
      if (idx !== -1) {
        this.steps.splice(idx, 1);
        await this.save();
        return;
      }

      // Поиск в подшагах всех шагов
      for (const step of this.steps) {
        const removed = await step.removeStep(stepId);
        if (removed) {
          return;
        }
      }

      throw new Error(`STEP_NOT_FOUND: ${stepId}`);
    });
  }

  /**
   * Привязать файл задания к шагу.
   * WP-9: под тем же локом + валидация filePath.
   * @param {string} stepId - ID шага
   * @param {string} filePath - Путь к файлу задания
   */
  async attachTaskFile(stepId, filePath) {
    if (typeof filePath !== 'string' || filePath.trim() === '') {
      throw new TypeError(`attachTaskFile: filePath must be a non-empty string (got ${JSON.stringify(filePath)})`);
    }
    return runExclusive(this._lockKey(), async () => {
      const step = await this.findStepById(stepId);
      if (!step) throw new Error(`STEP_NOT_FOUND: ${stepId}`);

      step.attachTaskFile(filePath);
      await this.save();
    });
  }

  /**
   * Привязать файл результата к шагу.
   * WP-9: под тем же локом + валидация filePath.
   * @param {string} stepId - ID шага
   * @param {string} filePath - Путь к файлу результата
   */
  async attachResultFile(stepId, filePath) {
    if (typeof filePath !== 'string' || filePath.trim() === '') {
      throw new TypeError(`attachResultFile: filePath must be a non-empty string (got ${JSON.stringify(filePath)})`);
    }
    return runExclusive(this._lockKey(), async () => {
      const step = await this.findStepById(stepId);
      if (!step) throw new Error(`STEP_NOT_FOUND: ${stepId}`);

      step.attachResultFile(filePath);
      await this.save();
    });
  }

  /**
   * Встроить подплан в шаг через поле planFile.
   * @param {string} stepId - ID шага
   * @param {string|Plan} subplanPathOrObject - Путь к файлу или объект плана
   */
  async setPlan(stepId, subplanPathOrObject) {
    return runExclusive(this._lockKey(), async () => {
      const step = await this.findStepById(stepId);
      if (!step) throw new Error(`STEP_NOT_FOUND: ${stepId}`);

      if (typeof subplanPathOrObject === 'string') {
        // Перегрузка 1 — путь к файлу
        await step.setPlanFile(subplanPathOrObject);
      } else if (subplanPathOrObject instanceof Plan) {
        // WP-8: раньше оба вызова были без await — Plan.setPlan мог вернуть
        // управление до установки step._plan и сохранения (гонки при
        // последующих findStepById/setStepStatus).
        await step.setPlan(subplanPathOrObject);
      } else {
        // WP-9: неизвестный тип аргумента — явная ошибка, а не тихий no-op
        throw new TypeError(
          `setPlan: subplan must be a file path (string) or Plan instance (got ${subplanPathOrObject === null ? 'null' : typeof subplanPathOrObject})`
        );
      }

      // Сохраняем только ссылку на файл подплана, не кэшируем объект в памяти
      await this.save();
    });
  }

  /**
   * Получить общий прогресс выполнения плана (включая вложенные).
   * @returns {{done: number, total: number, percent: number}}
   */
  async getOverallProgress() {
    const total = await this.countSteps();
    const done = await this.countSteps('done');
    const percent = total > 0 ? Math.round((done / total) * 100) : 0;
    return { done, total, percent };
  }

  /**
   * Сбросить кэш вложенных планов.
   */
  resetCache() {
    for (const step of this.steps) {
      step.resetCache();
    }
  }

  // --- Private helpers ---



  /**
   * Директория планов этого плана. WP-9: dirname вместо эвристики
   * join(filePath, '..') — тот же результат, но без мусорного «..» в пути.
   */
  get plansDir() {
    if (!this.filePath) {
      throw new Error('Plan filePath is not set');
    }
    return dirname(this.filePath);
  }

  /**
   * Подсчитать количество шагов с указанным статусом (включая вложенные).
   * Если status не указан — вернуть общее количество всех шагов.
   * @param {StepStatus} [status] - статус для фильтрации
   * @returns {Promise<number>} количество шагов
   */
  async countSteps(status) {
    let counter = 0;

    for (const step of this.steps) {
      counter += await step.countSteps(status);
    }

    return counter;
  }
}
