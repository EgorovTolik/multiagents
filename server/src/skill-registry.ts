import fs from "node:fs";
import path from "node:path";
import { readJson } from "./utils";

export interface SkillFileEntry {
  filename: string;
  content: string;
}

export interface SkillDef {
  id: string;
  name: string;
  description: string;
  /** Агент может применить навык к себе сам (инструмент use_skill), без участия пользователя. */
  autoApply: boolean;
  body: string;
  /** Дополнительные файлы навыка (.md) — хранятся в skills/<id>/files/. */
  files?: SkillFileEntry[];
}

/**
 * Ошибка невалидного id навыка. code совпадает с классификацией error-types
 * (VALIDATION_ERROR), чтобы toErrorObject() в роутере отдавал 400, а не HTML 500.
 */
function invalidSkillIdError(id: unknown): Error & { code: string } {
  const err = new Error(
    `Некорректный ID навыка: только строчные a-z, цифры, _ и дефис; начинается с буквы или цифры (получено: "${String(id).slice(0, 64)}")`,
  ) as Error & { code: string };
  err.code = "VALIDATION_ERROR";
  return err;
}

export interface SkillParams {
  name: string;
  description: string;
  autoApply?: boolean;
  body: string;
  /** Дополнительные файлы навыка (filename + content). Сохраняются в skills/<id>/files/. */
  files?: SkillFileEntry[];
}

/**
 * Файловый реестр глобальных навыков: каждый навык — поддиректория skills/<id>/
 * с config.json (name, description), SKILL.md (тело навыка) и опционально
 * files/*.md (дополнительные файлы).
 *
 * Навыки подключаются к чату в любой момент (см. ContextMeta.skills) и передаются
 * агентам сообщениями при их следующем запуске (см. AgentRunner.run).
 */
export class SkillRegistry {
  private skills = new Map<string, SkillDef>();

  constructor(private skillsDir: string) {
    this.reload();
  }

  reload() {
    this.skills.clear();
    if (!fs.existsSync(this.skillsDir)) return;
    for (const entry of fs.readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const id = entry.name;
      const dir = path.join(this.skillsDir, id);
      const bodyPath = path.join(dir, "SKILL.md");
      if (!fs.existsSync(bodyPath)) continue;
      const cfgPath = path.join(dir, "config.json");
      const cfg = readJson<{ name?: string; description?: string; autoApply?: boolean }>(cfgPath, {});

      const files = this.readSkillFiles(dir);

      this.skills.set(id, {
        id,
        name: cfg.name ?? id,
        description: cfg.description ?? "",
        autoApply: cfg.autoApply === true,
        body: fs.readFileSync(bodyPath, "utf8"),
        files,
      });
    }
  }

  /**
   * Директория навыка: формат-чек id + containment относительно skillsDir
   * (эталон — ContextStore.resolveInside в context-store.ts): разрешённый путь
   * должен лежать строго внутри skillsDir. WP-A: все публичные методы, строящие
   * путь из id, идут через этот хелпер (id приходит из URL/тулов — возможен traversal).
   */
  private resolveSkillDir(id: string): string {
    if (!SkillRegistry.isValidId(id)) throw invalidSkillIdError(id);
    const baseDir = path.resolve(this.skillsDir);
    const resolved = path.resolve(baseDir, id);
    if (resolved === baseDir || !resolved.startsWith(baseDir + path.sep)) throw invalidSkillIdError(id);
    return resolved;
  }

  /** Получить навык, перечитывая данные с диска (актуальное тело SKILL.md и files/). */
  get(id: string): SkillDef | undefined {
    const dir = this.resolveSkillDir(id);
    const bodyPath = path.join(dir, "SKILL.md");
    if (!fs.existsSync(bodyPath)) return this.skills.get(id); // fallback кэш
    const cfgPath = path.join(dir, "config.json");
    const cfg = readJson<{ name?: string; description?: string; autoApply?: boolean }>(cfgPath, {});

    const files = this.readSkillFiles(dir);

    return {
      id,
      name: cfg.name ?? id,
      description: cfg.description ?? "",
      autoApply: cfg.autoApply === true,
      body: fs.readFileSync(bodyPath, "utf8"),
      files,
    };
  }

  list() {
    return [...this.skills.values()];
  }

  /** Прочитать все *.md файлы из директории files/ навыка. */
  private readSkillFiles(dir: string): SkillFileEntry[] {
    const filesDir = path.join(dir, "files");
    if (!fs.existsSync(filesDir)) return [];
    const files: SkillFileEntry[] = [];
    for (const f of fs.readdirSync(filesDir).sort()) {
      if (f.endsWith(".md")) {
        files.push({ filename: f, content: fs.readFileSync(path.join(filesDir, f), "utf8") });
      }
    }
    return files;
  }

  private static isValidId(id: string): boolean {
    return /^[a-z0-9][a-z0-9_-]*$/.test(id);
  }

  create(id: string, params: SkillParams): SkillDef {
    if (!SkillRegistry.isValidId(id)) throw invalidSkillIdError(id);
    if (this.skills.has(id)) {
      throw new Error(`Навык "${id}" уже существует`);
    }
    this.writeFiles(id, params);
    this.reload();
    const def = this.skills.get(id);
    if (!def) throw new Error("Не удалось зарегистрировать навык");
    return def;
  }

  update(id: string, params: SkillParams): SkillDef {
    this.resolveSkillDir(id); // WP-A: валидация id до любых операций с ФС
    if (!this.skills.has(id)) {
      throw new Error(`Навык "${id}" не найден`);
    }
    this.writeFiles(id, params);
    this.reload();
    const def = this.skills.get(id);
    if (!def) throw new Error("Не удалось сохранить навык");
    return def;
  }

  delete(id: string): void {
    const dir = this.resolveSkillDir(id); // WP-A: валидация + containment до rmSync(recursive)
    if (!fs.existsSync(dir)) {
      throw new Error(`Навык "${id}" не найден`);
    }
    fs.rmSync(dir, { recursive: true, force: true });
    this.reload();
  }

  private writeFiles(id: string, params: SkillParams) {
    const dir = this.resolveSkillDir(id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), params.body ?? "");
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ name: params.name, description: params.description, autoApply: params.autoApply === true }, null, 2),
    );

    // Запись дополнительных файлов в files/
    const filesDir = path.join(dir, "files");
    fs.mkdirSync(filesDir, { recursive: true });
    if (params.files) {
      // Удалить старые файлы которых нет в списке
      for (const f of fs.readdirSync(filesDir)) {
        if (!params.files.some((p: SkillFileEntry) => p.filename === f)) {
          fs.unlinkSync(path.join(filesDir, f));
        }
      }
    }
    // Записать новые/обновлённые файлы
    for (const file of params.files ?? []) {
      if (file.filename && !file.filename.includes("..") && !file.filename.includes("/")) {
        fs.writeFileSync(path.join(filesDir, file.filename), file.content);
      }
    }
  }

  /** Обновить только дополнительные файлы навыка. */
  updateFiles(id: string, files?: SkillFileEntry[]): void {
    const dir = this.resolveSkillDir(id); // WP-A: валидация id + containment
    const def = this.skills.get(id);
    if (!def) throw new Error(`Навык "${id}" не найден`);
    const filesDir = path.join(dir, "files");
    fs.mkdirSync(filesDir, { recursive: true });

    // Удалить старые файлы которых нет в списке
    if (fs.existsSync(filesDir)) {
      for (const f of fs.readdirSync(filesDir)) {
        if (!files?.some((p) => p.filename === f)) {
          fs.unlinkSync(path.join(filesDir, f));
        }
      }
    }

    // Записать новые/обновлённые файлы
    for (const file of files ?? []) {
      if (file.filename && !file.filename.includes("..") && !file.filename.includes("/")) {
        fs.writeFileSync(path.join(filesDir, file.filename), file.content);
      }
    }

    this.reload();
  }
}
