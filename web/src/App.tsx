import { useCallback, useEffect, useRef, useState } from "react";
import "highlight.js/styles/atom-one-dark.css";
import type { AgentInfo, ClientApi, ContextMeta, Handoff, PlanStep, SkillInfo } from "./api";
import { apiFetch, describeError, errorFromResponse, useServer, fetchContextSizes } from "./api";
import AgentEditor from "./AgentEditor";
import SettingsPage from "./SettingsPage";
import SkillsPage from "./SkillsPage";
import LearningPage from "./LearningPage";
import MistakesPage from "./MistakesPage";
import { Sidebar } from "./components/Sidebar";
import { ChatComponent } from "./components/ChatComponent";
import { RecoveryHistoryModal } from "./components/RecoveryHistoryModal";
import { PlanEditorModal } from "./components/PlanEditorModal";
import { Lightbox } from "./components/Lightbox";
import { ToastContainer, useToasts } from "./components/Toast";
import { readFilesAsAttached, toWsFiles } from "./components/InputArea";
// WP-13: WS-обработка и состояние вынесены из App — здесь только оркестрация.
import { useMessageStreamer } from "./hooks/useMessageStreamer";
import { useServerMessages } from "./hooks/useServerMessages";
import { useRecoveryState } from "./hooks/useRecoveryState";
import { usePlansState } from "./hooks/usePlansState";
import { useArchiveState } from "./hooks/useArchiveState";
import { useContextRenaming } from "./hooks/useContextRenaming";
import { useErrorOverlay } from "./hooks/useErrorOverlay";
import { downloadUrl } from "./utils/download";
import { planProgressOf, setStepStatusInTree, stepStatusAt } from "./utils/plan";

// ─── Hash routing ────────────────────────────────────────────────────────────────
/** Нормализация «главного» хэша: `#/` (закладка/ссылка) ≡ пустой хэш. Без этого
 *  isMainView ложно → message_received не сбрасывает sentText → композер
 *  блокируется навсегда (браузерный QA-находка волны S3). */
function normalizeHash(h: string): string {
  return h === "#/" ? "" : h;
}

function useHashRoute(): string {
  const [hash, setHash] = useState(normalizeHash(window.location.hash));
  useEffect(() => {
    const fn = () => setHash(normalizeHash(window.location.hash));
    window.addEventListener("hashchange", fn);
    return () => window.removeEventListener("hashchange", fn);
  }, []);
  return hash;
}

// ─── Main App ────────────────────────────────────────────────────────────────────
export default function App() {
  const route = useHashRoute();

  // ─── Состояние: чат и UI остаются в App ───────────────────────────────────────
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  const [contexts, setContexts] = useState<ContextMeta[]>([]);
  const [activeCtx, setActiveCtx] = useState<ContextMeta | null>(null);
  /** WP-13: общий стример (delta/thinking_delta/assistant_end) вместо копий логики. */
  const streamer = useMessageStreamer();
  /** Активные цепочки: chatId → agentId. Разные чаты работают параллельно. */
  const [runnings, setRunnings] = useState<Record<string, string>>({});
  /** Чаты, ожидающие освобождения занятого агента: chatId → agentId. */
  const [waitingAgents, setWaitingAgents] = useState<Record<string, string>>({});
  /** Для компонентов, ожидающих «текущий» статус активного чата. */
  const running =
    activeCtx && runnings[activeCtx.id]
      ? { ctxId: activeCtx.id, agentId: runnings[activeCtx.id] }
      : null;
  const [pending, setPending] = useState<Handoff | null>(null);
  const [input, setInput] = useState("");
  const [sentText, setSentText] = useState<string | null>(null);
  const [attachedFiles, setAttachedFiles] = useState<
    { name: string; mediaType: string; data: string; size: number }[]
  >([]);
  const [lightbox, setLightbox] = useState<string | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [appliedSkills, setAppliedSkills] = useState<string[]>([]);
  const [contextSizes, setContextSizes] = useState<Record<string, number>>({});
  // Modal state
  const [recoveryModalOpen, setRecoveryModalOpen] = useState(false);
  const [planEditorOpen, setPlanEditorOpen] = useState(false);

  // ─── Состояние: вынесено в хуки (WP-13 блок 3) ────────────────────────────────
  const renaming = useContextRenaming();
  const errorOverlay = useErrorOverlay();
  const archive = useArchiveState();
  const recovery = useRecoveryState();
  const plans = usePlansState();
  // Стабильный селектор (usePlansState возвращает его через useCallback) —
  // чтобы handlePlanStepStatus не тянул весь `plans` в deps (eslint #11).
  const { patchSteps } = plans;
  /** WP-R2d/#11: снапшот plans на момент ПОСЛЕДНЕГО РЕНДЕРА — и optimistic-патч,
   * и откат (handlePlanStepStatus) читают ТЕКУЩЕЕ дерево из ref, а не из stale-closure.
   * #13: присваивание в useEffect (после коммита) — concurrent-safe: ref всегда
   * отражает последний рендеренный plans; effect отрабатывает до любого клика. */
  const plansRef = useRef(plans);
  useEffect(() => {
    plansRef.current = plans;
  }, [plans]);

  const { toasts, notify, dismiss } = useToasts();

  // Refs
  const apiRef = useRef<ClientApi | null>(null);
  const activeCtxIdRef = useRef<string | null>(null);
  activeCtxIdRef.current = activeCtx?.id ?? null;

  // useCallback — чтобы memo(MessageRow) работал: идентичность колбэков стабильна
  const agentName = useCallback(
    (id: string) => agents.find((a) => a.id === id)?.name ?? id,
    [agents]
  );

  // ─── WS message handler: таблица обработчиков вместо switch (WP-13) ───────────
  const handle = useServerMessages({
    send: (msg) => apiRef.current?.send(msg),
    getActiveCtxId: () => activeCtx?.id ?? null,
    isMainView: route === "" || route === "#",
    getContextName: (ctxId) => contexts.find((c) => c.id === ctxId)?.name ?? ctxId,
    getAgentName: agentName,
    notify,
    streamer,
    recovery,
    plans,
    archive,
    pushError: errorOverlay.push,
    setAgents,
    setSkills,
    setAppliedSkills,
    setContexts,
    setActiveCtx,
    setRunnings,
    setWaitingAgents,
    setPending,
    setMessageReceipt: () => {
      setSentText(null);
      setInput("");
    },
  });

  // Ресинхронизация после реконнекта WS (WP-11): заново запрашиваем активный контекст
  // (история + частичный стрим). agents/skills/contexts/run_state сервер сам пушит при connect.
  const handleWsReconnect = useCallback(() => {
    const ctxId = activeCtxIdRef.current;
    if (ctxId) apiRef.current?.send({ type: "load_context", ctxId });
  }, []);

  const api = useServer(handle, handleWsReconnect);
  apiRef.current = api;

  // ─── Размеры директорий контекстов (для тултипов в сайдбаре) ─────────────
  const ctxIdsKey = contexts.map((c) => c.id).join(",");
  useEffect(() => {
    let cancelled = false;
    const refresh = () =>
      fetchContextSizes().then((s) => {
        if (!cancelled) setContextSizes(s);
      });
    refresh();
    // файлы в контекстах растут во время работы агентов — обновляем раз в 10 сек.
    // WP-G/L9: на скрытой вкладке поллинг поставлен на паузу (visibilitychange —
    // следующий тик просто пропустит fetch).
    const t = setInterval(() => {
      if (!document.hidden) refresh();
    }, 10000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [ctxIdsKey]);

  // ─── Actions ───────────────────────────────────────────────────────────────────
  const loadContext = (ctxId: string) => {
    api.send({ type: "load_context", ctxId });
    setSidebarOpen(false);
  };

  const addFiles = useCallback((files: FileList | File[]) => {
    readFilesAsAttached(files, (f) => setAttachedFiles((prev) => [...prev, f]));
  }, []);

  const renameContext = () => {
    const name = renaming.renameValue.trim();
    if (renaming.renamingCtx && name)
      api.send({ type: "rename_context", ctxId: renaming.renamingCtx, name });
    renaming.cancel();
  };

  // Прогресс плана — общий util (дедуп с PlanEditorModal, WP-G/M3)
  const planProgress = planProgressOf(plans.plans[activeCtx?.id ?? ""] ?? null);

  // ─── Навыки ─────────────────────────────────────────────────────────────
  const applySkills = (ids: string[]) => {
    if (!activeCtx || ids.length === 0) return;
    api.send({ type: "apply_skills", ctxId: activeCtx.id, skills: ids });
  };

  // ─── Archive download ─────────────────────────────────────────────────────────
  const onPrepareArchive = (ctxId: string) => {
    const st = archive.statuses[ctxId];
    if (st?.state === "ready" && st.url) {
      downloadUrl(st.url);
    } else if (st?.state === "queued" || st?.state === "preparing") {
      notify("Архив уже готовится…");
    } else {
      apiRef.current?.send({ type: "prepare_archive", ctxId });
    }
  };

  const onDownloadArchive = (ctxId: string) => {
    const st = archive.statuses[ctxId];
    if (st?.state === "ready" && st.url) downloadUrl(st.url);
  };

  // ─── Plan editor: апдейт статуса шага (WP-G/M3) ──────────────────────────
  // REST POST .../steps/:stepId/status → сервер шлёт plan_updated → plans.reload.
  // Optimistic UI: чекбокс отвечает мгновенно; при ошибке — откат снапшота + тост.
  const handlePlanStepStatus = useCallback(
    async (stepId: string, status: PlanStep["status"]) => {
      if (!activeCtx) return;
      const ctxId = activeCtx.id;
      // #11: оптимистичный патч применяем к СВЕЖЕМУ дереву из plansRef, а не к
      // pre-request снапшоту из closure: конкурентный plan_updated между рендером и
      // кликом не перезапишется старым деревом (симметрично rollback-пути ниже).
      const plan = plansRef.current.plans[ctxId];
      const prevStatus = plan ? stepStatusAt(plan.steps ?? [], stepId) : undefined;
      if (!plan || !prevStatus) return;
      if (prevStatus === status) return;
      patchSteps(ctxId, setStepStatusInTree(plan.steps ?? [], stepId, status));
      try {
        const res = await apiFetch(
          `/api/contexts/${encodeURIComponent(ctxId)}/plans/${encodeURIComponent(plan.id)}` +
            `/steps/${encodeURIComponent(stepId)}/status`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status }),
          }
        );
        if (!res.ok) throw new Error(await errorFromResponse(res));
      } catch (e) {
        // WP-R2d: откат optimistic-обновления — против ТЕКУЩЕГО дерева (ref-снапшот),
        // а не stale `plan.steps` из closure: за время pending-запроса plan_updated мог
        // принести чужие успешные правки — стэкование их затирало бы. Ставим назад
        // ТОЛЬКО статус нашего шага, остальное дерево остаётся текущим.
        const current = plansRef.current.plans[ctxId];
        if (current && current.id === plan.id) {
          patchSteps(ctxId, setStepStatusInTree(current.steps ?? [], stepId, prevStatus));
        }
        notify(`Не удалось обновить статус шага: ${describeError(e)}`, { sticky: true });
      }
    },
    // #11: дерево планов читается через plansRef — `plans` в deps больше не нужен,
    // callback стабилен между обновлениями plan_updated (patchSteps сам стабилен).
    [activeCtx, notify, patchSteps]
  );

  // ─── QA-fixes#2: тосты + WS-error-оверлей видимы на ВСЕХ роутах ──────────────
  // Раньше рендерились только в главном return — на #/agents, #/settings, #/skills,
  // #/training, #/mistakes серверные {type:"error"} события (обработчик есть в
  // useServerMessages → pushError) уходили в невидимый стейт. Общий слой фидбэка.
  const wsFeedback = (
    <>
      <ToastContainer toasts={toasts} onDismiss={dismiss} />
      {errorOverlay.errors.length > 0 && (
        <div className="fixed bottom-4 right-4 z-50 flex flex-col gap-2">
          {errorOverlay.errors.map((err) => (
            <div
              key={err.id}
              className="rounded-lg bg-red-600 px-4 py-3 text-sm font-medium text-white shadow-lg"
            >
              {err.text}
            </div>
          ))}
        </div>
      )}
    </>
  );

  // ─── Agent Editor / Settings routes (after all hooks — Rules of Hooks) ─────────
  if (route === "#/agents") {
    return (
      <>
        <AgentEditor
          onBack={() => {
            window.location.hash = "";
          }}
        />
        {wsFeedback}
      </>
    );
  }
  if (route === "#/settings") {
    return (
      <>
        <SettingsPage
          onBack={() => {
            window.location.hash = "";
          }}
          busyCount={Object.keys(runnings).length}
        />
        {wsFeedback}
      </>
    );
  }
  if (route === "#/skills") {
    return (
      <>
        <SkillsPage
          onBack={() => {
            window.location.hash = "";
          }}
        />
        {wsFeedback}
      </>
    );
  }
  if (route.startsWith("#/training/")) {
    return (
      <>
        <LearningPage
          api={api}
          notify={notify}
          onBack={(_agentId) => {
            window.location.hash = "#/agents";
          }}
        />
        {wsFeedback}
      </>
    );
  }
  if (route.startsWith("#/mistakes/")) {
    const analyzedCtxId = route.replace("#/mistakes/", "");
    return (
      <>
        <MistakesPage analyzedCtxId={analyzedCtxId} api={api} agents={agents} notify={notify} />
        {wsFeedback}
      </>
    );
  }

  // ─── Render ────────────────────────────────────────────────────────────────────
  return (
    <div className="flex h-dvh bg-slate-950 text-slate-200">
      {/* Sidebar */}
      <Sidebar
        contexts={contexts}
        agents={agents}
        activeCtx={activeCtx}
        runningCtxIds={Object.keys(runnings)}
        renamingCtx={renaming.renamingCtx}
        renameValue={renaming.renameValue}
        sidebarOpen={sidebarOpen}
        archiveStatus={archive.statuses}
        contextSizes={contextSizes}
        onSidebarClose={() => setSidebarOpen(false)}
        onCreateContext={() => api.send({ type: "create_context", name: "Новый чат" })}
        onSelectContext={loadContext}
        onDeleteContext={(id) => {
          if (confirm(`Удалить контекст "${contexts.find((c) => c.id === id)?.name}"?`))
            api.send({ type: "delete_context", ctxId: id });
        }}
        onRenameStart={(id) => renaming.startRename(id, contexts.find((c) => c.id === id)?.name ?? "")}
        onRenameChange={renaming.setRenameValue}
        onRenameConfirm={renameContext}
        onRenameCancel={renaming.cancel}
        onPrepareArchive={onPrepareArchive}
        onDownloadArchive={onDownloadArchive}
        agentName={agentName}
      />

      {/* Chat */}
      <main className="relative flex min-w-0 flex-1 flex-col">
        {activeCtx ? (
          <ChatComponent
            ctxId={activeCtx.id}
            context={activeCtx}
            agents={agents}
            api={api}
            messages={streamer.messages}
            runningAgentId={running?.agentId ?? null}
            pending={pending}
            waitingAgentId={waitingAgents[activeCtx.id] ?? null}
            recoveryCount={recovery.counts[activeCtx.id] ?? 0}
            planProgress={planProgress}
            onOpenPlanEditor={() => setPlanEditorOpen(true)}
            skills={skills}
            appliedSkills={appliedSkills}
            input={input}
            onInputChange={setInput}
            sentText={sentText}
            setSentText={setSentText}
            attachedFiles={attachedFiles}
            setAttachedFiles={setAttachedFiles}
            onAddFiles={addFiles}
            onSend={(text, files) => {
              // QA-fixes#1: UI AttachedFile → ws-контракт {filename, content} (ws-validation.ts).
              // iter4 #4/W1: SendResult пробрасывается в useChatSend (evictedOlder ≠ lost).
              return api.send({ type: "message", ctxId: activeCtx.id, text, files: toWsFiles(files) });
            }}
            onApplySkills={applySkills}
            onCancelHandoff={() => api.send({ type: "cancel_handoff", ctxId: activeCtx.id })}
            onAbort={() => api.send({ type: "abort", ctxId: activeCtx.id })}
            onOpenSidebar={() => setSidebarOpen(true)}
            onOpenRecoveryModal={() => setRecoveryModalOpen(true)}
            notify={notify}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center p-4">
            <div className="text-center">
              <p className="text-3xl">🤖</p>
              <p className="mt-3 text-sm text-slate-400 sm:text-base">
                <span className="hidden sm:inline">
                  Выбери контекст задачи слева или создай новый
                </span>
                <span className="sm:hidden">Открой меню ☰ и выбери контекст</span>
              </p>
              <button
                onClick={() => setSidebarOpen(true)}
                className="mt-4 rounded-lg bg-indigo-600 px-4 py-2 text-sm text-white hover:bg-indigo-500 sm:hidden"
              >
                Открыть меню
              </button>
            </div>
          </div>
        )}
      </main>

      {/* Recovery History Modal */}
      {activeCtx && (
        <RecoveryHistoryModal
          isOpen={recoveryModalOpen}
          onClose={() => setRecoveryModalOpen(false)}
          history={recovery.histories[activeCtx.id] ?? []}
          agentName={agentName}
        />
      )}

      {/* Plan Editor Modal */}
      {activeCtx && (
        <PlanEditorModal
          isOpen={planEditorOpen}
          onClose={() => setPlanEditorOpen(false)}
          plan={plans.plans[activeCtx.id]}
          onStatusChange={handlePlanStepStatus}
        />
      )}

      {/* Lightbox */}
      {lightbox && <Lightbox url={lightbox} onClose={() => setLightbox(null)} />}

      {/* QA-fixes#2: тосты + WS-error-оверлей (общий слой, тот же что на других роутах) */}
      {wsFeedback}
    </div>
  );
}