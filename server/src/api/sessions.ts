import { Router } from "express";
import type { AgentRunner } from "../runner";
import { conflictError } from "../error-types";
import { apiErrorMiddleware, sendError } from "../api-error";
import type { ServerToClientMessage } from "../ws-types";

export function createSessionsRouter(runner: AgentRunner, configPath: string, broadcast: (msg: ServerToClientMessage) => void) {
  const router = Router();

  // WP-D: минимальный guard check-then-act на reset — два параллельных
  // запроса не начинают двойной reset+reloadProjectConfig.
  let resetting = false;

  // Статус сессий
  router.get("/api/sessions", (_req, res) => {
    const actives = runner.getActives();
    const response = { busy: actives.length > 0, active: actives };
    res.json(response);
  });

  // Полный сброс всех сессий
  router.post("/api/sessions/reset", async (_req, res) => {
    if (resetting || runner.getActives().length > 0 || runner.hasQueued()) {
      const message = resetting
        ? "Сброс уже выполняется"
        : "Агенты прямо сейчас работают — сброс недоступен. Попробуйте позже.";
      res.status(409).json(conflictError(message));
      return;
    }

    resetting = true;
    try {
      const n = runner.resetAllSessions();
      await runner.reloadProjectConfig(configPath, broadcast);
      res.json({ ok: true, sessions: n });
    } catch (e) {
      sendError(res, e, _req);
    } finally {
      resetting = false;
    }
  });

  // WP-D: хвостовой страж роутера
  router.use(apiErrorMiddleware);

  return router;
}
