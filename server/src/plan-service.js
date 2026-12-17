/**
 * PlanService — сервис для управления планами в системе multiagents.
 * Тонкий фасад над компонентом @multiagents/plan-manager.
 *
 * WP-10/C4: PlanManager НЕ имеет методов savePlan/setStepStatus/addStep/... —
 * операции над шагами живут на самих объектах Plan/PlanStep. Раньше сервис
 * делегировал их в PlanManager (несуществующие методы → TypeError при вызове).
 * Теперь step-level делегаты работают напрямую через реальный API Plan/PlanStep,
 * а manager-level операции (createPlan/loadPlan/listPlans/...) — через PlanManager.
 */

import { join } from "path";
import { unlink } from "fs/promises";
import { PlanManager } from "@multiagents/plan-manager";
import { createLogger } from "./logger.js";

const logger = createLogger("plan-service");

export class PlanService {
  /** @type {PlanManager|null} */
  #manager = null;
  /** @type {string|null} */
  #contextsRoot;

  /**
   * @param {object} [options]
   * @param {string} [options.contextsRoot] - Корневая директория contexts.
   *   Если задан — создаётся выделенный PlanManager (для тестов/изолированных
   *   инстансов); по умолчанию используется singleton PlanManager.getInstance().
   */
  constructor(options = {}) {
    this.#contextsRoot = options.contextsRoot || null;
  }

  /**
   * Получить экземпляр PlanManager.
   * По умолчанию — singleton компонента (один на все контексты).
   * @returns {PlanManager}
   */
  getManager() {
    if (!this.#manager) {
      this.#manager = this.#contextsRoot
        ? new PlanManager({ contextsRoot: this.#contextsRoot })
        : PlanManager.getInstance();
    }
    return this.#manager;
  }

  // --- Manager-level операции ---

  /**
   * Создать новый план.
   * @param {string} ctxId - ID контекста
   * @param {{title: string, description?: string, createdBy: string}} params
   * @returns {Promise<import("@multiagents/plan-manager").Plan>}
   */
  async createPlan(ctxId, params) {
    return this.getManager().createPlan(ctxId, params);
  }

  /**
   * Загрузить план по ID.
   * @param {string} ctxId
   * @param {string} planId
   * @returns {Promise<import("@multiagents/plan-manager").Plan|null>}
   */
  async loadPlan(ctxId, planId) {
    return this.getManager().loadPlan(ctxId, planId);
  }

  /**
   * Получить план из кэша менеджера без чтения диска.
   * @param {string} planId
   * @returns {import("@multiagents/plan-manager").Plan|null}
   */
  getCachedPlan(planId) {
    return this.getManager().getCachedPlan(planId);
  }

  /**
   * Удалить план из кэша (не с диска).
   * @param {string} planId
   */
  removeCachedPlan(planId) {
    this.getManager().removeCachedPlan(planId);
  }

  /**
   * Загрузить план по прямому пути к файлу.
   * @param {string} filePath
   * @returns {Promise<import("@multiagents/plan-manager").Plan|null>}
   */
  async loadPlanByFile(filePath) {
    return this.getManager().loadPlanByFile(filePath);
  }

  /**
   * Список планов контекста.
   * @param {string} ctxId
   * @returns {Promise<Array<{id: string, title: string, description?: string, createdBy?: string, createdAt?: number, status?: string}>>}
   */
  async listPlans(ctxId) {
    return this.getManager().listPlans(ctxId);
  }

  /**
   * Удалить файл плана с диска и вычистить кэш.
   * @param {string} ctxId
   * @param {string} planId
   * @returns {Promise<boolean>} true если файл удалён, false если уже отсутствовал
   */
  async deletePlan(ctxId, planId) {
    const manager = this.getManager();
    const filePath = join(manager.plansDirFor(ctxId), `${planId}.json`);
    manager.removeCachedPlan(planId);
    try {
      await unlink(filePath);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      return false;
    }
    // Резервную копию (.prev) тоже удаляем, если осталась.
    // #20 (идемпотентность): основной файл УЖЕ удалён и кэш вычищен — план
    // фактически удалён. Любая ошибка unlink .prev здесь (ENOENT или IO-сбой:
    // EPERM/EISDIR/…) — не причина отдавать REST 500: логируем warn и продолжаем
    // (успех). Иначе клиент получал бы 500 на уже применённое удаление.
    try {
      await unlink(`${filePath}.prev`);
    } catch (e) {
      logger.warn(
        `[plan-service] deletePlan: основной файл удалён, но unlink .prev не удался (код: ${e?.code ?? e}): ${filePath}.prev — игнорируем`
      );
    }
    return true;
  }

  // --- Plan-level делегаты (реальный API: операции живут на Plan/PlanStep) ---

  /**
   * Сохранить план на диск.
   * @param {import("@multiagents/plan-manager").Plan} plan
   */
  async savePlan(plan) {
    return plan.save();
  }

  /**
   * Обновить статус шага плана.
   * @param {import("@multiagents/plan-manager").Plan} plan
   * @param {string} stepId
   * @param {'pending'|'in_progress'|'done'|'blocked'} status
   */
  async setStepStatus(plan, stepId, status) {
    return plan.setStepStatus(stepId, status);
  }

  /**
   * Добавить шаг в план.
   * @param {import("@multiagents/plan-manager").Plan} plan
   * @param {string} task
   * @param {number} [index]
   * @returns {Promise<import("@multiagents/plan-manager").PlanStep>}
   */
  async addStep(plan, task, index) {
    return plan.addStep(task, index);
  }

  /**
   * Найти шаг по ID (рекурсивно, включая подпланы).
   * @param {import("@multiagents/plan-manager").Plan} plan
   * @param {string} stepId
   * @returns {Promise<import("@multiagents/plan-manager").PlanStep|null>}
   */
  async findStepById(plan, stepId) {
    return plan.findStepById(stepId);
  }

  /**
   * Добавить подзадачу к шагу плана.
   * @param {import("@multiagents/plan-manager").Plan} plan
   * @param {string} parentStepId
   * @param {string} task
   * @param {number} [index]
   * @returns {Promise<import("@multiagents/plan-manager").PlanStep>}
   */
  async addSubStep(plan, parentStepId, task, index) {
    return plan.addSubStep(parentStepId, task, index);
  }

  /**
   * Удалить шаг из плана.
   * @param {import("@multiagents/plan-manager").Plan} plan
   * @param {string} stepId
   */
  async removeStep(plan, stepId) {
    return plan.removeStep(stepId);
  }

  /**
   * WP-R3c (решение D4): транзакционное применение батча правок — все операции
   * под одним exclusive-локом + один save на затронутый файл; ошибка любой
   * операции → zero-mutation (откат памяти из снапшотов, диск не тронут).
   * Делегат тонкий: логика — в Plan.applyEditBatch (компонент plan-manager).
   * @param {import("@multiagents/plan-manager").Plan} plan
   * @param {import("@multiagents/plan-manager").PlanEditBatchOps} ops
   * @returns {Promise<{addedStepId: string|null}>}
   */
  async applyPlanEdit(plan, ops) {
    return plan.applyEditBatch(ops);
  }

  /**
   * Встроить подплан в шаг (путь к файлу или объект Plan).
   * @param {import("@multiagents/plan-manager").Plan} plan
   * @param {string} stepId
   * @param {string|import("@multiagents/plan-manager").Plan} subplanPathOrObject
   */
  async setPlan(plan, stepId, subplanPathOrObject) {
    return plan.setPlan(stepId, subplanPathOrObject);
  }

  /**
   * Общий прогресс выполнения плана (включая вложенные шаги).
   * @param {import("@multiagents/plan-manager").Plan} plan
   * @returns {Promise<{done: number, total: number, percent: number}>}
   */
  async getOverallProgress(plan) {
    return plan.getOverallProgress();
  }
}

// Реэкспорт классов компонента для удобства использования
export { PlanManager, Plan, PlanStep } from "@multiagents/plan-manager";