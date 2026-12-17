import fs from "node:fs";
import path from "node:path";
import { readJson } from "./utils";

/**
 * WP-6/H3: безопасное имя файла правила/навыка — только basename (без /
 * и ..), с суффиксом при коллизии имён (иначе правила перезаписывали бы друг друга).
 */
function uniqueMarkdownName(rawName: unknown, fallbackBase: string, used: Set<string>): string {
  let base = typeof rawName === "string" ? rawName.trim() : "";
  base = base.replace(/[/\\]/g, "-").replace(/^\.+/g, "").trim();
  if (!base) base = fallbackBase;
  let name = base;
  let n = 2;
  while (used.has(name.toLowerCase())) {
    name = `${base}-${n++}`;
  }
  used.add(name.toLowerCase());
  return name;
}

export interface AgentSkill {
  name: string;
  description: string;
  path: string;
}

/**
 * WP-F/M8 (denylist ×11 копий): СЕРВЕРНЫЙ дефолт-denylist — orchestration-инструменты
 * (субагенты/workflow/handoff-менеджмент pi SDK), которые отключены у ВСЕХ агентов
 * системы по умолчанию. Раньше этот список был продублирован в config.json каждого
 * из 11 агентов; теперь он живёт в одном месте (сервер), а в конфигах агентов
 * остаются только индивидualьные отклонения (`disabledTools` = ДЕЛЬТА).
 *
 * Семантика (задокументирована здесь как источник истины):
 * - Итоговый denylist агента = серверный дефолт ∪ agents/<id>/config.json#disabledTools.
 * - `disabledTools` в конфиге — только ДОПОЛНИТЕЛЬНЫЕ запреты (дельта); ключ может
 *   отсутствовать или быть пустым. "Разрешить" инструмент через дельту нельзя —
 *   серверный дефолт применяется всегда (устранить запрет можно правкой сервера).
 * - Конфиг агента без `disabledTools` получает ровно серверный дефолт.
 * - Merge выполняется в session-manager.createSession() (excludeTools pi-сессии)
 *   и подстрахован runner.defaultDisabledToolNames() (этот константный список —
 *   его фолбэк, если динамический список pi-инструментов недоступен).
 */
export const DEFAULT_AGENT_DISABLED_TOOLS: readonly string[] = [
  "cancel_interactive_subagent",
  "cancel_subagent",
  "cancel_workflow",
  "cleanup_subagent_artifacts",
  "delete_workflow",
  "get_interactive_subagent_status",
  "get_subagent_result",
  "get_subagent_status",
  "get_workflow_result",
  "get_workflow_status",
  "list_orchestrator_agents",
  "list_subagent_artifacts",
  "list_workflows",
  "prune_subagent_jobs",
  "read_subagent_artifact",
  "save_workflow",
  "send_interactive_subagent_message",
  "subagent_interactive",
  "subagent_isolated",
  "subagent_with_context",
  "update_orchestrator_agent_description",
  "workflow",
];

/**
 * WP-F/M8: расчёт итогового denylist'а pi-сессии (чистая функция — юнит-тесты).
 * Итог = серверный дефолт ∪ дельта конфига агента (dedup). Для обучающих
 * сессий read/write/edit/bash разблокируются (исключаются из excludeTools) —
 * обучение требует файловой работы.
 */
export function resolveAgentExcludeTools(
  serverDefaults: readonly string[],
  def: Pick<AgentDef, "disabledTools">,
  trainingContext = false,
): string[] {
  let merged = [...new Set([...serverDefaults, ...(def.disabledTools ?? [])])];
  if (trainingContext) {
    merged = merged.filter((t) => !["read", "write", "edit", "bash"].includes(t));
  }
  return merged;
}

export interface AgentDef {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  rules: string[];
  skills: AgentSkill[];
  /**
   * Модель агента ("provider/model-id") или undefined → дефолтная модель сервера.
   *
   * WP-F/M8 — семантика `model` в config.json зафиксирована:
   * - `"model": "<spec>"` — явная модель (например git-manager: "eac-basalt/Inkling 2 Mini");
   * - ключ ОТСУТСТВУЕТ, `null`, пустая строка или не-строка — ЭКВИВАЛЕНТНЫ:
   *   модель не задана → runner.resolveModel() берёт дефолтную модель сервера.
   *   Registry нормализует любое не-нестроковое значение к undefined уже при
   *   загрузке, поэтому рантайм-код может полагаться только на `string | undefined`.
   */
  model?: string;
  /**
   * ИНДИВИДУАЛЬНАЯ дельта denylist'а (см. DEFAULT_AGENT_DISABLED_TOOLS выше):
   * только ДОПОЛНИТЕЛЬНЫЕ к серверному дефолту запреты (напр. у feature-planner —
   * bash/edit/write). Итоговый denylist = серверный дефолт ∪ эта дельта.
   */
  disabledTools?: string[];
  thinkingLevel?: string;
  /** Забывать pi-сессию после завершения шага (при передаче чата другому агенту). */
  forgetSessionAfterStep?: boolean;
}

export interface NewAgentParams {
  name: string;
  description: string;
  systemPrompt: string;
  rules?: Array<{ name?: string; content: string }>;
  skills?: { name: string; description: string; content: string }[];
}

/**
 * Файловый реестр агентов: каждый агент — поддиректория agents/<id>/
 * с AGENT.md (системный промпт), config.json, rules/*.md, skills/*.md
 */
export class AgentRegistry {
  private agents = new Map<string, AgentDef>();

  constructor(private agentsDir: string) {
    this.reload();
  }

  reload() {
    this.agents.clear();
    if (!fs.existsSync(this.agentsDir)) return;
    for (const entry of fs.readdirSync(this.agentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      const dir = path.join(this.agentsDir, id);
      const agentMd = path.join(dir, "AGENT.md");
      if (!fs.existsSync(agentMd)) continue;

      const systemPrompt = fs.readFileSync(agentMd, "utf8");
      interface AgentConfig {
        name?: string;
        description?: string;
        model?: string;
        disabledTools?: string[];
        thinkingLevel?: string;
        forgetSessionAfterStep?: boolean;
      }

      const cfgPath = path.join(dir, "config.json");
      const cfg: AgentConfig = readJson(cfgPath, {});

      const rules: string[] = [];
      const rulesDir = path.join(dir, "rules");
      if (fs.existsSync(rulesDir)) {
        for (const f of fs.readdirSync(rulesDir).sort()) {
          if (f.endsWith(".md")) {
            rules.push(fs.readFileSync(path.join(rulesDir, f), "utf8"));
          }
        }
      }

      const skills: AgentSkill[] = [];
      const skillsDir = path.join(dir, "skills");
      if (fs.existsSync(skillsDir)) {
        for (const f of fs.readdirSync(skillsDir).sort()) {
          if (!f.endsWith(".md")) continue;
          const content = fs.readFileSync(path.join(skillsDir, f), "utf8");
          const m = content.match(/^---\n([\s\S]*?)\n---/);
          let name = f.replace(/\.md$/, "");
          let description = "";
          if (m) {
            const nm = m[1].match(/^name:\s*(.+)$/m);
            const dm = m[1].match(/^description:\s*(.+)$/m);
            if (nm) name = nm[1].trim();
            if (dm) description = dm[1].trim();
          }
          skills.push({ name, description, path: path.join(skillsDir, f) });
        }
      }

      this.agents.set(id, {
        id,
        name: cfg.name ?? id,
        description: cfg.description ?? "",
        systemPrompt,
        rules,
        skills,
        // WP-F/M8: null/пустая строка/не-строка → undefined («модель не задана»);
        // дальше runner.resolveModel() подставляет дефолтную модель. См. док AgentDef.model.
        model: typeof cfg.model === "string" && cfg.model.trim() !== "" ? cfg.model : undefined,
        disabledTools: Array.isArray(cfg.disabledTools) ? cfg.disabledTools : undefined,
        thinkingLevel: cfg.thinkingLevel,
        forgetSessionAfterStep: cfg.forgetSessionAfterStep === true,
      });
    }
  }

  get(id: string) {
    return this.agents.get(id);
  }

  list() {
    return [...this.agents.values()];
  }

  /** Создаёт агента на диске и перечитывает реестр. */
  create(params: NewAgentParams): AgentDef {
    const id = params.name.trim().toLowerCase().replace(/\s+/g, "-");
    if (!/^[a-z0-9-]+$/.test(id)) {
      throw new Error("Имя агента должно содержать только a-z, 0-9 и дефис");
    }
    if (this.agents.has(id)) {
      throw new Error(`Агент "${id}" уже существует`);
    }
    const dir = path.join(this.agentsDir, id);
    fs.mkdirSync(path.join(dir, "rules"), { recursive: true });
    fs.mkdirSync(path.join(dir, "skills"), { recursive: true });
    fs.writeFileSync(path.join(dir, "AGENT.md"), params.systemPrompt);
    // Обратная логика выдачи инструментов: все pi-инструменты включены по умолчанию,
    // в конфиге хранится только denylist (disabledTools) — подставит раннер/хэндлер создания.
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ name: id, description: params.description }, null, 2),
    );
    // WP-6/H3: каждое правило — в свой файл по name; коллизии имён получают суффикс.
    const usedRuleNames = new Set<string>();
    for (const rule of params.rules ?? []) {
      const fname = uniqueMarkdownName((rule as { name?: string }).name, "rule", usedRuleNames);
      fs.writeFileSync(path.join(dir, "rules", `${fname}.md`), rule.content);
    }
    const usedSkillNames = new Set<string>();
    for (const skill of params.skills ?? []) {
      const sname = uniqueMarkdownName(skill.name, "skill", usedSkillNames);
      const sf = path.join(dir, "skills", `${sname}.md`);
      const body = `---\nname: ${sname}\ndescription: ${skill.description}\n---\n\n${skill.content}`;
      fs.writeFileSync(sf, body);
    }
    this.reload();
    const def = this.agents.get(id);
    if (!def) throw new Error("Не удалось зарегистрировать агента");
    return def;
  }

  /** Системные агенты, которые нельзя удалить (программная защита). */
  private static readonly PROTECTED = new Set(["orchestrator", "agent-creator", "chain-router"]);

  /** Удаляет агента с диска и перечитывает реестр. Системных агентов не удаляет. */
  delete(id: string): void {
    // WP-A: id приходит из URL/тула (makeDeleteAgentTool) и уходит в rmSync(recursive) —
    // формат-чек (тот же, что в create) + containment относительно agentsDir.
    if (typeof id !== "string" || !/^[a-z0-9-]+$/.test(id)) {
      throw new Error(
        `Некорректный ID агента: только a-z, 0-9 и дефис (получено: "${String(id).slice(0, 64)}")`,
      );
    }
    if (AgentRegistry.PROTECTED.has(id)) {
      throw new Error(
        `Агент "${id}" является системным и не может быть удалён — даже по прямой просьбе пользователя.`,
      );
    }
    const baseDir = path.resolve(this.agentsDir);
    const dir = path.resolve(baseDir, id);
    if (dir === baseDir || !dir.startsWith(baseDir + path.sep)) {
      throw new Error(`Некорректный ID агента: путь выходит за пределы хранилища`);
    }
    if (!fs.existsSync(dir)) {
      throw new Error(`Агент "${id}" не найден`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    this.reload();
  }
}
