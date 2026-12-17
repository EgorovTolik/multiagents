import { Router } from "express";
import type { SkillRegistry } from "../skill-registry";
import { notFoundError, validationError } from "../error-types";
import { apiErrorMiddleware, sendError } from "../api-error";
import type { ServerToClientMessage } from "../ws-types";

interface SkillBody {
  name?: string;
  description?: string;
  autoApply?: boolean;
  body?: string;
  files?: Array<{ filename: string; content: string }>;
}

export function createSkillsRouter(skillRegistry: SkillRegistry, broadcast: (msg: ServerToClientMessage) => void) {
  const router = Router();

  // Список навыков
  router.get("/api/skills", (_req, res) => {
    res.json(skillRegistry.list().map((s) => ({ id: s.id, name: s.name, description: s.description, autoApply: s.autoApply })));
  });

  // Детали навыка
  router.get("/api/skills/:id/detail", (req, res) => {
    let sk;
    try {
      sk = skillRegistry.get(String(req.params.id ?? ""));
    } catch (e) {
      // WP-A: невалидный id (traversal и т.п.) — 400, а не HTML 500 от Express
      sendError(res, e, req);
      return;
    }
    if (!sk) {
      res.status(404).json(notFoundError("Навык не найден"));
      return;
    }
    res.json(sk);
  });

  // Создание навыка
  router.post("/api/skills", (req, res) => {
    try {
      const skillBody = req.body as unknown as { id?: string } & SkillBody;
      const { id, name, description, autoApply, body, files } = skillBody ?? {};
      if (!name?.trim()) throw validationError("Укажите название навыка");

      const sk = skillRegistry.create(String(id ?? ""), {
        name: String(name).trim(),
        description: String(description ?? "").trim(),
        autoApply: autoApply === true,
        body: String(body ?? ""),
        files,
      });

      broadcast({ type: "skills", skills: skillRegistry.list() });
      res.json(sk);
    } catch (e) {
      sendError(res, e, req);
    }
  });

  // Обновление навыка
  router.put("/api/skills/:id", (req, res) => {
    const id = String(req.params.id ?? "");
    try {
      if (!skillRegistry.get(id)) {
        res.status(404).json(notFoundError("Навык не найден"));
        return;
      }

      const skillBody = req.body as unknown as SkillBody;
      const { name, description, autoApply, body, files } = skillBody ?? {};
      if (!name?.trim()) throw validationError("Укажите название навыка");

      skillRegistry.update(id, {
        name: String(name).trim(),
        description: String(description ?? "").trim(),
        autoApply: autoApply === true,
        body: String(body ?? ""),
        files,
      });

      broadcast({ type: "skills", skills: skillRegistry.list() });
      res.json(skillRegistry.get(id));
    } catch (e) {
      sendError(res, e, req);
    }
  });

  // Удаление навыка
  router.delete("/api/skills/:id", (req, res) => {
    const id = String(req.params.id ?? "");
    try {
      if (!skillRegistry.get(id)) {
        res.status(404).json(notFoundError("Навык не найден"));
        return;
      }

      skillRegistry.delete(id);
      broadcast({ type: "skills", skills: skillRegistry.list() });
      res.json({ ok: true });
    } catch (e) {
      sendError(res, e, req);
    }
  });

  // WP-D: хвостовой страж роутера
  router.use(apiErrorMiddleware);

  return router;
}
