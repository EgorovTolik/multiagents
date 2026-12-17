import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  AgentInfo,
  ClientApi,
  ContextMeta,
  Handoff,
  ServerMsg,
  SkillInfo,
} from "./api";
import {
  fetchContextSizes,
  createTrainingSession,
  listTrainingSessions,
  completeTrainingSession,
  renameTrainingSession,
  deleteTrainingSession,
  getJSON,
  TrainingSession,
} from "./api";
import { useMessageStreamer } from "./hooks/useMessageStreamer";
import { ChatComponent } from "./components/ChatComponent";
import { readFilesAsAttached, toWsFiles } from "./components/InputArea";
import { fmtDay, formatBytes } from "./utils/format";

interface Props {
  /** Общий WS-клиент App (WP-13: одна WebSocket-сессия на всё приложение). */
  api: ClientApi;
  /** R12/#23: тост-канал из App — прокидывается в ChatComponent (offline-тост,
   * дроп outbox, «Скопировано»). Без него фидбэк чата молчал на #/training. */
  notify?: (text: string) => void;
  onBack: (agentId?: string) => void;
}

export default function LearningPage({ api, notify, onBack }: Props) {
  // WP-G/H1: хэш — reactive (hashchange-листенер): смена #/training/:agent/:session
  // из самого компонента (handleSelectSession/handleCreateSession/delete) теперь
  // перерисовывает страницу и перезапускает loadSessions по новым deps.
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const fn = () => setHash(window.location.hash);
    window.addEventListener("hashchange", fn);
    return () => window.removeEventListener("hashchange", fn);
  }, []);
  // #/training/:agentId or #/training/:agentId/:sessionId
  const parts = hash.replace("#/training/", "").split("/");
  const urlAgentIdPart = parts[0]; // agentId or empty
  const urlSessionId = parts.length > 1 ? parts[1] : null;

  // State
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [menu, setMenu] = useState<{ sessionId: string; x: number; y: number } | null>(null);
  const [sessions, setSessions] = useState<TrainingSession[]>([]);
  const [activeSession, setActiveSession] = useState<TrainingSession | null>(null);
  const [urlAgentId, setUrlAgentId] = useState<string | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  /** WP-13: общий стример вместо копии логики delta/thinking_delta/assistant_end. */
  const { messages, handleStreamEvent, replaceMessages } = useMessageStreamer();
  const [runningAgentId, setRunningAgentId] = useState<string | null>(null);
  const [pendingHandoff, setPendingHandoff] = useState<Handoff | null>(null);
  const [input, setInput] = useState("");
  const [sentText, setSentText] = useState<string | null>(null);
  const [attachedFiles, setAttachedFiles] = useState<
    { name: string; mediaType: string; data: string; size: number }[]
  >([]);
  const [error, setError] = useState<string | null>(null);
  /** Размер директорий сессий: { [sessionId]: number } */
  const [sessionSizes, setSessionSizes] = useState<Record<string, number>>({});

  // Refs для WP-G/H1: WS-хендлер читает актуальные значения через ref —
  // подписка стабильна, stale-закрытия run_state/activeSession невозможны.
  const activeSessionRef = useRef<TrainingSession | null>(null);
  activeSessionRef.current = activeSession;
  const runningAgentIdRef = useRef<string | null>(null);
  runningAgentIdRef.current = runningAgentId;
  // WP-R2f#3: свежий снапшот списка сессий — kebab-хендлер удаления читает его,
  // а не closure-значение рендера, в котором открылось меню.
  const sessionsRef = useRef<TrainingSession[]>([]);
  sessionsRef.current = sessions;
  /**
   * WP-R2f#3: флаг явного выбора (удаление сессии → навигация на next).
   * undefined — не установлен; null — «выбрана ничего»; строка — id сессии.
   * Потребляется в loadSessions: priority-логика авто-reselect не должна
   * перебить CHOICE, сделанный руками пользователя до hashchange.
   */
  const explicitSelectRef = useRef<string | null | undefined>(undefined);

  // Refs
  // Таймер скрытия ошибки: Previous сбрасывал бы НОВУЮ ошибку — гасим предыдущий
  const errTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (errTimerRef.current) clearTimeout(errTimerRef.current);
    };
  }, []);

  // WebSocket handler переехал НИЖЕ loadSessions (deps без stale-замыканий, WP-G/H1).

  // Determine agent ID and target session from URL
  const resolveUrl = useCallback(async () => {
    const result = { agentId: null as string | null, targetSessionId: null as string | null };

    // Check if urlAgentIdPart is an agent ID
    if (urlAgentIdPart) {
      try {
        const agentList = await getJSON<AgentInfo[]>("/api/agents");
        if (Array.isArray(agentList)) {
          const found = agentList.find((a) => a.id === urlAgentIdPart);
          if (found) {
            result.agentId = urlAgentIdPart;
            // If there's also a session ID, validate it
            if (urlSessionId) {
              try {
                const s = await getJSON<{ agentId?: string }>(
                  `/api/training/sessions/${encodeURIComponent(urlSessionId)}`
                );
                if (s && s.agentId === urlAgentIdPart) {
                  result.targetSessionId = urlSessionId;
                }
              } catch (e) {
                console.warn(`Сессия ${urlSessionId} не найдена для агента ${urlAgentIdPart}:`, e);
              }
            }
            return result;
          }
        }
      } catch (e) {
        console.warn("Не удалось загрузить список агентов для resolveUrl:", e);
      }
    }

    // If not an agent ID in URL, try to treat urlAgentIdPart as a session ID and find its agent
    if (urlAgentIdPart && !result.agentId) {
      try {
        const s = await getJSON<{ agentId?: string }>(
          `/api/training/sessions/${encodeURIComponent(urlAgentIdPart)}`
        );
        if (s && s.agentId) {
          result.agentId = s.agentId;
          result.targetSessionId = urlAgentIdPart;
          return result;
        }
      } catch (e) {
        console.warn(`Часть URL «${urlAgentIdPart}» не является ни агентом, ни сессией:`, e);
      }
    }

    return result;
  }, [urlAgentIdPart, urlSessionId]);

  // Load sessions when agent is known
  const loadSessions = useCallback(async () => {
    try {
      const { agentId, targetSessionId } = await resolveUrl();
      if (!agentId) return;

      setUrlAgentId(agentId);
      // Сброс активной сессии — только при смене агента (иначе hashchange внутри
      // того же агента гасил бы открытый чат на время перечитывания списка).
      setActiveSession((prev) => (prev && prev.agentId === agentId ? prev : null));
      const sessList = await listTrainingSessions(agentId);
      setSessions(sessList);
      // Запросить размеры директорий сессий (они — контексты, API то же)
      fetchContextSizes().then((s) => setSessionSizes(s));

      // Selection priority:
      // 0. WP-R2f#3: явный выбор пользователя (флаг из kebab-меню удаления)
      //    перекрывает priority-логику — иначе auto-reselect мог выбрать ДРУГУЮ
      //    сессию, чем та, что пользователь только что явно оставил/открыл.
      // 1. If URL specifies a session ID, select it
      // 2. Otherwise, select first open (non-completed) session
      // 3. Otherwise, select most recent session by last activity
      // #12: если wanted-сессия НЕ найдена в списке (удалена/пропала) — не молча
      // пропускаем выбор, а падаем в обычную priority-логику (URL → первая открытая
      // → свежайшая), как в ветках без явного флага.
      const explicit = explicitSelectRef.current;
      explicitSelectRef.current = undefined; // одноразовый флаг — сбрасываем всегда
      const chosen =
        typeof explicit === "string" && explicit
          ? sessList.find((x) => x.id === explicit) ?? null
          : null;
      if (chosen) {
        setActiveSession(chosen);
      } else if (targetSessionId) {
        const target = sessList.find((s) => s.id === targetSessionId);
        if (target) setActiveSession(target);
      } else {
        // Find first open session (not completed)
        const openSession = sessList.find((s) => s.status !== "completed");
        if (openSession) {
          setActiveSession(openSession);
        } else if (sessList.length > 0) {
          // No open sessions — pick most recent by createdAt
          const sorted = [...sessList].sort((a, b) => b.createdAt - a.createdAt);
          setActiveSession(sorted[0]);
        }
      }
    } catch (e) {
      setError(`Не удалось загрузить сессии: ${e instanceof Error ? e.message : String(e)}`);
    }
  }, [resolveUrl]);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  // ─── WebSocket handler (depsRef-паттерн, WP-G/H1) ────────────────────────
  // Активные сессия/агент читаются из refs; loadSessions/handleStreamEvent — в deps.
  // Раньше runningAgentId и loadSessions были вне deps → через handleMsgRef
  // залипал run_state («занят/свободен») и список сессий грузился по старому контексту.
  const handleMsg = useCallback(
    (msg: ServerMsg) => {
      const activeSession = activeSessionRef.current;
      const runningAgentId = runningAgentIdRef.current;
      switch (msg.type) {
        case "agents":
          setAgents(msg.agents);
          break;
        case "skills":
          setSkills(msg.skills);
          break;
        case "message":
          if (activeSession && msg.ctxId === activeSession.id) {
            handleStreamEvent(msg);
            // Reset sentText when any new message arrives from agent
            if (msg.message.role === "assistant") {
              setSentText(null);
            }
          }
          break;
        case "message_start":
          if (activeSession && msg.ctxId === activeSession.id) {
            handleStreamEvent(msg);
          }
          break;
        case "thinking_delta":
          if (activeSession && msg.ctxId === activeSession.id) {
            handleStreamEvent(msg);
          }
          break;
        case "delta":
          if (activeSession && msg.ctxId === activeSession.id) {
            handleStreamEvent(msg);
          }
          break;
        case "assistant_end":
          if (activeSession && msg.ctxId === activeSession.id) {
            handleStreamEvent(msg);
            setSentText(null);
          }
          break;
        case "run_start":
          if (activeSession && msg.ctxId === activeSession.id) {
            setRunningAgentId(msg.agentId);
          }
          break;
        case "run_end":
          if (activeSession && msg.ctxId === activeSession.id) {
            setRunningAgentId(null);
          }
          break;
        case "run_state": {
          // Синхронизация статуса агентов при подключении нового клиента
          if (!activeSession) break;
          const isActive = (msg.actives ?? []).some((a) => a.ctxId === activeSession.id);
          if (isActive && !runningAgentId) {
            // Агент занят, но мы не получили run_start — устанавливаем статус
            setRunningAgentId(activeSession.agentId);
          } else if (!isActive && runningAgentId) {
            // Агент свободен, но мы не получили run_end — сбрасываем статус
            setRunningAgentId(null);
          }
          break;
        }
        case "handoff_pending":
          if (activeSession && msg.ctxId === activeSession.id) {
            setPendingHandoff(msg.handoff);
          }
          break;
        case "handoff_cancelled":
          if (activeSession && msg.ctxId === activeSession.id) {
            setPendingHandoff(null);
          }
          break;
        case "handoff":
          if (activeSession && msg.ctxId === activeSession.id) {
            setPendingHandoff(null);
          }
          break;
        case "context_loaded":
          if (activeSession && msg.context?.id === activeSession.id) {
            replaceMessages(msg.messages);
          }
          break;
        case "training_session_reopened":
          // Сессия переоткрыта — обновляем список
          loadSessions();
          break;
        case "error":
          setError(msg.message);
          if (errTimerRef.current) clearTimeout(errTimerRef.current);
          errTimerRef.current = setTimeout(() => setError(null), 5000);
          break;
      }
    },
    [handleStreamEvent, replaceMessages, loadSessions]
  );

  // WP-13: общий сокет App — отдельного WS-соединения у страницы больше нет.
  // Подписка через api.subscribe; latest-ref снимает staleness без переподписок.
  const handleMsgRef = useRef(handleMsg);
  handleMsgRef.current = handleMsg;
  useEffect(() => api.subscribe((msg) => handleMsgRef.current(msg)), [api]);

  // Load messages for active session
  const activeSessionId = activeSession?.id ?? null;
  useEffect(() => {
    if (!activeSessionId) {
      replaceMessages([]);
      return;
    }
    api.send({ type: "load_context", ctxId: activeSessionId });
  }, [activeSessionId, api, replaceMessages]);

  // Close menu on outside click
  useEffect(() => {
    if (!menu) return;
    const handler = () => setMenu(null);
    document.addEventListener("click", handler);
    return () => document.removeEventListener("click", handler);
  }, [menu]);

  // Handle context_loaded — обработан в handleMsg (depsRef-паттерн, WP-G/H1)

  const agentName = useCallback(
    (id: string) => agents.find((a) => a.id === id)?.name ?? id,
    [agents]
  );

  const currentAgentId = activeSession?.agentId ?? urlAgentId;
  const currentAgent = agents.find((a) => a.id === currentAgentId);

  // Create new session
  const handleCreateSession = async () => {
    if (!currentAgentId) return;
    try {
      const session = await createTrainingSession(currentAgentId);
      window.location.hash = `#/training/${session.id}`;
    } catch (e) {
      alert(`Ошибка создания сессии: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Select session
  const handleSelectSession = (s: TrainingSession) => {
    window.location.hash = `#/training/${s.id}`;
  };

  // Close session
  const handleCloseSession = async () => {
    if (!activeSession) return;
    try {
      await completeTrainingSession(activeSession.id);
      // Reload sessions list to reflect completion status
      loadSessions();
    } catch (e) {
      console.error("Failed to complete session:", e);
    }
  };

  const contextMeta: ContextMeta | null = activeSession
    ? {
        id: activeSession.id,
        name: activeSession.title ?? `Обучение: ${agentName(currentAgentId!)}`,
        createdAt: activeSession.createdAt,
        activeAgentId: currentAgentId!,
        handoffs: [],
        lastMessageAt: activeSession.updatedAt ?? activeSession.createdAt,
      }
    : null;

  return (
    <div className="flex h-dvh flex-col bg-slate-950 text-slate-100">
      {/* Header */}
      <header className="flex items-center gap-2 border-b border-slate-800 px-3 py-3 sm:gap-3 sm:px-6">
        <button
          onClick={() => onBack(currentAgentId ?? undefined)}
          className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm hover:bg-slate-700"
        >
          ← Редактор агентов
        </button>
        {currentAgent && (
          <div className="flex items-center gap-2">
            <span className="hidden text-lg font-semibold sm:block">
              🎓 Обучение: {currentAgent.name}
            </span>
            <span className="text-sm text-slate-400">{runningAgentId ? "занят" : "свободен"}</span>
          </div>
        )}
        {error && <span className="ml-auto text-sm text-red-400">{error}</span>}
      </header>

      {/* Body */}
      <div className="flex flex-1 overflow-hidden">
        {/* Left sidebar: sessions list */}
        <aside
          className="relative flex w-72 flex-col shrink-0 border-r border-slate-800 bg-slate-900/50"
          style={{ height: "100%" }}
        >
          <h2 className="mb-2 text-xs font-medium uppercase tracking-wide text-slate-500">
            Сессии обучения ({sessions.length})
          </h2>
          <div className="flex-1 overflow-y-auto p-3 space-y-1">
            {(() => {
              let lastDay = "";
              return sessions.map((s) => {
                const dayKey = new Date(s.createdAt).toDateString();
                const dayHeader = dayKey !== lastDay;
                lastDay = dayKey;
                return (
                  <Fragment key={s.id}>
                    {dayHeader && (
                      <div className="my-3 px-3 text-center text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                        {fmtDay(s.createdAt)}
                      </div>
                    )}
                    <div
                      title={
                        sessionSizes[s.id] != null
                          ? `sessions/${s.id} (${formatBytes(sessionSizes[s.id])})`
                          : `sessions/${s.id}`
                      }
                      onClick={() => handleSelectSession(s)}
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        setRenamingSessionId(s.id);
                        setRenameValue(s.name ?? "");
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                        setMenu({ sessionId: s.id, x: rect.right - 180, y: rect.bottom + 4 });
                      }}
                      className={`group flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm transition-colors ${
                        activeSession?.id === s.id
                          ? "bg-slate-700/60 text-white"
                          : "text-slate-300 hover:bg-slate-800"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        {renamingSessionId === s.id ? (
                          <input
                            autoFocus
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={async (e) => {
                              if (e.key === "Enter") {
                                const name = renameValue.trim();
                                if (name) {
                                  try {
                                    await renameTrainingSession(s.id, name);
                                    loadSessions();
                                  } catch (err) {
                                    console.error("Rename failed:", err);
                                  }
                                }
                                setRenamingSessionId(null);
                              }
                              if (e.key === "Escape") {
                                setRenamingSessionId(null);
                              }
                            }}
                            onBlur={async () => {
                              const name = renameValue.trim();
                              if (name) {
                                try {
                                  await renameTrainingSession(s.id, name);
                                  loadSessions();
                                } catch (err) {
                                  console.error("Rename failed:", err);
                                }
                              }
                              setRenamingSessionId(null);
                            }}
                            className="w-full min-w-0 flex-1 rounded border border-indigo-500 bg-slate-900 px-2 py-1 text-sm text-white outline-none"
                          />
                        ) : (
                          <div className="flex items-center gap-1 truncate font-medium text-xs">
                            {s.completed && <span title="Завершённая сессия">✅</span>}
                            <span className="truncate">
                              {s.name ??
                                `Сессия ${new Date(s.createdAt).toLocaleString("ru-RU", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" })}`}
                            </span>
                          </div>
                        )}
                        <div className="truncate text-[10px] text-slate-500">
                          {new Date(s.createdAt).toLocaleDateString("ru-RU")}
                          {s.completed && " • завершена"}
                        </div>
                      </div>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                          setMenu({ sessionId: s.id, x: rect.left - 180, y: rect.top });
                        }}
                        title="Действия"
                        className="shrink-0 rounded px-1.5 py-1 text-sm text-slate-500 hover:bg-slate-700 hover:text-white opacity-0 transition-opacity group-hover:opacity-100"
                      >
                        ⋮
                      </button>
                    </div>
                  </Fragment>
                );
              });
            })()}
          </div>
          <div className="absolute bottom-0 left-0 right-0 border-t border-slate-800 p-3">
            <button
              onClick={(e) => {
                e.stopPropagation();
                handleCreateSession();
              }}
              disabled={!currentAgentId}
              className="w-full rounded-lg border border-dashed border-slate-600 py-2 text-sm text-slate-300 hover:border-emerald-500 hover:text-emerald-300 disabled:opacity-40"
            >
              + Новая сессия
            </button>
          </div>

          {/* Context menu for training sessions */}
          {menu &&
            createPortal(
              <div
                className="fixed z-50 w-[180px] rounded-lg border border-slate-700 bg-slate-900/95 shadow-xl backdrop-blur"
                style={{ left: menu.x, top: menu.y }}
              >
                <button
                  onClick={async () => {
                    setMenu(null);
                    const s = sessions.find((x) => x.id === menu.sessionId);
                    if (s) {
                      setActiveSession(s);
                      handleSelectSession(s);
                    }
                  }}
                  className="block w-full px-3 py-2 text-left text-sm text-slate-200 hover:bg-slate-700 first:rounded-t-lg"
                >
                  Открыть
                </button>
                <button
                  onClick={() => {
                    setMenu(null);
                    const s = sessions.find((x) => x.id === menu.sessionId);
                    if (s) {
                      setRenamingSessionId(s.id);
                      setRenameValue(s.name ?? "");
                    }
                  }}
                  className="block w-full px-3 py-2 text-left text-sm text-slate-200 hover:bg-slate-700"
                >
                  Переименовать
                </button>
                <button
                  onClick={async () => {
                    setMenu(null);
                    const s = sessions.find((x) => x.id === menu.sessionId);
                    if (s) {
                      setActiveSession(s);
                      try {
                        await completeTrainingSession(s.id);
                        loadSessions();
                      } catch (e) {
                        console.error("Failed to complete:", e);
                      }
                    }
                  }}
                  className="block w-full px-3 py-2 text-left text-sm text-slate-200 hover:bg-slate-700"
                >
                  Завершить
                </button>
                <div className="h-px bg-slate-700 my-1" />
                <button
                  onClick={async () => {
                    setMenu(null);
                    const s = sessions.find((x) => x.id === menu.sessionId);
                    if (!s || !confirm("Удалить сессию? История будет удалена.")) return;
                    try {
                      await deleteTrainingSession(s.id);
                    } catch (e) {
                      console.error("Failed to delete session:", e);
                      setError(`Не удалось удалить сессию: ${e instanceof Error ? e.message : String(e)}`);
                      return;
                    }
                    // WP-G/M7: логика выбора следующей сессии — ЧИСТАЯ, до setSessions.
                    // Раньше внутри setSessions-апдейтера вызывались setActiveSession и
                    // мутация window.location.hash (side-effects в updater'е).
                    // WP-R2f#3: список берём из sessionsRef (свежий снапшот), а не из
                    // closure рендера меню; переход по hash — только если целевой hash
                    // отличается от текущего (иначе hashchange/loadSessions не нужны —
                    // состояние уже выставлено явно); перед навигацией ставим флаг
                    // явного выбора, чтобы priority-логика последующего loadSessions
                    // не перетянула активную сессию на другую.
                    const remaining = sessionsRef.current.filter((x) => x.id !== s.id);
                    const next =
                      remaining.length === 0
                        ? null
                        : remaining.find((x) => x.status !== "completed") ?? remaining[0];
                    setSessions(remaining);
                    setActiveSession(next);
                    const targetHash = next
                      ? `#/training/${next.id}`
                      : currentAgentId
                        ? `#/training/${currentAgentId}`
                        : "#/agents";
                    if (window.location.hash !== targetHash) {
                      explicitSelectRef.current = next?.id ?? null;
                      window.location.hash = targetHash;
                    }
                  }}
                  className="block w-full px-3 py-2 text-left text-sm text-red-400 hover:bg-slate-700 last:rounded-b-lg"
                >
                  Удалить сессию
                </button>
              </div>,
              document.body
            )}
        </aside>

        {/* Right: chat */}
        <main className="flex flex-1 flex-col min-w-0">
          {contextMeta ? (
            <ChatComponent
              ctxId={contextMeta.id}
              context={contextMeta}
              agents={agents}
              api={api}
              messages={messages}
              runningAgentId={runningAgentId}
              pending={pendingHandoff}
              skills={skills}
              appliedSkills={[]}
              input={input}
              onInputChange={setInput}
              sentText={sentText}
              setSentText={setSentText}
              attachedFiles={attachedFiles}
              setAttachedFiles={setAttachedFiles}
              onAddFiles={(files) => readFilesAsAttached(files, (f) => setAttachedFiles((prev) => [...prev, f]))}
              onSend={(text, files) => {
                // QA-fixes#1/#3: 📎 был noop, а files слались в старом UI-формате —
                // тот же путь, что и в главном чате (wire-контракт {filename, content}).
                // iter4 #4/W1: SendResult пробрасывается в useChatSend (evictedOlder ≠ lost).
                return api.send({ type: "message", ctxId: contextMeta.id, text, files: toWsFiles(files) });
              }}
              onApplySkills={() => {}}
              onCancelHandoff={() => api.send({ type: "cancel_handoff", ctxId: contextMeta.id })}
              onAbort={() => api.send({ type: "abort", ctxId: contextMeta.id })}
              onClose={handleCloseSession}
              showAgentInfo={true}
              notify={notify}
            />
          ) : sessions.length > 0 ? (
            <div className="flex flex-1 items-center justify-center p-4">
              <p className="text-slate-500">Выберите сессию обучения слева или создайте новую</p>
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center">
              <p className="text-lg font-medium text-slate-300">
                У агента пока нет обучающих сессий
              </p>
              <p className="text-sm text-slate-500">
                Создайте первую сессию, чтобы начать обучение через диалог
              </p>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
