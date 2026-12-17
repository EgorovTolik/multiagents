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
  /** Версия схемы JSON-плана (WP-E/M6; текущая — 1). */
  version?: number;
  id: string;
  title: string;
  description?: string;
  createdBy: string;
  createdAt: number;
  status: PlanStatus;
  steps: DetailedStep[];
}

/** Логгер-обработчики компонента (setLogger/getLogger, WP-E/M6). */
export interface LoggerSink {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

/** Текущий логгер компонента (сообщения идут в console по умолчанию). */
export declare function getLogger(): LoggerSink;

/** Подменить обработчики логгера (частично или полностью). Возвращает итоговый логгер. */
export declare function setLogger(overrides?: Partial<LoggerSink>): LoggerSink;

/**
 * Операции транзакционного батча правок (Plan.applyEditBatch, WP-R3c / D4).
 * Валидация значений — на стороне вызывающего (REST-роутер).
 */
export interface PlanEditBatchOps {
  title?: string;
  description?: string;
  status?: PlanStatus;
  statusUpdates?: Array<{ stepId: string; status: StepStatus }>;
  addStep?: { task: string; index?: number };
  removeStep?: string | string[];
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
  /**
   * _depth — внутренний счётчик глубины (guard циклов planFile, WP-E/M2).
   * WP-R3a (#12): при цикле planFile (A→B→A) бросает nestingDepthError
   * (err.isNestingDepthError === true), а не возвращает null — консистентно
   * с countSteps/detailed; null только когда шага действительно нет.
   */
  findStepById(stepId: string, _depth?: number): Promise<PlanStep | null>;
  addStep(task?: string, index?: number): Promise<PlanStep>;
  removeStep(stepId: string, _depth?: number, _outerScans?: PlanStep[][]): Promise<boolean>;
  setPlanFile(path: string): Promise<void>;
  setPlan(plan: Plan): Promise<void>;
  resetCache(_depth?: number): void;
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
  countSteps(status?: StepStatus, _depth?: number): Promise<number>;
}

declare class Plan {
  /** Версия схемы JSON-плана (WP-E/M6; текущая — 1, проставляется при загрузке/создании). */
  version: number;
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
    version?: number;
  });

  static fromJSON(data: object, filePath: string, ownerManager?: PlanManager): Plan;

  isValid(): boolean;
  getValidationErrors(): Array<{ stepId?: string; error: string }>;
  toJSON(): object;
  /** _depth — внутренний счётчик глубины (guard циклов planFile, WP-E/M2). */
  detailed(_depth?: number): Promise<DetailedPlan>;
  save(): Promise<void>;
  addStep(task: string, index?: number): Promise<PlanStep>;
  addSubStep(stepId: string, task: string, index?: number): Promise<PlanStep>;
  /**
   * Встроить подплан. WP-E/M1: если у плана нет filePath — подплан сохраняется
   * в <dir родителя>/subplans/<id>.json (не коллидирует с корневыми планами
   * контекста); иначе используется существующий filePath.
   */
  addPlan(plan: Plan, index?: number): Promise<PlanStep>;
  setStepStatus(stepId: string, status: StepStatus): Promise<void>;
  setStepTask(stepId: string, task: string): Promise<void>;
  /**
   * _depth — внутренний счётчик глубины (guard циклов planFile, WP-E/M2).
   * WP-R3a (#12): при цикле planFile бросает nestingDepthError
   * (err.isNestingDepthError === true), а не возвращает null.
   */
  findStepById(stepId: string, _depth?: number): Promise<PlanStep | null>;
  /**
   * Удалить шаг (включая поиск во встроенных подпланах). WP-R1c: true при
   * успехе на любом уровне рекурсии (раньше — undefined, что ломало цикл
   * поиска и приводило к ложному STEP_NOT_FOUND у корня).
   * WP-R3a (#11/D5): файл подплана удалённого шага стирается только если на
   * него нет других ссылок в дереве (shared subplan сохраняется).
   */
  removeStep(stepId: string, _depth?: number, _outerScans?: PlanStep[][]): Promise<boolean>;
  /**
   * WP-R3c (D4): транзакционное применение батча правок под одним exclusive-локом
   * + один save на каждый затронутый файл. Ошибка любой операции → zero-mutation
   * (память откатывается из снапшотов, диск не тронут). Семантика removeStep
   * (refscan shared-subplan'ов) сохранена. Multi-file атомарность через
   * embedded-подпланы — принятый долг (см. doc в plan.js).
   */
  applyEditBatch(ops: PlanEditBatchOps): Promise<{ addedStepId: string | null }>;
  attachTaskFile(stepId: string, filePath: string): Promise<void>;
  attachResultFile(stepId: string, filePath: string): Promise<void>;
  setPlan(stepId: string, subplanPathOrObject: string | Plan): Promise<void>;
  /** Общий прогресс с учётом вложенных шагов. */
  getOverallProgress(): Promise<{ done: number; total: number; percent: number }>;
  resetCache(_depth?: number): void;
  countSteps(status?: StepStatus, _depth?: number): Promise<number>;
  /** Директория планов (из filePath). Getter бросает, если filePath не задан. */
  readonly plansDir: string;
}

declare class PlanManager {
  constructor(options?: { contextsRoot?: string });
  /** Корневая директория contexts (default — эвристика от cwd, см. WP-9). */
  readonly contextsRoot: string;

  /**
   * Singleton. Опции учитываются только при ПЕРВОМ создании; повторный вызов
   * с другим contextsRoot игнорируется с предупреждением (WP-E/M7).
   */
  static getInstance(options?: { contextsRoot?: string }): PlanManager;

  plansDirFor(ctxId: string): string;
  createPlan(ctxId: string, params: { title: string; description?: string; createdBy: string }): Promise<Plan>;
  listPlans(ctxId: string): Promise<PlanItem[]>;
  /** WP-E/M4: ключ кэша ctxId+planId; устаревший кэш (файл изменён externally) перечитывается с диска. */
  loadPlan(ctxId: string, planId: string): Promise<Plan | null>;
  /** Без ctxId — legacy-поиск по planId во всех контекстах (первый найденный). */
  /** WP-R3a (#31): staleness-check — устаревшая запись выбрасывается, null.
   * Re-read выполняет вызывающий через loadPlan/loadPlanByFile. */
  getCachedPlan(planId: string, ctxId?: string): Plan | null;
  /** Без ctxId удаляются все записи кэша с этим planId (legacy-поведение). */
  removeCachedPlan(planId: string, ctxId?: string): void;
  loadPlanByFile(filePath: string): Promise<Plan | null>;
}

/**
 * Default-экспорт: singleton PlanManager, создаваемый при импорте пакета
 * (contextsRoot от cwd/env — см. WP-E/M7). Для изолированных экземпляров —
 * new PlanManager({ contextsRoot }).
 */
declare const defaultPlanManager: PlanManager;

export { PlanManager, Plan, PlanStep };
export default defaultPlanManager;