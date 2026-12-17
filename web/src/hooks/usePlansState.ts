import { useCallback, useState } from "react";
import { getJSON } from "../api";
import type { ContextMeta, Plan, PlanStep } from "../api";

export interface PlansStateApi {
  /** ctxId → активный план (null — «загружается/нет данных», ключ отсутствует — плана нет). */
  plans: Record<string, Plan | null>;
  /** Инициализация заглушек из context.json (событие `contexts`). */
  initFromContexts: (contexts: ContextMeta[]) => void;
  /** Заглушка + асинхронная загрузка активного плана контекста (context_loaded). */
  loadForContext: (ctxId: string, planId: string) => void;
  /** Перезагрузка активного плана (plan_created/plan_updated). */
  reload: (ctxId: string, opts?: { resetFirst?: boolean }) => void;
  /** Убрать план (plan_deleted). */
  clear: (ctxId: string) => void;
  /**
   * WP-G/M3: optimistic-патч дерева шагов плана (результат setStepStatusInTree).
   * Используется для мгновенного отклика чекбоксов PlanEditorModal до ответа сервера.
   */
  patchSteps: (ctxId: string, steps: PlanStep[]) => void;
}

function stubPlan(planId: string): Plan {
  return {
    id: planId,
    title: "Загрузка...",
    status: "planning",
    steps: [],
    createdBy: "",
    createdAt: 0,
  };
}

/** WP-13: состояние активных планов вынесено из App. */
export function usePlansState(): PlansStateApi {
  const [plans, setPlans] = useState<Record<string, Plan | null>>({});

  const initFromContexts = useCallback((contexts: ContextMeta[]) => {
    const next: Record<string, Plan | null> = {};
    for (const ctx of contexts) {
      if (ctx.activePlanId) next[ctx.id] = stubPlan(ctx.activePlanId);
    }
    setPlans(next);
  }, []);

  const loadForContext = useCallback((ctxId: string, planId: string) => {
    setPlans((ap) => ({ ...ap, [ctxId]: stubPlan(planId) }));
    getJSON<{ plan?: Plan }>(`/api/contexts/${encodeURIComponent(ctxId)}/active-plan`)
      .then((data) => {
        if (data.plan) {
          setPlans((ap) => ({ ...ap, [ctxId]: data.plan as Plan }));
        }
      })
      .catch((e) => console.warn(`Failed to load active plan for ${ctxId}:`, e));
  }, []);

  const reload = useCallback((ctxId: string, opts?: { resetFirst?: boolean }) => {
    if (opts?.resetFirst) {
      setPlans((ap) => ({ ...ap, [ctxId]: null }));
    }
    getJSON<{ plan?: Plan }>(`/api/contexts/${encodeURIComponent(ctxId)}/active-plan`)
      .then((data) => {
        if (data.plan) {
          setPlans((ap) => ({ ...ap, [ctxId]: data.plan as Plan }));
        }
      })
      .catch((e) => console.warn(`Failed to reload active plan for ${ctxId}:`, e));
  }, []);

  const clear = useCallback((ctxId: string) => {
    setPlans((ap) => {
      const updated = { ...ap };
      delete updated[ctxId];
      return updated;
    });
  }, []);

  const patchSteps = useCallback((ctxId: string, steps: PlanStep[]) => {
    setPlans((ap) => {
      const plan = ap[ctxId];
      if (!plan) return ap;
      return { ...ap, [ctxId]: { ...plan, steps } };
    });
  }, []);

  return { plans, initFromContexts, loadForContext, reload, clear, patchSteps };
}