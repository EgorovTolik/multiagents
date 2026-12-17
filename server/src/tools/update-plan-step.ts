import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { ContextStore } from "../context-store";
import type { Emit } from "../runner.ts";
import { getTargetPlan, toolError, toolOk } from "./plan-utils";

/**
 * Инструмент update_plan_step — обновить статус шага плана.
 */
export function makeUpdatePlanStepTool(ctxId: string, store: ContextStore, emit: Emit) {
  return defineTool({
    name: "update_plan_step",
    label: "Обновить шаг плана",
    description:
      "Обновить статус шага текущего активного плана.",
    parameters: Type.Object({
      stepId: Type.String({ description: "ID шага плана" }),
      status: Type.Enum({ pending: "pending", in_progress: "in_progress", done: "done", blocked: "blocked" }, {
        description: "Новый статус шага (обязателен)"
      }),
    }),
    execute: async (_id, params) => {
      // WP-F/M6: ручная typeof/trim-валидация убрана — TypeBox гарантирует
      // presence/тип; неизвестный stepId упрётся в setStepStatus с той же ошибкой.
      // Получение целевого плана через утилиту
      const target = await getTargetPlan(ctxId, store);
      if ('error' in target) {
        return toolError(`Ошибка: ${target.error}`);
      }

      try {
        const stepId = params.stepId as string;
        const status = params.status as 'pending' | 'in_progress' | 'done' | 'blocked' | undefined;

        if (status) {
          await target.plan.setStepStatus(stepId, status);
          emit({ type: "plan_updated", ctxId, planId: target.planId });
          return toolOk(`Статус шага ${stepId} обновлен на "${status}".`);
        } else {
          // L1: описание тула раньше обещало «статус по умолчанию не меняется», а
          // код требовал status — описание приведено к поведению (status обязателен).
          return toolError("Параметр status обязателен — укажите новый статус шага.");
        }
      } catch (err) {
        return toolError(`Ошибка обновления шага плана: ${String(err)}`);
      }
    },
  });
}
