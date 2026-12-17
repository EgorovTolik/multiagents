import { ORCHESTRATOR_ID, CHAIN_ROUTER_ID } from "./recovery.js";
import type { ContextStore, ContextMeta, Handoff, Message } from "./context-store";
import type { AgentRegistry } from "./registry";
import type { RecoveryEngine } from "./recovery.js";
import type { RecoveryConfigService } from "./recovery-config.js";
import type { AgentSessionManager } from "./session-manager.js";
import type { Emit } from "./runner";
import { createLogger } from "./logger.js";

const logger = createLogger("recovery");

export class RecoveryManager {
  private lastEventByCtx = new Map<string, number>();

  constructor(
    private registry: AgentRegistry,
    private store: ContextStore,
    private sessionManager: AgentSessionManager,
    private recoveryEngine: RecoveryEngine,
    private activeByCtx: Map<string, string>,
    // WP-5/H6: единый источник правды вместо собственных копий
    // maxRecoveries/stallTimeoutMs/recoveryMode — изменения из UI применяются live.
    private config: RecoveryConfigService,
    private emit: Emit,
    /** Прокси реального каталога контекста (runner.getCtxDir): work/training/mistakes. */
    private getCtxDir: (ctxId: string) => string,
  ) {}

  /** Регистрация события активности сессии. */
  recordActivity(ctxId: string) {
    this.lastEventByCtx.set(ctxId, Date.now());
  }

  /**
   * Удалить запись активности контекста (WP-5/H4/H5): вызывается при завершении
   * рана и при удалении/дезактивации контекста — иначе записи живут вечно,
   * а старая метка может ложно сработать на свеженачатом ране.
   */
  clearActivity(ctxId: string) {
    this.lastEventByCtx.delete(ctxId);
  }

  /** Проверка зависших сессий и отправка watchdog-событий. */
  checkStalledSessions() {
    const now = Date.now();
    const stallTimeoutMs = this.config.stallTimeoutMs;
    for (const [ctxId, agentId] of this.activeByCtx) {
      const last = this.lastEventByCtx.get(ctxId);
      if (last === undefined) {
        // WP-5/H4: активности ещё не записывали (ран только что начат / запись
        // потеряна) — берём baseline от момента первого наблюдения, чтобы
        // зависание до первого события не оставалось неотслеженным.
        this.lastEventByCtx.set(ctxId, now);
        continue;
      }
      if (now - last < stallTimeoutMs) continue;
      logger.error(`[ctxId:${ctxId}] сессия ${agentId} зависла (нет событий ${stallTimeoutMs / 1000}с), прерываю`);
      const err = { type: "agent_stalled", message: `Агент ${agentId} завис (${stallTimeoutMs / 1000}с без активности)` };
      this.emit({ type: "error", ctxId, message: err.message, error: err });
      this.lastEventByCtx.set(ctxId, now);
      const session = this.sessionManager.getSessionByCtxAndAgent(ctxId, agentId);
      // Как в runner.abort/resetAllSessions: отклонение abort не должно становиться
      // unhandled rejection (уронит процесс / заспамит unhandledRejection).
      void session?.abort().catch((e) => logger.error(`[ctxId:${ctxId}] watchdog session.abort failed:`, e));
    }
  }

  /** Обработка обрыва цепочки после завершения хода агента. */
  async handleChainBreak(
    ctxId: string,
    ctx: ContextMeta,
    agentId: string,
    task: Handoff | undefined,
    doHandoff: (ctxId: string, ctx: ContextMeta, handoff: Handoff, prompt: string) => void,
  ): Promise<boolean> {
    if (!ctx.inChain || agentId === ORCHESTRATOR_ID || ctx.awaitingUser || ctx.aborted) return false;

    const recoveries = ctx.recoveryCount ?? 0;
    const maxRecoveries = this.config.maxRecoveries;
    if (this.recoveryEngine.isRecoveryLimitReached(recoveries)) {
      const sysMsg: Message = { role: "system", text: `⚠️ Цепочка прервалась. Автоматическое восстановление остановлено (${recoveries}/${maxRecoveries}). Отправьте сообщение для продолжения.`, ts: Date.now() };
      this.store.appendMessage(ctxId, sysMsg);
      this.emit({ type: "message", ctxId, message: sysMsg });
      this.emit({ type: "recovery_completed", ctxId, success: false, count: recoveries, reason: `Лимит попыток восстановления (${maxRecoveries})` });
      return true;
    }

    const lastMsg = this.lastAssistantMessage(ctxId, agentId);

    // Notify: recovery started
    this.emit({ type: "recovery_started", ctxId, brokenAgent: agentId, attempt: recoveries + 1, maxAttempts: maxRecoveries });

    // Сначала проверяем незавершённые задачи — это приоритетнее router_fallback
    // (WP-C/M2: первый аргумент — каталог контекста, а не ctxId; иначе legacy-fallback
    // ищет tasks/ относительно cwd сервера и мёртв).
    const incomplete = this.recoveryEngine.detectIncompleteTask(this.getCtxDir(ctxId), agentId, task, ctxId);
    if (incomplete) {
      logger.info(`${ctxId}/${agentId}: незавершённая задача обнаружена, автоматически возвращаю агенту`);
      this.emit({ type: "recovery_decision", ctxId, decision: "auto_recover_incomplete", targetAgent: agentId, reason: "Задача не завершена (нет result-файла)" });
      const handoff: Handoff = { from: "system", to: agentId, reason: "⚠️ Автоматическое восстановление: задача не завершена (нет result-файла)", context: incomplete.context, ts: Date.now() };
      ctx.recoveryCount = recoveries + 1;
      doHandoff(ctxId, ctx, handoff, this.recoveryEngine.buildAutoRecoveryPrompt(agentId, task, lastMsg, incomplete));
      this.emit({ type: "recovery_completed", ctxId, success: true, count: ctx.recoveryCount });
      return true;
    }

    if (agentId === CHAIN_ROUTER_ID) {
      const decision = "router_fallback";
      logger.info(`${ctxId}/${agentId}: маршрутизатор не принял решение — автопередача оркестратору`);
      this.emit({ type: "recovery_decision", ctxId, decision, targetAgent: ORCHESTRATOR_ID, reason: "Маршрутизатор не принял решение" });
      const handoff: Handoff = { from: agentId, to: ORCHESTRATOR_ID, reason: "⚠️ Маршрутизатор не принял решение — автопередача", context: lastMsg ?? "(маршрутизатор не оставил завершённого сообщения)", ts: Date.now() };
      ctx.recoveryCount = recoveries + 1;
      doHandoff(ctxId, ctx, handoff, this.recoveryEngine.buildRouterFallbackPrompt(task, lastMsg));
      this.emit({ type: "recovery_completed", ctxId, success: true, count: ctx.recoveryCount });
      return true;
    }

    if (this.config.recoveryMode === "router_agent" && this.registry.get(CHAIN_ROUTER_ID)) {
      logger.info(`${ctxId}/${agentId}: цепочка прервалась — передача маршрутизатору`);
      this.emit({ type: "recovery_decision", ctxId, decision: "route_to_router", targetAgent: CHAIN_ROUTER_ID, reason: "Цепочка прервалась — разбор маршрута" });
      const handoff: Handoff = { from: agentId, to: CHAIN_ROUTER_ID, reason: "⚠️ Цепочка прервалась — разбор маршрута", context: lastMsg ?? "(агент не оставил завершённого сообщения)", ts: Date.now() };
      ctx.recoveryCount = recoveries + 1;
      doHandoff(ctxId, ctx, handoff, this.recoveryEngine.buildRouterPrompt(ctx, agentId, task, lastMsg, this.getCtxDir));
      this.emit({ type: "recovery_completed", ctxId, success: true, count: ctx.recoveryCount });
      return true;
    }

    logger.info(`${ctxId}/${agentId}: цепочка прервалась — автопроверка оркестратором`);
    this.emit({ type: "recovery_decision", ctxId, decision: "orchestrator_check", targetAgent: ORCHESTRATOR_ID, reason: "Цепочка прервалась — автопроверка" });
    const handoff: Handoff = { from: agentId, to: ORCHESTRATOR_ID, reason: "⚠️ Цепочка прервалась — автопроверка", context: lastMsg ?? "(агент не оставил завершённого сообщения)", ts: Date.now() };
    ctx.recoveryCount = recoveries + 1;
    doHandoff(ctxId, ctx, handoff, this.recoveryEngine.buildRecoveryPrompt(agentId, task, lastMsg));
    this.emit({ type: "recovery_completed", ctxId, success: true, count: ctx.recoveryCount });
    return true;
  }

  /** Поиск последнего завершённого сообщения агента. */
  private lastAssistantMessage(ctxId: string, agentId: string): string | undefined {
    const msgs = this.store.readMessages(ctxId);
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role === "assistant" && m.agentId === agentId && m.text.trim()) return m.text;
    }
    return undefined;
  }
}