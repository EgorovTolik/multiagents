import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { ContextStore } from "../src/context-store";
import { isValidPlanId, toolError, toolOk } from "../src/tools/plan-utils";
import { makeCreatePlanTool } from "../src/tools/create-plan";
import { makeDeletePlanTool } from "../src/tools/delete-plan";
import { makeEmbedSubplanTool } from "../src/tools/embed-subplan";
import { makeListPlansTool } from "../src/tools/list-plans";
import { makeAddStepTool } from "../src/tools/add-step";
import { PlanManager, Plan } from "@multiagents/plan-manager";

/**
 * WP-F: тесты тулов планирования (delete_plan, embed_subplan, UUID-валидация planId).
 *
 * - delete_plan: isError на всех ошибках (раньше «Ошибка:…» уходил как успех);
 *   семантика = PlanService.deletePlan (удаляет файл плана + чистит кэш) +
 *   сброс активной ссылки;
 * - embed_subplan: подплан НЕ виден в listPlans (живёт в <plans>/subplans/),
 *   откат сироты при падении setPlan;
 * - UUID-валидация planId: path traversal через тулы отбит до обращения к диску.
 *
 * Изоляция PlanManager: singleton создаётся при импорте компонента, поэтому
 * contextsRoot задаётся через env ДО импортов (vi.hoisted). ContextStore
 * использует тот же корень — пути тулов и стора совпадают.
 */
const { pmRoot } = vi.hoisted(() => {
  const dir = `/tmp/wp-f-plan-tools-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  process.env.PLAN_MANAGER_CONTEXTS_ROOT = dir;
  return { pmRoot: dir };
});

function text(res: any): string {
  return (res?.content ?? []).map((c: any) => c.text ?? "").join("\n");
}
function isErr(res: any): boolean {
  return res?.details?.isError === true;
}

describe("WP-F: тулы планирования", () => {
  let store: ContextStore;
  let ctxId: string;
  let events: any[];
  const emit = (m: any) => { events.push(m); };
  let manager: PlanManager;

  beforeEach(() => {
    fs.rmSync(pmRoot, { recursive: true, force: true });
    fs.mkdirSync(pmRoot, { recursive: true });
    manager = PlanManager.getInstance();
    store = new ContextStore(pmRoot, "orchestrator");
    const meta = store.create("чат WP-F");
    ctxId = meta.id;
    events = [];
  });

  afterEach(() => {
    fs.rmSync(pmRoot, { recursive: true, force: true });
  });

  // ——— Хелперы ok/err ———

  describe("plan-utils хелперы (M6/M7)", () => {
    test("toolOk — без isError; toolError — ВСЕГДА isError + автопрефикс «Ошибка:»", () => {
      const ok = toolOk("готово");
      expect(ok.details).toEqual({});
      const e1 = toolError("план не найден");
      expect(e1.details.isError).toBe(true);
      expect(text(e1)).toBe("Ошибка: план не найден");
      // уже префиксованный текст — не дублируем префикс
      const e2 = toolError("Ошибка загрузки: boom");
      expect(text(e2)).toBe("Ошибка загрузки: boom");
    });

    test("isValidPlanId: UUID проходит, traversal и мусор — нет", () => {
      expect(isValidPlanId("550e8400-e29b-41d4-a716-446655440000")).toBe(true);
      expect(isValidPlanId("../../evil")).toBe(false);
      expect(isValidPlanId("..%2f..%2fotherctx")).toBe(false);
      expect(isValidPlanId("aabbccdd")).toBe(false);
      expect(isValidPlanId("")).toBe(false);
      expect(isValidPlanId(undefined)).toBe(false);
    });
  });

  // ——— delete_plan (M7 + унификация delete-семантики) ———

  describe("delete_plan", () => {
    async function createPlan(title = "План") {
      const tool = makeCreatePlanTool(ctxId, store, emit as any);
      const res = await (tool as any).execute("c1", { title });
      expect(isErr(res)).toBe(false);
      return manager.loadPlan(ctxId, (res.content[0].text.match(/ID: ([0-9a-f-]{36})/) as RegExpMatchArray)[1])!;
    }

    test("удаляет файл плана с диска; активная ссылка сбрасывается; plan_deleted эмитится", async () => {
      const plan = await createPlan("Удаляемый");
      const file = path.join(pmRoot, ctxId, "plans", `${plan.id}.json`);
      expect(fs.existsSync(file)).toBe(true);
      // план уже активен (create_plan ставит его активным)

      const tool = makeDeletePlanTool(ctxId, store, emit as any);
      const res = await (tool as any).execute("d1", { planId: plan.id });

      expect(isErr(res)).toBe(false);
      expect(text(res)).toContain("удалён");
      expect(fs.existsSync(file)).toBe(false);
      expect(store.getActivePlanId(store.get(ctxId)!)).toBeUndefined();
      // WP-R3b (#28): событие несёт planId и эмитится при удалении активного плана
      expect(events.some((e) => e.type === "plan_deleted" && e.ctxId === ctxId && e.planId === plan.id)).toBe(true);
    });

    test("неактивный план: файл удалён, активная ссылка не тронута", async () => {
      await (makeCreatePlanTool(ctxId, store, emit as any) as any).execute("c2", { title: "План A" });
      const planA = (await manager.listPlans(ctxId)).find((p) => p.title === "План A")!;
      // Создаём второй план и оставляем первый активным
      const other = await manager.createPlan(ctxId, { title: "План B", createdBy: "u" });
      const tool = makeDeletePlanTool(ctxId, store, emit as any);
      events.length = 0;
      const res = await (tool as any).execute("d2", { planId: other.id });
      expect(isErr(res)).toBe(false);
      expect(fs.existsSync(path.join(pmRoot, ctxId, "plans", `${other.id}.json`))).toBe(false);
      expect(store.getActivePlanId(store.get(ctxId)!)).toBe(planA.id);
      // WP-R3b (#28): plan_deleted эмитится ВСЕГДА — консистентно с REST DELETE
      expect(events.some((e) => e.type === "plan_deleted" && e.ctxId === ctxId && e.planId === other.id)).toBe(true);
    });

    test("isError: невалидный planId (traversal) — файл чужого контекста НЕ тронут", async () => {
      // «Чужой» план в другом контексте на диске
      const foreignCtx = "deadbeef";
      const foreignPlan = await manager.createPlan(foreignCtx, { title: "Чужой", createdBy: "u" });
      const foreignFile = path.join(pmRoot, foreignCtx, "plans", `${foreignPlan.id}.json`);

      const tool = makeDeletePlanTool(ctxId, store, emit as any);
      const res = await (tool as any).execute("d3", { planId: `../../../${foreignCtx}/plans/${foreignPlan.id}` });
      expect(isErr(res)).toBe(true);
      expect(text(res)).toContain("Некорректный ID плана");
      expect(fs.existsSync(foreignFile)).toBe(true);

      // UUID-формат, но план не найден → isError «удалять нечего»
      const res2 = await (tool as any).execute("d4", { planId: "550e8400-e29b-41d4-a716-446655440000" });
      expect(isErr(res2)).toBe(true);
      expect(text(res2)).toContain("не найден");
    });

    test("isError: контекст не найден", async () => {
      const tool = makeDeletePlanTool("ffffffff", store, emit as any);
      const res = await (tool as any).execute("d5", { planId: "550e8400-e29b-41d4-a716-446655440000" });
      expect(isErr(res)).toBe(true);
      expect(text(res)).toContain("не найден");
    });
  });

  // ——— embed_subplan (изоляция от listPlans + откат сироты) ———

  describe("embed_subplan", () => {
    /** План с одним шагом; возвращает [plan, stepId]. */
    async function planWithStep() {
      const plan = await manager.createPlan(ctxId, { title: "Корневой", createdBy: "u" });
      const step = await plan.addStep("Шаг один");
      await plan.save();
      store.setActivePlanId(store.get(ctxId)!, plan.id);
      store.save(store.get(ctxId)!);
      // Файлы корневого плана в plans/ (json без subplans) — «мусором» не считаем
      return [plan, step.id] as const;
    }

    /** Файлы в корне plans/ кроме json самого корневого плана — «мусор», которого быть не должно. */
    function strayRootPlanFiles(plan: Plan): string[] {
      return fs
        .readdirSync(path.join(pmRoot, ctxId, "plans"))
        .filter((f) => f.endsWith(".json") && f !== `${plan.id}.json`);
    }

    test("подплан НЕ попадает в listPlans и лежит в <plans>/subplans/<id>.json", async () => {
      const [, stepId] = await planWithStep();
      const tool = makeEmbedSubplanTool(ctxId, store, emit as any);
      const res = await (tool as any).execute("e1", {
        stepId, subplanTitle: "Вложенный подплан", subplanDescription: "детали",
      });
      expect(isErr(res)).toBe(false);

      // Файл подплана — в subplans/, не в корне plans/
      const rootPlans = fs.readdirSync(path.join(pmRoot, ctxId, "plans")).filter((f) => f.endsWith(".json"));
      const subId = (text(res).match(/ID: ([0-9a-f-]{36})/) as RegExpMatchArray)[1];
      expect(fs.existsSync(path.join(pmRoot, ctxId, "plans", "subplans", `${subId}.json`))).toBe(true);
      expect(rootPlans.some((f) => f === `${subId}.json`)).toBe(false);

      // listPlans (тул) видит только корневой план
      const listTool = makeListPlansTool(ctxId, store, manager);
      const listed = await (listTool as any).execute("l1", {});
      expect(text(listed)).toContain("Корневой");
      expect(text(listed)).not.toContain("Вложенный подплан");
      // и программно тоже
      const items = await manager.listPlans(ctxId);
      expect(items.map((p: any) => p.title)).toEqual(["Корневой"]);

      // plan_updated эмитится; шаг ссылается на subplans-путь
      expect(events.some((e) => e.type === "plan_updated" && e.ctxId === ctxId)).toBe(true);
    });

    test("падение setPlan → откат сироты: файл подплана удалён, isError", async () => {
      const [plan, stepId] = await planWithStep();
      const spy = vi.spyOn(Plan.prototype, "setPlan").mockRejectedValueOnce(new Error("boom"));
      try {
        const tool = makeEmbedSubplanTool(ctxId, store, emit as any);
        const res = await (tool as any).execute("e2", { stepId, subplanTitle: "Сирота" });
        expect(isErr(res)).toBe(true);
        expect(text(res)).toContain("boom");
        // В корне plans/ (кроме корневого плана) и в subplans/ нет файла созданного подплана
        expect(strayRootPlanFiles(plan)).toHaveLength(0);
        const subDir = path.join(pmRoot, ctxId, "plans", "subplans");
        if (fs.existsSync(subDir)) {
          expect(fs.readdirSync(subDir).filter((f) => f.endsWith(".json"))).toHaveLength(0);
        }
        expect(events.some((e) => e.type === "plan_updated")).toBe(false);
      } finally {
        spy.mockRestore();
      }
    });

    test("шаг не найден → isError, файлы НЕ создаются", async () => {
      const [plan, stepId] = await planWithStep();
      const tool = makeEmbedSubplanTool(ctxId, store, emit as any);
      const res = await (tool as any).execute("e3", { stepId: "ghost-step", subplanTitle: "X" });
      expect(isErr(res)).toBe(true);
      expect(text(res)).toContain("не найден");
      expect(strayRootPlanFiles(plan)).toHaveLength(0);
    });
  });

  // ——— UUID-валидация planId в тулах (открытый вопрос WP-A) ———

  describe("UUID-валидация planId в тулах", () => {
    test("add_step с traversal planId → isError, чтение чужого контекста отбито", async () => {
      const foreignCtx = "deadbeef";
      const foreignPlan = await manager.createPlan(foreignCtx, { title: "Чужой", createdBy: "u" });
      // Пытаемся достать шаги чужого плана через подстановку пути
      const tool = makeAddStepTool(ctxId, store, emit as any);
      const res = await (tool as any).execute("a1", {
        task: "злая задача",
        planId: `../../../${foreignCtx}/plans/${foreignPlan.id}`,
      });
      expect(isErr(res)).toBe(true);
      expect(text(res)).toContain("Некорректный ID плана");
      // Чужой план не изменён
      const reload = await manager.loadPlanByFile(path.join(pmRoot, foreignCtx, "plans", `${foreignPlan.id}.json`));
      expect(reload).not.toBeNull();
    });

    test("getTargetPlan: активный planId не-UUID в состоянии контекста → isError (не loadPlan)", async () => {
      const meta = store.get(ctxId)!;
      meta.activePlanId = "../../secret";
      store.save(meta);
      const addStep = makeAddStepTool(ctxId, store, emit as any);
      const res = await (addStep as any).execute("a2", { task: "t" });
      expect(isErr(res)).toBe(true);
      expect(text(res)).toContain("Некорректный ID плана");
    });
  });
});