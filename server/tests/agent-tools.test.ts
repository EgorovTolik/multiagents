import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentRegistry } from "../src/registry";
import { DEFAULT_AGENT_DISABLED_TOOLS, resolveAgentExcludeTools } from "../src/registry";
import { ContextStore } from "../src/context-store";
import { AgentSessionManager } from "../src/session-manager";
import { RecoveryEngine } from "../src/recovery";
import { RecoveryConfigService } from "../src/recovery-config";
import {
  makeRouteTool,
  makeCreateAgentTool,
  makeDeleteAgentTool,
  buildAgentTools,
} from "../src/agent-tools";
import * as agentToolsModule from "../src/agent-tools";

/**
 * WP-6: create_agent / agent-tools.
 *
 * H3 — правила и навыки агента пишутся КАЖДОЕ в свой файл по name
 *      (раньше конвертация в массив строк теряла имена → всё затиралось в rule.md).
 * M7 — номер result-файла консумируется из currentHandoffId: два result подряд
 *      не перезаписывают один файл; title у result имеет фолбэк.
 * L3 — тул handoff_file удалён как избыточный: file-создание покрывает route_to_agent
 *      (регрессия: фабрика не поставляет тул с именем "handoff_file").
 *
 * pi SDK не трогаем: session manager — фейк-конструктор как в recovery.test.ts.
 */

function text(res: any): string {
  return (res?.content ?? []).map((c: any) => c.text ?? "").join("\n");
}

function isErr(res: any): boolean {
  return res?.details?.isError === true;
}

describe("WP-6: create_agent / agent-tools", () => {
  let root: string;
  let agentsDir: string;
  let store: ContextStore;
  let events: any[];
  const emit = (m: any) => { events.push(m); };

  /** Фейковый AgentSessionManager — только пер-агентные Map'ы, без pi SDK. */
  function makeSM(): AgentSessionManager {
    return new AgentSessionManager(
      null as any, () => "/tmp/unused", null,
      (() => undefined) as any, (async () => {}) as any,
      null as any, null, null, null, () => {},
    );
  }

  /** Фейковый агент на диске (registry читает каталоги агентов). */
  function seedAgent(id: string) {
    const dir = path.join(agentsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "AGENT.md"), `# ${id}\nТестовый агент.`);
    fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ name: id, description: `агент ${id}` }));
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "wp6-agent-tools-"));
    agentsDir = path.join(root, "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    store = new ContextStore(path.join(root, "contexts"), "orchestrator");
    events = [];
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  // ——— H3: create_agent пишет каждое правило/навык в свой файл ———

  describe("H3 — правила и навыки в отдельных файлах", () => {
    test("create_agent с 2+ rules → каждый в своём файле с правильным именем", async () => {
      const registry = new AgentRegistry(agentsDir);
      const tool = makeCreateAgentTool(registry, agentsDir, emit);

      const res = await (tool as any).execute("t1", {
        name: "tester-agent",
        description: "Тестовый агент",
        systemPrompt: "# SP",
        rules: [
          { name: "alpha", content: "Правило A" },
          { name: "beta", content: "Правило B" },
          { name: "gamma", content: "Правило C" },
        ],
        skills: [{ name: "sk-one", description: "Описание навыка", content: "Содержимое навыка" }],
      });
      expect(isErr(res)).toBe(false);

      const rulesDir = path.join(agentsDir, "tester-agent", "rules");
      const files = fs.readdirSync(rulesDir).sort();
      // Ключевая проверка H3: не один затёртый rule.md, а три отдельных файла
      expect(files).toEqual(["alpha.md", "beta.md", "gamma.md"]);
      expect(fs.readFileSync(path.join(rulesDir, "alpha.md"), "utf8")).toBe("Правило A");
      expect(fs.readFileSync(path.join(rulesDir, "beta.md"), "utf8")).toBe("Правило B");
      expect(fs.readFileSync(path.join(rulesDir, "gamma.md"), "utf8")).toBe("Правило C");

      const skillBody = fs.readFileSync(path.join(agentsDir, "tester-agent", "skills", "sk-one.md"), "utf8");
      expect(skillBody).toContain("name: sk-one");
      expect(skillBody).toContain("description: Описание навыка");
      expect(skillBody).toContain("Содержимое навыка");

      // WP-F/M8: denylist нового агента в config.json НЕ пишется — серверный
      // дефолт (DEFAULT_AGENT_DISABLED_TOOLS) применяется автоматически при создании сессии.
      const cfg = JSON.parse(fs.readFileSync(path.join(agentsDir, "tester-agent", "config.json"), "utf8"));
      expect(cfg.disabledTools).toBeUndefined();

      // registry перечитан — все правила на месте (раньше все слипались в одно)
      const def = registry.get("tester-agent")!;
      expect(def.rules).toHaveLength(3);
      expect(def.rules).toContain("Правило A");
      expect(def.rules).toContain("Правило C");
      expect(events.some((e) => e.type === "agents")).toBe(true);
    });

    test("коллизия имён правил → суффикс, а не перезапись", async () => {
      const registry = new AgentRegistry(agentsDir);
      const tool = makeCreateAgentTool(registry, agentsDir, emit);
      await (tool as any).execute("t2", {
        name: "dup-agent",
        description: "d",
        systemPrompt: "sp",
        rules: [
          { name: "x", content: "первое" },
          { name: "x", content: "второе" },
        ],
      });
      const rulesDir = path.join(agentsDir, "dup-agent", "rules");
      expect(fs.readFileSync(path.join(rulesDir, "x.md"), "utf8")).toBe("первое");
      expect(fs.readFileSync(path.join(rulesDir, "x-2.md"), "utf8")).toBe("второе");
    });

    test("pathological имя правила не выбирается из каталога rules/", async () => {
      const registry = new AgentRegistry(agentsDir);
      const tool = makeCreateAgentTool(registry, agentsDir, emit);
      await (tool as any).execute("t3", {
        name: "trav-agent",
        description: "d",
        systemPrompt: "sp",
        rules: [{ name: "../../escape", content: "bad" }],
      });
      // Файл остался внутри rules/ — path traversal отбит санитизацией имени
      const rulesDir = path.join(agentsDir, "trav-agent", "rules");
      expect(fs.readdirSync(rulesDir)).toHaveLength(1);
      expect(fs.existsSync(path.join(agentsDir, "escape.md"))).toBe(false);
      expect(fs.existsSync(path.join(root, "escape.md"))).toBe(false);
    });

    test("delete_agent удаляет агента; системных и чужих не трогает", async () => {
      seedAgent("deletable");
      seedAgent("orchestrator");
      const registry = new AgentRegistry(agentsDir);
      const tool = makeDeleteAgentTool(registry, emit);

      const res = await (tool as any).execute("t4", { name: "deletable" });
      expect(isErr(res)).toBe(false);
      expect(fs.existsSync(path.join(agentsDir, "deletable"))).toBe(false);

      const resSys = await (tool as any).execute("t5", { name: "orchestrator" });
      expect(isErr(resSys)).toBe(true);
      expect(text(resSys)).toContain("системным");
      expect(fs.existsSync(path.join(agentsDir, "orchestrator"))).toBe(true);

      const resMissing = await (tool as any).execute("t6", { name: "ghost" });
      expect(isErr(resMissing)).toBe(true);
    });
  });

  // ——— M7: нумерация result-файлов + фолбэк title ———

  describe("M7 — route_to_agent type=result", () => {
    let ctxId: string;
    let sm: AgentSessionManager;

    beforeEach(() => {
      seedAgent("agent-a");
      seedAgent("agent-b");
      const meta = store.create("чат");
      ctxId = meta.id;
      sm = makeSM();
    });

    function registry() {
      return new AgentRegistry(agentsDir);
    }

    function routeTool(agentId: string) {
      return makeRouteTool(ctxId, agentId, store, registry(), emit, 10, sm);
    }

    async function sendTask(from: string, to: string, title: string) {
      const res = await (routeTool(from) as any).execute("rt", {
        agentId: to, reason: "причина", type: "task", title, body: `Тело задачи «${title}»`,
      });
      expect(isErr(res)).toBe(false);
      // эмуляция handoff-manager.doHandoff: номер уходит целевому агенту
      const meta = store.get(ctxId)!;
      const h = meta.pendingHandoff!;
      meta.handoffs.push(h);
      meta.pendingHandoff = undefined;
      store.save(meta);
      sm.setCurrentHandoffId(ctxId, to, h.id!);
      return h;
    }

    test("task создаёт task-001, result консумирует номер и пишет result-001", async () => {
      const ctxDir = store.resolveDir(ctxId).dir;
      await sendTask("agent-a", "agent-b", "Задача один");
      expect(fs.readFileSync(path.join(ctxDir, "tasks", "task-001.md"), "utf8")).toContain("# Задание: Задача один");

      const res = await (routeTool("agent-b") as any).execute("rt2", {
        agentId: "agent-a", reason: "готово", type: "result", title: "Итог", body: "Результат R1",
      });
      expect(isErr(res)).toBe(false);
      expect(fs.readFileSync(path.join(ctxDir, "results", "result-001.md"), "utf8"))
        .toBe("# Результат: Итог\n\nРезультат R1");
      // Номер консумирован — повторный result не возьмёт его снова
      expect(sm.getCurrentHandoffId(ctxId, "agent-b")).toBeUndefined();
    });

    test("два result подряд → второй ошибка, файл НЕ перезаписан", async () => {
      const ctxDir = store.resolveDir(ctxId).dir;
      await sendTask("agent-a", "agent-b", "Задача");
      const first = await (routeTool("agent-b") as any).execute("rt", {
        agentId: "agent-a", reason: "r1", type: "result", title: "Итог 1", body: "R1",
      });
      expect(isErr(first)).toBe(false);

      // Раньше (баг M7) здесь молча перезаписывался result-001.md
      const second = await (routeTool("agent-b") as any).execute("rt2", {
        agentId: "agent-a", reason: "r2", type: "result", title: "Итог 2", body: "R2",
      });
      expect(isErr(second)).toBe(true);
      expect(text(second)).toContain("Нет активного задания");
      expect(fs.readFileSync(path.join(ctxDir, "results", "result-001.md"), "utf8")).toContain("R1");
      expect(fs.existsSync(path.join(ctxDir, "results", "result-002.md"))).toBe(false);
    });

    test("пересозданная сессия (состояние очищено) → ошибка, а не чужой номер", async () => {
      const ctxDir = store.resolveDir(ctxId).dir;
      await sendTask("agent-a", "agent-b", "Задача");
      sm.deleteSession(ctxId, "agent-b"); // WP-5/H5 чистит currentHandoffId

      const res = await (routeTool("agent-b") as any).execute("rt", {
        agentId: "agent-a", reason: "r", type: "result", title: "Итог", body: "R",
      });
      expect(isErr(res)).toBe(true);
      expect(text(res)).toContain("Нет активного задания");
      expect(fs.readdirSync(path.join(ctxDir, "results")).filter((f) => f.endsWith(".md"))).toHaveLength(0);
    });

    test("result без title → фолбэк вместо «Результат: undefined»", async () => {
      const ctxDir = store.resolveDir(ctxId).dir;
      const h = await sendTask("agent-a", "agent-b", "Задача");

      const res = await (routeTool("agent-b") as any).execute("rt", {
        agentId: "agent-a", reason: "r", type: "result", title: "", body: "R-body",
      });
      expect(isErr(res)).toBe(false);
      const content = fs.readFileSync(path.join(ctxDir, "results", `result-${String(h.id).padStart(3, "0")}.md`), "utf8");
      expect(content).toContain("# Результат: Результат передачи");
      expect(content).not.toContain("undefined");

      // fileRef в handoff тоже с фолбэком
      const meta = store.get(ctxId)!;
      expect(meta.pendingHandoff!.fileRef!.title).toBe("Результат передачи");
    });

    test("result при отсутствии активного задания → понятная ошибка", async () => {
      const res = await (routeTool("agent-b") as any).execute("rt", {
        agentId: "agent-a", reason: "r", type: "result", title: "Итог", body: "R",
      });
      expect(isErr(res)).toBe(true);
      expect(text(res)).toContain("Нет активного задания");
    });
  });

  // ——— L3 регрессия: handoff_file удалён, file-создание покрыто route_to_agent ———

  describe("L3 — регрессия: buildAgentTools не поставляет handoff_file", () => {
    test("имя «handoff_file» отсутствует в экспортах модуля и в списке тулов фабрики", async () => {
      // Экспорт-целостность: makeHandoffFileTool больше не экспортируется
      expect((agentToolsModule as any).makeHandoffFileTool).toBeUndefined();

      const meta = store.create("чат-regress");
      seedAgent("reg-agent");
      const fakeSkillInjector = {
        createListSkillsTool: () => ({ name: "list_skills" }),
        createUseSkillTool: () => ({ name: "use_skill" }),
      } as any;
      const tools = buildAgentTools(
        meta.id, "reg-agent", { disabledTools: [] } as any,
        store, new AgentRegistry(agentsDir), emit,
        path.join(root, "shared"), agentsDir,
        10, fakeSkillInjector, () => "key",
      );
      const names = tools.map((t: any) => t.name);
      expect(names).not.toContain("handoff_file");
      // sanity: фабрика в принципе работает и поставляет route_to_agent
      expect(names).toContain("route_to_agent");
    });
  });

  // ——— Collision-safe запись: инкремент номера при коллизии + дедупликация префикса title ———

  describe("Collision-safe task/result файлы", () => {
    /** Фейковый источник handoff-id с ФИКСИРОВАННЫМ номером — воспроизведение сценария 27bbfa44,
     * где все хендофы цепочки имели id=2 (номер «наследуется», не инкрементируется на result). */
    function fixedSM(num: number) {
      return { getCurrentHandoffId: (_ctxId: string, _agentId: string) => num };
    }

    test("коллизия result: два result с одинаковым fileNum → result-002 и result-003, первый НЕ перезаписан", async () => {
      seedAgent("agent-a");
      seedAgent("agent-b");
      const meta = store.create("чат-collide");
      const ctxDir = store.resolveDir(meta.id).dir;
      const tool = makeRouteTool(meta.id, "agent-b", store, new AgentRegistry(agentsDir), emit, 10, fixedSM(2) as any);

      const r1 = await (tool as any).execute("rt1", {
        agentId: "agent-a", reason: "r1", type: "result", title: "Итог первый", body: "R1",
      });
      expect(isErr(r1)).toBe(false);

      // Сценарий 27bbfa44: второй result берёт ТОТ ЖЕ номер (2) — раньше перезаписал result-002.md
      const r2 = await (tool as any).execute("rt2", {
        agentId: "agent-a", reason: "r2", type: "result", title: "Итог второй", body: "R2",
      });
      expect(isErr(r2)).toBe(false);

      const first = fs.readFileSync(path.join(ctxDir, "results", "result-002.md"), "utf8");
      expect(first).toContain("R1");
      expect(first).not.toContain("R2");
      const second = fs.readFileSync(path.join(ctxDir, "results", "result-003.md"), "utf8");
      expect(second).toContain("R2");

      // handoff.id отражает ФАКТИЧЕСКИЙ записанный номер файла (3), а не запрошенный (2)
      const saved = store.get(meta.id)!;
      expect(saved.pendingHandoff!.id).toBe(3);
    });

    test("коллизия task: существующие файлы на диске → номер инкрементируется, старые не тронуты", async () => {
      const meta = store.create("чат-task-collide");
      const ctxDir = store.resolveDir(meta.id).dir;
      const tasksDir = path.join(ctxDir, "tasks");
      fs.mkdirSync(tasksDir, { recursive: true });
      fs.writeFileSync(path.join(tasksDir, "task-001.md"), "# Задание: old1\n\nOLD1");
      fs.writeFileSync(path.join(tasksDir, "task-002.md"), "# Задание: old2\n\nOLD2");
      // Устаревший счётчик (например, контекст пересоздан/пережидал миграцию)
      meta.taskCounter = 1;
      store.save(meta);

      seedAgent("agent-x");
      const tool = makeRouteTool(meta.id, "agent-x-src", store, new AgentRegistry(agentsDir), emit, 10, fixedSM(1) as any);
      const res = await (tool as any).execute("rt", {
        agentId: "agent-x", reason: "r", type: "task", title: "Новая задача", body: "NEW",
      });
      expect(isErr(res)).toBe(false);
      // Счётчик 1→2 занят → записан task-003
      expect(fs.readFileSync(path.join(tasksDir, "task-003.md"), "utf8")).toBe("# Задание: Новая задача\n\nNEW");
      expect(fs.readFileSync(path.join(tasksDir, "task-002.md"), "utf8")).toContain("OLD2");
    });

    test("дедупликация префикса: title «Результат: X» → заголовок «# Результат: X» (один префикс)", async () => {
      seedAgent("agent-a");
      seedAgent("agent-b");
      const meta = store.create("чат-prefix");
      const ctxDir = store.resolveDir(meta.id).dir;
      const tool = makeRouteTool(meta.id, "agent-b", store, new AgentRegistry(agentsDir), emit, 10, fixedSM(1) as any);

      const res = await (tool as any).execute("rt", {
        agentId: "agent-a", reason: "r", type: "result", title: "Результат: Итог работы", body: "B",
      });
      expect(isErr(res)).toBe(false);
      expect(fs.readFileSync(path.join(ctxDir, "results", "result-001.md"), "utf8"))
        .toBe("# Результат: Итог работы\n\nB");
    });

    test("дедупликация для task и регистронезависимости: «Задание: Y», «РЕЗУЛЬТАТ: Z»", async () => {
      seedAgent("agent-a");
      seedAgent("agent-c");
      const meta = store.create("чат-prefix2");
      const ctxDir = store.resolveDir(meta.id).dir;
      const tool = makeRouteTool(meta.id, "agent-c", store, new AgentRegistry(agentsDir), emit, 10, fixedSM(1) as any);

      const t = await (tool as any).execute("rt-t", {
        agentId: "agent-a", reason: "r", type: "task", title: "Задание: Сделай отчёт", body: "TB",
      });
      expect(isErr(t)).toBe(false);
      expect(fs.readFileSync(path.join(ctxDir, "tasks", "task-001.md"), "utf8"))
        .toBe("# Задание: Сделай отчёт\n\nTB");

      const r = await (tool as any).execute("rt-r", {
        agentId: "agent-a", reason: "r", type: "result", title: "РЕЗУЛЬТАТ: Готово", body: "RB",
      });
      expect(isErr(r)).toBe(false);
      expect(fs.readFileSync(path.join(ctxDir, "results", "result-001.md"), "utf8"))
        .toBe("# Результат: Готово\n\nRB");
    });

    test("title без префикса не меняется; коллизия + префикс вместе", async () => {
      seedAgent("agent-a");
      seedAgent("agent-b");
      const meta = store.create("чат-prefix3");
      const ctxDir = store.resolveDir(meta.id).dir;
      const tool = makeRouteTool(meta.id, "agent-b", store, new AgentRegistry(agentsDir), emit, 10, fixedSM(1) as any);

      const r1 = await (tool as any).execute("rt1", {
        agentId: "agent-a", reason: "r", type: "result", title: "Обычный заголовок", body: "B1",
      });
      expect(isErr(r1)).toBe(false);
      expect(fs.readFileSync(path.join(ctxDir, "results", "result-001.md"), "utf8"))
        .toBe("# Результат: Обычный заголовок\n\nB1");

      // Второй result с тем же номером И префиксом → result-002, заголовок один
      const r2 = await (tool as any).execute("rt2", {
        agentId: "agent-a", reason: "r", type: "result", title: "Результат: Второй", body: "B2",
      });
      expect(isErr(r2)).toBe(false);
      expect(fs.readFileSync(path.join(ctxDir, "results", "result-002.md"), "utf8"))
        .toBe("# Результат: Второй\n\nB2");
    });
  });

  // ——— Синхронизация taskCounter с записанными номерами: инвариант парения task↔result ———
  //
  // Восстановление цепочки (recovery.ts detectIncompleteTask, legacy fallback) парит
  // task-N.md и result-N.md по ОДНОМУ номеру. Если collision-guard поднимает result
  // выше taskCounter, следующий task-N может получить result-N, занятый «сиротским»
  // файлом цепочки → ложное «завершено». Фикс: после записи счётчик синхронизируется
  // с фактическим номером (route_to_agent).
  describe("Каскад 27bbfa44: taskCounter догоняет занятые номера", () => {
    let ctxId: string;
    let ctxDir: string;
    let sm: AgentSessionManager;

    beforeEach(() => {
      seedAgent("agent-a");
      seedAgent("agent-b");
      seedAgent("agent-c");
      const meta = store.create("чат-каскад-27bbfa44");
      ctxId = meta.id;
      // Состояние сессии на момент инцидента 27bbfa44: уже занят номер 2.
      meta.taskCounter = 1;
      store.save(meta);
      ctxDir = store.resolveDir(ctxId).dir;
      sm = makeSM();
    });

    function routeTool(agentId: string) {
      return makeRouteTool(ctxId, agentId, store, new AgentRegistry(agentsDir), emit, 10, sm);
    }

    /** Эмуляция handoff-manager.doHandoff: handoff подтверждён, id уходит целевому агенту. */
    function confirmHandoff(to: string) {
      const m = store.get(ctxId)!;
      const h = m.pendingHandoff!;
      m.handoffs.push(h);
      m.pendingHandoff = undefined;
      store.save(m);
      sm.setCurrentHandoffId(ctxId, to, h.id!);
      return h;
    }

    /** Полный каскад из отчёта об инциденте: task-002 → result-002 → коллизия → result-003
     *  → синхронизация счётчика → новая задача task-004 → её result-004 без коллизии. */
    async function runCascade() {
      // 1. orch(a)→fp(b): task-002 (counter 1→2), handoff.id=2
      const t1 = await (routeTool("agent-a") as any).execute("rt1", {
        agentId: "agent-b", reason: "r", type: "task", title: "Задача цепочки", body: "B-task",
      });
      expect(isErr(t1)).toBe(false);
      const h1 = confirmHandoff("agent-b");
      expect(h1.id).toBe(2);
      expect(fs.readFileSync(path.join(ctxDir, "tasks", "task-002.md"), "utf8")).toContain("# Задание: Задача цепочки");

      // 2. fp пишет result: консумирует 2 → result-002 ✓
      const r1 = await (routeTool("agent-b") as any).execute("rt2", {
        agentId: "agent-a", reason: "r", type: "result", title: "R1", body: "R1-body",
      });
      expect(isErr(r1)).toBe(false);
      expect(fs.readFileSync(path.join(ctxDir, "results", "result-002.md"), "utf8")).toContain("R1-body");
      expect(store.get(ctxId)!.taskCounter).toBe(2);

      // 3. Наследование id как в 27bbfa44: следующий хоп получает ТОТ ЖЕ id=2 →
      //    collision-guard уводит result в 003; счётчик синхронизируется до 3.
      sm.setCurrentHandoffId(ctxId, "agent-b", 2);
      const r2 = await (routeTool("agent-b") as any).execute("rt3", {
        agentId: "agent-c", reason: "r", type: "result", title: "R2", body: "R2-body",
      });
      expect(isErr(r2)).toBe(false);
      expect(fs.readFileSync(path.join(ctxDir, "results", "result-003.md"), "utf8")).toContain("R2-body");
      const h2 = confirmHandoff("agent-c");
      expect(h2.id).toBe(3);
      expect(store.get(ctxId)!.taskCounter).toBe(3);

      // 4. Новая задача оркестратора: counter 3→4 → task-004 (НЕ task-003 — слот его
      //    result уже занят «сиротским» result-003).
      const t2 = await (routeTool("agent-a") as any).execute("rt4", {
        agentId: "agent-c", reason: "r", type: "task", title: "Новая задача", body: "B-new",
      });
      expect(isErr(t2)).toBe(false);
      expect(fs.existsSync(path.join(ctxDir, "tasks", "task-003.md"))).toBe(false);
      expect(fs.readFileSync(path.join(ctxDir, "tasks", "task-004.md"), "utf8")).toContain("# Задание: Новая задача");
      const h3 = confirmHandoff("agent-c");
      expect(h3.id).toBe(4);

      // 5. Result новой задачи консумирует 4 → result-004 свободен → парение task-004↔result-004.
      const r3 = await (routeTool("agent-c") as any).execute("rt5", {
        agentId: "agent-a", reason: "r", type: "result", title: "R-new", body: "R-new-body",
      });
      expect(isErr(r3)).toBe(false);
      expect(fs.readFileSync(path.join(ctxDir, "results", "result-004.md"), "utf8")).toContain("R-new-body");
    }

    test("каскад end-to-end: после коллизии следующий task = task-004, его result — result-004", async () => {
      await runCascade();

      // Итоговый набор: task-002/004 + result-002/003/004 (result-003 — «сиротский»)
      const tasks = fs.readdirSync(path.join(ctxDir, "tasks")).sort();
      const results = fs.readdirSync(path.join(ctxDir, "results")).sort();
      expect(tasks).toEqual(["task-002.md", "task-004.md"]);
      expect(results).toEqual(["result-002.md", "result-003.md", "result-004.md"]);

      // Инвариант парения для последней задачи: result с ТЕМ ЖЕ номером существует
      const meta = store.get(ctxId)!;
      const lastTaskHandoff = meta.handoffs[meta.handoffs.length - 1];
      expect(lastTaskHandoff.fileRef!.path).toBe(path.join(ctxDir, "tasks", "task-004.md"));
      expect(fs.existsSync(path.join(ctxDir, "results", "result-004.md"))).toBe(true);
    });

    test("recovery-инвариант: legacy detectIncompleteTask после каскада возвращает ПРАВИЛЬНО", async () => {
      await runCascade();

      const engine = new RecoveryEngine(new RecoveryConfigService({ maxRecoveries: 3 }));

      // Последний task-файл — task-004, у него есть result-004 → задача завершена.
      // «Сиротский» result-003 не должен влиять (детект сверяет номер с последним task).
      expect(engine.detectIncompleteTask(ctxDir, "agent-a", undefined)).toBeNull();

      // Незавершённый случай: новый task без result обнаруживается.
      fs.writeFileSync(
        path.join(ctxDir, "tasks", "task-005.md"),
        "# Задание: Пятая задача\n\nОписание",
      );
      const incomplete = engine.detectIncompleteTask(ctxDir, "agent-a", undefined);
      expect(incomplete).not.toBeNull();
      expect(incomplete!.context).toContain("task-005.md");
      expect(incomplete!.taskTitle).toBe("Пятая задача");
    });
  });
});
// ——— WP-F/M8: серверный дефолт-denylist + дельты конфигов агентов ———

describe("WP-F/M8 — denylist-политика (серверный дефолт + дельта конфига)", () => {
  /** Реатальный каталог agents/ репозитория (vitest cwd = server/). */
  const repoAgentsDir = path.resolve(process.cwd(), "..", "agents");

  test("DEFAULT_AGENT_DISABLED_TOOLS = прежний блок ×11 копий (22 orchestration-имени)", () => {
    // Регрессионный сторож эквивалентности: до WP-F этот список был продублирован
    // в config.json каждого агента; после — живёт здесь один раз.
    expect(DEFAULT_AGENT_DISABLED_TOOLS).toEqual([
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
    ]);
  });

  test("resolveAgentExcludeTools: дельта мержится с дефолтом; training разблокирует файловые тулы", () => {
    // Агент без дельты → ровно серверный дефолт
    expect(resolveAgentExcludeTools(DEFAULT_AGENT_DISABLED_TOOLS, {})).toEqual([...DEFAULT_AGENT_DISABLED_TOOLS]);
    // Дельта добавляется сверх дефолта (dedup)
    const merged = resolveAgentExcludeTools(DEFAULT_AGENT_DISABLED_TOOLS, { disabledTools: ["bash", "edit", "write"] });
    expect(merged).toHaveLength(DEFAULT_AGENT_DISABLED_TOOLS.length + 3);
    for (const t of ["bash", "edit", "write"]) expect(merged).toContain(t);
    // Дубликат в дельте не удваивается
    const dup = resolveAgentExcludeTools(DEFAULT_AGENT_DISABLED_TOOLS, { disabledTools: ["workflow"] });
    expect(dup.filter((t) => t === "workflow")).toHaveLength(1);
    // Обучающая сессия: read/write/edit/bash исключаются из denylist
    const training = resolveAgentExcludeTools(
      [...DEFAULT_AGENT_DISABLED_TOOLS, "bash", "edit", "write"], { disabledTools: ["bash"] }, true,
    );
    for (const t of ["read", "write", "edit", "bash"]) expect(training).not.toContain(t);
    // Оркестрация закрыта и в training тоже
    expect(training).toContain("subagent_isolated");
  });

  test("конфиги реальных агентов: disabledTools — только дельты (таблица эквивалентности)", () => {
    const agentDirs = fs.readdirSync(repoAgentsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(repoAgentsDir, e.name, "AGENT.md")))
      .map((e) => e.name)
      .sort();
    expect(agentDirs.length).toBeGreaterThanOrEqual(11);
    for (const id of agentDirs) {
      const cfg = JSON.parse(fs.readFileSync(path.join(repoAgentsDir, id, "config.json"), "utf8"));
      const delta: string[] = cfg.disabledTools ?? [];
      if (id === "feature-planner") {
        // Единственная дельта в системе: планировщик не пишет файлы/код
        expect(delta).toEqual(["bash", "edit", "write"]);
      } else {
        // Остальные агенты: дельты нет — итог = серверный дефолт (как раньше)
        expect(delta).toEqual([]);
      }
      // Эквивалентность «до/после»: итоговый denylist покрывает прежний блок ×11
      const finalDeny = resolveAgentExcludeTools(DEFAULT_AGENT_DISABLED_TOOLS, { disabledTools: delta });
      for (const t of DEFAULT_AGENT_DISABLED_TOOLS) expect(finalDeny).toContain(t);
    }
  });

  test("registry: model null/пустая строка/не-строка нормализуются к undefined (= дефолтная модель)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wp-f-model-semantics-"));
    try {
      const dir = path.join(tmp, "model-semantics");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "AGENT.md"), "# ms");
      const registry = new AgentRegistry(tmp);

      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ name: "ms", description: "d", model: null }));
      registry.reload();
      expect(registry.get("model-semantics")!.model).toBeUndefined();

      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ name: "ms", description: "d", model: "" }));
      registry.reload();
      expect(registry.get("model-semantics")!.model).toBeUndefined();

      // Не-строковое значение (например, число из ручной правки) тоже → undefined
      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ name: "ms", description: "d", model: 42 }));
      registry.reload();
      expect(registry.get("model-semantics")!.model).toBeUndefined();

      fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ name: "ms", description: "d", model: "provider/model-x" }));
      registry.reload();
      expect(registry.get("model-semantics")!.model).toBe("provider/model-x");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
