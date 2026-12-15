import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import type { AgentRegistry, AgentDef } from "./registry";
import type { ContextStore, Handoff, Message } from "./context-store";
import type { SkillInjector } from "./skills-injector.js";
import type { Emit } from "./runner.ts";
import type { AgentSessionManager } from "./session-manager.js";
import { PlanManager } from "@multiagents/plan-manager";
import { makeCreatePlanTool } from "./tools/create-plan";
import { makeUpdatePlanStepTool } from "./tools/update-plan-step";
import { makeAddSubtaskTool } from "./tools/add-subtask";
import { makeEmbedSubplanTool } from "./tools/embed-subplan";
import { makeGetPlanStatusTool } from "./tools/get-plan-status";
import { makeAddStepTool } from "./tools/add-step";
import { makeDeleteStepTool } from "./tools/delete-step";
import { makeDeletePlanTool } from "./tools/delete-plan";
import { makeUpdatePlanStepTaskTool } from "./tools/update-plan-step-task";
import { makeListPlansTool } from "./tools/list-plans";
import { makeSetActivePlanTool } from "./tools/set-active-plan";

function okText(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

function errText(text: string) {
  return { content: [{ type: "text" as const, text: `Ошибка: ${text}` }], details: { isError: true } };
}

/** Максимум попыток инкремента номера файла при коллизии (защита от бесконечного цикла). */
const MAX_FILE_NUM_ATTEMPTS = 1000;

/** Срезает ведущий префикс «Результат:»/«Задание:» из title — агент передаёт его уже с префиксом. */
function stripLeadingTitlePrefix(title: string): string {
  const stripped = title.replace(/^(Результат|Задание)\s*:\s*/i, "");
  return stripped.trim() === "" ? title : stripped.trim();
}

export type WriteTaskOrResultOk = { filePath: string; filename: string; fileNum: number };
export type WriteTaskOrResultErr = { error: string };

/**
 * WP-6/L3: запись task/result-файла — используется route_to_agent
 * (коллизии и баг нумерации раньше дублировались в отдельном туле handoff_file,
 * который удалён как избыточный).
 *
 * Collision-safe: если файл с таким именем уже существует — номер инкрементируется
 * до первого свободного (иначе два result с одинаковым handoff.id, как в сессии
 * 27bbfa44, перезаписывали результат первого). Семантика consumeCurrentHandoffId
 * (WP-6/M7) не меняется — collision-check стоит ПОСЛЕ выбора номера.
 */
function writeTaskOrResultFile(
  ctxDir: string,
  type: "task" | "result",
  fileNum: number,
  rawTitle: string,
  body: string,
): WriteTaskOrResultOk | WriteTaskOrResultErr {
  const dirPath = path.join(ctxDir, type === "task" ? "tasks" : "results");
  fs.mkdirSync(dirPath, { recursive: true });
  let num = fileNum;
  let filename = `${type}-${String(num).padStart(3, "0")}.md`;
  for (let attempt = 0; fs.existsSync(path.join(dirPath, filename)); attempt++) {
    if (attempt >= MAX_FILE_NUM_ATTEMPTS) {
      return { error: `Не удалось подобрать свободное имя файла ${type}-NNN.md (занято ${MAX_FILE_NUM_ATTEMPTS} имён подряд)` };
    }
    num += 1;
    filename = `${type}-${String(num).padStart(3, "0")}.md`;
  }
  const filePath = path.join(dirPath, filename);
  const title = stripLeadingTitlePrefix(rawTitle);
  const header = type === "task" ? `# Задание: ${title}\n\n` : `# Результат: ${title}\n\n`;
  fs.writeFileSync(filePath, header + body, "utf8");
  return { filePath, filename, fileNum: num };
}

export function makeListAgentsTool(registry: AgentRegistry) {
  return defineTool({
    name: "list_agents",
    label: "Список агентов",
    description:
      "Показывает всех агентов системы с их описаниями. Вызывай перед route_to_agent, чтобы выбрать, кому передать диалог.",
    parameters: Type.Object({}),
    execute: async () => {
      const lines = registry.list().map((a) => `- ${a.id}: ${a.description}`);
      return okText("Агенты системы:\n" + lines.join("\n"));
    },
  });
}

/**
 * WP-15: публичный интерфейс AgentSessionManager, который использует route_to_agent —
 * только два метода handoff-id (Pick вместо полного класса, чтобы tool не тянул
 * зависимость от всего менеджер-слоя).
 */
export type HandoffIdSource = Pick<AgentSessionManager, "consumeCurrentHandoffId" | "getCurrentHandoffId">;

export function makeRouteTool(ctxId: string, agentId: string, store: ContextStore, registry: AgentRegistry, emit: Emit, maxHandoffs: number, sessionManager?: HandoffIdSource) {
  return defineTool({
    name: "route_to_agent",
    label: "Передача диалога",
    description:
      "Передаёт задачу другому агенту. Создаёт файл задания или результата в рабочей директории контекста и передаёт управление целевому агенту. " +
      "Используй type='task' для передачи задачи на выполнение, type='result' — для отправки результата обратно.",
    parameters: Type.Object({
      agentId: Type.String({ description: "ID целевого агента (см. list_agents)" }),
      reason: Type.String({ description: "Одно короткое предложение — причина передачи (покажется пользователю в интерфейсе)" }),
      type: Type.Union([Type.Literal("task"), Type.Literal("result")], { description: "'task' = передать задачу на выполнение, 'result' = отправить результат обратно" }),
      title: Type.String({ description: "Краткое название задачи или результата (1-5 слов) — станет заголовком в интерфейсе" }),
      body: Type.String({ description: "Полное описание задания или результата в markdown формате" }),
    }),
    execute: async (_id, params) => {
      const ctx = store.get(ctxId);
      if (ctx?.trainingAgentId) {
        return errText("Во время обучающей сессии передача задач другим агентам запрещена. Объясни пользователю, что ты сам продолжишь работу.");
      }

      // Валидация параметров
      if (params.type === "task" && (!params.title || !params.body)) {
        return errText("Для type='task' обязательны параметры title и body");
      }
      if (params.type === "result" && (!params.body)) {
        return errText("Для type='result' обязателен параметр body");
      }

      // WP-6/M7: title у result может отсутствовать — фолбэк вместо «Результат: undefined».
      const rawTitle = typeof params.title === "string" ? params.title.trim() : "";
      const title = rawTitle || (params.type === "result" ? "Результат передачи" : "Задание");

      const target = registry.get(params.agentId);
      if (!target) {
        return errText(`Агент "${params.agentId}" не найден. Доступны: ${registry.list().map((a) => a.id).join(", ")}`);
      }
      if (params.agentId === agentId) {
        return errText("Этот диалог уже обрабатывает данный агент");
      }
      if (!ctx || ctx.handoffs.length >= maxHandoffs) {
        return errText(`Достигнут лимит передач в цепочке (${maxHandoffs}). Продолжи работу сам.`);
      }

      // Создаём файл задания или результата
      const { dir: ctxDir } = store.resolveDir(ctxId);

      let fileNum: number;
      if (params.type === "task") {
        ctx.taskCounter = (ctx.taskCounter ?? 0) + 1;
        fileNum = ctx.taskCounter;
        store.save(ctx);
      } else {
        // WP-6/M7: номер result-файла берём из currentHandoffId и СРАЗУ consommируем —
        // иначе повторный result (или пересозданная сессия с устаревшим состоянием)
        // перезаписал бы уже существующий файл.
        if (sessionManager?.consumeCurrentHandoffId) {
          fileNum = sessionManager.consumeCurrentHandoffId(ctxId, agentId) ?? 0;
        } else if (sessionManager?.getCurrentHandoffId) {
          fileNum = sessionManager.getCurrentHandoffId(ctxId, agentId) ?? 0;
        } else {
          fileNum = ctx.taskCounter ?? 0;
        }
        if (fileNum === 0) return errText("Нет активного задания для этого агента. Сначала создайте задачу через route_to_agent(type='task')");
      }

      const written = writeTaskOrResultFile(ctxDir, params.type, fileNum, title, params.body);
      if ("error" in written) return errText(written.error);
      const { filePath, fileNum: writtenNum } = written;

      // Синхронизация счётчика: taskCounter догоняет фактически занятые номера.
      // Иначе collision-guard (safety-net) поднимает result-номер выше счётчика, и
      // СЛЕДУЮЩИЙ task-N получает result-N, занятый «сиротским» result-файлом цепочки
      // (рассинхрон task↔result) — legacy-детект в recovery.ts парит файлы по номеру.
      ctx.taskCounter = Math.max(ctx.taskCounter ?? 0, writtenNum);

      // Формируем Handoff с ссылкой на файл (id = фактический номер записанного файла —
      // при коллизии номер мог быть инкрементирован)
      const now = Date.now();
      const handoff: Handoff = {
        from: agentId,
        to: params.agentId,
        reason: params.reason,
        id: writtenNum,
        fileRef: {
          path: filePath,
          type: params.type,
          title,
          timestamp: now,
        },
        ts: now,
      };

      ctx.pendingHandoff = handoff;
      store.save(ctx);
      emit({ type: "handoff_pending", ctxId, handoff });

      return okText(
        `Передача запланирована: задача «${title}» будет передана агенту "${params.agentId}" (${target.description}). ` +
          `Файл задания создан: ${filePath}. Пользователь видит передачу в интерфейсе и может её отменить. Заверши текущий ход.`,
      );
    },
  });
}

export function makeAskUserTool(ctxId: string, agentId: string, store: ContextStore, emit: Emit, _sessionsKey: () => string) {
  return defineTool({
    name: "ask_user",
    label: "Спросить пользователя",
    description:
      "Задаёт вопрос пользователю и ждёт его ответа. Вызывай, когда не хватает информации для продолжения (уточнение требований, выбор варианта, подтверждение). " +
      "Текущий ход завершится, пользователь увидит вопрос и ответит. Ответ придёт тебе в следующем сообщении — продолжи работу с ним.",
    parameters: Type.Object({
      question: Type.String({ description: "Вопрос к пользователю (чёткий, конкретный, с вариантами если есть)" }),
    }),
    execute: async (_id, params: { question: string }) => {
      const ctx = store.get(ctxId)!;
      ctx.awaitingUser = { agentId, question: params.question };
      store.save(ctx);
      emit({ type: "ask_user", ctxId, agentId, question: params.question });
      const sysMsg: Message = {
        role: "system",
        text: `❓ ${agentId} задал вопрос пользователю: «${params.question}» — ждёт ответа. Это НЕ прерывание цепочки.`,
        ts: Date.now(),
      };
      store.appendMessage(ctxId, sysMsg);
      emit({ type: "message", ctxId, message: sysMsg });
      return okText(`Вопрос отправлен пользователю: «${params.question}». ХОД ЗАВЕРШЁН — ответ пользователя придёт в следующем сообщении.`);
    },
  });
}

export function makeSharedStoreTool(sharedDir: string) {
  return defineTool({
    name: "artifact_store",
    label: "Общее хранилище артефактов",
    description:
      "Возвращает путь к общему хранилищу артефактов — «долговременной памяти», доступной всем агентам во всех чатах.",
    parameters: Type.Object({}),
    execute: async () => {
      fs.mkdirSync(sharedDir, { recursive: true });
      const indexPath = path.join(sharedDir, "INDEX.md");
      if (!fs.existsSync(indexPath)) {
        fs.writeFileSync(
          indexPath,
          "# Индекс хранилища артефактов\n\nКороткие пояснения к разделам. Начинай с этого файла.\n\nФормат записи: `- <каталог>` — что внутри (контекст/задача, дата)\n\n---\n",
          "utf8",
        );
      }
      return okText(
        `Общее хранилище артефактов: ${sharedDir}\nИндекс: ${indexPath}\n\nПротокол работы:\n` +
          `1. Сначала прочитай INDEX.md — возможно, нужное уже лежит в хранилище.\n` +
          `2. Свои артефакты клади в отдельный подкаталог: строчные буквы, дефисы.\n` +
          `3. После записи добавь в INDEX.md запись о своём каталоге.`,
      );
    },
  });
}

export function makeCreateAgentTool(registry: AgentRegistry, agentsDir: string, emit: Emit, defaultDisabledToolNames: () => Promise<string[]>) {
  return defineTool({
    name: "create_agent",
    label: "Создать агента",
    description:
      "Создаёт нового агента в системе: записывает его системный промпт, правила и навыки в agents/<name>/ и регистрирует.",
    parameters: Type.Object({
      name: Type.String({ description: "ID агента: нижний регистр, дефисы (например code-reviewer)" }),
      description: Type.String({ description: "Короткое описание (1-2 предложения)" }),
      systemPrompt: Type.String({ description: "Системный промпт: роль, возможности, правила работы" }),
      rules: Type.Optional(Type.Array(
        Type.Object({ name: Type.String(), content: Type.String() })
      )),
      skills: Type.Optional(Type.Array(
        Type.Object({ name: Type.String(), description: Type.String(), content: Type.String() })
      )),
    }),
    execute: async (_id, params) => {
      try {
        // WP-6/H3: rules/skills передаём как есть ({name, content}) — registry.create()
        // пишет каждое правило в свой файл по name. Прежняя конвертация в массив строк
        // теряла имена → все правила затирались в один rule.md.
        const def = registry.create({
          name: params.name,
          description: params.description,
          systemPrompt: params.systemPrompt,
          rules: Array.isArray(params.rules) ? params.rules : undefined,
          skills: Array.isArray(params.skills) ? params.skills : undefined,
        });
        try {
          const disabled = await defaultDisabledToolNames();
          if (disabled.length > 0) {
            const cfgPath = path.join(agentsDir, def.id, "config.json");
            const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
            cfg.disabledTools = disabled;
            fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
          }
        } catch (e) {
          console.error("[runner] не удалось записать denylist нового агента:", e);
        }
        registry.reload();
        emit({ type: "agents", agents: registry.list() });
        return okText(`Агент "${def.id}" создан и зарегистрирован. Директория: ${path.join(agentsDir, def.id)}`);
      } catch (e) {
        return errText(e instanceof Error ? e.message : String(e));
      }
    },
  });
}

export function makeDeleteAgentTool(registry: AgentRegistry, emit: Emit) {
  return defineTool({
    name: "delete_agent",
    label: "Удалить агента",
    description:
      "Удаляет агента из системы. Системные агенты (orchestrator, agent-creator) удалить нельзя.",
    parameters: Type.Object({
      name: Type.String({ description: "ID агента для удаления" }),
    }),
    execute: async (_id, params) => {
      try {
        registry.delete(params.name);
        emit({ type: "agents", agents: registry.list() });
        return okText(`Агент "${params.name}" удалён.`);
      } catch (e) {
        return errText(e instanceof Error ? e.message : String(e));
      }
    },
  });
}

export function makeNotifyTool(emit: Emit, ctxId: string) {
  return defineTool({
    name: "notify",
    label: "Уведомление пользователю",
    description:
      "Отправляет короткое уведомление пользователю в чат (toast). Используйте для информирования о прогрессе, важных событиях или ошибках.",
    parameters: Type.Object({
      message: Type.String({ description: "Текст уведомления (кратко, до 100 символов)" }),
      sticky: Type.Optional(
        Type.Boolean({ description: "true — уведомление не закрывается автоматически (по умолчанию false)" })
      ),
    }),
    execute: async (_id, params) => {
      emit({ type: "agent_notification", ctxId, message: params.message, sticky: params.sticky });
      return okText(`Уведомление отправлено: "${params.message}"`);
    },
  });
}

/** Фабрика всех инструментов агента. */
export function buildAgentTools(ctxId: string, agentId: string, def: AgentDef, store: ContextStore, registry: AgentRegistry, emit: Emit, sharedDir: string, agentsDir: string, maxHandoffs: number, defaultDisabledToolNames: () => Promise<string[]>, skillInjector: SkillInjector, sessionsKey: () => string, sessionManager?: HandoffIdSource) {
  const manager = PlanManager.getInstance();
  const tools = [
    makeListAgentsTool(registry),
    makeRouteTool(ctxId, agentId, store, registry, emit, maxHandoffs, sessionManager),
    makeAskUserTool(ctxId, agentId, store, emit, sessionsKey),
    skillInjector.createListSkillsTool(),
    skillInjector.createUseSkillTool(ctxId, agentId),
    makeSharedStoreTool(sharedDir),
    makeNotifyTool(emit, ctxId),
    makeCreatePlanTool(ctxId, store, emit),
    makeUpdatePlanStepTool(ctxId, store, emit),
    makeAddSubtaskTool(ctxId, store),
    makeEmbedSubplanTool(ctxId, store, emit),
    makeGetPlanStatusTool(ctxId, store),
    makeListPlansTool(ctxId, store, manager),
    makeSetActivePlanTool(ctxId, store, emit),
    makeAddStepTool(ctxId, store, emit),
    makeDeleteStepTool(ctxId, store, emit),
    makeDeletePlanTool(ctxId, store, emit),
    makeUpdatePlanStepTaskTool(ctxId, store, emit),
  ];
  if (agentId === "agent-creator") {
    tools.push(makeCreateAgentTool(registry, agentsDir, emit, defaultDisabledToolNames));
    tools.push(makeDeleteAgentTool(registry, emit));
  }
  const deniedNames = new Set(def.disabledTools ?? []);
  return tools.filter((t) => !deniedNames.has(t.name));
}