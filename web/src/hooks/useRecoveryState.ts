import { useCallback, useState } from "react";
import type { ContextMeta, ServerMsg } from "../api";
import type { RecoveryEntry } from "../components/RecoveryHistoryModal";

export interface RecoveryStateApi {
  /** ctxId → число завершённых восстановлений цепочки. */
  counts: Record<string, number>;
  /** ctxId → журнал событий восстановления (для RecoveryHistoryModal). */
  histories: Record<string, RecoveryEntry[]>;
  /** Инициализация счётчиков из context.json (событие `contexts`). */
  initFromContexts: (contexts: ContextMeta[]) => void;
  setCount: (ctxId: string, count: number) => void;
  recordStarted: (msg: Extract<ServerMsg, { type: "recovery_started" }>) => void;
  recordDecision: (msg: Extract<ServerMsg, { type: "recovery_decision" }>) => void;
  recordCompleted: (msg: Extract<ServerMsg, { type: "recovery_completed" }>) => void;
}

function appendEntry(
  histories: Record<string, RecoveryEntry[]>,
  ctxId: string,
  entry: RecoveryEntry
): Record<string, RecoveryEntry[]> {
  return { ...histories, [ctxId]: [...(histories[ctxId] ?? []), entry] };
}

/** WP-13: состояние recovery (счётчики + история событий) вынесено из App. */
export function useRecoveryState(): RecoveryStateApi {
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [histories, setHistories] = useState<Record<string, RecoveryEntry[]>>({});

  const initFromContexts = useCallback((contexts: ContextMeta[]) => {
    const next: Record<string, number> = {};
    for (const ctx of contexts) {
      if (ctx.recoveryCount) next[ctx.id] = ctx.recoveryCount;
    }
    setCounts(next);
  }, []);

  const setCount = useCallback((ctxId: string, count: number) => {
    setCounts((prev) => ({ ...prev, [ctxId]: count }));
  }, []);

  const recordStarted = useCallback(
    (msg: Extract<ServerMsg, { type: "recovery_started" }>) => {
      setHistories((h) =>
        appendEntry(h, msg.ctxId, {
          ts: Date.now(),
          event: "started",
          brokenAgent: msg.brokenAgent,
          attempt: msg.attempt,
          maxAttempts: msg.maxAttempts,
        })
      );
    },
    []
  );

  const recordDecision = useCallback(
    (msg: Extract<ServerMsg, { type: "recovery_decision" }>) => {
      setHistories((h) =>
        appendEntry(h, msg.ctxId, {
          ts: Date.now(),
          event: "decision",
          decision: msg.decision,
          targetAgent: msg.targetAgent,
        })
      );
    },
    []
  );

  const recordCompleted = useCallback(
    (msg: Extract<ServerMsg, { type: "recovery_completed" }>) => {
      setHistories((h) =>
        appendEntry(h, msg.ctxId, {
          ts: Date.now(),
          event: "completed",
          success: msg.success,
          reason: msg.reason,
        })
      );
    },
    []
  );

  return { counts, histories, initFromContexts, setCount, recordStarted, recordDecision, recordCompleted };
}