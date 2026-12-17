import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SessionManager,
  type AgentSession,
  type AgentSessionEvent,
} from "@earendil-works/pi-coding-agent";

import type { AgentDef, AgentRegistry } from "./registry.js";
import { resolveAgentExcludeTools } from "./registry.js";
import type { ModelRuntimeInstance, PiModel } from "./providers.js";
import type { ContextStore, Message } from "./context-store.js";
import type { PromptBuilder } from "./prompt-builder.js";
import type { SkillInjector } from "./skills-injector.js";
import type { ServerToClientMessage } from "./ws-types.js";
import { buildAgentTools } from "./agent-tools.js";
import { injectRestoredHistory } from "./pi-history.js";
import { createLogger } from "./logger.js";

const logger = createLogger("sessions");

/**
 * Управляет Pi сессиями агентов: создание, кэширование, привязка инструментов.
 */
export class AgentSessionManager {
  private sessions = new Map<string, AgentSession>();
  /**
   * In-flight promise-кэш создания сессий (check-then-act race):
   * параллельные getSession для одного ключа ждут одно и то же создание,
   * а не плодят две сессии (первая утекла бы).
   */
  private inflightCreations = new Map<string, Promise<AgentSession>>();
  private pendingThinking = new Map<string, string>();
  private pendingText = new Map<string, string>();
  private msgIdCounter = new Map<string, number>();
  private currentHandoffId = new Map<string, number>();

  constructor(
    private ctxStore: ContextStore,
    private getCtxDir: (ctxId: string) => string,
    /** Геттер (не значение!): modelRuntime в runner создаётся в init() позже конструктора. */
    private getModelRuntime: () => ModelRuntimeInstance | null,
    private resolveModel: (id?: string) => PiModel | undefined,
    private ensureModelRegistered: (runtime: ModelRuntimeInstance | null, spec: string) => Promise<boolean>,
    private buildTools: typeof buildAgentTools,
    private registry: AgentRegistry,
    private promptBuilder: PromptBuilder,
    private skillInjector: SkillInjector,
    private onSessionEvent: (ctxId: string, agentId: string, ev: AgentSessionEvent) => void,
  ) {}

  /** Получить или создать сессию для агента. */
  async getSession(
    ctxId: string,
    agentId: string,
    def: AgentDef,
    emit: (msg: ServerToClientMessage) => void,
    sharedDir: string,
    agentsDir: string,
    maxHandoffs: number,
    defaultDisabledToolNames: () => Promise<string[]>,
  ): Promise<AgentSession> {
    const key = this.key(ctxId, agentId);
    const existing = this.sessions.get(key);
    if (existing) return existing;
    // Проверка in-flight создания: два параллельных вызова для одного ключа
    // ждут одну сессию, а не создают две (check-then-act race).
    const inflight = this.inflightCreations.get(key);
    if (inflight) return inflight;
    const creation = this.createSession(ctxId, agentId, def, emit, sharedDir, agentsDir, maxHandoffs, defaultDisabledToolNames)
      .finally(() => {
        // Чистим запись только если она всё ещё наша.
        if (this.inflightCreations.get(key) === creation) this.inflightCreations.delete(key);
      });
    this.inflightCreations.set(key, creation);
    return creation;
  }

  /** Фактическое создание сессии pi SDK (вынесено из getSession ради promise-кэша). */
  private async createSession(
    ctxId: string,
    agentId: string,
    def: AgentDef,
    emit: (msg: ServerToClientMessage) => void,
    sharedDir: string,
    agentsDir: string,
    maxHandoffs: number,
    defaultDisabledToolNames: () => Promise<string[]>,
  ): Promise<AgentSession> {
    const key = this.key(ctxId, agentId);

    const ctxDir = this.getCtxDir(ctxId);
    // WP-F/M8: итоговый denylist = серверный дефолт ∪ индивидуальная дельта
    // конфига агента (resolveAgentExcludeTools в registry.ts; док —
    // DEFAULT_AGENT_DISABLED_TOOLS). Раньше дефолт был продублирован в
    // config.json каждого агента; теперь в конфигах только отклонения.
    let excludeTools: string[];
    try {
      const ctx = this.ctxStore.get(ctxId);
      excludeTools = resolveAgentExcludeTools(
        await defaultDisabledToolNames(), def, !!ctx?.trainingAgentId,
      );
    } catch (e) {
      logger.debug(`[ctxId:${ctxId}] не удалось прочитать контекст при построении excludeTools`, e);
      excludeTools = resolveAgentExcludeTools(await defaultDisabledToolNames(), def);
    }

    const customTools = this.buildTools(
      ctxId, agentId, def,
      this.ctxStore, this.registry, emit,
      sharedDir, agentsDir,
      maxHandoffs, this.skillInjector, () => key,
      this,
    );

    let model = this.resolveModel(def.model);
    if (def.model && !model) {
      await this.ensureModelRegistered(this.getModelRuntime(), def.model);
      model = this.resolveModel(def.model);
    }

    const loader = new DefaultResourceLoader({
      cwd: ctxDir,
      agentDir: getAgentDir(),
      systemPromptOverride: () => this.promptBuilder.buildSystemPrompt(def, ctxDir),
    });
    await loader.reload();

    const { session } = await createAgentSession({
      cwd: ctxDir,
      model,
      thinkingLevel: def.thinkingLevel as never,
      excludeTools: excludeTools.length > 0 ? excludeTools : undefined,
      customTools,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(ctxDir),
    });

    try {
      await session.bindExtensions({});
    } catch (e) {
      logger.error(`[ctxId:${ctxId}] bindExtensions failed:`, e);
    }

    // Загрузить историю сообщений в сессию.
    // WP-15: инъекция через изолированный adapter (pi-history.ts) — зависимость от
    // private-структуры SDK задокументирована там; при неожиданной структуре
    // сессии injection пропускается с warn вместо тихого глотка/броска.
    try {
      const history = this.ctxStore
        .readMessages(ctxId)
        .filter((m): m is Message & { role: "user" | "assistant" } => m.role === "user" || m.role === "assistant");
      if (history.length > 0) {
        const injected = injectRestoredHistory(session, history);
        if (!injected) {
          logger.warn(`[ctxId:${ctxId}] структура сессии SDK изменилась — история не инжектирована (см. pi-history.ts)`);
        }
      }
    } catch (e) {
      logger.warn(`[ctxId:${ctxId}] не удалось загрузить историю сообщений в сессию`, e);
    }

    session.subscribe((ev) => {
      this.onSessionEvent(ctxId, agentId, ev);
    });

    this.sessions.set(key, session);
    return session;
  }

  /** Закрыть сессию. */
  async closeSession(ctxId: string, agentId: string) {
    const key = this.key(ctxId, agentId);
    const session = this.sessions.get(key);
    if (session) {
      try { session.dispose(); } catch (e) { logger.debug(`closeSession(${key}): dispose failed`, e); }
      this.sessions.delete(key);
    }
    this.clearAgentState(ctxId, agentId);
  }

  /** Закрыть все сессии. */
  async closeAll() {
    for (const [key, session] of [...this.sessions]) {
      try { session.dispose(); } catch (e) { logger.debug(`closeAll: dispose(${key}) failed`, e); }
    }
    this.sessions.clear();
    // WP-5/H5: сбрасываем всё пер-агентное состояние, иначе Map'ы растут вечно.
    this.pendingThinking.clear();
    this.pendingText.clear();
    this.msgIdCounter.clear();
    this.currentHandoffId.clear();
  }

  /**
   * Закрыть все сессии ОДНОГО контекста (ключи вида "ctxId/agentId").
   * Сессии других контекстов не затрагиваются.
   * @param abortFirst сначала прервать активные стримы (abort), затем закрыть сессии.
   */
  async closeContext(ctxId: string, abortFirst = false): Promise<void> {
    const prefix = `${ctxId}/`;
    const targets: Array<[string, AgentSession]> = [];
    for (const [key, session] of this.sessions) {
      if (key.startsWith(prefix)) targets.push([key, session]);
    }
    // Убираем из реестра сразу (синхронно), чтобы getSession не вернул закрытую сессию.
    for (const [key] of targets) this.sessions.delete(key);
    if (abortFirst && targets.length > 0) {
      await Promise.allSettled(targets.map(([, s]) => s.abort()));
    }
    for (const [key, session] of targets) {
      try { session.dispose(); } catch (e) { logger.debug(`closeContext: dispose(${key}) failed`, e); }
    }
    // WP-5/H5: пер-агентное состояние контекста удаляем вместе с сессиями.
    this.clearContextState(ctxId);
  }

  /**
   * Удалить всё пер-агентное состояние одного агента (WP-5/H5): pending-стрим,
   * счётчик msgId и handoff.id. Иначе записи живут вечно после deleteSession.
   */
  private clearAgentState(ctxId: string, agentId: string) {
    const k = this.key(ctxId, agentId);
    this.pendingText.delete(k);
    this.pendingThinking.delete(k);
    this.currentHandoffId.delete(k);
    this.msgIdCounter.delete(this.msgKey(ctxId, agentId));
  }

  /** Удалить всё пер-агентное состояние всех агентов контекста (ключи "ctxId/agentId"). */
  private clearContextState(ctxId: string) {
    const prefix = `${ctxId}/`;
    for (const map of [this.pendingText, this.pendingThinking, this.currentHandoffId]) {
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    }
    // Ключи msgIdCounter имеют вид "msg-ctxId/agentId" — проверяем после префикса "msg-".
    for (const key of [...this.msgIdCounter.keys()]) {
      if (key.startsWith(`msg-${prefix}`)) this.msgIdCounter.delete(key);
    }
  }

  /** Получить pending thinking для сессии. */
  getPendingThinking(ctxId: string, agentId: string): string | undefined {
    return this.pendingThinking.get(this.key(ctxId, agentId));
  }

  setPendingThinking(ctxId: string, agentId: string, text: string) {
    this.pendingThinking.set(this.key(ctxId, agentId), text);
  }

  /** Получить pending text для сессии. */
  getPendingText(ctxId: string, agentId: string): string | undefined {
    return this.pendingText.get(this.key(ctxId, agentId));
  }

  setPendingText(ctxId: string, agentId: string, text: string) {
    this.pendingText.set(this.key(ctxId, agentId), text);
  }

  // Message ID management for logical event grouping
  private msgKey(ctxId: string, agentId: string): string {
    return `msg-${this.key(ctxId, agentId)}`;
  }

  incrementMsgId(ctxId: string, agentId: string): number {
    const k = this.msgKey(ctxId, agentId);
    const current = this.msgIdCounter.get(k) ?? 0;
    const next = current + 1;
    this.msgIdCounter.set(k, next);
    return next;
  }

  getMsgId(ctxId: string, agentId: string): number {
    return this.msgIdCounter.get(this.msgKey(ctxId, agentId)) ?? 0;
  }

  /** Получить сессию по ключу. */
  getSessionByCtxAndAgent(ctxId: string, agentId: string): AgentSession | undefined {
    return this.sessions.get(this.key(ctxId, agentId));
  }

  /** Проверить существует ли сессия. */
  hasSession(ctxId: string, agentId: string): boolean {
    return this.sessions.has(this.key(ctxId, agentId));
  }

  /** Получить все сессии. */
  getAllSessions(): MapIterator<AgentSession> {
    return this.sessions.values();
  }

  /** Удалить сессию без закрытия. */
  deleteSession(ctxId: string, agentId: string) {
    this.sessions.delete(this.key(ctxId, agentId));
    // WP-5/H5: сессия удалена — пер-агентное состояние больше не нужно.
    this.clearAgentState(ctxId, agentId);
  }

  /** Сохранить handoff.id для агента. */
  setCurrentHandoffId(ctxId: string, agentId: string, id: number) {
    this.currentHandoffId.set(this.key(ctxId, agentId), id);
  }

  /** Получить handoff.id для агента. */
  getCurrentHandoffId(ctxId: string, agentId: string): number | undefined {
    return this.currentHandoffId.get(this.key(ctxId, agentId));
  }

  /**
   * WP-6/M7: прочитать handoff.id и сразу очистить его — номер result-файла
   * выдаётся ровно один раз, повторный result не перезапишет чужой файл.
   */
  consumeCurrentHandoffId(ctxId: string, agentId: string): number | undefined {
    const k = this.key(ctxId, agentId);
    const id = this.currentHandoffId.get(k);
    this.currentHandoffId.delete(k);
    return id;
  }

  private key(ctxId: string, agentId: string): string {
    return `${ctxId}/${agentId}`;
  }
}
