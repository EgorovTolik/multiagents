/** Общие утилиты для инструментов планирования. */

import { PlanManager, type Plan } from "@multiagents/plan-manager";
import type { ContextStore } from "../context-store";

/**
 * Формат ID плана: UUID (randomUUID() в planmanager.createPlan).
 * WP-A/WP-F: planId может приходить от LLM-тула и интерполироваться в путь
 * (<plans>/<planId>.json) — без format-чека `..%2f`-подобные значения читали
 * бы файлы за пределами каталога планов. Тот же паттерн используется в
 * api/plans.ts (IMPORТ из этого модуля — единый источник истины).
 */
export const PLAN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Проверка planId по формату: только UUID v4-hex (см. PLAN_ID_PATTERN). */
export function isValidPlanId(value: unknown): value is string {
  return typeof value === "string" && PLAN_ID_PATTERN.test(value);
}

export interface GetTargetPlanResult {
  plan: Plan;
  planId: string;
}

export interface GetTargetPlanError {
  error: string;
}

/**
 * Получить целевой план для операции. Если указан planId — использовать его,
 * иначе активный план контекста. Проверяет существование контекста и плана.
 * WP-F: planId (явный или активный) валидируется по UUID-формату ДО подстановки
 * в путь — защита от чтения чужих контекстов через тулы.
 * @returns объект с plan и planId, или объект с error
 */
export async function getTargetPlan(
  ctxId: string,
  store: ContextStore,
  params?: { planId?: string }
): Promise<GetTargetPlanResult | GetTargetPlanError> {
  const ctx = store.get(ctxId);
  if (!ctx) {
    return { error: `Контекст ${ctxId} не найден` };
  }

  const targetPlanId = params?.planId || store.getActivePlanId(ctx);
  if (!targetPlanId) {
    return { error: "Нет активного плана и не указан planId" };
  }
  if (!isValidPlanId(targetPlanId)) {
    return { error: `Некорректный ID плана: ${String(targetPlanId).slice(0, 64)}` };
  }

  try {
    const manager = PlanManager.getInstance();
    const plan = await manager.loadPlan(ctxId, targetPlanId);
    if (!plan) {
      return { error: `План ${targetPlanId} не найден` };
    }
    return { plan, planId: targetPlanId };
  } catch (err) {
    return { error: `Ошибка загрузки плана ${targetPlanId}: ${String(err)}` };
  }
}

/**
 * WP-F/M6: ЕДИНЫЙ хелпер успешного ответа инструмента.
 * (Раньше было 4 реализации: toolOk/toolError в plan-utils + локальные
 * okText/errText в delete-plan.ts, list-plans.ts, skills-injector.ts,
 * agent-tools.ts.)
 */
export function toolOk(text: string): { content: [{ type: "text"; text: string }]; details: object } {
  return { content: [{ type: "text" as const, text }], details: {} };
}

/**
 * WP-F/M7: ЕДИНЫЙ хелпер ошибки инструмента — ВСЕГДА с `isError: true`
 * (раньше toolError ставил пустой details, и LLM видела «Ошибка:…» как успех).
 * Префикс «Ошибка:» добавляется автоматически, если ещё отсутствует.
 */
export function toolError(text: string): { content: [{ type: "text"; text: string }]; details: { isError: true } } {
  const prefixed = text.trim().toLowerCase().startsWith("ошибк") ? text : `Ошибка: ${text}`;
  return { content: [{ type: "text" as const, text: prefixed }], details: { isError: true } };
}