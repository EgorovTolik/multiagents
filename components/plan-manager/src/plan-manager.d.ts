/**
 * Типы компонента @multiagents/plan-manager.
 * Синхронизированы с фактическим API src/{index,planmanager,plan,planstep}.js (WP-10/M2).
 */

export type StepStatus = 'pending' | 'in_progress' | 'done' | 'blocked';
export type PlanStatus = 'planning' | 'approved' | 'executing' | 'completed' | 'archived';

export interface StepFileRef {
  file: string;
  timestamp: number;
}

/** Форма detailed() шага (вложенные шаги включены рекурсивно). */
export interface DetailedStep {
  id: string;
  task: string;
  file?: string;
  taskFiles: StepFileRef[];
  resultsFiles: StepFileRef[];
  status: StepStatus;
  steps: DetailedStep[];
}

/** Форма detailed() плана. */
export interface DetailedPlan {
  id: string;
  title: string;
  description?: string;
  createdBy: string;
  createdAt: number;
  status: PlanStatus;
  steps: DetailedStep[];
}

/** Элемент списка планов (listPlans читает только заголовки с диска). */
export interface PlanItem {
  id: string;
  title: string;
  description: string;
  createdBy: string;
  createdAt: number;
  status: PlanStatus | string;
}

declare class PlanStep {
  id: string;
  task: string;
  file?: string;
  taskFiles: StepFileRef[];
  resultsFiles: StepFileRef[];
  planFile?: string;
  status: StepStatus;
  /** Родительский объект: Plan для шагов верхнего уровня, PlanStep для вложенных. */
  parentPlan: Plan | PlanStep | null;

  constructor(data: {
    id: string;
    task: string;
    file?: string;
    taskFiles?: StepFileRef[];
    resultsFiles?: StepFileRef[];
    planFile?: string;
    status: StepStatus;
    steps?: PlanStep[];
  });

  /** Все подшаги: inline (_steps) или из встроенного подплана. */
  steps(): Promise<PlanStep[]>;
  findStepById(stepId: string): Promise<PlanStep | null>;
  addStep(task?: string, index?: number): Promise<PlanStep>;
  removeStep(stepId: string): Promise<boolean>;
  setPlanFile(path: string): Promise<void>;
  setPlan(plan: Plan): Promise<void>;
  resetCache(): void;
  /** Встроенный подплан (ленивая загрузка по planFile) или null. */
  plan(): Promise<Plan | null>;
  attachTaskFile(filePath: string): void;
  attachResultFile(filePath: string): void;
  isValid(): boolean;
  getValidationErrors(): Array<{ stepId: string; error: string }>;
  toJSON(): object;
  detailed(): Promise<DetailedStep>;
  save(): Promise<void>;
  hasPlan(): boolean;
  countSteps(status?: StepStatus): Promise<number>;
}

declare class Plan {
  id: string;
  title: string;
  description?: string;
  createdBy: string;
  createdAt: number;
  status: PlanStatus;
  /** Шаги верхнего уровня (вложенные — у PlanStep._steps). */
  steps: PlanStep[];
  filePath: string | null;

  constructor(data: {
    id: string;
    title: string;
    description?: string;
    createdBy: string;
    createdAt?: number;
    status?: PlanStatus;
    steps?: PlanStep[];
    filePath?: string;
  });

  static fromJSON(data: object, filePath: string): Plan;

  isValid(): boolean;
  getValidationErrors(): Array<{ stepId?: string; error: string }>;
  toJSON(): object;
  detailed(): Promise<DetailedPlan>;
  save(): Promise<void>;
  addStep(task: string, index?: number): Promise<PlanStep>;
  addSubStep(stepId: string, task: string, index?: number): Promise<PlanStep>;
  addPlan(plan: Plan, index?: number): Promise<PlanStep>;
  setStepStatus(stepId: string, status: StepStatus): Promise<void>;
  setStepTask(stepId: string, task: string): Promise<void>;
  findStepById(stepId: string): Promise<PlanStep | null>;
  removeStep(stepId: string): Promise<void>;
  attachTaskFile(stepId: string, filePath: string): Promise<void>;
  attachResultFile(stepId: string, filePath: string): Promise<void>;
  setPlan(stepId: string, subplanPathOrObject: string | Plan): Promise<void>;
  /** Общий прогресс с учётом вложенных шагов. */
  getOverallProgress(): Promise<{ done: number; total: number; percent: number }>;
  resetCache(): void;
  countSteps(status?: StepStatus): Promise<number>;
  /** Директория планов (из filePath). Getter бросает, если filePath не задан. */
  readonly plansDir: string;
}

declare class PlanManager {
  constructor(options?: { contextsRoot?: string });
  /** Корневая директория contexts (default — эвристика от cwd, см. WP-9). */
  readonly contextsRoot: string;

  static getInstance(): PlanManager;

  plansDirFor(ctxId: string): string;
  createPlan(ctxId: string, params: { title: string; description?: string; createdBy: string }): Promise<Plan>;
  listPlans(ctxId: string): Promise<PlanItem[]>;
  loadPlan(ctxId: string, planId: string): Promise<Plan | null>;
  getCachedPlan(planId: string): Plan | null;
  removeCachedPlan(planId: string): void;
  loadPlanByFile(filePath: string): Promise<Plan | null>;
}

export { PlanManager, Plan, PlanStep };