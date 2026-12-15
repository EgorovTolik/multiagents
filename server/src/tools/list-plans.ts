import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PlanManager } from "@multiagents/plan-manager";
import type { ContextStore } from "../context-store";

function okText(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

/**
 * Инструмент list_plans — получить список всех планов для текущего контекста.
 * WP-15: типизация planService → публичный метод listPlans из @multiagents/plan-manager
 * (в buildAgentTools передаётся PlanManager.getInstance()).
 */
export function makeListPlansTool(ctxId: string, store: ContextStore, planService: Pick<PlanManager, "listPlans">) {
  return defineTool({
    name: "list_plans",
    label: "Список планов",
    description:
      "Получить список всех планов для текущего контекста (название, статус, создатель).",
    parameters: Type.Object({}),
    execute: async (_id, _params) => {
      try {
        const plans = await planService.listPlans(ctxId);

        if (plans.length === 0) {
          return okText("Для этого контекста нет планов. Создайте план через create_plan.");
        }

        let output = "Планы для этого контекста:\n\n";
        for (const plan of plans) {
          const statusMap: Record<string, string> = {
            planning: "планирование",
            approved: "утверждён",
            executing: "выполняется",
            completed: "завершён",
            archived: "архивирован"
          };
          const statusLabel = statusMap[plan.status] || plan.status;

          output += `- "${plan.title}" (ID: ${plan.id})\n`;
          output += `  Статус: ${statusLabel}\n`;
          if (plan.createdBy) {
            output += `  Создатель: ${plan.createdBy}\n`;
          }
        }

        return okText(output);
      } catch (err) {
        return okText(`Ошибка получения списка планов: ${String(err)}`);
      }
    },
  });
}