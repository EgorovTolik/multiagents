import { Router } from "express";
import type { ContextStore } from "../context-store";
import { isValidCtxId } from "../context-store";
import { notFoundError, validationError } from "../error-types";
import { apiErrorMiddleware, sendError } from "../api-error";

export function createContextsRouter(store: ContextStore) {
  const router = Router();

  // Информация о контексте
  router.get("/api/contexts/:id", (req, res) => {
    const id = String(req.params.id ?? "");
    if (!isValidCtxId(id)) {
      res.status(400).json(validationError("Некорректный ID контекста"));
      return;
    }
    const ctx = store.get(id);
    if (!ctx) {
      res.status(404).json(notFoundError("Контекст не найден"));
      return;
    }
    res.json({ id: ctx.id, name: ctx.name, createdAt: ctx.createdAt });
  });

  // Сообщения контекста
  router.get("/api/contexts/:id/messages", (req, res) => {
    const id = String(req.params.id ?? "");
    if (!isValidCtxId(id)) {
      res.status(400).json(validationError("Некорректный ID контекста"));
      return;
    }
    const ctx = store.get(id);
    if (!ctx) {
      // WP-D: единый формат ErrorObject (было { error: "Context not found" })
      res.status(404).json(notFoundError("Контекст не найден"));
      return;
    }
    try {
      const msgs = store.readMessages(ctx.id);
      res.json({ messages: msgs });
    } catch (e) {
      // WP-D/M3: String(e) утекал internals — sendError логирует серверно
      sendError(res, e, req);
    }
  });

  // WP-D: хвостовой страж роутера
  router.use(apiErrorMiddleware);

  return router;
}
