import { Router } from "express";
import path from "node:path";
import type { AgentRunner } from "../runner";
import { isValidCtxId } from "../context-store";

/**
 * Формат ID плана: UUID (randomUUID() в planmanager.createPlan).
 * WP-A: Express декодирует %2F в :planId — без валидации format-чека
 * `..%2f..%2fotherctx%2fplans%2fx` читал план чужого контекста (IDOR).
 */
const PLAN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isValidPlanId(value: unknown): value is string {
  return typeof value === "string" && PLAN_ID_PATTERN.test(value);
}

export function createPlansRouter(runner: AgentRunner) {
  const router = Router();
  const store = runner.getContextStore();
  const planService = runner.getPlanService();

  // Получить план
  router.get("/api/plans/:planId", async (req, res) => {
    try {
      const targetPlanId = req.params.planId;
      const ctxId = String(req.query.ctxId ?? "");
      if (!ctxId) {
        res.status(400).json({ error: "ctxId query parameter required" });
        return;
      }
      if (!isValidCtxId(ctxId)) {
        res.status(400).json({ error: "Некорректный ID контекста" });
        return;
      }
      if (!isValidPlanId(targetPlanId)) {
        res.status(400).json({ error: "Некорректный ID плана" });
        return;
      }
      // WP-A: containment — файл плана должен лежать строго внутри plansDir
      // контекста (UUID-формат уже исключает /, . и \\; проверка — явный второй рубеж).
      const plansDir = path.resolve(planService.getManager().plansDirFor(ctxId));
      if (!path.resolve(plansDir, `${targetPlanId}.json`).startsWith(plansDir + path.sep)) {
        res.status(400).json({ error: "Некорректный ID плана" });
        return;
      }
      const plan = await planService.loadPlan(ctxId, targetPlanId);
      if (!plan) {
        res.status(404).json({ error: "Plan not found" });
      } else {
        const detailed = await plan.detailed();
        res.json(detailed);
      }
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // Создать план
  router.post("/api/plans", async (req, res) => {
    try {
      const { ctxId, title, description, createdBy } = req.body;
      if (!ctxId || !title) {
        res.status(400).json({ error: "ctxId and title required" });
        return;
      }
      if (!isValidCtxId(String(ctxId))) {
        res.status(400).json({ error: "Некорректный ID контекста" });
        return;
      }
      const plan = await planService.createPlan(ctxId, { title, description, createdBy: createdBy || "user" });
      res.status(201).json({ plan });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // Обновить план
  router.put("/api/plans/:planId", async (req, res) => {
    try {
      const ctxId = String(req.query.ctxId ?? "");
      if (!ctxId) {
        res.status(400).json({ error: "ctxId query parameter required" });
        return;
      }
      if (!isValidCtxId(ctxId)) {
        res.status(400).json({ error: "Некорректный ID контекста" });
        return;
      }
      // WP-A: та же валидация planId, что и в GET (endpoint пока no-op — доделывается в WP-D)
      if (!isValidPlanId(String(req.params.planId ?? ""))) {
        res.status(400).json({ error: "Некорректный ID плана" });
        return;
      }
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  // Активный план контекста
  router.get("/api/contexts/:ctxId/active-plan", async (req, res) => {
    try {
      const { ctxId } = req.params;
      if (!isValidCtxId(ctxId)) {
        res.status(400).json({ error: "Некорректный ID контекста" });
        return;
      }
      const meta = store.get(ctxId);
      if (!meta) {
        res.status(404).json({ error: "Context not found" });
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
      res.status(500).json({ error: String(e) });
    }
  });

  // Список всех планов для контекста
  router.get("/api/contexts/:ctxId/plans", async (req, res) => {
    try {
      const { ctxId } = req.params;
      if (!isValidCtxId(ctxId)) {
        res.status(400).json({ error: "Некорректный ID контекста" });
        return;
      }
      const meta = store.get(ctxId);
      if (!meta) {
        res.status(404).json({ error: "Context not found" });
        return;
      }
      const plans = await planService.listPlans(ctxId);
      res.json({ plans });
    } catch (e) {
      res.status(500).json({ error: String(e) });
    }
  });

  return router;
}
