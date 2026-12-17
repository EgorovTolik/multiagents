import { Router } from "express";
import type { AgentRunner } from "../runner";
import { apiErrorMiddleware, sendError } from "../api-error";

export function createToolsRouter(runner: AgentRunner) {
  const router = Router();

  // Список инструментов pi
  router.get("/api/tools", async (_req, res) => {
    try {
      const groups = await runner.listPiTools();
      res.json({ groups, fetchedAt: runner.piToolsFetchedAtValue });
    } catch (e) {
      // WP-D/M3: единый формат + internals только в лог
      sendError(res, e, _req);
    }
  });

  // Перезапрос списка инструментов pi (сброс кеша)
  router.post("/api/tools/refresh", async (_req, res) => {
    try {
      const groups = await runner.listPiTools(true);
      res.json({ groups, fetchedAt: runner.piToolsFetchedAtValue });
    } catch (e) {
      sendError(res, e, _req);
    }
  });

  // WP-D: хвостовой страж роутера
  router.use(apiErrorMiddleware);

  return router;
}
