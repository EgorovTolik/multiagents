/**
 * Глобальный мьютекс агентов: в любой момент времени один агент выполняет ход только в одном чате.
 * Другие сообщения от этого агента — в очередь с ожиданием (FIFO).
 */
import type { ServerToClientMessage } from "./ws-types";

export type AgentEmit = (msg: ServerToClientMessage) => void;

interface Waiter {
  ctxId: string;
  /** resolve(true) — владение получено; resolve(false) — waiter отменён (владения нет). */
  resolve: (acquired: boolean) => void;
}

export class MutexManager {
  /** Чат → агент: агент выполняет ход (жёсткий лимит 1 на агента по всем чатам). */
  private acquiredAgents = new Map<string, string>();
  /** Очередь ждущих на каждого агента. */
  private agentWaiters = new Map<string, Waiter[]>();

  constructor(private emit: AgentEmit) {}

  /**
   * Забрать очередь на агента. Если агент занят в другом чате — ждём (FIFO на агента).
   * @returns true — владение агентом получено; false — waiter отменён через cancelContextWaiters
   * (abort/delete_context), владение НЕ получено.
   */
  acquireAgent(agentId: string, ctxId: string): Promise<boolean> {
    if (!this.acquiredAgents.has(agentId)) {
      this.acquiredAgents.set(agentId, ctxId);
      return Promise.resolve(true);
    }
    const waiters = this.agentWaiters.get(agentId) ?? [];
    this.agentWaiters.set(agentId, waiters);
    return new Promise<boolean>((resolve) => {
      // Цепочка стоит: агент занят в другом чате — показываем ожидание в UI
      this.emit({ type: "chain_waiting", ctxId, agentId });
      waiters.push({ ctxId, resolve });
    });
  }

  /**
   * Отменить всех ожидающих waiter'ов контекста во всех очередях агентов
   * (abort / delete_context). Отменённый waiter резолвится false — работа не
   * стартует, владение мьютексом не получает. Возвращает true, если был
   * отменён хотя бы один waiter.
   *
   * WP-R3d (#27): на каждого отменённого waiter'а эмитится
   * `agent_wait_cancelled` — иначе клиентское состояние chain_waiting (отправленное
   * при постановке в очередь) могло залипнуть: resolve(false) без события UI не
   * узнавал об отмене. Событие additive — фронт его пока игнорирует.
   */
  cancelContextWaiters(ctxId: string): boolean {
    let cancelled = false;
    for (const [agentId, waiters] of [...this.agentWaiters]) {
      const kept = waiters.filter((w) => w.ctxId !== ctxId);
      if (kept.length === waiters.length) continue;
      cancelled = true;
      for (const w of waiters) {
        if (w.ctxId === ctxId) {
          w.resolve(false);
          this.emit({ type: "agent_wait_cancelled", ctxId: w.ctxId, agentId });
        }
      }
      if (kept.length > 0) {
        this.agentWaiters.set(agentId, kept);
      } else {
        this.agentWaiters.delete(agentId);
      }
    }
    return cancelled;
  }

  /** Освободить агента: передать владение следующему ждущему или снять полностью. */
  releaseAgent(agentId: string): void {
    const waiters = this.agentWaiters.get(agentId) ?? [];
    if (waiters.length > 0) {
      const next = waiters.shift()!;
      this.acquiredAgents.set(agentId, next.ctxId);
      next.resolve(true);
    } else {
      this.acquiredAgents.delete(agentId);
    }
  }

  /** Какие агенты сейчас заняты (для диагностики). */
  getAcquiredAgents(): Map<string, string> {
    return new Map(this.acquiredAgents);
  }
}