/**
 * Типы для plan-service.js — тонкий фасад над @multiagents/plan-manager (WP-10/C4).
 * Step-level делегаты работают через реальный API Plan/PlanStep,
 * manager-level — через PlanManager (singleton или выделенный инстанс с contextsRoot).
 */

import type { DetailedPlan, PlanItem, PlanStatus, StepStatus } from "@multiagents/plan-manager";

export interface PlanServiceOptions {
  /**
   * Корневая директория contexts. Если задан — создаётся выделенный PlanManager
   * (для тестов); по умолчанию используется singleton PlanManager.getInstance().
   */
  contextsRoot?: string;
}

export declare class PlanService {
  constructor(options?: PlanServiceOptions);

  getManager(): import("@multiagents/plan-manager").PlanManager;

  // --- Manager-level операции ---
  createPlan(ctxId: string, params: { title: string; description?: string; createdBy: string }): Promise<import("@multiagents/plan-manager").Plan>;
  loadPlan(ctxId: string, planId: string): Promise<import("@multiagents/plan-manager").Plan | null>;
  getCachedPlan(planId: string): import("@multiagents/plan-manager").Plan | null;
  removeCachedPlan(planId: string): void;
  loadPlanByFile(filePath: string): Promise<import("@multiagents/plan-manager").Plan | null>;
  listPlans(ctxId: string): Promise<PlanItem[]>;
  /** Удалить файл плана с диска и вычистить кэш. true — удалён, false — уже отсутствовал. */
  deletePlan(ctxId: string, planId: string): Promise<boolean>;

  // --- Plan-level делегаты (операции на объектах Plan/PlanStep) ---
  savePlan(plan: import("@multiagents/plan-manager").Plan): Promise<void>;
  setStepStatus(plan: import("@multiagents/plan-manager").Plan, stepId: string, status: StepStatus): Promise<void>;
  addStep(plan: import("@multiagents/plan-manager").Plan, task: string, index?: number): Promise<import("@multiagents/plan-manager").PlanStep>;
  findStepById(plan: import("@multiagents/plan-manager").Plan, stepId: string): Promise<import("@multiagents/plan-manager").PlanStep | null>;
  addSubStep(plan: import("@multiagents/plan-manager").Plan, parentStepId: string, task: string, index?: number): Promise<import("@multiagents/plan-manager").PlanStep>;
  removeStep(plan: import("@multiagents/plan-manager").Plan, stepId: string): Promise<void>;
  /**
   * WP-R3c (D4): транзакционный батч правок (один лок + один save на файл;
   * ошибка любой операции → zero-mutation). Тонкий делегат Plan.applyEditBatch.
   */
  applyPlanEdit(
    plan: import("@multiagents/plan-manager").Plan,
    ops: import("@multiagents/plan-manager").PlanEditBatchOps,
  ): Promise<{ addedStepId: string | null }>;
  setPlan(plan: import("@multiagents/plan-manager").Plan, stepId: string, subplanPathOrObject: string | import("@multiagents/plan-manager").Plan): Promise<void>;
  getOverallProgress(plan: import("@multiagents/plan-manager").Plan): Promise<{ done: number; total: number; percent: number }>;
}

// Реэкспорт классов компонента (plan-service.js реэкспортирует их для удобства)
export { PlanManager, Plan, PlanStep } from "@multiagents/plan-manager";
export type { DetailedPlan, PlanItem, PlanStatus, StepStatus };