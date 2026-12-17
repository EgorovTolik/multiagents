/**
 * WP-R1d: тул use_skill и SkillInjector.inject — LLM-мусор в skillId не должен
 * превращаться в rejection из execute. registry.get бросает invalidSkillIdError
 * на malformed id (WP-A containment); tool-путь обязан отдать isError с
 * «не найден»-семантикой. Валидный id — поведение как раньше.
 */

import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContextStore } from "../src/context-store";
import { AgentRegistry } from "../src/registry";
import { SkillRegistry } from "../src/skill-registry";
import { SkillInjector } from "../src/skills-injector";

function text(res: any): string {
  return (res?.content ?? []).map((c: any) => c.text ?? "").join("\n");
}
function isErr(res: any): boolean {
  return res?.details?.isError === true;
}

describe("WP-R1d: skills-injector (use_skill / inject)", () => {
  let root: string;
  let skillsDir: string;
  let agentsDir: string;
  let store: ContextStore;
  let skillRegistry: SkillRegistry;
  let agentRegistry: AgentRegistry;
  let injector: SkillInjector;
  let events: any[];
  let ctxId: string;

  const emit = (m: any) => { events.push(m); };

  /** Навык на диске: config.json + SKILL.md (формат SkillRegistry). */
  function seedSkill(id: string, autoApply = true, body = "Правила навыка.") {
    const dir = path.join(skillsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ name: `Навык ${id}`, description: "desc", autoApply }),
    );
    fs.writeFileSync(path.join(dir, "SKILL.md"), body);
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "skills-injector-test-"));
    skillsDir = path.join(root, "skills");
    agentsDir = path.join(root, "agents");
    fs.mkdirSync(skillsDir, { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });
    store = new ContextStore(path.join(root, "contexts"), "orchestrator");
    skillRegistry = new SkillRegistry(skillsDir);
    agentRegistry = new AgentRegistry(agentsDir);
    injector = new SkillInjector(skillRegistry, store, agentRegistry, emit);
    events = [];
    ctxId = store.create("чат WP-R1d").id;
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  // ——— use_skill: malformed id от ЛЛМ ———

  describe("use_skill: malformed skillId → isError (не rejection)", () => {
    const tool = () => injector.createUseSkillTool(ctxId, "agent-x");

    const MALFORMED_IDS = [
      ["../secret", "traversal"],
      ["A B", "пробел и заглавные"],
      ["/etc/passwd", "абсолютный путь"],
      ["../../outside", "двойной traversal"],
      ["ok-skill/extra", "путь с вложенным id"],
    ] as const;

    for (const [id, label] of MALFORMED_IDS) {
      test(`skillId=${JSON.stringify(id)} (${label}) → isError «не найден», execute не reject'ится`, async () => {
        seedSkill("ok-skill");
        const res = await (tool() as any).execute("t1", { skillId: id });
        expect(isErr(res)).toBe(true);
        const t = text(res);
        expect(t).toMatch(/не найден/i);
        // без internals: в ответе нет стека/имён файлов реестра
        expect(t).not.toMatch(/skill-registry|resolveSkillDir|invalidSkillId/i);
      });
    }

    test("invariant: тот же malformed id в registry.get действительно бросает (защита от регрессии)", () => {
      expect(() => skillRegistry.get("../secret")).toThrow();
      expect(() => skillRegistry.get("A B")).toThrow();
    });
  });

  // ——— use_skill: валидный id — как раньше ———

  describe("use_skill: валидный skillId", () => {
    test("autoApply=true → навык применён (без isError, тело навыка в ответе)", async () => {
      seedSkill("my-skill", true, "Делай раз.");
      const res = await (injector.createUseSkillTool(ctxId, "agent-x") as any).execute("t1", { skillId: "my-skill" });
      expect(isErr(res)).toBe(false);
      expect(text(res)).toContain("Делай раз.");
      // навык подключён к контексту и отправлено системное сообщение
      const meta = store.get(ctxId)!;
      expect(meta.skills).toContain("my-skill");
      expect(events.some((e) => e.type === "message")).toBe(true);
    });

    test("autoApply=false → isError про автоприменение", async () => {
      seedSkill("manual-skill", false);
      const res = await (injector.createUseSkillTool(ctxId, "agent-x") as any).execute("t1", { skillId: "manual-skill" });
      expect(isErr(res)).toBe(true);
      expect(text(res)).toMatch(/автоприменение/i);
    });

    test("валидный id, но навык не существует → isError «не найден»", async () => {
      const res = await (injector.createUseSkillTool(ctxId, "agent-x") as any).execute("t1", { skillId: "ghost-skill" });
      expect(isErr(res)).toBe(true);
      expect(text(res)).toMatch(/не найден/i);
    });
  });

  // ——— inject: malformed id в сохранённом состоянии контекста ———

  describe("inject: битый skill-id в ctx.skills не роняет инъекцию", () => {
    test("битые id пропускаются, валидный навык инжектится", () => {
      seedSkill("good-skill", true, "Тело навыка.");
      const meta = store.get(ctxId)!;
      // apply_skills из WS идёт без валидации — легаси/мусор мог осесть в ctx.skills
      store.applySkills(ctxId, ["../secret", "A B", "good-skill"]);
      const out = injector.inject(meta, "agent-x", "Исходный промпт");
      expect(out.changed).toBe(true);
      expect(out.text).toContain("Тело навыка.");
      expect(out.text).toContain("Исходный промпт");
      // в deliveredSkills попал только реально доставленный (валидный) id
      expect(meta.deliveredSkills?.["agent-x"]).toEqual(["good-skill"]);
    });

    test("только битые id → text без изменений, changed=false", () => {
      const meta = store.get(ctxId)!;
      store.applySkills(ctxId, ["../secret", "/etc/passwd"]);
      const out = injector.inject(meta, "agent-x", "Промпт");
      expect(out.changed).toBe(false);
      expect(out.text).toBe("Промпт");
    });
  });
});
