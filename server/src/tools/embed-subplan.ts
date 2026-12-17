import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import fsPromises from "node:fs/promises";
import path from "node:path";
import type { ContextStore } from "../context-store";
import { PlanManager } from "@multiagents/plan-manager";
import type { Emit } from "../runner.ts";
import { getTargetPlan, toolError, toolOk } from "./plan-utils";

/**
 * Инструмент embed_subplan — создать и встроить детальный подплан в шаг.
 *
 * WP-F (#10/#11 kling, L3):
 * - Изоляция от списка планов: подплан сохраняется в <ctx>/plans/subplans/<id>.json,
 *   а НЕ в корень <ctx>/plans/ — listPlans (и UI «список планов») перечисляет только
 *   *.json непосредственно в <ctx>/plans/, поэтому встраиваемый подплан больше не
 *   засоряет список контекста (раскладка согласована с Plan.addPlan — образцом WP-E).
 * - Откат сироты (L3): если setPlan упал после создания файла — файл подплана и
 *   кэш удаляются, чтобы не оставался невидимый осиротевший план.
 */
export function makeEmbedSubplanTool(ctxId: string, store: ContextStore, emit: Emit) {
  return defineTool({
    name: "embed_subplan",
    label: "Встроить подплан",
    description:
      "Создать детальный подплан и встроить его в указанный шаг текущего плана. ПРИМЕЧАНИЕ: при встраивании существующие inline подзадачи шага (если были) будут очищены — встроенный подплан заменяет их структуру.",
    parameters: Type.Object({
      stepId: Type.String({ description: "ID шага, в который встраивается подплан (см. get_plan_status)" }),
      subplanTitle: Type.String({ description: "Название подплана" }),
      subplanDescription: Type.Optional(
        Type.String({ description: "Описание подплана (опционально)" })
      ),
    }),
    execute: async (_id, params) => {
      // Получение целевого плана через утилиту (проверяет контекст и активный план)
      const target = await getTargetPlan(ctxId, store);
      if ('error' in target) {
        return toolError(target.error);
      }

      const ctx = store.get(ctxId);
      if (!ctx) {
        return toolError(`Контекст ${ctxId} не найден`);
      }

      const { stepId, subplanTitle, subplanDescription } = params;

      try {
        // Проверить, существует ли шаг
        const step = await target.plan.findStepById(stepId);
        if (!step) {
          return toolError(`Шага с ID ${stepId} не найден в плане`);
        }

        // Создать детальный подплан. createPlan кладёт файл в корень <ctx>/plans/ —
        // сразу переносим его в поддиректорию subplans/, чтобы подплан НЕ попал
        // в listPlans/UI-список планов контекста (WP-F/#10).
        const manager = PlanManager.getInstance();
        const subplan = await manager.createPlan(ctxId, {
          title: subplanTitle,
          description: subplanDescription || undefined,
          createdBy: ctx.activeAgentId,
        });

        const plansDir = manager.plansDirFor(ctxId);
        const srcPath = path.join(plansDir, `${subplan.id}.json`);
        const subplansDir = path.join(plansDir, "subplans");
        const destPath = path.join(subplansDir, `${subplan.id}.json`);
        await fsPromises.mkdir(subplansDir, { recursive: true });
        await fsPromises.rename(srcPath, destPath);
        subplan.filePath = destPath;

        // Встроить подплан в шаг через setPlan. При падении — откат сироты (L3):
        // удаляем перенесённый файл и запись кэша, иначе останется план-сирота.
        try {
          await target.plan.setPlan(stepId, subplan);
        } catch (setErr) {
          await fsPromises.unlink(destPath).catch(() => {});
          await fsPromises.unlink(`${destPath}.prev`).catch(() => {});
          manager.removeCachedPlan(subplan.id, ctxId);
          throw setErr;
        }
        emit({ type: "plan_updated", ctxId, planId: target.planId });

        return toolOk(`Подплан «${subplanTitle}» (ID: ${subplan.id}) создан и встроен в шаг ${stepId}`);
      } catch (err) {
        return toolError(`Не удалось создать подплан: ${String(err)}`);
      }
    },
  });
}