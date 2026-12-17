import { Router } from "express";
import type { Response } from "express";
import type { ContextStore } from "../context-store";
import type { AgentRunner } from "../runner";
import type { AgentRegistry } from "../registry";
import { validateParam } from "../utils";
import { isValidCtxId } from "../context-store";
import { notFoundError, validationError, conflictError } from "../error-types";
import { apiErrorMiddleware, sendError } from "../api-error";
import { createLogger } from "../logger";
import type { ServerToClientMessage } from "../ws-types";

const logger = createLogger("training");

interface RenameContextBody {
  name?: string;
}

function requireTrainingSession(sessionId: string, store: ContextStore, res: Response) {
  if (!isValidCtxId(sessionId)) {
    res.status(400).json(validationError("Некорректный ID сессии"));
    return null;
  }
  const ctx = store.getTraining(sessionId);
  if (!ctx) {
    res.status(404).json(notFoundError(`Сессия «${sessionId}» не найдена`));
    return null;
  }
  if (!ctx.trainingAgentId) {
    res.status(400).json(validationError("Это не обучающая сессия"));
    return null;
  }
  return ctx;
}

export function createTrainingRouter(store: ContextStore, runner: AgentRunner, registry: AgentRegistry, broadcast: (msg: ServerToClientMessage) => void) {
  const router = Router();

  // Создать обучающую сессию
  router.post("/api/training/sessions/:agentId", (req, res) => {
    const agentId = String(req.params.agentId ?? "");
    if (!validateParam(agentId)) {
      res.status(400).json(validationError("Некорректный ID агента"));
      return;
    }

    const def = registry.get(agentId);
    if (!def) {
      res.status(404).json(notFoundError(`Агент «${agentId}» не найден`));
      return;
    }

    // Проверить, занят ли агент в чате
    for (const active of runner.getActives()) {
      if (active.agentId === agentId) {
        res.status(409).json(conflictError(`Агент «${def.name}» сейчас работает`));
        return;
      }
    }
    // Проверить, нет ли у агента уже активной обучающей сессии
    const contexts = store.list();
    for (const c of contexts) {
      if (c.trainingAgentId === agentId && !c.handoffs.length) {
        res.status(409).json(conflictError(`У агента «${def.name}» уже есть обучающая сессия`));
        return;
      }
    }

    const ctx = store.create(`Обучение ${def.name}`, "training");
    ctx.activeAgentId = agentId;
    ctx.trainingAgentId = agentId;
    store.save(ctx, "training");

    try {
      store.applySkills(ctx.id, ["skill-training"]);
    } catch (e) {
      logger.warn(`не удалось применить skill-training к сессии ${ctx.id}:`, e);
    }

    res.status(201).json({ id: ctx.id, name: ctx.name });
  });

  // Список всех обучающих сессий (корень коллекции)
  router.get("/api/training/sessions", (_req, res) => {
    res.json(store.listTraining()
      .filter((c) => !!c.trainingAgentId)
      .map((c) => ({ id: c.id, name: c.name, createdAt: c.createdAt, agentId: c.trainingAgentId, completed: !!c.completed }))
      .sort((a, b) => b.createdAt - a.createdAt));
  });

  // Детали одной обучающей сессии — строгая валидация формата id ([0-9a-f]{8})
  router.get("/api/training/sessions/:sessionId", (req, res) => {
    const sessionId = String(req.params.sessionId ?? "");
    const ctx = requireTrainingSession(sessionId, store, res);
    if (!ctx) return;
    res.json({ id: ctx.id, name: ctx.name, createdAt: ctx.createdAt, agentId: ctx.trainingAgentId, completed: !!ctx.completed });
  });

  // Список сессий агента (ранее — fallback-ветка перегруженного роута GET /sessions/:sessionId)
  router.get("/api/training/agents/:agentId/sessions", async (req, res) => {
    const agentId = String(req.params.agentId ?? "");
    if (!validateParam(agentId)) {
      res.status(400).json(validationError("Некорректный ID агента"));
      return;
    }

    let isAgent = false;
    try {
      const agentsResp = await registry.list();
      isAgent = agentsResp.some((a) => a.id === agentId);
    } catch { /* registry недоступен — агент считаем неизвестным */ }
    if (!isAgent) {
      res.status(404).json(notFoundError(`Агент «${agentId}» не найден`));
      return;
    }

    const trainingSessions = store.listTraining()
      .filter((c) => c.trainingAgentId === agentId)
      .map((c) => ({ id: c.id, name: c.name, createdAt: c.createdAt, agentId: c.trainingAgentId, completed: !!c.completed }))
      .sort((a, b) => b.createdAt - a.createdAt);
    res.json(trainingSessions);
  });

  // Отметить сессию как завершённую
  router.post("/api/training/sessions/:sessionId/complete", (req, res) => {
    const sessionId = String(req.params.sessionId ?? "");
    const ctx = requireTrainingSession(sessionId, store, res);
    if (!ctx) return;

    try {
      logger.debug(`complete: сессия ${sessionId}, trainingAgentId=${ctx.trainingAgentId}`);
      ctx.completed = true;
      // Shape ContextMeta.updatedAt — Date (context-store.ts), не number:
      // сериализация даёт ISO-строку, тип совпадает.
      ctx.updatedAt = new Date();
      store.save(ctx);
      logger.debug(`complete: сессия ${sessionId} сохранена`);
    } catch (e) {
      // WP-D/M1: раньше ошибка глоталась и клиент получал {ok:true}.
      // Прокидываем: internals в лог, клиенту — ErrorObject.
      sendError(res, e, req);
      return;
    }

    res.json({ ok: true });
  });

  // Удалить сессию обучения
  router.delete("/api/training/sessions/:sessionId", async (req, res) => {
    const sessionId = String(req.params.sessionId ?? "");
    const ctx = requireTrainingSession(sessionId, store, res);
    if (!ctx) return;

    try {
      runner.abort(sessionId);
      // WP-D (паттерн WP-C/M4): дожидаемся dispose сессий ПЕРЕД удалением,
      // иначе in-flight стрим мог бы пересоздать файлы удалённой сессии.
      await runner.disposeContext(sessionId);
      store.deleteTraining(sessionId);
      broadcast({ type: "context_deleted", ctxId: sessionId });
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, req);
    }
  });

  // Переименовать сессию обучения
  router.put("/api/training/sessions/:sessionId/rename", (req, res) => {
    const sessionId = String(req.params.sessionId ?? "");
    if (!isValidCtxId(sessionId)) {
      res.status(400).json(validationError("Некорректный ID сессии"));
      return;
    }

    const body = req.body as unknown as RenameContextBody;
    const { name } = body ?? {};
    if (typeof name !== "string" || !name.trim()) {
      res.status(400).json(validationError("Имя не указано"));
      return;
    }

    const ctx = store.getTraining(sessionId);
    if (!ctx) {
      res.status(404).json(notFoundError(`Сессия «${sessionId}» не найдена`));
      return;
    }

    if (!ctx.trainingAgentId) {
      res.status(400).json(validationError("Это не обучающая сессия"));
      return;
    }

    ctx.name = name.trim();
    store.save(ctx, "training");
    broadcast({ type: "context_renamed", ctxId: sessionId, name: ctx.name });

    res.json({ ok: true, id: sessionId, name: ctx.name });
  });

  // WP-D: хвостовой страж — sync-throw роутеров даёт JSON вместо HTML-500
  router.use(apiErrorMiddleware);

  return router;
}
