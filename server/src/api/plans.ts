import { Router } from "express";
import path from "node:path";
import type { Plan } from "@multiagents/plan-manager";
import type { AgentRunner } from "../runner";
import { isValidCtxId } from "../context-store";
import { notFoundError, validationError } from "../error-types";
import { apiErrorMiddleware, sendError } from "../api-error";
import type { StepStatus, PlanStatus } from "../plan-service";
import type { ServerToClientMessage } from "../ws-types";
// WP-F: единый источник истины по формату planId (UUID) — тот же хелпер
// используют LLM-тулы планирования (server/src/tools/plan-utils.ts).
import { isValidPlanId } from "../tools/plan-utils";

/**
 * Формат ID плана: UUID (randomUUID() в planmanager.createPlan).
 * WP-A: Express декодирует %2F в :planId — без валидации format-чека
 * `..%2f..%2fotherctx%2fplans%2fx` читал план чужого контекста (IDOR).
 */

/** Allowed-статусы шага (совпадают с PlanStep и тулом update_plan_step). */
const STEP_STATUSES: readonly string[] = ["pending", "in_progress", "done", "blocked"];

/** Allowed-статусы самого плана (валидация в Plan.getValidationErrors). */
const PLAN_STATUSES: readonly string[] = ["planning", "approved", "executing", "completed", "archived"];

type BroadcastFn = (msg: ServerToClientMessage) => void;

interface StatusUpdateItem {
  stepId?: unknown;
  status?: unknown;
}

interface PutPlanBody {
  title?: unknown;
  description?: unknown;
  status?: unknown;
  statusUpdates?: unknown;
  addStep?: unknown;
  removeStep?: unknown;
}

/** Валидация stepId: непустая строка без separator'ов (findStepById — сравнение по id). */
function isValidStepId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= 128 &&
    !value.includes("/") &&
    !value.includes("\\") &&
    !value.includes("..")
  );
}

export function createPlansRouter(runner: AgentRunner, broadcast: BroadcastFn = () => {}) {
  const router = Router();
  const store = runner.getContextStore();
  const planService = runner.getPlanService();

  // Загрузить план с полной валидацией (ctxId/planId/containment).
  // null → ответ уже отправлен; err → тоже отправлен. Возврат только при успехе.
  async function loadValidatedPlan(
    req: { params: { planId?: string }; query: Record<string, unknown> },
    res: import("express").Response,
  ): Promise<Plan | null> {
    const targetPlanId = String(req.params.planId ?? "");
    const ctxId = String(req.query.ctxId ?? "");
    if (!ctxId) {
      sendError(res, validationError("ctxId query parameter required"));
      return null;
    }
    if (!isValidCtxId(ctxId)) {
      sendError(res, validationError("Некорректный ID контекста"));
      return null;
    }
    if (!isValidPlanId(targetPlanId)) {
      sendError(res, validationError("Некорректный ID плана"));
      return null;
    }
    // WP-A: containment — файл плана должен лежать строго внутри plansDir
    // контекста (UUID-формат уже исключает /, . и \\; проверка — явный второй рубеж).
    const plansDir = path.resolve(planService.getManager().plansDirFor(ctxId));
    if (!path.resolve(plansDir, `${targetPlanId}.json`).startsWith(plansDir + path.sep)) {
      sendError(res, validationError("Некорректный ID плана"));
      return null;
    }
    const plan = await planService.loadPlan(ctxId, targetPlanId);
    if (!plan) {
      sendError(res, notFoundError("План не найден"));
      return null;
    }
    return plan;
  }

  // Валидация ctxId/planId для путей удаления — те же проверки, что у loadValidatedPlan
  // (формат UUID + containment как второй рубеж). null → ответ уже отправлен.
  function validatePlanTarget(
    req: { params: { planId?: string }; query: Record<string, unknown> },
    res: import("express").Response,
  ): { ctxId: string; planId: string } | null {
    const targetPlanId = String(req.params.planId ?? "");
    const ctxId = String(req.query.ctxId ?? "");
    if (!ctxId) {
      sendError(res, validationError("ctxId query parameter required"));
      return null;
    }
    if (!isValidCtxId(ctxId)) {
      sendError(res, validationError("Некорректный ID контекста"));
      return null;
    }
    if (!isValidPlanId(targetPlanId)) {
      sendError(res, validationError("Некорректный ID плана"));
      return null;
    }
    // WP-A: containment — файл плана должен лежать строго внутри plansDir контекста.
    const plansDir = path.resolve(planService.getManager().plansDirFor(ctxId));
    if (!path.resolve(plansDir, `${targetPlanId}.json`).startsWith(plansDir + path.sep)) {
      sendError(res, validationError("Некорректный ID плана"));
      return null;
    }
    return { ctxId, planId: targetPlanId };
  }

  // Получить план
  router.get("/api/plans/:planId", async (req, res) => {
    try {
      const plan = await loadValidatedPlan(req, res);
      if (!plan) return;
      res.json(await plan.detailed());
    } catch (e) {
      sendError(res, e, req);
    }
  });

  // Создать план
  router.post("/api/plans", async (req, res) => {
    try {
      const { ctxId, title, description, createdBy } = req.body ?? {};
      if (!ctxId || !title) {
        sendError(res, validationError("ctxId and title required"));
        return;
      }
      if (!isValidCtxId(String(ctxId))) {
        sendError(res, validationError("Некорректный ID контекста"));
        return;
      }
      const plan = await planService.createPlan(ctxId, { title, description, createdBy: createdBy || "user" });
      broadcast({ type: "plan_created", ctxId: String(ctxId), planId: plan.id });
      res.status(201).json({ plan });
    } catch (e) {
      sendError(res, e, req);
    }
  });

  /**
   * WP-R3b (#28): удаление плана — REST как явный пользовательский путь удаления
   * (тул delete_plan остаётся для LLM). Семантика единая с тулом:
   * PlanService.deletePlan удаляет файл плана с диска (+ .prev) и чистит кэш
   * менеджера; если активная ссылка контекста указывала на удалённый план —
   * снимается и сохраняется.
   *
   * Broadcast `plan_deleted` эмитится ВСЕГДА при успешном удалении: REST-клиенты
   * ждут событие синхронизации (раньше тул эмита только когда удалённый план был
   * активным; событие additive — клиентские обработчики не трогаются).
   * ctxId — query-параметр (конвенция GET/PUT /api/plans/:planId?ctxId=...).
   */
  router.delete("/api/plans/:planId", async (req, res) => {
    try {
      const target = validatePlanTarget(req, res);
      if (!target) return;
      const { ctxId, planId } = target;

      // ЕДИНАЯ реализация удаления (та же, что у тула delete_plan): файл + .prev + кэш.
      const removed = await planService.deletePlan(ctxId, planId);
      if (!removed) {
        sendError(res, notFoundError("План не найден"));
        return;
      }

      // Активная ссылка контекста: если указывала на удалённый план — снимаем и сохраняем.
      const ctx = store.get(ctxId);
      if (ctx && store.getActivePlanId(ctx) === planId) {
        ctx.activePlanId = undefined;
        store.save(ctx);
      }

      broadcast({ type: "plan_deleted", ctxId, planId });
      res.json({ ok: true, planId });
    } catch (e) {
      sendError(res, e, req);
    }
  });

  /**
   * Обновить план (WP-D — недоделанная фича доведена до endpoint влияния
   * пользователя на состояние плана из UI, поверх делегатов PlanService).
   *
   * Тело: {
   *   title?: string,                    // новое название (непустое)
   *   description?: string,              // описание/«goal» — отдельного поля goal у Plan нет
   *   status?: "planning"|"approved"|"executing"|"completed"|"archived",
   *   statusUpdates?: Array<{ stepId: string; status: StepStatus }>,
   *   addStep?: { task: string; index?: number },
   *   removeStep?: string | string[],    // stepId(ы) шагов
   * }
   * Все проверки валидности выполняются ДО мутаций (частичный апдейт при
   * битом втором элементе списка исключён).
   *
   * WP-R3c (rerun #9 / решение D4): все мутации применяются ТРАНЗАКЦИОННО —
   * PlanService.applyPlanEdit → Plan.applyEditBatch: один exclusive-лок +
   * один save на затронутый файл; ошибка любой операции → zero-mutation
   * (откат памяти из снапшотов, диск не тронут). Раньше делегаты сохраняли
   * каждый op отдельно — mid-sequence failure оставлял план изменённым
   * наполовину при ошибке клиенту. Broadcast plan_updated — ровно один раз
   * после успешного применения.
   */
  router.put("/api/plans/:planId", async (req, res) => {
    try {
      const plan = await loadValidatedPlan(req, res);
      if (!plan) return;

      const body: PutPlanBody = req.body ?? {};
      const { title, description, status, statusUpdates, addStep, removeStep } = body;

      // --- Валидация всего тела до первой мутации ---
      if (title !== undefined && (typeof title !== "string" || !title.trim())) {
        sendError(res, validationError("title должен быть непустой строкой"));
        return;
      }
      if (description !== undefined && typeof description !== "string") {
        sendError(res, validationError("description должен быть строкой"));
        return;
      }
      if (status !== undefined && (typeof status !== "string" || !PLAN_STATUSES.includes(status))) {
        sendError(res, validationError(`status должен быть одним из: ${PLAN_STATUSES.join(", ")}`));
        return;
      }

      const updates: Array<{ stepId: string; status: StepStatus }> = [];
      if (statusUpdates !== undefined) {
        if (!Array.isArray(statusUpdates)) {
          sendError(res, validationError("statusUpdates должен быть массивом"));
          return;
        }
        for (const u of statusUpdates as StatusUpdateItem[]) {
          if (!u || !isValidStepId(u.stepId)) {
            sendError(res, validationError("statusUpdates[].stepId — непустая строка без / и .."));
            return;
          }
          if (typeof u.status !== "string" || !STEP_STATUSES.includes(u.status)) {
            sendError(
              res,
              validationError(`statusUpdates[].status должен быть одним из: ${STEP_STATUSES.join(", ")}`),
            );
            return;
          }
          updates.push({ stepId: u.stepId, status: u.status as StepStatus });
        }
      }

      // Валидация addStep → типизированный результат (narrowing до мутаций)
      let addStepParsed: { task: string; index?: number } | undefined;
      if (addStep !== undefined) {
        const s = addStep as { task?: unknown; index?: unknown };
        if (!s || typeof s.task !== "string" || !s.task.trim()) {
          sendError(res, validationError("addStep.task должен быть непустой строкой"));
          return;
        }
        if (s.index !== undefined && (typeof s.index !== "number" || !Number.isInteger(s.index) || s.index < 0)) {
          sendError(res, validationError("addStep.index должен быть целым >= 0"));
          return;
        }
        addStepParsed = { task: s.task.trim(), index: s.index as number | undefined };
      }

      const removedIds: string[] = [];
      if (removeStep !== undefined) {
        const raw = Array.isArray(removeStep) ? removeStep : [removeStep];
        for (const id of raw as unknown[]) {
          if (!isValidStepId(id)) {
            sendError(res, validationError("removeStep — stepId(ы): непустые строки без / и .."));
            return;
          }
          removedIds.push(id);
        }
      }

      // Превалидация существования шагов (иначе частичная мутация до ошибки)
      for (const u of updates) {
        if (!(await planService.findStepById(plan, u.stepId))) {
          sendError(res, notFoundError(`Шаг «${u.stepId}» не найден в плане`));
          return;
        }
      }
      for (const id of removedIds) {
        if (!(await planService.findStepById(plan, id))) {
          sendError(res, notFoundError(`Шаг «${id}» не найден в плане`));
          return;
        }
      }

      if (!title && description === undefined && status === undefined && !updates.length && !addStepParsed && !removedIds.length) {
        // Пустой апдейт — 400, чтобы клиент не принял no-op за успех
        sendError(res, validationError("Нет полей для обновления (title/description/status/statusUpdates/addStep/removeStep)"));
        return;
      }

      // --- Мутации: весь батч под одним exclusive-локом + один save (WP-R3c/D4) ---
      // Ошибка любой операции внутри applyEditBatch → zero-mutation (откат
      // памяти из снапшотов; диск не тронут) — частичного состояния не остаётся.
      const { addedStepId } = await planService.applyPlanEdit(plan, {
        title: typeof title === "string" ? title.trim() : undefined,
        description,
        status: status as PlanStatus | undefined,
        statusUpdates: updates,
        addStep: addStepParsed,
        removeStep: removedIds,
      });

      broadcast({ type: "plan_updated", ctxId: String(req.query.ctxId ?? ""), planId: plan.id });
      res.json({
        ok: true,
        plan: await plan.detailed(),
        addedStepId,
      });
    } catch (e) {
      sendError(res, e, req);
    }
  });

  /**
   * Клиентский путь обновления статуса шага (чекбоксы PlanEditorModal, WP-G wiring):
   * POST /api/contexts/:ctxId/plans/:planId/steps/:stepId/status {status}
   * → PlanService.setStepStatus (шаг сохраняет себя сам) → broadcast plan_updated.
   */
  router.post("/api/contexts/:ctxId/plans/:planId/steps/:stepId/status", async (req, res) => {
    try {
      const { ctxId, planId, stepId } = req.params;
      if (!isValidCtxId(ctxId)) {
        sendError(res, validationError("Некорректный ID контекста"));
        return;
      }
      if (!isValidPlanId(planId)) {
        sendError(res, validationError("Некорректный ID плана"));
        return;
      }
      if (!isValidStepId(stepId)) {
        sendError(res, validationError("Некорректный ID шага"));
        return;
      }
      const status = (req.body as { status?: unknown } | undefined)?.status;
      if (typeof status !== "string" || !STEP_STATUSES.includes(status)) {
        sendError(
          res,
          validationError(`status должен быть одним из: ${STEP_STATUSES.join(", ")}`),
        );
        return;
      }

      const plan = await planService.loadPlan(ctxId, planId);
      if (!plan) {
        sendError(res, notFoundError("План не найден"));
        return;
      }
      if (!(await planService.findStepById(plan, stepId))) {
        sendError(res, notFoundError(`Шаг «${stepId}» не найден в плане`));
        return;
      }

      await planService.setStepStatus(plan, stepId, status as StepStatus);
      broadcast({ type: "plan_updated", ctxId, planId });
      res.json({ ok: true, stepId, status });
    } catch (e) {
      sendError(res, e, req);
    }
  });

  // Активный план контекста
  router.get("/api/contexts/:ctxId/active-plan", async (req, res) => {
    try {
      const { ctxId } = req.params;
      if (!isValidCtxId(ctxId)) {
        sendError(res, validationError("Некорректный ID контекста"));
        return;
      }
      const meta = store.get(ctxId);
      if (!meta) {
        sendError(res, notFoundError("Context not found"));
        return;
      }
      const activePlanId = store.getActivePlanId(meta);
      if (!activePlanId) {
        res.json({ planId: null });
      } else {
        const plan = await planService.loadPlan(ctxId, activePlanId);
        if (plan) {
          const detailed = await plan.detailed();
          res.json({ planId: activePlanId, plan: detailed });
        } else {
          res.json({ planId: null });
        }
      }
    } catch (e) {
      sendError(res, e, req);
    }
  });

  // Список всех планов для контекста
  router.get("/api/contexts/:ctxId/plans", async (req, res) => {
    try {
      const { ctxId } = req.params;
      if (!isValidCtxId(ctxId)) {
        sendError(res, validationError("Некорректный ID контекста"));
        return;
      }
      const meta = store.get(ctxId);
      if (!meta) {
        sendError(res, notFoundError("Context not found"));
        return;
      }
      const plans = await planService.listPlans(ctxId);
      res.json({ plans });
    } catch (e) {
      sendError(res, e, req);
    }
  });

  // WP-D: хвостовой страж — sync-throw роутеров даёт JSON вместо HTML-500
  router.use(apiErrorMiddleware);

  return router;
}