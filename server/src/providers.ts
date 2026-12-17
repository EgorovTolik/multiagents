import fs from "node:fs";
import path from "node:path";
import { parseModelList, writeJsonAtomic } from "./utils";
import { validateProviderUrl } from "./ssrf-guard";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createLogger } from "./logger";

// WP-R3d (#46-гигиена): вместо прямых console.* — общий логгер с LOG_LEVEL.
const logger = createLogger("providers");

export type ModelRuntimeInstance = Awaited<ReturnType<typeof ModelRuntime.create>>;

/**
 * WP-15: тип модели pi SDK. Выведен из публичной сигнатуры ModelRuntime.getModel()
 * (возвращает pi-ai `Model<Api> | undefined`); прямой импорт из @earendil-works/pi-ai
 * не декларирован в зависимостях сервера.
 */
export type PiModel = NonNullable<ReturnType<ModelRuntime["getModel"]>>;

export interface ProviderConfig {
  url?: string;
  apiKey?: string;
}

interface AgentWithModel {
  id: string;
  model?: string | null;
}

/** Результат запроса списка моделей: различие «недоступен» vs «доступен, но пуст». */
export interface ModelFetchResult {
  /** true, если провайдер ответил HTTP 200 и ответ распарсился (даже если список пуст). */
  reachable: boolean;
  models: string[];
}

export class ProviderRegistry {
  private knownModelIds = new Map<string, Set<string>>();
  private providerReachable = new Map<string, boolean>();

  constructor(
    private providers: Record<string, ProviderConfig>,
    private defaultModel: string | undefined,
    private registry: { list(): AgentWithModel[]; reload(): void },
    private agentsDir: string,
  ) {}

  /** Обновить список провайдеров и перерегистрировать их. */
  updateProviders(providers: Record<string, ProviderConfig>) {
    this.providers = providers;
  }

  /** Обновить модель по умолчанию. */
  updateDefaultModel(model: string | undefined) {
    this.defaultModel = model;
  }

  /**
   * WP-B/kling#5: SSRF-guard — провайдер используется только если его url проходит
   * валидацию (http/https, порт 1–65535, не private/link-local/metadata; loopback ок).
   * Вызывается ПЕРЕД каждым fetch списка моделей (PUT-валидация в api/config.ts — первая линия).
   */
  private async isUsableUrl(url: string): Promise<boolean> {
    const verdict = await validateProviderUrl(url);
    if (!verdict.ok) {
      logger.warn(`SSRF-guard: url провайдера отклонён (${verdict.reason})`);
      return false;
    }
    return true;
  }

  /** Запросить список моделей провайдера (OpenAI- и llama.cpp-native форматы). */
  private async fetchProviderModels(baseUrl: string, apiKey?: string): Promise<ModelFetchResult> {
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 5000);
      const resp = await fetch(`${baseUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${apiKey ?? ""}` },
        signal: controller.signal,
      });
      clearTimeout(t);
      if (!resp.ok) return { reachable: false, models: [] };
      const data: unknown = await resp.json();
      return { reachable: true, models: parseModelList(data) };
    } catch {
      return { reachable: false, models: [] };
    }
  }

  /** Сбросить модель агента, записав null в config.json и перезагрузив реестр. */
  private resetAgentModel(agentId: string) {
    try {
      const agentDir = path.join(this.agentsDir, agentId);
      const configPath = path.join(agentDir, "config.json");
      if (!fs.existsSync(configPath)) return;

      const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
      config.model = null;
      // WP-B/kling#7: атомарная запись (tmp+rename) — как context-store.save.
      writeJsonAtomic(configPath, config);
      this.registry.reload();
    } catch (e) {
      // Ошибка записи config.json — уровень warn/error по смыслу (раньше console.log).
      logger.warn(`ошибка сброса модели агента ${agentId}:`, e);
    }
  }

  /** Register провайдеры config.json в ModelRuntime со списком моделей с сервера. */
  async registerProjectProviders(runtime: ModelRuntimeInstance | null) {
    if (!runtime) return;
    for (const [id, cfg] of Object.entries(this.providers)) {
      if (!cfg?.url) continue;
      // WP-B/kling#5: SSRF-guard — невалидный url не регистрируем и не дёргаем.fetch'ем.
      if (!(await this.isUsableUrl(cfg.url))) {
        this.providerReachable.set(id, false);
        this.knownModelIds.set(id, new Set());
        continue;
      }
      const baseUrl = cfg.url.replace(/\/$/, "");
      // Живой список с сервера + fallback: модели, упомянутые в config.json
      // (глобальная default и per-agent), чтобы резолв работал даже при недоступном сервере.
      const liveResult = await this.fetchProviderModels(baseUrl, cfg.apiKey);
      const live = liveResult.models;
      this.providerReachable.set(id, liveResult.reachable);
      this.knownModelIds.set(id, new Set(live));
      const referenced = [this.defaultModel, ...this.registry.list().map((a) => a.model)]
        .filter((s): s is string => !!s && s.startsWith(id + "/"))
        .map((s) => s.slice(id.length + 1));
      const allIds = [...new Set([...live, ...referenced])];
      if (allIds.length > 0) {
        this.registerProviderModels(runtime, id, allIds);
      }
      logger.info(`провайдер ${id} зарегистрирован в pi SDK: ${allIds.length} моделей${live.length === 0 ? " (сервер недоступен — из config.json)" : ""}`);
    }
  }

  /** Регистрирует провайдера в ModelRuntime с указанным списком моделей. */
  private registerProviderModels(runtime: ModelRuntimeInstance | null, providerId: string, ids: string[]): void {
    const cfg = this.providers[providerId];
    if (!runtime || !cfg?.url) return;
    // pi-ai (OpenAI SDK) конструирует URL как `${baseUrl}/chat/completions`, а
    // OpenAI-совместимые эндпоинты отдают API под /v1 — без суффикса запрос уходит
    // в 404 (тихий пустой ответ агента). Нормализуем идемпотентно — /v1 не дублируем.
    const rawBase = cfg.url.replace(/\/$/, "");
    const baseUrl = /\/v1$/.test(rawBase) ? rawBase : `${rawBase}/v1`;
    runtime.registerProvider(providerId, {
      name: providerId,
      baseUrl,
      apiKey: cfg.apiKey,
      api: "openai-completions",
      models: ids.map((mid) => ({
        id: mid,
        name: mid.replace(/\.gguf$/, ""),
        reasoning: false,
        input: ["text", "image"] as ("text" | "image")[],
        contextWindow: 262144,
        maxTokens: 32768,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      })),
    });
  }

  /** Гарантирует, что модель из конфига агента есть в ModelRuntime. */
  async ensureModelRegistered(runtime: ModelRuntimeInstance | null, spec: string): Promise<boolean> {
    if (!runtime) return false;
    const slash = spec.indexOf("/");
    if (slash < 0) return false;
    const providerId = spec.slice(0, slash);
    const modelId = spec.slice(slash + 1);
    if (runtime.getModel(providerId, modelId)) return true;
    const pcfg = this.providers[providerId];
    if (!pcfg?.url) {
      logger.warn(`провайдер «${providerId}» не найден в config.json — модель ${spec} недоступна`);
      return false;
    }
    // WP-B/kling#5: повторная SSRF-валидация перед fetch (url мог измениться через PUT
    // без перезапуска; смена резолва домена между проверками — задокументированное ограничение).
    if (!(await this.isUsableUrl(pcfg.url))) {
      logger.warn(`SSRF-guard: провайдер «${providerId}» отклонён — модель ${spec} недоступна`);
      return false;
    }
    const liveResult = await this.fetchProviderModels(pcfg.url.replace(/\/$/, ""), pcfg.apiKey);
    const live = liveResult.models;
    const known = this.knownModelIds.get(providerId) ?? new Set<string>();
    const ids = [...new Set([...known, ...live, modelId])];
    this.registerProviderModels(runtime, providerId, ids);
    logger.info(`провайдер ${providerId} обновлён: ${ids.length} моделей (добавлена «${modelId}»)`);
    return !!runtime.getModel(providerId, modelId);
  }

  /** Коррекция моделей агентов: если указанная модель недоступна — сбросить или выбрать единственную.
   *  Применяется только когда провайдер достижим; при недоступности config.json не трогаем. */
  correctAgentModels(): number {
    let corrected = 0;
    for (const agent of this.registry.list()) {
      if (!agent.model) continue; // глобальная — ок
      const slash = agent.model.indexOf("/");
      if (slash < 0) continue; // формат не provider/model — пропустить
      const providerId = agent.model.slice(0, slash);
      const modelId = agent.model.slice(slash + 1);

      const reachable = this.providerReachable.get(providerId) ?? false;
      if (!reachable) {
        logger.warn(`провайдер «${providerId}» недоступен — коррекция модели агента ${agent.id} пропущена (config.json не изменён)`);
        continue;
      }

      const available = this.knownModelIds.get(providerId) ?? new Set<string>();
      if (available.size === 0) {
        // Провайдер доступен, но список моделей пуст — все настроенные модели сбрасываем в null
        logger.info(`агент ${agent.id}: провайдер ${providerId} доступен, но список моделей пуст — модель сброшена`);
        this.resetAgentModel(agent.id);
        corrected++;
        continue;
      }

      if (available.has(modelId)) {
        continue; // модель доступна — ок
      }

      // Модель указана, но недоступна у провайдера
      const cfgPath = path.join(this.agentsDir, agent.id, "config.json");
      let cfg: { model?: string | null } = {};
      try {
        cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      } catch { /* ignore */ }

      if (available.size === 1) {
        const onlyModel = [...available][0];
        logger.info(`агент ${agent.id}: модель «${modelId}» недоступна, выбрана единственная доступная «${onlyModel}»`);
        cfg.model = `${providerId}/${onlyModel}`;
      } else {
        logger.info(`агент ${agent.id}: модель «${modelId}» недоступна (сервер вернул ${available.size} моделей), сброшено в null`);
        cfg.model = null;
      }
      // WP-B/kling#7: атомарная запись (tmp+rename).
      writeJsonAtomic(cfgPath, cfg);
      this.registry.reload();
      corrected++;
    }
    return corrected;
  }
}
