import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { SkillRegistry, type SkillDef } from "./skill-registry";
import { ContextStore, type ContextMeta, type Message } from "./context-store";
import { AgentRegistry } from "./registry";
// WP-F/M6: единые ok/err-хелперы инструментов планирования (toolError ставит isError).
import { toolError, toolOk } from "./tools/plan-utils";

import type { ServerToClientMessage } from "./ws-types";

export type Emit = (msg: ServerToClientMessage) => void;

/**
 * SkillInjector — модуль для инъекции навыков агентам и предоставления
 * инструментов list_skills / use_skill.
 */
export class SkillInjector {
  constructor(
    private skillRegistry: SkillRegistry,
    private store: ContextStore,
    private registry: AgentRegistry,
    private emit: Emit,
  ) {}

  /**
   * WP-R1d: небросающий доступ к реестру навыков.
   * registry.get бросает invalidSkillIdError на невалидном id (WP-A containment).
   * Здесь id приходит НЕ от ЛЛМ-тула, а из сохранённого состояния контекста
   * (ctx.skills / deliveredSkills): их клали apply_skills из WS-сообщения
   * (без валидации) и легаси-данные до WP-A — defensively пропускаем битый id,
   * чтобы инъекция не роняла сборку промпта.
   */
  private getSkillSafe(id: string): SkillDef | undefined {
    try {
      return this.skillRegistry.get(id);
    } catch {
      return undefined;
    }
  }

  /**
   * Инжектирует навыки, применённые к контексту, но ещё не переданные агенту.
   * Возвращает изменённый текст промпта с добавленными навыками.
   */
  inject(ctx: ContextMeta, agentId: string, text: string): { text: string; changed: boolean } {
    const delivered = ctx.deliveredSkills?.[agentId] ?? [];
    // getSkillSafe: id из сохранённого состояния могут быть malformed (см. хелпер)
    const pendingSkills = (ctx.skills ?? []).filter(
      (id) => !delivered.includes(id) && this.getSkillSafe(id),
    );

    if (pendingSkills.length === 0) {
      return { text, changed: false };
    }

    const blocks = pendingSkills
      .map((id) => {
        const sk = this.getSkillSafe(id)!;
        return `### ${sk.name}\n\n${sk.body.trim()}`;
      })
      .join("\n\n---\n\n");

    text = `⚡ Новые навыки. Запомни их и применяй в работе:\n\n${blocks}\n\n---\n\n${text}`;

    ctx.deliveredSkills = {
      ...(ctx.deliveredSkills ?? {}),
      [agentId]: [...delivered, ...pendingSkills],
    };
    this.store.save(ctx);

    return { text, changed: true };
  }

  /** Сбросить отметку о доставке навыка для агента (чтобы переинжектить). */
  resetDeliveredForAgent(ctx: ContextMeta, agentId: string) {
    if (!ctx.deliveredSkills?.[agentId]) return;
    const rest = { ...ctx.deliveredSkills };
    delete rest[agentId];
    ctx.deliveredSkills = Object.keys(rest).length > 0 ? rest : undefined;
    this.store.save(ctx);
  }

  /** Создать инструмент list_skills. */
  createListSkillsTool() {
    return defineTool({
      name: "list_skills",
      label: "Список навыков",
      description:
        "Показывает все навыки, созданные в системе, с описаниями и флагом автоприменения (autoApply). " +
        "Применить навык к себе можно инструментом use_skill — только если у него autoApply разрешено.",
      parameters: Type.Object({}),
      execute: async () => {
        const skills = this.skillRegistry.list();
        if (skills.length === 0) return toolOk("В системе пока нет навыков.");
        const lines = skills.map(
          (s) => `- ${s.id}: «${s.name}» — ${s.description || "без описания"} [автоприменение: ${s.autoApply ? "разрешено" : "запрещено"}]`,
        );
        return toolOk("Навыки системы:\n" + lines.join("\n"));
      },
    });
  }

  /** Создать инструмент use_skill. */
  createUseSkillTool(ctxId: string, agentId: string) {
    return defineTool({
      name: "use_skill",
      label: "Применить навык",
      description:
        "Применяет навык к текущему контексту и к твоей работе в рамках сессии. Доступны только навыки, у которых разрешено автоприменение (autoApply). " +
        "В результате вернётся полный текст навыка — применяй его правила дальше.",
      parameters: Type.Object({
        skillId: Type.String({ description: "ID навыка из list_skills" }),
      }),
      execute: async (_id, params: { skillId: string }) => {
        // WP-R1d: skillId — строка от ЛЛМ; registry.get бросает invalidSkillIdError
        // на malformed id ("../x", "A B", путь). В tool-пути rejection недопустим —
        // отдаём вежливый isError с «не найден»-семантикой, без internals/стека.
        let sk: SkillDef | undefined;
        try {
          sk = this.skillRegistry.get(params.skillId);
        } catch {
          sk = undefined;
        }
        if (!sk) return toolError(`Навык не найден: ${String(params.skillId).slice(0, 64)}. Посмотри доступные через list_skills.`);
        if (!sk.autoApply) {
          return toolError(
            `Навык «${sk.name}» не разрешает самоприменение агентом (автоприменение выключено). Попроси пользователя подключить его к чату вручную.`,
          );
        }
        const ctx = this.store.get(ctxId);
        if (!ctx) return toolError("Контекст задачи недоступен.");
        // Подключаем навык к контексту, если он ещё не подключён
        if (!(ctx.skills ?? []).includes(sk.id)) {
          ctx.skills = [...(ctx.skills ?? []), sk.id];
        }
        // Сбрасываем доставку для этого агента: при следующем запуске (новая сессия)
        // тело навыка инжектится автоматически — как навыки, подключённые пользователем.
        const delivered = ctx.deliveredSkills?.[agentId] ?? [];
        if (delivered.includes(sk.id)) {
          ctx.deliveredSkills = { ...(ctx.deliveredSkills ?? {}), [agentId]: delivered.filter((x) => x !== sk.id) };
        }
        this.store.save(ctx);
        const def = this.registry.get(agentId);
        const sysMsg: Message = {
          role: "system",
          text: `⚡ Агент «${def?.name ?? agentId}» применил навык «${sk.name}»`,
          ts: Date.now(),
        };
        this.store.appendMessage(ctxId, sysMsg);
        this.emit({ type: "message", ctxId, message: sysMsg });
        return toolOk(`Навык «${sk.name}» применён к контексту и к твоей работе в этой сессии. Правила навыка:\n\n${sk.body.trim()}`);
      },
    });
  }
}
