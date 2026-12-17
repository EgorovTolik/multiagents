import { Router } from "express";
import path from "node:path";
import type { Plan } from "@multiagents/plan-manager";
import type { AgentRunner } from "../runner";
import { isValidCtxId } from "../context-store";
import { notFoundError, validationError } from "../error-types";
import { apiErrorMiddleware, sendError } from "../api-error";
import type { StepStatus, PlanStatus } from "../plan-service";
import type { ServerToClientMessage } from "../ws-types";

/**
 * Формат ID плана: UUID (randomUUID() в planmanager.createPlan).
 * WP-A: Express декодирует %2F в :planId — без валидации format-чека
 * `..%2f..%2fotherctx%2fplans%2fx` читал план чужого контекста (IDOR).
 */
const PLAN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isValidPlanId(value: unknown): value is string {
  return typeof value === "string" && PLAN_ID_PATTERN.test(value);
}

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
   * битом втором элементе списка исключён). Mutation-делегаты
   * (setStepStatus/addStep/removeStep) сохраняют сами; meta-поля — savePlan().
   */
  router.put("/api/plans/:planId", async (req, res) => {
    try {
      const plan = await loadValidatedPlan(req, res);
      if (!plan) return;

      const body: PutPlanBody = req.body ?? {};
      const { title, description, status, statusUpdates, addStep, removeStep } = body;

      let metaChanged = false;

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

      // --- Мутации ---
      if (title) {
        plan.title = title.trim();
        metaChanged = true;
      }
      if (description !== undefined) {
        plan.description = description;
        metaChanged = true;
      }
      if (status !== undefined) {
        plan.status = status as PlanStatus;
        metaChanged = true;
      }
      for (const u of updates) {
        await planService.setStepStatus(plan, u.stepId, u.status);
      }
      let addedStepId: string | null = null;
      if (addStepParsed) {
        const step = await planService.addStep(plan, addStepParsed.task, addStepParsed.index);
        addedStepId = step.id;
      }
      for (const id of removedIds) {
        await planService.removeStep(plan, id);
      }
      if (metaChanged) await planService.savePlan(plan);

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