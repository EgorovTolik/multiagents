/**
 * PlanStep — шаг плана с поддержкой вложенности.
 */

import { randomUUID } from 'crypto';
import { Plan, removeSubplanFile, subplanFileStillReferenced, MAX_NESTING_DEPTH, nestingDepthError } from './plan.js';
import { resolve } from 'path';
import { getLogger } from './logger.js';

// Типы статусов (JSDoc)
/** @typedef {'pending'|'in_progress'|'done'|'blocked'} StepStatus */

/**
 * Класс PlanStep — шаг плана с поддержкой вложенности.
 */
export class PlanStep {
  /**
   * @param {object} data
   * @param {string} data.id - UUID шага
   * @param {string} data.task - Описание задачи
   * @param {string} [data.file] - Путь к файлу с детальным описанием
   * @param {Array<{file: string, timestamp: number}>} [data.taskFiles]
   * @param {Array<{file: string, timestamp: number}>} [data.resultsFiles]
   * @param {string} [data.planFile] - Путь к вложенному подплану
   * @param {StepStatus} data.status
   * @param {PlanStep[]} [data.steps] - Вложенные подзадачи (inline)
   * @param {Plan} data.parentPlan
   */
  constructor(data) {
    this.id = data.id;
    this.task = data.task;
    this.file = data.file;
    this.taskFiles = data.taskFiles || [];
    this.resultsFiles = data.resultsFiles || [];
    this.planFile = data.planFile;
    this._plan = null; // тут хранится Plan загруженный из файла planFile
    this.status = data.status;
    this._steps = data.steps || [];
    this.parentPlan = null;
    // WP-R3a (#13): менеджер-владелец, прокинутый от корня рекурсии
    // (PlanManager.createPlan/loadPlanByFile → Plan.fromJSON/_deserializeStep
    // → addStep/addPlan/setPlan). Используется в plan() вместо глобального
    // singleton — иначе изолированные менеджеры (custom contextsRoot) дублировали
    // бы cache entries и расщепляли state. null → fallback на getInstance().
    this._ownerManager = null;
  }

  /**
   * @private WP-R3a (#11/D5): список шагов дерева-владельца для scan-ссылок
   * при удалении shared subplan — поднимаемся по цепочке parentPlan до
   * ближайшего Plan-корня (покрывает и соседние ветки, не только своё
   * поддерево). Автономный шаг без родителя — сканируем только себя.
   */
  _ownerTreeSteps() {
    let cur = this;
    while (cur instanceof PlanStep && cur.parentPlan instanceof PlanStep) cur = cur.parentPlan;
    if (cur instanceof PlanStep && cur.parentPlan instanceof Plan) return cur.parentPlan.steps;
    return cur instanceof PlanStep ? cur._steps : [];
  }

  /**
   * Async-метод для получения всех шагов (inline или из встроенного подплана).
   */
  async steps() {
    let plan = await this.plan();
    return plan ? plan.steps : this._steps;
  }

  /**
   * Найти шаг по ID среди подшагов и встроенного подплана.
   * @param {string} stepId - ID шага для поиска
   * @param {number} [_depth] Внутренний счётчик глубины (guard циклов planFile, WP-E/M2).
   * @returns {Promise<PlanStep|null>} Найденный шаг или null
   */
  async findStepById(stepId, _depth = 0) {
    if (_depth > MAX_NESTING_DEPTH) throw nestingDepthError(this.planFile || `step ${this.id}`);
    // Сначала проверяем inline steps
    for (const step of this._steps) {
      // Вложенный шаг принадлежит этому шагу, а не деду
      step.parentPlan = this;
      if (step.id === stepId) return step;
      const found = await step.findStepById(stepId, _depth + 1);
      if (found) return found;
    }

    // Если есть embedded plan — ищем там
    let plan = await this.plan();
    if (plan) {
      try {
        const found = await plan.findStepById(stepId, _depth + 1);
        if (found) return found;
      } catch (e) {
        // WP-R3a (#12): depth-guard (цикл planFile A→B→A) — НЕ «шаг не найден».
        // Раньше catch глотал nestingDepthError и findStepById возвращал null
        // для циклических планов, тогда как countSteps/detailed бросают —
        // молчаливое «not found» маскировало цикл. По маркеру пробрасываем
        // наверх; «нормальный ход поиска» (отсутствие шага) — остаётся null.
        if (e && e.isNestingDepthError) throw e;
        getLogger().debug(`[step] Шаг ${stepId} не найден во встроенном подплане ${this.planFile}: ${e.message}`);
      }
    }

    return null;
  }

  /**
   * Добавить шаг. 
   * @param {string} [task] - Описание задачи
   * @param {number} [index] - Позиция в массиве (по умолчанию в конец)
   * @returns {Promise<PlanStep>} Добавленный шаг
   */
  async addStep(task, index) {

    // Сначала пытаемся добавить во встроенный подплан родителя
    const plan = await this.plan();
    if (plan) {
      return await plan.addStep(task, index);
    }

    const newStep = new PlanStep({ id: randomUUID(), task, status: 'pending' });
    newStep.parentPlan = this;
    newStep._ownerManager = this._ownerManager; // WP-R3a (#13)

    if (!this._steps) this._steps = [];
    
    if (index !== undefined && index >= 0 && index <= this._steps.length) {
      this._steps.splice(index, 0, newStep);
    } else {
      this._steps.push(newStep);
    }

    // Сохраняем через цепочку родителей до корневого Plan
    if (this.parentPlan) {
      await this.parentPlan.save();
    }

    return newStep;
  }

  /**
   * Удалить шаг по ID из inline steps, рекурсивных подшагов или встроенного подплана.
   * @param {string} stepId - ID шага для удаления
   * @param {number} [_depth] Внутренний счётчик глубины (guard циклов planFile, WP-E/M2).
   * @param {Array<PlanStep[]>} [_outerScans] Внутреннее (WP-R3a #11/D5): списки шагов
   *   внешних деревьев для scan-ссылок (прокидываются в рекурсию, чтобы
   *   embedded-удаление видело shared-ссылки соседей ВНЕШНЕГО дерева).
   * @returns {Promise<boolean>} true если шаг найден и удален, иначе false
   */
  async removeStep(stepId, _depth = 0, _outerScans = null) {
    if (_depth > MAX_NESTING_DEPTH) throw nestingDepthError(this.planFile || `step ${this.id}`);
    // Сначала проверяем inline steps
    const idx = this._steps.findIndex(s => s.id === stepId);
    if (idx !== -1) {
      const [removed] = this._steps.splice(idx, 1);
      await this.save();
      // WP-E/M7 + WP-R3a (#11/D5): сирота подплана — файл встраиваемого
      // подплана удалённого шага удаляется best-effort после успешного
      // сохранения родителя, но только если ДРУГИЕ шаги дерева-владельца
      // (или внешние scan-деревья) не ссылаются на тот же файл.
      if (removed && removed.planFile) {
        const resolvedRemoved = resolve(removed.planFile);
        let stillReferenced = await subplanFileStillReferenced(this._ownerTreeSteps(), resolvedRemoved, _depth + 1);
        if (!stillReferenced && _outerScans) {
          for (const list of _outerScans) {
            if (await subplanFileStillReferenced(list, resolvedRemoved, _depth + 1)) {
              stillReferenced = true;
              break;
            }
          }
        }
        if (stillReferenced) {
          getLogger().debug(
            `[step] Файл подплана "${removed.planFile}" НЕ удалён: на него ещё ссылается другой шаг (shared subplan)`
          );
        } else {
          await removeSubplanFile(removed.planFile);
        }
      }
      return true;
    }

    // Рекурсивный поиск в inline подшагах
    for (const step of this._steps) {
      const removed = await step.removeStep(stepId, _depth + 1, _outerScans);
      if (removed) return true;
    }

    // Если есть embedded plan — ищем там. Scan-контекст дополняется деревом
    // владельца этого шага (WP-R3a #11/D5): удаление внутри подплана должно
    // видеть shared-ссылки соседних шагов внешнего дерева.
    let plan = await this.plan();
    if (plan) {
      const scans = [...(_outerScans || []), this._ownerTreeSteps()];
      try {
        return await plan.removeStep(stepId, _depth + 1, scans);
      } catch (e) {
        // WP-R1c (rerun #10): нормальный ход поиска — только STEP_NOT_FOUND
        // («не здесь, продолжаем обход»). Раньше catch глотал ЛЮБУЮ ошибку в
        // false: IO/save-сбой или nestingDepthError внутри подплана молча
        // превращались в «шаг не найден», а корень бросал STEP_NOT_FOUND,
        // хотя шаг мог быть уже удалён и сохранён. Прочие ошибки пробрасываем
        // наверх с контекстом (исходная — в cause).
        if (String((e && e.message) || '').startsWith('STEP_NOT_FOUND:')) {
          getLogger().debug(`[step] Шаг ${stepId} не найден в подплане ${this.planFile}: ${e && e.message}`);
        } else {
          const wrapped = new Error(
            `[plan] removeStep(${stepId}): ошибка при удалении из подплана ${this.planFile}: ${(e && e.message) || e}`
          );
          wrapped.cause = e;
          throw wrapped;
        }
      }
    }

    return false;
  }

  async setPlanFile(path) {
    this.planFile = path;
    this._plan = null;
    this._steps = [];
    await this.save();
  }

  /**
   * @param {Plan} plan 
   */
  async setPlan(plan) {
    await this.setPlanFile(plan.filePath);
    this._plan = plan;
    // WP-R3a (#13): перенимаем менеджера-владельца встроенного плана — его
    // подплановые ссылки должны грузиться тем же менеджером.
    if (plan && plan._ownerManager) this._ownerManager = plan._ownerManager;
  }

  /**
   * Сбросить кэш загруженного встроенного подплана.
   * @param {number} [_depth] Внутренний счётчик глубины (guard циклов planFile, WP-E/M2).
   */
  resetCache(_depth = 0) {
    if (_depth > MAX_NESTING_DEPTH) throw nestingDepthError(this.planFile || `step ${this.id}`);
    if (this._plan) {
      this._plan.resetCache(_depth + 1);
    }
    this._plan = null;
  }

  async plan() {
    if (!this._plan && this.planFile) {
      try {
        // WP-R3a (#13): загрузка через менеджер-владельца, прокинутый от корня
        // рекурсии — изолированные менеджеры (new PlanManager({ contextsRoot }))
        // больше не дублируют cache entries и не расщепляют state с глобальным
        // singleton. Singleton — только fallback для шагов без владельца
        // (например, автономно собранных вручную).
        // Динамический import (а не createRequire/require): при require(ESM)
        // внутри vitest создаётся ВТОРОЙ экземпляр модуля planmanager.js со
        // своим singleton и пустым кэшем — dynamic import использует тот же
        // module graph (WP-E).
        if (this._ownerManager) {
          this._plan = await this._ownerManager.loadPlanByFile(this.planFile);
        } else {
          const { PlanManager } = await import('./planmanager.js');
          this._plan = await PlanManager.getInstance().loadPlanByFile(this.planFile);
        }
      } catch (e) {
        getLogger().error(`[step] Ошибка загрузки встроенного подплана для шага ${this.id} (${this.planFile}):`, e);
      }
    }
    return this._plan;
  }

  /**
   * Привязать файл задания к шагу.
   * @param {string} filePath - Путь к файлу задания
   */
  attachTaskFile(filePath) {
    if (!this.taskFiles) this.taskFiles = [];
    this.taskFiles.push({ file: filePath, timestamp: Date.now() });
  }

  /**
   * Привязать файл результата к шагу.
   * @param {string} filePath - Путь к файлу результата
   */
  attachResultFile(filePath) {
    if (!this.resultsFiles) this.resultsFiles = [];
    this.resultsFiles.push({ file: filePath, timestamp: Date.now() });
  }

  /**
   * Проверка валидности шага (рекурсивная для подшагов).
   * @returns {boolean}
   */
  isValid() {
    const errors = this.getValidationErrors();
    return errors.length === 0;
  }

  /**
   * Получить список ошибок валидации.
   * @returns {Array<{stepId: string, error: string}>}
   */
  getValidationErrors() {
    const errors = [];

    if (!this.id || typeof this.id !== 'string' || this.id.trim() === '') {
      errors.push({ stepId: this.id, error: 'Missing or empty id' });
    }
    if (!this.task || typeof this.task !== 'string' || this.task.trim() === '') {
      errors.push({ stepId: this.id, error: 'Missing or empty task description' });
    }
    if (typeof this.status !== 'string' || !['pending', 'in_progress', 'done', 'blocked'].includes(this.status)) {
      errors.push({ stepId: this.id, error: `Invalid status: ${this.status}` });
    }

    // Рекурсивная валидация подшагов
    // for (const sub of this._steps) {
    //   if (sub && sub.getValidationErrors) {
    //     errors.push(...sub.getValidationErrors());
    //   } else {
    //     errors.push({ stepId: this.id, error: `Invalid nested step structure in ${this.id}` });
    //   }
    // }

    return errors;
  }

  /**
   * Сериализация в объект.
   */
  toJSON() {
    return {
      id: this.id,
      task: this.task,
      file: this.file,
      taskFiles: this.taskFiles,
      resultsFiles: this.resultsFiles,
      planFile: this.planFile,
      status: this.status,
      steps: this._steps.map(s => s.toJSON())
    };
  }

  /**
   * @param {number} [_depth] Внутренний счётчик глубины (guard циклов planFile, WP-E/M2).
   */
  async detailed(_depth = 0) {
    if (_depth > MAX_NESTING_DEPTH) throw nestingDepthError(this.planFile || `step ${this.id}`);
    let plan = await this.plan();
    const subSteps = plan ? plan.steps : this._steps;
    return {
      id: this.id,
      task: this.task,
      file: this.file,
      taskFiles: this.taskFiles,
      resultsFiles: this.resultsFiles,
      status: this.status,
      steps: await Promise.all(subSteps.map(async s => s.detailed(_depth + 1)))
    };
  }

  async save() {
    // Сохраняем встроенный подплан, если он есть
    let plan = await this.plan();
    if (plan) {
      await plan.save();
    }

    // Delegируем сохранение вверх по цепочке родителей до корневого Plan.
    // WP-8/C5: раньше условие было инвертированным (if (!this.parentPlan)) —
    // состояние шага НИКОГДА не писалось на диск, а при отсутствии родителя
    // падало с TypeError. Автономный шаг без parentPlan просто не имеет
    // дискового представления — no-op.
    if (this.parentPlan) {
      await this.parentPlan.save();
    }
  }

  /**
   * Есть ли у шага встроенный подплан (файл подплана).
   * WP-8: исправлена инвертированная логика (раньше возвращало
   * !this._plan || !this.planFile — «нет плана», когда план есть).
   */
  hasPlan() {
    return Boolean(this.planFile);
  }

  /**
   * Подсчитать количество шагов с указанным статусом (включая вложенные).
   * Если status не указан — вернуть общее количество всех шагов.
   * @param {StepStatus} [status] - статус для фильтрации
   * @param {number} [_depth] Внутренний счётчик глубины (guard циклов planFile, WP-E/M2).
   * @returns {Promise<number>} количество шагов
   */
  async countSteps(status, _depth = 0) {
    if (_depth > MAX_NESTING_DEPTH) throw nestingDepthError(this.planFile || `step ${this.id}`);
    let counter = 0;

    // Считаем себя, если статус совпадает (или считаем всегда, если status не определён)
    if (!status || this.status === status) {
      counter++;
    }

    const plan = await this.plan();
    if (plan) {
      // Если есть встроенный подплан — считаем его шаги через план
      counter += await plan.countSteps(status, _depth + 1);
    } else {
      // Иначе рекурсивно считаем inline-шаги
      for (const step of this._steps) {
        counter += await step.countSteps(status, _depth + 1);
      }
    }

    return counter;
  }
}
