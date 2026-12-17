import type { Plan, PlanProgress, PlanStep } from "../api";

/**
 * Рекурсивный поиск шага по id (inline-шаги + встроенные подпланы через step.steps).
 * Общая реализация для «дедупа рекурсии» WP-G: App.planProgress и PlanEditorModal
 * имели по своей копии countSteps/findStep.
 */
export function findStep(steps: PlanStep[] | undefined, stepId: string): PlanStep | undefined {
  if (!steps) return undefined;
  for (const s of steps) {
    if (s.id === stepId) return s;
    const found = findStep(s.steps, stepId);
    if (found) return found;
  }
  return undefined;
}

/** Прогресс плана (done/total по всем уровням вложенности). null — плана/шагов нет. */
export function planProgressOf(plan: Plan | null): PlanProgress | null {
  if (!plan || !plan.steps) return null;
  let done = 0;
  let total = 0;
  const countSteps = (steps: PlanStep[]) => {
    for (const step of steps) {
      total++;
      if (step.status === "done") done++;
      if (step.steps && step.steps.length > 0) countSteps(step.steps);
    }
  };
  countSteps(plan.steps);
  // QA-fixes#4: статус берём из того же источника, что и PlanEditorModal (plan.status)
  return { done, total, percent: total > 0 ? Math.round((done / total) * 100) : 0, status: plan.status };
}

/** Статус шага по id (для снапшота «до» при optimistic update). undefined — не найден. */
export function stepStatusAt(steps: PlanStep[] | undefined, stepId: string): PlanStep["status"] | undefined {
  return findStep(steps, stepId)?.status;
}

/**
 * Immutable-обновление статуса шага в дереве: возвращает НОВЫЙ массив, если что-то
 * изменилось, и ТОТ ЖЕ массив, если статус уже совпадал (без лишних ререндеров).
 */
export function setStepStatusInTree(
  steps: PlanStep[],
  stepId: string,
  status: PlanStep["status"]
): PlanStep[] {
  let changed = false;
  const next = steps.map((s) => {
    if (s.id === stepId) {
      if (s.status === status) return s;
      changed = true;
      return { ...s, status };
    }
    if (s.steps && s.steps.length > 0) {
      const sub = setStepStatusInTree(s.steps, stepId, status);
      if (sub !== s.steps) {
        changed = true;
        return { ...s, steps: sub };
      }
    }
    return s;
  });
  return changed ? next : steps;
}