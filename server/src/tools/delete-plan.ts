import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ContextStore } from "../context-store";
import { PlanManager } from "@multiagents/plan-manager";
import { PlanService } from "../plan-service.js";
import type { Emit } from "../runner.ts";
import { isValidPlanId, toolError, toolOk } from "./plan-utils";

/**
 * Инструмент delete_plan — удалить план.
 *
 * WP-F/M7 + решение WP-D (унификация delete-семантики):
 * - Ошибки возвращаются через toolError (isError: true), а не «успешным» текстом —
 *   LLM больше не может трактовать «Ошибка: …» как успех.
 * - Семантика СИНХРОНИЗИРОВАНА с PlanService.deletePlan и REST-слоем: тул
 *   удаляет файл плана с диска (+ .prev) и чистит кэш менеджера; если удалённый
 *   план был активным — дополнительно снимается активная ссылка контекста.
 * - planId валидируется по UUID-формату до обращения к диску (WP-A/WP-F:
 *   защита от path traversal через тул).
 *
 * WP-R3b (#28): broadcast `plan_deleted` эмитится ВСЕГДА при успешном удалении
 * (раньше — только когда удалённый план был активным). REST- и WS-клиенты ждут
 * событие синхронизации одинаково вне зависимости от пути удаления; событие
 * additive, клиентские обработчики не тронуты. Консистентно с DELETE /api/plans/:planId.
 *
 * WP-R3b (N15): единый PlanService на процесс вместо `new PlanService()` на каждую
 * pi-сессию. buildAgentTools вызывается на сессию и не получает готовый экземпляр
 * раннера (его сигнатура не менялась — минимальный дифф), поэтому — lazy-singleton
 * модуля: PlanService() без options использует тот же singleton PlanManager
 * (общий contextsRoot), что и рантайм-тулы с API — инстансы эквивалентны.
 */
let sharedPlanService: PlanService | null = null;
function getSharedPlanService(): PlanService {
  if (!sharedPlanService) sharedPlanService = new PlanService();
  return sharedPlanService;
}

export function makeDeletePlanTool(ctxId: string, store: ContextStore, emit: Emit) {

  return defineTool({
    name: "delete_plan",
    label: "Удалить план",
    description:
      "Удалить указанный план (файл плана с диска). Если это был активный план контекста — активный план станет не установленным.",
    parameters: Type.Object({
      planId: Type.String({ description: "ID плана для удаления (UUID из list_plans)" }),
    }),
    execute: async (_id, params) => {
      if (!isValidPlanId(params.planId)) {
        return toolError(`Некорректный ID плана «${String(params.planId).slice(0, 64)}» — ожидается UUID (см. list_plans).`);
      }
      const planId = params.planId;

      const ctx = store.get(ctxId);
      if (!ctx) {
        return toolError(`Контекст ${ctxId} не найден`);
      }

      // Название плана — для сообщения пользователю (best-effort, без isError-шума).
      let planTitle = "(неизвестный)";
      try {
        const manager = PlanManager.getInstance();
        const plan = await manager.loadPlan(ctxId, planId);
        if (plan) planTitle = plan.title;
      } catch {
        // Если план не загрузился — продолжаем, просто не выводим название
      }

      try {
        // ЕДИНАЯ реализация удаления: файл <plans>/<id>.json + .prev с диска, кэш менеджера.
        const removed = await getSharedPlanService().deletePlan(ctxId, planId);

        if (!removed) {
          // Файла нет и выше план не загрузился — удалять нечего.
          return toolError(`План ${planId} не найден — удалять нечего.`);
        }

        // Активная ссылка контекста: если указывала на удалённый план — снимаем.
        const activePlanId = store.getActivePlanId(ctx);
        if (activePlanId === planId) {
          ctx.activePlanId = undefined;
          store.save(ctx);
        }
        // WP-R3b (#28): событие ВСЕГДА при успешном удалении — клиентская
        // синхронизация не зависит от того, был ли план активным.
        emit({ type: "plan_deleted", ctxId, planId });

        return toolOk(
          `План ${planId} («${planTitle}») удалён с диска.` +
            (activePlanId === planId ? " Активный план контекста сброшен." : ""),
        );
      } catch (err) {
        return toolError(`Не удалось удалить план: ${String(err)}`);
      }
    },
  });
}