import { Router } from "express";
import type { ContextStore } from "../context-store";
import { isValidCtxId } from "../context-store";
import { notFoundError, validationError } from "../error-types";
import { apiErrorMiddleware, sendError } from "../api-error";

/** Агент «работы над ошибками» (вынесено из трёх хардкодов, WP-D). */
const FLOW_MANAGER_AGENT_ID = "flow-manager";

interface MistakesSessionResult {
  id: string;
  name: string;
  analyzedCtxId: string;
  activeAgentId: string;
  found: boolean;
}

export function createMistakesRouter(store: ContextStore) {
  const router = Router();

  /**
   * In-flight promise-кэш создания (WP-D/M2): два параллельных запроса на
   * создание сессии для одного analysedCtxId дают ОДНУ сессию — второй
   * вход переиспользует promise первого вместо find-or-create заново.
   */
  const inFlight = new Map<string, Promise<MistakesSessionResult>>();

  function findOrCreate(analyzedCtxId: string, analyzedName: string): MistakesSessionResult {
    const existing = store.findMistakesSession(analyzedCtxId);
    if (existing) {
      // Записываем activeAgentId только если он реально отличаются —
      // раньше каждый запрос мутировал и сохранял контекст (лишняя запись).
      if (existing.activeAgentId !== FLOW_MANAGER_AGENT_ID) {
        existing.activeAgentId = FLOW_MANAGER_AGENT_ID;
        store.save(existing);
      }
      return {
        id: existing.id, name: existing.name, analyzedCtxId,
        activeAgentId: FLOW_MANAGER_AGENT_ID, found: true,
      };
    }
    const mistakesSession = store.createMistakesSession(analyzedCtxId, analyzedName);
    return {
      id: mistakesSession.id, name: mistakesSession.name, analyzedCtxId,
      activeAgentId: FLOW_MANAGER_AGENT_ID, found: false,
    };
  }

  /**
   * Найти или создать сессию работы над ошибками.
   * Единый путь для POST-создания и deprecated GET-алиаса.
   */
  async function findOrCreateCached(analyzedCtxId: string, analyzedName: string): Promise<MistakesSessionResult> {
    let p = inFlight.get(analyzedCtxId);
    if (!p) {
      p = Promise.resolve()
        .then(() => findOrCreate(analyzedCtxId, analyzedName))
        .finally(() => inFlight.delete(analyzedCtxId));
      inFlight.set(analyzedCtxId, p);
    }
    return p;
  }

  async function handleFindOrCreate(res: import("express").Response, analyzedCtxId: unknown) {
    try {
      const id = String(analyzedCtxId ?? "");
      if (!isValidCtxId(id)) {
        sendError(res, validationError("Некорректный ID контекста задачи"));
        return;
      }
      // Контракт 404 до входа в кэш создания.
      const analyzedCtx = store.get(id);
      if (!analyzedCtx) {
        sendError(res, notFoundError(`Контекст «${id}» не найден`));
        return;
      }
      const result = await findOrCreateCached(id, analyzedCtx.name);
      res.status(result.found ? 200 : 201).json(result);
    } catch (e) {
      sendError(res, e);
    }
  }

  /**
   * WP-D/M2: создание сессии — POST (GET мутировал состояние и гонял race
   * создания при параллельных запросах). Контракт: тело {analyzedCtxId};
   * ответ {id, name, analyzedCtxId, activeAgentId, found} (found=true → 200,
   * создан новая → 201).
   */
  router.post("/api/mistakes/sessions", (req, res) => {
    void handleFindOrCreate(res, (req.body as { analyzedCtxId?: unknown } | undefined)?.analyzedCtxId);
  });

  /**
   * Совместимость: текущий фронт (useFlowManagerApi.createSession) уже шлёт
   * POST на work-on-mistakes-путь. Оставить рабочим до переезда WP-G, затем
   * удалить вместе с GET-алиасом ниже.
   */
  router.post("/api/work-on-mistakes/sessions", (req, res) => {
    void handleFindOrCreate(res, (req.body as { analyzedCtxId?: unknown } | undefined)?.analyzedCtxId);
  });

  /**
   * DEPRECATED-алиас (WP-D): GET создавал сессию GET-запросом (мутировал
   * состояние). Оставлен рабочим до переезда фронта на
   * POST /api/mistakes/sessions (WP-G), после чего удалить.
   */
  router.get("/api/work-on-mistakes/sessions/:analyzedCtxId", (req, res) => {
    void handleFindOrCreate(res, req.params.analyzedCtxId);
  });

  // WP-D: хвостовой страж — sync-throw роутеров даёт JSON вместо HTML-500
  router.use(apiErrorMiddleware);

  return router;
}