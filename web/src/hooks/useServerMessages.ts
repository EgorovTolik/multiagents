import { useCallback, useRef } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { ContextMeta, Handoff, ServerMsg } from "../api";
import type { MessageStreamer } from "./useMessageStreamer";
import type { RecoveryStateApi } from "./useRecoveryState";
import type { PlansStateApi } from "./usePlansState";
import type { ArchiveStateApi } from "./useArchiveState";
import type { ToastAction } from "../components/Toast";
import { downloadUrl } from "../utils/download";

type NotifyFn = (text: string, opts?: { sticky?: boolean; action?: ToastAction }) => void;

/** Человекочитаемые решения восстановления (для тоста recovery_decision). */
const DECISION_TEXTS: Record<string, string> = {
  router_fallback: "Маршрутизатор не принял решение — передача оркестратору",
  auto_recover_incomplete: "Задача не завершена — возврат агенту для продолжения",
  route_to_router: "Цепочка прервалась — разбор маршрута через chain-router",
  orchestrator_check: "Цепочка прервалась — автопроверка оркестратором",
};

export interface ServerMessagesDeps {
  send: (msg: unknown) => void;
  /** ID активного контекста (или null) — актуальное значение на момент события. */
  getActiveCtxId: () => string | null;
  /**
   * Главный чат-роут активен? После слияния WS-клиентов (WP-13 блок 4) App видит
   * context_loaded/message_received обучающих и mistakes-сессий — APPLY их можно
   * только на главном роуте, иначе тренинг-сессия «перехватит» activeCtx главного чата.
   */
  isMainView: boolean;
  /** Имя контекста по id (для тоста архива). */
  getContextName: (ctxId: string) => string;
  /** Имя агента по id (для тоста recovery_decision). */
  getAgentName: (agentId: string) => string;
  notify: NotifyFn;
  streamer: MessageStreamer;
  recovery: RecoveryStateApi;
  plans: PlansStateApi;
  archive: ArchiveStateApi;
  pushError: (text: string) => void;
  setAgents: (agents: Extract<ServerMsg, { type: "agents" }>["agents"]) => void;
  setSkills: (skills: Extract<ServerMsg, { type: "skills" }>["skills"]) => void;
  setAppliedSkills: (skills: string[]) => void;
  setContexts: Dispatch<SetStateAction<ContextMeta[]>>;
  setActiveCtx: Dispatch<SetStateAction<ContextMeta | null>>;
  setRunnings: Dispatch<SetStateAction<Record<string, string>>>;
  setWaitingAgents: Dispatch<SetStateAction<Record<string, string>>>;
  setPending: (h: Handoff | null) => void;
  setMessageReceipt: () => void; // message_received: сброс sentText + input
}

/** Обработчик одного типа серверного сообщения. */
type Handler<M extends ServerMsg = ServerMsg> = (msg: M) => void;

/**
 * Таблица обработчиков вместо switch на 30+ типов (WP-13 блок 3).
 * Ключи типизированы по дискриминанту, значение — обработчик с суженным msg.
 */
type HandlerTable = {
  [K in ServerMsg["type"]]?: Handler<Extract<ServerMsg, { type: K }>>;
};

/**
 * WP-G/M8: view-аксессор deps — чтение любого свойства возвращает АКТУАЛЬНОЕ значение
 * из ref. Позволяет построить таблицу обработчиков ОДИН раз на инстанс хука (без ~30
 * пересозданных closures на каждое входящее delta-сообщение стрима) и при этом не
 * трогать тела обработчиков (`d.setX(...)` читается в момент вызова — без stale-closure).
 */
function liveDepsView(ref: { current: ServerMessagesDeps }): ServerMessagesDeps {
  const view = {} as ServerMessagesDeps;
  for (const key of Object.keys(ref.current) as (keyof ServerMessagesDeps)[]) {
    Object.defineProperty(view, key, {
      get: () => ref.current[key],
      enumerable: true,
      configurable: true,
    });
  }
  return view;
}

/** Построение таблицы один раз; все обращения к deps идут через live-view `d`. */
function buildHandlerTable(d: ServerMessagesDeps): HandlerTable {
  const isActiveCtx = (ctxId?: string) => ctxId != null && d.getActiveCtxId() === ctxId;

    const table: HandlerTable = {
      agents: (m) => d.setAgents(m.agents),
      skills: (m) => d.setSkills(m.skills),
      skills_applied: (m) => {
        if (isActiveCtx(m.ctxId)) d.setAppliedSkills(m.skills);
      },
      contexts: (m) => {
        d.setContexts(m.contexts);
        // Инициализируем recoveryCounts и activePlans-заглушки из context.json
        d.recovery.initFromContexts(m.contexts);
        d.plans.initFromContexts(m.contexts);
        // Автозагрузка самого свежего чата при первом подключении
        if (!d.getActiveCtxId() && m.contexts.length > 0) {
          const latest = m.contexts.reduce((a: ContextMeta, b: ContextMeta) =>
            (b.lastMessageAt ?? 0) > (a.lastMessageAt ?? 0) ? b : a
          );
          if (latest.lastMessageAt) {
            d.send({ type: "load_context", ctxId: latest.id });
          }
        }
      },
      context_created: (m) => {
        d.setContexts((c) => [m.context, ...c]);
        d.setActiveCtx(m.context);
        d.streamer.replaceMessages([]);
        d.setAppliedSkills(m.context.skills ?? []);
      },
      context_renamed: (m) => {
        d.setContexts((cs) => cs.map((c) => (c.id === m.ctxId ? { ...c, name: m.name } : c)));
        d.setActiveCtx((c) => (c?.id === m.ctxId ? { ...c, name: m.name } : c));
      },
      history_truncated: (m) => {
        d.send({ type: "load_context", ctxId: m.ctxId });
      },
      context_loaded: (m) => {
        // После слияния WS-клиентов App видит context_loaded обучающих/mistakes-сессий:
        // применяем только на главном роуте; на чужом роуте — лишь ресинк уже активного
        // контекста (handleWsReconnect), чтобы не «перехватить» activeCtx тренинг-сессией.
        if (!d.isMainView && m.context?.id !== d.getActiveCtxId()) return;
        if (m.context) {
          const ctx = m.context;
          d.setActiveCtx(ctx);
          d.streamer.replaceMessages(m.messages);
          d.setAppliedSkills(ctx.skills ?? []);
          if (ctx.recoveryCount != null) d.recovery.setCount(ctx.id, ctx.recoveryCount);
          // Асинхронно загружаем активный план если есть activePlanId
          if (ctx.activePlanId) d.plans.loadForContext(ctx.id, ctx.activePlanId);
        } else {
          d.setAppliedSkills([]);
        }
      },
      message: (m) => {
        if (!isActiveCtx(m.ctxId)) return;
        d.streamer.handleStreamEvent(m);
        if (m.message.role === "system") {
          d.setActiveCtx((c) =>
            c ? { ...c, activeAgentId: m.message.agentId ?? c.activeAgentId } : c
          );
        }
      },
      message_start: (m) => {
        if (isActiveCtx(m.ctxId)) d.streamer.handleStreamEvent(m);
      },
      thinking_delta: (m) => {
        if (isActiveCtx(m.ctxId)) d.streamer.handleStreamEvent(m);
      },
      delta: (m) => {
        if (isActiveCtx(m.ctxId)) d.streamer.handleStreamEvent(m);
      },
      assistant_end: (m) => {
        if (isActiveCtx(m.ctxId)) d.streamer.handleStreamEvent(m);
      },
      run_start: (m) => {
        d.setRunnings((r) => ({ ...r, [m.ctxId]: m.agentId }));
        d.setWaitingAgents((w) => {
          if (!(m.ctxId in w)) return w;
          const c = { ...w };
          delete c[m.ctxId];
          return c;
        });
      },
      run_end: (m) => {
        d.setRunnings((r) => {
          if (!(m.ctxId in r)) return r;
          const c = { ...r };
          delete c[m.ctxId];
          return c;
        });
        d.setWaitingAgents((w) => {
          if (!(m.ctxId in w)) return w;
          const c = { ...w };
          delete c[m.ctxId];
          return c;
        });
      },
      run_state: (m) => {
        d.setRunnings(
          Object.fromEntries((m.actives ?? []).map((a) => [a.ctxId, a.agentId]))
        );
      },
      chain_waiting: (m) => {
        // Цепочка стоит: агент занят в другом чате
        d.setWaitingAgents((w) => ({ ...w, [m.ctxId]: m.agentId }));
      },
      context_deleted: (m) => {
        d.setContexts((c) => c.filter((x) => x.id !== m.ctxId));
        d.setActiveCtx((c) => (c?.id === m.ctxId ? null : c));
        if (isActiveCtx(m.ctxId)) d.streamer.replaceMessages([]);
      },
      handoff: (m) => {
        d.setContexts((cs) =>
          cs.map((c) =>
            c.id === m.ctxId
              ? { ...c, activeAgentId: m.handoff.to, handoffs: [...c.handoffs, m.handoff] }
              : c
          )
        );
        if (!isActiveCtx(m.ctxId)) return;
        d.setActiveCtx((c) =>
          c ? { ...c, activeAgentId: m.handoff.to, handoffs: [...c.handoffs, m.handoff] } : c
        );
        d.setPending(null);
      },
      handoff_pending: (m) => {
        if (isActiveCtx(m.ctxId)) d.setPending(m.handoff);
      },
      handoff_cancelled: (m) => {
        if (isActiveCtx(m.ctxId)) d.setPending(null);
      },
      message_received: () => {
        // Сброс sentText/input актуален только для главного чата (общий сокет).
        if (d.isMainView) d.setMessageReceipt();
      },
      archive_status: (m) => {
        d.archive.setOne(m.ctxId, { state: m.state, url: m.url, error: m.error });
        if (m.state === "ready" && m.url) {
          const name = d.getContextName(m.ctxId) || m.ctxId;
          const url = m.url;
          d.notify(`Архив «${name}» готов`, {
            sticky: true,
            action: { label: "Скачать", onClick: () => downloadUrl(url) },
          });
        } else if (m.state === "error") {
          d.notify(`Не удалось подготовить архив: ${m.error ?? "ошибка"}`, { sticky: true });
        }
      },
      recovery_started: (m) => {
        d.recovery.recordStarted(m);
        if (isActiveCtx(m.ctxId)) {
          d.notify(
            `⚠️ Цепочка прервалась (${m.brokenAgent}) — восстанавливаю (попытка ${m.attempt}/${m.maxAttempts})`,
            { sticky: false }
          );
        }
      },
      recovery_decision: (m) => {
        d.recovery.recordDecision(m);
        if (isActiveCtx(m.ctxId)) {
          const decisionText = DECISION_TEXTS[m.decision] ?? m.decision;
          const targetName = m.targetAgent ? d.getAgentName(m.targetAgent) : null;
          d.notify(`🔄 Решение: ${decisionText}${targetName ? ` → ${targetName}` : ""}`, {
            sticky: false,
          });
        }
      },
      recovery_completed: (m) => {
        d.recovery.recordCompleted(m);
        if (m.success) {
          d.recovery.setCount(m.ctxId, m.count);
          if (isActiveCtx(m.ctxId)) {
            d.notify(`✅ Восстановление цепочки завершено (всего: ${m.count})`);
          }
        } else if (isActiveCtx(m.ctxId)) {
          d.notify(`❌ Восстановление не удалось: ${m.reason ?? "лимит исчерпан"}`, {
            sticky: true,
          });
        }
      },
      agent_notification: (m) => {
        if (isActiveCtx(m.ctxId)) {
          d.notify(m.message, { sticky: m.sticky });
        }
      },
      plan_created: (m) => {
        // Сбрасываем и перезагружаем активный план при создании
        d.plans.reload(m.ctxId, { resetFirst: true });
      },
      plan_updated: (m) => {
        // Перезагружаем активный план при изменении
        d.plans.reload(m.ctxId);
      },
      plan_deleted: (m) => {
        // очищаем план при удалении
        d.plans.clear(m.ctxId);
      },
      error: (m) => {
        d.pushError(m.message);
      },
  };

  return table;
}

/**
 * WP-13: WS-обработка вынесена из App.tsx. Диспетчер стабилен; таблица строится
 * ОДИН раз (ref) поверх live-view deps — актуальность без stale-closure (WP-G/M8).
 */
export function useServerMessages(deps: ServerMessagesDeps): Handler {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const tableRef = useRef<HandlerTable | null>(null);
  if (!tableRef.current) tableRef.current = buildHandlerTable(liveDepsView(depsRef));

  return useCallback((msg: ServerMsg) => {
    const handler = tableRef.current?.[msg.type] as Handler | undefined;
    handler?.(msg);
  }, []);
}