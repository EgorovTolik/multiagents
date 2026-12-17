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
import { getLogger } from './logger.js';

// WP-E/M2: предел глубины рекурсивных обходов (countSteps/detailed/findStepById/
// removeStep/resetCache). Циклы planFile A→B→A раньше ловились только stack
// overflow; теперь — явная ошибка с именем узла.
export const MAX_NESTING_DEPTH = 100;

/** @internal Явная ошибка превышения глубины (возможный цикл planFile). */
export function nestingDepthError(where) {
  const err = new Error(
    `[plan] Превышен предел вложенности (${MAX_NESTING_DEPTH}) при обходе ${where} — возможен цикл planFile (A→B→A)`
  );
  // WP-R3a (#12): маркер для отличения depth-guard от «шаг не найден» /
  // STEP_NOT_FOUND. PlanStep.findStepById ловит ошибки embedded-ветки в catch —
  // по маркеру пробрасывает глубину наверх, а не превращает цикл в «not found».
  err.isNestingDepthError = true;
  return err;
}

// WP-E/M6: версия схемы JSON-плана. Точка миграции — migratePlanSchema()
// в planmanager.js (применяется при загрузке); текущие файлы v0 (без поля
// version) считаются формой v1 — данные не менялись, добавлено только поле.
export const PLAN_SCHEMA_VERSION = 1;

// Типы статусов (JSDoc)
/** @typedef {'planning'|'approved'|'executing'|'completed'|'archived'} PlanStatus */

/** @internal @returns {number} Тайм-аут захвата лока (мс). Переопределяется env PLAN_MANAGER_LOCK_TIMEOUT_MS. */
export function lockTimeoutMs() {
  const v = Number(process.env.PLAN_MANAGER_LOCK_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 5000;
}

/** @internal @returns {number} TTL «протухшего» file-lock'а (мс). Env PLAN_MANAGER_LOCK_STALE_MS. */
export function lockStaleMs() {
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
 * WP-E/M8: при тайм-ауте ожидания слот освобождаем НЕ сразу, а отложенно —
 * когда фактический держатель завершится. Иначе следующий ждающий входил внутрь
 * ещё работающего держателя (два конкурентных писателя в мьютексе). Цена:
 * если держатель зависает навсегда, очередь замирает — это предпочтительнее
 * тихой гонки; сам file-lock внутри _saveLocked имеет собственный тайм-аут.
 * @param {string} key
 * @param {() => any} fn
 * @internal Экспортирован для тестов конкурентности.
 */
export async function runExclusive(key, fn) {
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
    // WP-E/M8: свой слот освобождаем отложенно — только когда prev
    // (держатель либо предыдущий освободившийся ждающий) зарезолвится.
    // Моментальный releaseTurn() пропустил бы следующего ждавшего внутрь
    // ещё работающего держателя. Очередь при этом не рвём: tail остаётся
    // нашим turn, чтобы последующие ждавшие встали за нами, а не в обход.
    const freeSlot = () => {
      releaseTurn();
      if (lockChains.get(key) === turn) lockChains.delete(key);
    };
    prev.then(freeSlot, freeSlot);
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

/**
 * Захватить file-lock (создание атомарного lockfile с retry и отбором stale).
 * @internal @returns {Promise<string>} Токен владельца для releaseFileLock().
 */
export async function acquireFileLock(lockPath, timeoutMs, staleAfterMs) {
  const deadline = Date.now() + timeoutMs;
  // WP-E/M3: токен владельца — pid + случайный uuid. Пишется в лок-файл;
  // releaseFileLock() удалит файл только если токен совпал.
  const token = `${process.pid}:${randomUUID()}`;
  for (;;) {
    try {
      const fh = await open(lockPath, 'wx');
      try {
        await fh.writeFile(`${token}\n`, 'utf-8');
      } finally {
        await fh.close();
      }
      return token;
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

/**
 * @internal Отпустить file-lock (WP-E/M3): удаляет файл ТОЛЬКО если он всё
 * ещё наш. Если лок «протух» и был отобран другим процессом (перезаписан его
 * токеном), чужой свежий лок трогать нельзя — иначе два писателя окажутся
 * внутри одного лока.
 *
 * WP-R3a (#29) — осознанно принятый TOCTOU-risk: последовательность
 * read → compare → unlink не атомарна; между успешным compare и unlink чужой
 * процесс теоретически мог отобрать лок как stale и записать свой токен —
 * тогда мы удалим его свежий лок. Окно сужено до сравнения+unlink (микросекунды,
 * без IO-ожиданий между ними), а полноценная защита требует compare-and-unlink
 * на уровне ФС (такого примитива в userspace нет). Риск принят: цена — редкий
 * ложный release чужого лока при совпадении таймингов stale-отбора; альтернативы
 * (fd-based lock, advisory-лок через flock) дороже для single-host сценария.
 * @param {string} lockPath
 * @param {string} [token] Токен, возвращённый acquireFileLock(). Без токена —
 *   только best-effort удаление (старое поведение, для совместимости).
 */
export async function releaseFileLock(lockPath, token) {
  let current;
  try {
    current = await readFile(lockPath, 'utf-8');
  } catch (err) {
    if (err.code !== 'ENOENT') {
      getLogger().warn(`[plan] Не удалось прочитать лок "${lockPath}" перед освобождением:`, err);
    }
    return; // лок уже отсутствует — удалять нечего
  }
  if (!token) {
    // Совместимость: вызов без токена — старое безусловное удаление.
    await unlink(lockPath).catch(err => {
      getLogger().warn(`[plan] Не удалось освободить лок "${lockPath}":`, err);
    });
    return;
  }
  // WP-R3a (#29): compare и unlink идут подряд без промежуточного IO —
  // остаточное окно минимально (см. TOCTOU-risk в doc-блоке выше).
  if (current.trim() === String(token).trim()) {
    await unlink(lockPath).catch(err => {
      getLogger().warn(`[plan] Не удалось освободить лок "${lockPath}":`, err);
    });
  } else {
    getLogger().warn(
      `[plan] Лок "${lockPath}" НЕ удалён при release: токен владельца не совпал ` +
      `(лока был отобран как stale и перезаписан другим процессом)`
    );
  }
}

/**
 * @internal Best-effort удаление файла подплана-сироты (WP-E/M7): вызывается
 * после успешного удаления шага с planFile и ТОЛЬКО если на файл нет других
 * ссылок в дереве (WP-R3a #11/D5 — см. subplanFileStillReferenced).
 * .lock намеренно не трогаем — им может владеть конкурентный писатель.
 * Ошибки логируются, не бросаются.
 *
 * Долг (accepted leak, rerun #11): planFile'ы inline-ПОДШАГОВ удалённого шага
 * не чистятся — рекурсивный обход subtree удалённого шага для сборки всех
 * planFile сознательно не делается (O(subtree) IO-обходов на каждое удаление
 * ради редкого случая); файлы считаются мусором уровня «подчистить вручную».
 * @param {string} planFile
 */
export async function removeSubplanFile(planFile) {
  try {
    await unlink(planFile, { force: true });
    await unlink(`${planFile}.prev`, { force: true }).catch(() => {});
  } catch (err) {
    getLogger().warn(`[plan] Не удалось удалить файл подплана-сироты "${planFile}":`, err);
  }
}

/**
 * @internal WP-R3a (#11, решение D5): есть ли в текущем (после splice)
 * дереве шагов ещё хоть одна ссылка на тот же файл подплана? Сравнение по
 * resolved-пути. Обход: inline-подшаги рекурсивно + встроенные подпланы
 * (переиспользуется кэш _plan/менеджера; если подплан не грузится — ветка
 * считается без ссылок, best-effort). Глубина ограничена MAX_NESTING_DEPTH:
 * при превышении (цикл planFile) консервативно возвращаем true — лучше
 * оставить файл-сироту, чем удалить живой.
 * @param {PlanStep[]} steps
 * @param {string} resolvedPath resolve() от planFile удаляемого шага
 * @param {number} [_depth]
 * @returns {Promise<boolean>}
 */
export async function subplanFileStillReferenced(steps, resolvedPath, _depth = 0) {
  if (_depth > MAX_NESTING_DEPTH) return true; // цикл/глубина — не удаляем (консервативно)
  for (const step of steps) {
    if (!step) continue;
    if (step.planFile && resolve(step.planFile) === resolvedPath) return true;
    if (Array.isArray(step._steps) && step._steps.length > 0) {
      if (await subplanFileStillReferenced(step._steps, resolvedPath, _depth + 1)) return true;
    }
    if (typeof step.hasPlan === 'function' && step.hasPlan()) {
      let embedded = null;
      try {
        embedded = await step.plan();
      } catch {
        embedded = null; // best-effort: ошибка загрузки не блокирует удаление
      }
      if (embedded && Array.isArray(embedded.steps)) {
        if (await subplanFileStillReferenced(embedded.steps, resolvedPath, _depth + 1)) return true;
      }
    }
  }
  return false;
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
    // WP-E/M6: версия схемы JSON (см. PLAN_SCHEMA_VERSION / migratePlanSchema).
    this.version = Number.isInteger(data.version) && data.version > 0 ? data.version : PLAN_SCHEMA_VERSION;
    // WP-R3a (#13): PlanManager-владелец — прокидывается в шаги и в загрузку
    // embedded-подпланов, чтобы изолированные менеджеры (new PlanManager({
    // contextsRoot })) не текли через глобальный singleton. null → fallback
    // на PlanManager.getInstance() в PlanStep.plan().
    this._ownerManager = data.ownerManager || null;
    // WP-E/M4: снапшот {mtimeMs, size} файла на момент загрузки — для
    // проверки устаревания кэша в PlanManager (re-read-before-save).
    this._diskSnapshot = null;
    // WP-S1 (#4): force-stale-метка кэш-записи. Ставится при откате
    // applyEditBatch после partial commit (embedded save прошёл, root-save упал):
    // диск новее откаченной памяти, а успешный save() обновил _diskSnapshot,
    // из-за чего план выглядел «fresh». _isCacheStale/_isCacheStaleSync
    // считают такой план устаревшим без stat. Снимается успешным save().
    this._forceStale = false;
    // iter4 #6: evidence-флаг коммита save(). Сбрасывается НА ВХОДЕ каждой
    // попытки save() и выставляется в _saveLocked сразу после успешного
    // atomic rename. Читается вызывающими (цикл save-фазы applyEditBatch)
    // при throw из save(): «save вернулся» — недостаточный признак коммита,
    // бросок ПОСЛЕ rename (напр. сбой в lock-release finally) означал бы
    // записанный диск без force-stale → rolled-back память поверх свежего диска.
    this._lastSaveCommitted = false;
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
      version: this.version,
      id: this.id,
      title: this.title,
      description: this.description,
      createdBy: this.createdBy,
      createdAt: this.createdAt,
      status: this.status,
      steps: this.steps.map(s => s.toJSON())
    };
  }

  /**
   * @param {number} [_depth] Внутренний счётчик глубины (guard циклов planFile).
   */
  async detailed(_depth = 0) {
    if (_depth > MAX_NESTING_DEPTH) throw nestingDepthError(this.filePath || `plan ${this.id}`);
    return {
      version: this.version,
      id: this.id,
      title: this.title,
      description: this.description,
      createdBy: this.createdBy,
      createdAt: this.createdAt,
      status: this.status,
      steps: await Promise.all(this.steps.map(async s => s.detailed(_depth + 1)))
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
    // iter4 #6: свежий evidence-флаг НОВОЙ попытки коммита — сброс до всех
    // проверок/лока, чтобы stale-значение прошлой успешной save не
    // «закоммитилось» ложно, если текущая попытка упала до rename.
    this._lastSaveCommitted = false;
    if (!this.filePath) {
      throw new Error(`Cannot save plan ${this.id}: filePath is not set`);
    }
    await runExclusive(this._lockKey(), () => this._saveLocked());
    // WP-R1c: успешное сохранение делает план «свежим» — обновляем _diskSnapshot
    // (mtimeMs/size), по которому PlanManager проверяет устаревание кэша
    // (_isCacheStale). Раньше снапшот ставился только при create/load, поэтому
    // любой последующий loadPlan/loadPlanByFile считал собственный save
    // «внешним изменением»: ложный re-read с диска + warn-спам + замена
    // кэшированного объекта новым (identity-churn).
    // Семантика: снапшот фиксирует состояние файла сразу после НАШЕЙ записи;
    // если между нашим rename и stat успел записать другой процесс — значение
    // окажется «слегка устаревшим», и кэш консервативно перечитается с диска.
    await this._refreshDiskSnapshot();
    // WP-S1 (#4): после собственного успешного save память и диск снова
    // сошлись — снимаем force-stale-метку, поставленную откатом батча
    // (см. catch в _applyEditBatchLocked).
    this._forceStale = false;
  }

  /**
   * @private WP-R1c: best-effort обновить _diskSnapshot из текущего stat
   * файла. Если файл недоступен сразу после save — оставляем прежнее значение
   * (следующая проверка staleness корректно перочитает с диска).
   */
  async _refreshDiskSnapshot() {
    try {
      const st = await stat(resolve(this.filePath));
      this._diskSnapshot = { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      // файл недоступен — не трогаем предыдущий снапшот
    }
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

    const lockToken = await acquireFileLock(lockFilePath, lockTimeoutMs(), lockStaleMs());
    try {
      let renamed = false;
      try {
        // 2. Запись во временный файл
        await writeFile(tempFilePath, content, 'utf-8');

        // 3. Проверка целостности — читаем обратно и парсим
        const verifyContent = await readFile(tempFilePath, 'utf-8');
        JSON.parse(verifyContent);

        // WP-E/M6: fsync временного файла ДО rename — к моменту атомарной
        // замены данные гарантированно на диске (иначе после падения питания
        // rename может оставить файл нулевой длины).
        const syncFh = await open(tempFilePath, 'r+');
        try {
          await syncFh.sync();
        } finally {
          await syncFh.close();
        }

        // 4. Резервная копия ТЕКУЩЕЙ версии — copy, а не rename: основной
        //    файл физически не двигается до успешного финального rename.
        //    Стариый .prev затирается (rm force = без existsSync-гонки).
        if (fs.existsSync(filePath)) {
          try {
            await rm(backupFilePath, { force: true });
            await copyFile(filePath, backupFilePath);
          } catch (backupErr) {
            // WP-E: полный объект ошибки (со стеком), а не только message.
            getLogger().warn(`[plan] Не удалось создать бэкап для плана ${this.id} (${filePath}):`, backupErr);
          }
        }

        // 5. Атомарное переименование временного файла в основной
        await rename(tempFilePath, filePath);
        renamed = true;
        // iter4 #6: EVIDENCE коммита — файл атомарно заменён на диске. Если
        // после этой точки будет бросок (напр. сбой в lock-release finally,
        // выполняемом ниже), save() всё равно «committed»: batch-rollback
        // по флагу выставит force-stale вместо маскировки rolled-back памяти
        // поверх свежего диска. Выбор варианта: флаг в _saveLocked выбран как
        // наименее инвазивный — эвиденс по stat (_diskSnapshot/mtime/size)
        // хрупок (окно между rename и stat, гранулярность mtime), а здесь
        // точка ровно та, где rename доказанно состоялся.
        this._lastSaveCommitted = true;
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
          getLogger().warn(`[plan] Не удалось удалить устаревший бэкап "${backupFilePath}":`, err);
        });
      }
    } finally {
      // WP-E/M3: освобождаем лок с проверкой владельца (токен).
      await releaseFileLock(lockFilePath, lockToken);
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
   * @param {object} [ownerManager] - Менеджер-владелец (WP-R3a #13): прокидывается
   *   во все десериализованные шаги для загрузки их embedded-подпланов.
   * @returns {Plan}
   */
  static fromJSON(data, filePath, ownerManager) {
    const plan = new Plan({ ...data, steps: [], filePath, ownerManager });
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
    // WP-R3a (#13): владелец-менеджер наследуется от плана рекурсивно —
    // embedded-подпланы любого уровня грузятся тем же менеджером.
    step._ownerManager = this._ownerManager;
    step._steps = (childData || []).map(s => this._deserializeStep(s, step));
    step.parentPlan = parent !== undefined ? parent : this;
    return step;
  }

  async addStep(task, index) {
    return runExclusive(this._lockKey(), async () => {
      const newStep = new PlanStep({ id: randomUUID(), task, status: 'pending' });
      newStep.parentPlan = this;
      newStep._ownerManager = this._ownerManager; // WP-R3a (#13)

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
      // WP-E/M1: реально сохраняем подплан на диск. Раскладка согласована с
      // PlanManager: если у подплана уже есть filePath (создан через
      // PlanManager.createPlan) — используем его как есть; иначе кладём в
      // <dir родителя>/subplans/<id>.json — отдельную поддиректорию, чтобы
      // подплан НЕ коллизировал с корневыми планами контекста
      // (<ctx>/plans/*.json, которые перечисляет listPlans).
      let planFile = plan.filePath;
      if (!planFile) {
        const subplansDir = join(this.plansDir, 'subplans');
        await mkdir(subplansDir, { recursive: true });
        planFile = join(subplansDir, `${plan.id}.json`);
        plan.filePath = planFile;
        await plan.save();
      }

      // Создаём шаг для встроенного плана
      const newStep = new PlanStep({
        id: randomUUID(),
        task: plan.title,
        status: 'pending',
        planFile: planFile
      });
      newStep._plan = plan; // Кэшируем объект плана
      // WP-R3a (#13): владелец для последующей загрузки подплана — менеджер
      // самого подплана (если есть), иначе наш.
      newStep._ownerManager = (plan && plan._ownerManager) || this._ownerManager;

      if (index !== undefined && index >= 0 && index <= this.steps.length) {
        this.steps.splice(index, 0, newStep);
      } else {
        this.steps.push(newStep);
      }

      await this.save();
      return newStep;
    });
  }

  // TODO(deferred): стейт-машина статусов шагов/плана НЕ реализована — здесь
  // принимается любой валидный статус без проверки допустимости перехода
  // (planning→approved→executing→completed...). Официальный долг записан в
  // todo/deferred-observations.md и секции WP-E/WP-D плана ревью.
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
   * @param {number} [_depth] Внутренний счётчик глубины (guard циклов planFile).
   * @returns {Promise<PlanStep|null>}
   */
  async findStepById(stepId, _depth = 0) {
    if (_depth > MAX_NESTING_DEPTH) throw nestingDepthError(this.filePath || `plan ${this.id}`);
    for (const step of this.steps) {
      step.parentPlan = this;
      if (step.id === stepId) return step;
    }
    for (const step of this.steps) {
      const nested = await step.findStepById(stepId, _depth + 1);
      if (nested) return nested;
    }
    return null;
  }

  /**
   * Удалить шаг и все его подзадачи.
   * @param {string} stepId - ID шага
   * @param {number} [_depth] Внутренний счётчик глубины (guard циклов planFile).
   * @param {Array<PlanStep[]>} [_outerScans] Внутреннее (WP-R3a #11/D5): списки
   *   шагов ВНЕШНИХ деревьев для scan-ссылок при удалении шага с planFile —
   *   прокидываются PlanStep.removeStep при рекурсии во встроенный подплан,
   *   чтобы shared-ссылка соседа ВНЕШНЕГО дерева берегла файл подплана.
   * @returns {Promise<boolean>} true при успехе — direct-hit ИЛИ «удалено из
   *   подшагов/встроенного подплана». WP-R1c (регрессия WP-E): раньше оба пути
   *   делали `return;` → undefined, и цикл поиска по sub-шагам считал любое
   *   embedded-удаление неуспешным: шаг УЖЕ удалён и сохранён, а вызывающий
   *   получал STEP_NOT_FOUND от корня. Если шаг не найден нигде — бросается
   *   STEP_NOT_FOUND (сохраняющееся поведение); прочие ошибки (save/IO,
   *   nestingDepthError) пробрасываются наверх без маскировки.
   */
  async removeStep(stepId, _depth = 0, _outerScans = null) {
    if (_depth > MAX_NESTING_DEPTH) throw nestingDepthError(this.filePath || `plan ${this.id}`);
    return runExclusive(this._lockKey(), async () => {
      const idx = this.steps.findIndex(s => s.id === stepId);
      if (idx !== -1) {
        const [removed] = this.steps.splice(idx, 1);
        await this.save();
        // WP-E/M7 + WP-R3a (#11/D5): сирота подплана — файл встраиваемого
        // подплана удалённого шага удаляется best-effort ПОСЛЕ успешного
        // сохранения родителя, но только если ДРУГИЕ шаги дерева (после
        // splice) и внешние scan-деревья не ссылаются на тот же файл
        // (resolved-path сравнение, O(steps)). Иначе shared-subplan оставлял
        // бы битую ссылку у соседа.
        if (removed && removed.planFile) {
          const resolvedRemoved = resolve(removed.planFile);
          const stillReferenced = await this._subplanStillReferenced(resolvedRemoved, _depth, _outerScans);
          if (stillReferenced) {
            getLogger().debug(
              `[plan] Файл подплана "${removed.planFile}" НЕ удалён: на него ещё ссылается другой шаг (shared subplan)`
            );
          } else {
            await removeSubplanFile(removed.planFile);
          }
        }
        return true;
      }

      // Поиск в подшагах всех шагов
      for (const step of this.steps) {
        const removed = await step.removeStep(stepId, _depth + 1, _outerScans);
        if (removed) {
          return true;
        }
      }

      throw new Error(`STEP_NOT_FOUND: ${stepId}`);
    });
  }

  /**
   * @private WP-R3a (#11/D5): есть ли ссылка на файл подплана в ТЕКУЩЕМ дереве
   * этого плана ИЛИ во внешнем scan-деревьях (_outerScans от PlanStep.removeStep,
   * когда мы рекурсивно внутри embedded-подплана)?
   * @param {string} resolvedPath
   * @param {number} _depth
   * @param {Array<PlanStep[]>} _outerScans
   * @returns {Promise<boolean>}
   */
  async _subplanStillReferenced(resolvedPath, _depth, _outerScans) {
    if (await subplanFileStillReferenced(this.steps, resolvedPath, _depth + 1)) return true;
    for (const list of _outerScans || []) {
      if (await subplanFileStillReferenced(list, resolvedPath, _depth + 1)) return true;
    }
    return false;
  }

  // --- WP-R3c (rerun #9 / решение D4): транзакционный батч правок ---

  /**
   * Применить батч правок ТРАНЗАКЦИОННО: все операции ({title, description,
   * status, statusUpdates[], addStep, removeStep[]}) выполняются под ОДНИМ
   * exclusive-локом плана и завершаются ОДНИМ сохранением на каждый затронутый
   * файл:
   *  - успех → ровно один save корневого плана (+ по одному на каждый
   *    embedded-контейнер, мутированный батчем);
   *  - ошибка ЛЮБОЙ операции → zero-mutation: in-memory состояние откатывается
   *    из снапшотов, снятых до мутаций (идентичность объектов Plan сохраняется —
   *    кэш менеджера остаётся консистентным), диск не тронут.
   *
   * Мотивация: старый путь PUT применял операции отдельными делегатами
   * (setStepStatus/addStep/removeStep — каждый делал свой save), поэтому
   * mid-sequence failure оставлял план изменённым наполовину, хотя клиент
   * получал ошибку.
   *
   * Семантика removeStep (включая refscan shared-subplan'ов WP-R3a #11/D5)
   * сохранена: сирота подплана стирается ПОСЛЕ успешных сохранений и только
   * если на файл нет оставшихся ссылок (скан дерева после splice + внешнего
   * дерева-владельца для удалений внутри embedded).
   *
   * Долг (принятый): multi-file транзакция через embedded-подпланы не
   * атомарна между ФАЙЛАМИ — если save embedded прошёл, а save корня упал,
   * память откатится, но файл embedded останется записанным (partial-new
   * disk state). Кросс-файловая атомарность потребовала бы two-phase commit
   * — вне объёма. WP-S1 (#4): при таком rollback кэш-запись каждого
   * затронутого embedded помечается force-stale (_forceStale), чтобы
   * rolled-back memory не выдавалась как «fresh» поверх диска.
   * @param {object} ops
   * @param {string} [ops.title] - новое название (валидацией занимается вызывающий)
   * @param {string} [ops.description]
   * @param {PlanStatus} [ops.status]
   * @param {Array<{stepId: string, status: StepStatus}>} [ops.statusUpdates]
   * @param {{task: string, index?: number}} [ops.addStep]
   * @param {string[]|string} [ops.removeStep]
   * @returns {Promise<{addedStepId: string|null}>} id добавленного шага (или null)
   */
  async applyEditBatch(ops = {}) {
    return runExclusive(this._lockKey(), () => this._applyEditBatchLocked(ops));
  }

  /**
   * @private WP-R3c: найти шаг по id в дереве (inline/вложенные/embedded) БЕЗ
   * сохранения, возвращая и контейнер для splice: { step, list, index, owner }.
   * owner — контейнер списка (Planroot/embedded-плана ИЛИ PlanStep'а с
   * inline-детьми), нужен для dirty-tracking и refscan при удалении. S1:
   * снапшоты/save/refscan используют только Plan-контейнеры — owner
   * нормализуется до ближайшего Plan через _nearestPlanContainer().
   * Порядок обхода зеркалит findStepById (сначала прямые попадания в списке,
   * затем inline-рекурсия, затем embedded через owner.plan()).
   * @param {string} stepId
   * @param {Plan|PlanStep} owner - текущий узел-владелец списка
   * @param {number} [_depth] guard циклов planFile
   * @returns {Promise<{step: PlanStep, list: PlanStep[], index: number, owner: Plan|PlanStep}|null>}
   */
  async _locateBatchTarget(stepId, owner, _depth = 0) {
    if (_depth > MAX_NESTING_DEPTH) throw nestingDepthError(this.filePath || `plan ${this.id}`);
    const list = owner instanceof Plan ? owner.steps : owner._steps;
    for (let i = 0; i < list.length; i++) {
      const step = list[i];
      // WP-S1 (#14 — решение:留下): re-parenting оставлен — идемпотентен в норме
      // (owner — фактический контейнер списка; тот же переназначитель есть у
      // findStepById), и load-bearing для нормализации D-S1: touchContainer
      // поднимается по parentPlan от inline-owner'а до ближайшего Plan.
      step.parentPlan = owner;
      // iter4 B#2: присваивание идемпотентно, когда owner — фактический
      // контейнер списка (повторный locate даёт то же значение; см. тесты
      // t2.test.js). Единственный неидемпотентный edge — shared step object
      // в ДВУХ списках: parentPlan «плавает» между контейнерами (последний
      // locate wins). Поведение НЕ меняем (решение #14): переназначение
      // load-bearing для parentPlan-walk нормализации _nearestPlanContainer.
      if (step.id === stepId) return { step, list, index: i, owner };
    }
    // Рекурсия по каждому элементу списка (порядок как у PlanStep.findStepById:
    // сначала inline-дети элемента, затем его собственный embedded-подплан).
    // БЕЗ guard'а «_steps.length > 0»: шаг с ПУСТЫМ inline-списком может нести
    // planFile — его embedded-ветка обязана проверяться.
    for (const step of list) {
      const found = await this._locateBatchTarget(stepId, step, _depth + 1);
      if (found) return found;
    }
    // Embedded-подплан владельца (ленивая загрузка через менеджер-владельца)
    if (!(owner instanceof Plan) && typeof owner.hasPlan === 'function' && owner.hasPlan()) {
      let embedded = null;
      try {
        embedded = await owner.plan();
      } catch {
        embedded = null; // best-effort: негрузящийся подплан — ветка без совпадения
      }
      if (embedded) {
        const found = await this._locateBatchTarget(stepId, embedded, _depth + 1);
        if (found) return found;
      }
    }
    return null;
  }

  /**
   * @private WP-S1 (#3/R1 / D-S1): нормализовать owner списка шагов до
   * nearest Plan-контейнера. Owner в _locateBatchTarget может быть PlanStep'ом
   * (inline-ветка), а снапшотить/Save'ить/восстанавливать можно только Plan:
   * у PlanStep нет _restoreInPlace (catch-rollback батча падал бы с TypeError,
   * маскируя исходную ошибку), а его save() делегирует вверх по parentPlan к
   * корню — «один save на файл» ломался. Подъём по parentPlan (проставлены
   * обходом _locateBatchTarget/findStepById — идемпотентно, см. #14) с
   * depth-guard на случай цикла parentPlan. Без Plan-владельца → null.
   * @param {Plan|PlanStep} node
   * @returns {Plan|null}
   */
  _nearestPlanContainer(node) {
    let p = node;
    let depth = 0;
    while (!(p instanceof Plan) && p && depth++ <= MAX_NESTING_DEPTH) {
      p = p.parentPlan || null;
    }
    return p instanceof Plan ? p : null;
  }

  /**
   * @private WP-R3c: восстановить состояние плана из raw-снапшота toJSON
   * НА МЕСТЕ (та же идентичность объекта и его запись в кэше менеджера).
   * Шаги пересобираются через _deserializeStep — parentPlan/_ownerManager
   * проставляются рекурсивно корректно.
   * @param {object} raw - результат JSON round-trip toJSON()
   */
  _restoreInPlace(raw) {
    this.title = raw.title;
    this.description = raw.description;
    this.createdBy = raw.createdBy;
    this.createdAt = raw.createdAt;
    this.status = raw.status;
    this.version = raw.version ?? PLAN_SCHEMA_VERSION;
    this.steps.length = 0;
    for (const stepData of raw.steps || []) {
      this.steps.push(this._deserializeStep(stepData));
    }
  }

  /**
   * @private WP-R3c: тело батча — уже под runExclusive(_lockKey()).
   * фаза применения (без save'ов) + фаза сохранения — в одном try: ошибка ЛЮБОЙ
   * фазы откатывает память из снапшотов; orphan-cleanup сирот подплана — после
   * успешного коммита (disk уже записан, откат не нужен и вреден).
   */
  async _applyEditBatchLocked(ops) {
    const updates = Array.isArray(ops.statusUpdates) ? ops.statusUpdates : [];
    const removeIds = Array.isArray(ops.removeStep)
      ? ops.removeStep.slice()
      : ops.removeStep
        ? [ops.removeStep]
        : [];
    const addOp = ops.addStep || null;

    // Снапшоты для отката: корень + каждый затронутый embedded-контейнер
    // (снимается ПЕРВЫМ касанием, до мутации).
    const rawRoot = JSON.parse(JSON.stringify(this.toJSON()));
    /** @type {Map<Plan, object>} embedded Plan -> его raw toJSON */
    const embedSnapshots = new Map();
    const dirtyEmbedded = new Set();
    /** WP-S1 (#4): embedded-контейнеры, чей save() успешно завершился в save-фазе */
    const committedEmbedded = new Set();
    // WP-S1 (#3/R1 / D-S1): owner списка может быть PlanStep'ом (inline-ветка
    // _locateBatchTarget) — нормализуем до nearest Plan через parentPlan.
    // Снапшотятся/Save'ятся только Plan-контейнеры; корень покрыт отдельным
    // rawRoot-снапшотом и в dirtyEmbedded не попадает. PlanStep больше не
    // попадает в dirtyEmbedded: раньше его save() делегировался вверх по
    // parent-цепочке (redundant-сэйвы), а _restoreInPlace отсутствовал.
    const touchContainer = (owner) => {
      const container = this._nearestPlanContainer(owner);
      if (!container || container === this) return;
      if (!embedSnapshots.has(container)) {
        embedSnapshots.set(container, JSON.parse(JSON.stringify(container.toJSON())));
      }
      dirtyEmbedded.add(container);
    };

    let addedStepId = null;
    /** Сироты подплана на orphan-cleanup после успеха: {planFile, owner} */
    const orphanCandidates = [];
    // iter4 #6: root-save коммитнулся и бросил ПОСЛЕ rename → тот же
    // masking-риск, что у embedded (читается в catch после save-фазы).
    let rootCommitted = false;

    try {
      // 1. Meta-поля плана
      if (typeof ops.title === 'string') this.title = ops.title;
      if (ops.description !== undefined) this.description = ops.description;
      if (ops.status !== undefined) this.status = ops.status;

      // 2. Статусы шагов — чистая память, без промежуточных save'ов
      for (const u of updates) {
        const found = await this._locateBatchTarget(u.stepId, this);
        if (!found) throw new Error(`STEP_NOT_FOUND: ${u.stepId}`);
        touchContainer(found.owner);
        found.step.status = u.status;
      }

      // 3. Добавление шага — та же логика, что у addStep(), но БЕЗ save
      if (addOp) {
        const newStep = new PlanStep({ id: randomUUID(), task: addOp.task, status: 'pending' });
        newStep.parentPlan = this;
        newStep._ownerManager = this._ownerManager; // WP-R3a (#13)
        if (
          addOp.index !== undefined &&
          Number.isInteger(addOp.index) &&
          addOp.index >= 0 &&
          addOp.index <= this.steps.length
        ) {
          this.steps.splice(addOp.index, 0, newStep);
        } else {
          this.steps.push(newStep);
        }
        addedStepId = newStep.id;
      }

      // 4. Удаления — splice без save; orphan-скан отложен до после успеха
      for (const id of removeIds) {
        const found = await this._locateBatchTarget(id, this);
        if (!found) throw new Error(`STEP_NOT_FOUND: ${id}`);
        touchContainer(found.owner);
        found.list.splice(found.index, 1);
        if (found.step.planFile) {
          // WP-S1 (#3/R1): owner-нормализация и для refscan — иначе shared-
          // ссылка на файл подплана ВНУТРИ embedded-дерева (raw owner —
          // PlanStep внутри подплана) не находилась бы сканом собственного
          // дерева контейнера и сирота удалялась бы при живой ссылке.
          // iter4 #5 (fail-safe, решение D-T2): если нормализация дала null
          // (сломанная parentPlan-цепочка / depth-guard) — НЕ пушим кандидата
          // вовсе: conservative «do not delete». Pre-fix fallback
          // «?? found.owner» пушил raw PlanStep-owner → в orphan-скане
          // ownerSteps=[] (owner не Plan) → embedded-ссылки пропускаются →
          // сирота удаляется при живой ссылке — ровно тот failure-mode,
          // который чинил S1. Пропуск кандидата оставляет возможный мусор
          // на диске — принятая цена консервативности.
          const normalizedOwner = this._nearestPlanContainer(found.owner);
          if (normalizedOwner) {
            orphanCandidates.push({ planFile: found.step.planFile, owner: normalizedOwner });
          } else {
            getLogger().debug(
              `[plan] WP-R3c batch: orphan-candidate "${found.step.planFile}" ПРОПУЩЕН — `
              + `owner не нормализуется до Plan-контейнера (iter4 #5: conservatively оставляем файл)`
            );
          }
        }
      }

      // --- Фаза сохранения: по одному save на файл (embedded → корень) ---
      for (const p of dirtyEmbedded) {
        // iter4 #6: свежий evidence-флаг КАЖДОЙ попытки — сброс здесь (а не
        // только внутри save()), чтобы классификация не читала stale-значение
        // прошлой успешной save, если текущая попытка упала до rename.
        p._lastSaveCommitted = false;
        try {
          await p.save();
          committedEmbedded.add(p); // WP-S1 (#4): файл реально записан — кандидат на force-stale
        } catch (e) {
          // iter4 #6: save() бросил — но atomic rename мог уже состояться
          // (сбой ПОСЛЕ rename внутри _saveLocked, напр. lock-release
          // finally). «Save не вернулся» ≠ «не закоммичен»: читаем
          // evidence-флаг, выставленный в _saveLocked сразу после rename.
          if (p._lastSaveCommitted) committedEmbedded.add(p);
          throw e;
        }
      }
      this._lastSaveCommitted = false; // iter4 #6: то же для root-попытки
      try {
        await this.save();
      } catch (e) {
        rootCommitted = this._lastSaveCommitted; // iter4 #6: тот же риск для root-save
        throw e;
      }
    } catch (e) {
      // Zero-mutation откат памяти: диск не тронут ЛИБО partial-commit'нут
      // (см. force-stale ниже). Память восстанавливается из снапшотов.
      this._restoreInPlace(rawRoot);
      for (const [plan, raw] of embedSnapshots) {
        plan._restoreInPlace(raw);
        // WP-S1 (#4): force-stale ТОЛЬКО для контейнеров, чей save() реально
        // ЗАКОММИЧЕН до падения (committedEmbedded). Save-фаза пишет embedded
        // ПЕРЕД root-save: если embedded-save прошёл, а root-save упал — после
        // отката диск НОВЕЕ памяти, и успешный save() обновил его
        // _diskSnapshot → план выглядел бы «fresh» поверх более свежего диска.
        // Force-stale-метка заставляет кэш evict'нуть запись (_isCacheStale/
        // _Sync → true): getCachedPlan вернёт null, loadPlan/loadPlanByFile
        // перечитает диск — rolled-back memory больше не маскирует divergence.
        // Если ошибка случилась ДО/ВО ВРЕМЯ save-фазы (ошибка применения или
        // собственный save embedded упал — его temp/rename не доехал), диск не
        // тронут: откаченная память ≡ диск → force-stale не нужен (identity
        // кэша и r3c-семантика «перечитать — тот же объект» сохраняются).
        // (Partial-new disk state — задокументированный multi-file долг.)
        if (committedEmbedded.has(plan)) plan._forceStale = true;
      }
      // iter4 #6: root-save тоже мог закоммититься и бросить ПОСЛЕ rename —
      // rolled-back память root ≡ старому снапшоту, но диск новее: метка
      // evict'ит кэш и loadPlan перечитает (defense-in-depth: без refresh
      // _diskSnapshot stat-сверка обычно уже ловит divergence).
      if (rootCommitted) this._forceStale = true;
      throw e;
    }

    // --- Orphan-cleanup сирот подплана (WP-R3a #11/D5) — после успешного коммита.
    // Скан ссылок зеркалит removeStep: для удалений из корня — дерево плана;
    // для удалений из embedded — дерево самого embedded + ВНЕШНЕЕ дерево-владелец
    // (корень), parity с PlanStep.removeStep/_ownerTreeSteps.
    for (const cand of orphanCandidates) {
      const resolved = resolve(cand.planFile);
      let stillReferenced;
      if (cand.owner === this) {
        stillReferenced = await this._subplanStillReferenced(resolved, 0, null);
      } else {
        const ownerSteps = cand.owner instanceof Plan ? cand.owner.steps : [];
        stillReferenced = await subplanFileStillReferenced(ownerSteps, resolved, 1);
        if (!stillReferenced) {
          stillReferenced = await subplanFileStillReferenced(this.steps, resolved, 1);
        }
      }
      if (stillReferenced) {
        getLogger().debug(
          `[plan] WP-R3c batch: файл подплана "${cand.planFile}" НЕ удалён: на него ещё ссылается другой шаг (shared subplan)`
        );
      } else {
        await removeSubplanFile(cand.planFile);
      }
    }

    return { addedStepId };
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
   * @param {number} [_depth] Внутренний счётчик глубины (guard циклов planFile).
   */
  resetCache(_depth = 0) {
    if (_depth > MAX_NESTING_DEPTH) throw nestingDepthError(this.filePath || `plan ${this.id}`);
    for (const step of this.steps) {
      step.resetCache(_depth + 1);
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
   * @param {number} [_depth] Внутренний счётчик глубины (guard циклов planFile).
   * @returns {Promise<number>} количество шагов
   */
  async countSteps(status, _depth = 0) {
    if (_depth > MAX_NESTING_DEPTH) throw nestingDepthError(this.filePath || `plan ${this.id}`);
    let counter = 0;

    for (const step of this.steps) {
      counter += await step.countSteps(status, _depth + 1);
    }

    return counter;
  }
}
