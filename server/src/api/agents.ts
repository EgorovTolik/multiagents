import { Router } from "express";
import path from "path";
import fs from "fs";
import type { AgentRegistry } from "../registry";
import { readJson, readMarkdownDir, syncMarkdownDir } from "../utils";
import { notFoundError } from "../error-types";
import { apiErrorMiddleware, sendError } from "../api-error";
import type { ServerToClientMessage } from "../ws-types";

interface UpdateAgentBody {
  name?: string;
  description?: string;
  disabledTools?: string[];
  model?: string;
  thinkingLevel?: string;
  forgetSessionAfterStep?: boolean;
  systemPrompt?: string;
  rules?: Array<{ filename: string; content: string }>;
  skills?: Array<{ filename: string; content: string }>;
}

export function createAgentsRouter(registry: AgentRegistry, agentsDir: string, broadcast: (msg: ServerToClientMessage) => void) {
  const router = Router();

  // Список агентов
  router.get("/api/agents", (_req, res) => {
    const list = registry.list().map((a) => ({ id: a.id, name: a.name, description: a.description }));
    res.json(list);
  });

  // Детали агента
  router.get("/api/agents/:id/detail", (req, res) => {
    const id = String(req.params.id ?? "");
    const dir = path.join(agentsDir, id);
    if (!id || id.includes("..") || id.includes("/") || !fs.existsSync(dir)) {
      res.status(404).json(notFoundError("Агент не найден"));
      return;
    }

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
    const promptPath = path.join(dir, "AGENT.md");
    const systemPrompt = fs.existsSync(promptPath) ? fs.readFileSync(promptPath, "utf8") : "";
    const rulesDir = path.join(dir, "rules");
    const rules = readMarkdownDir(rulesDir);
    const skillsDir = path.join(dir, "skills");
    const skills = readMarkdownDir(skillsDir);

    const disabledTools = Array.isArray(cfg.disabledTools) ? cfg.disabledTools : [];

    res.json({
      id, name: cfg.name ?? id, description: cfg.description ?? "", disabledTools,
      model: cfg.model ?? null, thinkingLevel: cfg.thinkingLevel ?? null,
      forgetSessionAfterStep: cfg.forgetSessionAfterStep === true,
      systemPrompt, rules, skills,
    });
  });

  // Обновление агента
  router.put("/api/agents/:id", (req, res) => {
    const id = String(req.params.id ?? "");
    const dir = path.join(agentsDir, id);
    if (!id || id.includes("..") || id.includes("/") || !fs.existsSync(dir)) {
      res.status(404).json(notFoundError("Агент не найден"));
      return;
    }

    try {
      const body = req.body as unknown as UpdateAgentBody;
      const { name, description, disabledTools, model, thinkingLevel, forgetSessionAfterStep, systemPrompt, rules, skills } = body;

      // WP-A: merge-семантика — читаем существующий config.json и мержим только
      // переданные поля (!== undefined), сохраняя неизвестные ключи; частичный
      // апдейт больше не затирает остальные настройки.
      const cfgPath = path.join(dir, "config.json");
      const cfg: Record<string, unknown> = readJson<Record<string, unknown>>(cfgPath, {});

      if (typeof name === "string" && name.trim()) cfg.name = name.trim();
      if (description !== undefined) cfg.description = description;
      if (Array.isArray(disabledTools)) cfg.disabledTools = [...new Set(disabledTools)];
      // model/thinkingLevel: строка — установить, null — явно сбросить, undefined — оставить как есть
      if (model !== undefined) {
        if (typeof model === "string" && model.trim()) cfg.model = model.trim();
        else delete cfg.model;
      }
      if (thinkingLevel !== undefined) {
        if (typeof thinkingLevel === "string" && thinkingLevel.trim()) cfg.thinkingLevel = thinkingLevel.trim();
        else delete cfg.thinkingLevel;
      }
      if (forgetSessionAfterStep !== undefined) cfg.forgetSessionAfterStep = forgetSessionAfterStep === true;
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

      // Файлы трогаем только если они переданы — иначе частичный апдейт стёр бы AGENT.md/rules/skills
      if (systemPrompt !== undefined) fs.writeFileSync(path.join(dir, "AGENT.md"), systemPrompt);
      if (rules !== undefined) syncMarkdownDir(path.join(dir, "rules"), rules);
      if (skills !== undefined) syncMarkdownDir(path.join(dir, "skills"), skills);

      registry.reload();
      broadcast({ type: "agents", agents: registry.list() });

      res.json({ ok: true });
    } catch (e) {
      // WP-A: синхронный fs-throw раньше давал HTML 500 от Express-default —
      // отдаём нормализованный JSON; WP-D: internals только в лог, клиенту
      // generic+code (без утечки путей/stack).
      sendError(res, e, req);
    }
  });

  // WP-D: хвостовой страж роутера
  router.use(apiErrorMiddleware);

  return router;
}
