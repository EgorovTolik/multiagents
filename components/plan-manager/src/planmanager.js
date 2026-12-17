/**
 * PlanManager — singleton-менеджер для керирования объектами Plan.
 * Держит в памяти кэш всех загруженных планов, синхронизирует доступ
 * к созданию и загрузке планов через мютекс на уровне менеджера.
 */

import { readFile, writeFile, mkdir, readdir, rename, unlink, open, stat } from 'fs/promises';
import fs from 'fs';
import { join, resolve, sep } from 'path';
import { randomUUID } from 'crypto';
import { Plan, acquireFileLock, releaseFileLock, lockTimeoutMs, lockStaleMs, PLAN_SCHEMA_VERSION } from './plan.js';
import { PlanStep } from './planstep.js';
import { getLogger } from './logger.js';

// Legacy-эвристика корня проекта (родительская директория от текущей cwd).
// Используется только если не заданы явные sources ниже.
const ROOT_DIR = resolve(process.cwd(), '..');

/**
 * WP-R3a (#30): явный КОРОТКИЙ тайм-аут захвата лока на пути восстановления
 * из бэкапа. Если живой writer держит лок — recovery не блокируется на
 * default 5с и не бросает исключение: данные бэкапа уже в памяти и отдаются
 * (read-only восстановление безопаснее исключения), файл восстанавливается при
 * следующем успешном захвате лока. Минимум с env PLAN_MANAGER_LOCK_TIMEOUT_MS,
 * потолок — это значение.
 */
const RESTORE_LOCK_TIMEOUT_MS = 2000;

/**
 * WP-9: разрешение contextsRoot по приоритету:
 * 1. явная опция contextsRoot;
 * 2. env PLAN_MANAGER_CONTEXTS_ROOT;
 * 3. legacy-эвристика ROOT_DIR/contexts (обратимо-совместимый default —
 *    при запуске сервера из server/ даёт тот же путь, что и раньше).
 * @param {string} [explicit]
 * @returns {string}
 */
function resolveContextsRoot(explicit) {
  if (explicit) return resolve(explicit);
  const fromEnv = process.env.PLAN_MANAGER_CONTEXTS_ROOT;
  if (fromEnv && fromEnv.trim()) return resolve(fromEnv.trim());
  return join(ROOT_DIR, 'contexts');
}

/**
 * @typedef {Object} PlanItem
 * @property {string} id - ID плана (имя файла без .json)
 * @property {string} title - Название ('(без названия)', если пусто)
 * @property {string} description - Описание ('' если пусто)
 * @property {string} createdBy - ID агента ('' если пусто)
 * @property {number} createdAt - Timestamp (0 если пусто)
 * @property {string} status - Статус ('' если пусто; полный набор — PlanStatus в d.ts)
 */

/**
 * Точка миграции схемы JSON-плана (WP-E/M6).
 * v0 (файлы без поля version, до WP-E) → v1: форма данных не менялась —
 * добавлено только поле version. Будущие миграции — здесь же, ветвлением
 * по data.version с повышением PLAN_SCHEMA_VERSION.
 * @param {object} data
 * @returns {object} Тот же объект с проставленным version.
 */
function migratePlanSchema(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('План: ожидался JSON-объект плана');
  }
  if (!Number.isInteger(data.version) || data.version < 1) {
    data.version = PLAN_SCHEMA_VERSION;
  }
  // TODO(миграции): при появлении версии 2+ — ветки преобразований выше.
  return data;
}

/**
 * PlanManager — singleton.
 */
export class PlanManager {
  /**
   * @param {object} [options]
   * @param {string} [options.contextsRoot] - Корневая директория contexts (приоритет над env).
   *   Без опции берётся env PLAN_MANAGER_CONTEXTS_ROOT, иначе — legacy-эвристика
   *   ROOT_DIR/contexts (WP-9 плана рефакторинга).
   */
  constructor(options = {}) {
    // WP-E/M4: кэш загруженных планов теперь ключуется ctxId+planId
    // (раньше — только planId → коллизия одноимённых планов разных контекстов).
    // _plans: Map<cacheKey, Plan>; _byPlanId: Map<planId, Set<cacheKey>> —
    // обратный индекс для legacy-вызовов getCachedPlan/removeCachedPlan(planId)
    // без ctxId.
    this._plans = new Map();
    this._byPlanId = new Map();
    this.contextsRoot = resolveContextsRoot(options.contextsRoot);
  }

  // --- Кэш: ключи и индекс (WP-E/M4) ---

  /** @private Ключ кэша: ctxId::planId. */
  _cacheKey(ctxId, planId) {
    return `${ctxId}::${planId}`;
  }

  /**
   * @private Подсказка ключа кэша для пути: если путь лежит в стандартной
   * раскладке <contextsRoot>/<ctxId>/plans/<id>.json — ключ совпадает с
   * loadPlan(ctxId, id), чтобы embedded-подплан и loadPlan видели ОДИН объект
   * (иначе гонка двух копий одного файла). Иначе — null (file:-ключ по пути).
   * @returns {{ctxId: string, filePlanId: string}|null}
   */
  _pathCacheHint(resolvedPath) {
    const prefix = this.contextsRoot.endsWith(sep) ? this.contextsRoot : this.contextsRoot + sep;
    if (!resolvedPath.startsWith(prefix)) return null;
    const parts = resolvedPath.slice(prefix.length).split(sep);
    if (parts.length === 3 && parts[1] === 'plans' && parts[2].endsWith('.json')) {
      return { ctxId: parts[0], filePlanId: parts[2].slice(0, -'.json'.length) };
    }
    return null;
  }

  /** @private Поставить план в кэш (прямой ключ + обратный индекс по planId). */
  _remember(plan, key) {
    this._plans.set(key, plan);
    let keys = this._byPlanId.get(plan.id);
    if (!keys) {
      keys = new Set();
      this._byPlanId.set(plan.id, keys);
    }
    keys.add(key);
  }

  /** @private Убрать запись кэша по ключу и почистить пустые множества индекса. */
  _forget(key, planId) {
    this._plans.delete(key);
    const keys = this._byPlanId.get(planId);
    if (keys) {
      keys.delete(key);
      if (keys.size === 0) this._byPlanId.delete(planId);
    }
  }

  /**
   * @private Снапшот файла {mtimeMs, size} для проверки устаревания кэша.
   * null — файл не читается (ENOENT и пр.).
   */
  async _statSnapshot(filePath) {
    try {
      const st = await stat(filePath);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  }

  /** @private Сравнение снапшота кэша со свежими stat-данными файла. */
  _snapshotMismatch(snapshot, cur) {
    if (!cur) return true; // файл исчез — кэш призрачный
    return cur.mtimeMs !== snapshot.mtimeMs || cur.size !== snapshot.size;
  }

  /**
   * @private WP-E/M4: устарел ли кэшированный план? Файл изменён/исчез после
   * загрузки (другой процесс) → перечитать с диска, иначе следующее save()
   * затрёт внешние изменения устаревшим состоянием (lost update). Дешёвая
   * версия: один stat на загрузку; строгий re-read-before-save под локом —
   * возможный будущий шаг (см. отчёт WP-E).
   */
  async _isCacheStale(plan) {
    if (!plan || !plan.filePath) return false;
    // WP-S1 (#4): force-stale-метка после отката батча с partial commit —
    // диск новее rolled-back памяти; кэш выбрасываем без stat.
    if (plan._forceStale) return true;
    if (!plan._diskSnapshot) return false;
    const cur = await this._statSnapshot(plan.filePath);
    return this._snapshotMismatch(plan._diskSnapshot, cur);
  }

  /**
   * @private WP-R3a (#31): синхронный аналог _isCacheStale для getCachedPlan —
   * getter остаётся синхронным (callers сервера/тестов не ждут Promise),
   * стат — один statSync (микросекунды). Логика сравнения — общая с
   * _isCacheStale (_snapshotMismatch).
   */
  _isCacheStaleSync(plan) {
    if (!plan || !plan.filePath) return false;
    // WP-S1 (#4): см. _isCacheStale — force-stale-метка partial-commit rollback'а.
    if (plan._forceStale) return true;
    if (!plan._diskSnapshot) return false;
    let cur = null;
    try {
      const st = fs.statSync(plan.filePath);
      cur = { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      cur = null; // файл исчез/не читается — кэш призрачный
    }
    return this._snapshotMismatch(plan._diskSnapshot, cur);
  }

  /**
   * Директория с планами контекста.
   * @param {string} ctxId
   * @returns {string}
   */
  plansDirFor(ctxId) {
    // WP-A: ctxId может приходить извне (API/тулы) с path traversal —
    // containment-проверка: разрешённый путь должен лежать строго внутри
    // contextsRoot (эталон — ContextStore.resolveInside). Формат ctxId
    // (8 hex) проверяется на уровне API; здесь — вторая линия защиты.
    if (typeof ctxId !== 'string' || ctxId === '') {
      throw new Error('Некорректный ID контекста: пустой или не-строковый ctxId');
    }
    const root = this.contextsRoot;
    const resolvedCtx = resolve(root, ctxId);
    if (resolvedCtx === root || !resolvedCtx.startsWith(root + sep)) {
      throw new Error(`Некорректный ID контекста: ${ctxId.slice(0, 64)}`);
    }
    return join(resolvedCtx, 'plans');
  }

  /**
   * Получить экземпляр singleton.
   * WP-E/M7: опции принимаются только при ПЕРВОМ создании. Повторный вызов
   * с другим contextsRoot игнорируется с предупреждением (пересоздание
   * осиротило бы кэш ранее загруженных планов → расхождения состояния).
   * Для изолированного экземпляра — явный `new PlanManager({ contextsRoot })`;
   * для управления корнем до первого создания — опция или env
   * PLAN_MANAGER_CONTEXTS_ROOT.
   * @param {object} [options] - Опции конструктора (учтены только при первом вызове).
   * @returns {PlanManager}
   */
  static getInstance(options = {}) {
    if (!PlanManager._instance) {
      PlanManager._instance = new PlanManager(options);
      return PlanManager._instance;
    }
    const requested = options && options.contextsRoot ? resolve(options.contextsRoot) : null;
    if (requested && requested !== PlanManager._instance.contextsRoot) {
      getLogger().warn(
        `[planmanager] getInstance(): singleton уже создан с contextsRoot=${PlanManager._instance.contextsRoot}; ` +
        `вызов с contextsRoot=${requested} проигнорирован. Для изолированного экземпляра используйте new PlanManager({ contextsRoot }).`
      );
    }
    return PlanManager._instance;
  }

  /**
   * Создать новый пустой план.
   * @param {string} ctxId - Идентификатор контекста
   * @param {object} params
   * @param {string} params.title - Название плана
   * @param {string} [params.description] - Описание цели и контекста
   * @param {string} params.createdBy - ID агента, создавшего план
   * @returns {Plan}
   */
  async createPlan(ctxId, { title, description, createdBy }) {
    const planId = randomUUID();
    const plansDir = this.plansDirFor(ctxId);

    // Создаём директорию для планов (если не существует)
    if (!fs.existsSync(plansDir)) {
      fs.mkdirSync(plansDir, { recursive: true });
    }

    const filePath = join(plansDir, `${planId}.json`);

    const plan = new Plan({
      id: planId,
      title,
      description,
      createdBy,
      status: 'planning',
      steps: [],
      filePath: filePath
    });

    // Сохраняем на диск (внутри save() будет свой мютекс)
    await plan.save();

    // WP-R3a (#13): менеджер-владелец — все шаги/подпланы этого плана будут
    // грузиться через НАС, а не через глобальный singleton.
    plan._ownerManager = this;

    // Кешируем в памяти: ключ ctxId+planId + снапшот файла для mtime-проверки
    plan._diskSnapshot = await this._statSnapshot(filePath);
    this._remember(plan, this._cacheKey(ctxId, planId));

    return plan;
  }

  /**
   * Список планов контекста.
   * Читает только заголовки с диска. Поддиректория <plans>/subplans/ (внешние
   * подпланы из addPlan) в список не попадает — перечисляются только *.json
   * непосредственно в <ctx>/plans/.
   * @param {string} ctxId - Идентификатор контекста
   * @returns {Promise<Array<PlanItem>>}
   */
  async listPlans(ctxId) {
    const plansDir = this.plansDirFor(ctxId);

    if (!fs.existsSync(plansDir)) {
      return [];
    }

    const result = [];
    const files = fs.readdirSync(plansDir);

    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      
      const planId = file.replace('.json', '');
      try {
        // Читаем только заголовок плана, не полный объект
        const content = fs.readFileSync(join(plansDir, file), 'utf-8');
        if (!content || content.trim() === '') continue;
        
        const data = JSON.parse(content);
        result.push({
          id: planId,
          title: data.title || '(без названия)',
          description: data.description || '',
          createdBy: data.createdBy || '',
          createdAt: data.createdAt || 0,
          status: data.status || ''
        });
      } catch (e) {
        getLogger().warn(`[planmanager] Ошибка чтения плана ${planId} из ${plansDir}:`, e);
      }
    }

    return result;
  }

  /**
   * Загрузить план по ID. Ищет в кэше, если нет — загружает из файла и кеширует.
   * WP-E/M4: ключ кэша ctxId+planId; при изменении файла другим процессом
   * устаревший кэш выбрасывается и план перечитывается с диска.
   * @param {string} ctxId - Идентификатор контекста
   * @param {string} planId - ID плана
   * @returns {Plan|null}
   */
  async loadPlan(ctxId, planId) {
    const key = this._cacheKey(ctxId, planId);
    let plan = this._plans.get(key);

    if (plan && await this._isCacheStale(plan)) {
      // Файл изменён после загрузки (другой процесс) — перечитаем с диска,
      // иначе следующее save() затрёт внешние изменения (lost update).
      getLogger().warn(`[planmanager] Кэш плана ${key} устарел (файл изменён externally) — перечитываю с диска`);
      this._forget(key, plan.id);
      plan = undefined;
    }

    if (!plan) {
      // Загружаем из файла
      const filePath = join(this.plansDirFor(ctxId), `${planId}.json`);

      try {
        plan = await this._loadFromPath(filePath);
        if (plan) {
          // Кешируем в памяти
          plan._diskSnapshot = await this._statSnapshot(filePath);
          this._remember(plan, key);
        }
      } catch (e) {
        getLogger().error(`[planmanager] Ошибка загрузки плана ${planId}:`, e);
        if (e.code === 'ENOENT') return null;
        throw e;
      }
    }

    return plan;
  }

  /**
   * Получить план из кэша без загрузки с диска.
   * @param {string} planId - ID плана
   * @param {string} [ctxId] - Если задан — точный ключ ctxId+planId; без него
   *   legacy-поведение: поиск по planId во всех контекстах (первый найденный).
   * WP-R3a (#31): staleness-check как у loadPlan — если файл изменён/исчез
   * externally, запись выбрасывается и возвращается null (а не possibly-stale
   * объект). Отличие от loadPlan: getter НЕ перечитывает с диска (синхронный
   * контракт) — фактический re-read делает вызывающий через loadPlan/
   * loadPlanByFile.
   * @returns {Plan|null}
   */
  getCachedPlan(planId, ctxId) {
    if (ctxId) {
      const key = this._cacheKey(ctxId, planId);
      const plan = this._plans.get(key);
      if (!plan) return null;
      if (this._isCacheStaleSync(plan)) {
        getLogger().warn(`[planmanager] Кэш плана ${key} устарел (файл изменён externally) — getCachedPlan отдаёт null; перечитайте через loadPlan`);
        this._forget(key, plan.id);
        return null;
      }
      return plan;
    }
    const keys = this._byPlanId.get(planId);
    if (!keys) return null;
    for (const k of keys) {
      const p = this._plans.get(k);
      if (!p) continue;
      if (this._isCacheStaleSync(p)) {
        getLogger().warn(`[planmanager] Кэш плана ${k} устарел (файл изменён externally) — getCachedPlan пропускает запись`);
        this._forget(k, p.id);
        continue;
      }
      return p;
    }
    return null;
  }

  /**
   * Удалить план из кэша (не с диска).
   * @param {string} planId - ID плана
   * @param {string} [ctxId] - Если задан — удалить только запись этого
   *   контекста; без него — все записи с этим planId (legacy-поведение).
   */
  removeCachedPlan(planId, ctxId) {
    if (ctxId) {
      this._forget(this._cacheKey(ctxId, planId), planId);
      return;
    }
    const keys = this._byPlanId.get(planId);
    if (!keys) return;
    for (const k of [...keys]) this._forget(k, planId);
  }

  /**
   * Загрузить план по прямому пути к файлу. Если план уже в кэше — возвращает кэшированную версию.
   * WP-E/M4: ключ кэша выводятся из пути (см. _pathCacheHint); устаревший
   * кэш (файл изменён externally) выбрасывается и перечитывается.
   * @param {string} filePath - Полный путь к файлу плана
   * @returns {Plan|null}
   */
  async loadPlanByFile(filePath) {
    const resolvedPath = resolve(filePath);
    const hint = this._pathCacheHint(resolvedPath);
    // Пре-ключ кэша до парсинга: стандартная раскладка → по имени файла,
    // иначе → по разрешённому пути.
    const preKey = hint ? this._cacheKey(hint.ctxId, hint.filePlanId) : `file::${resolvedPath}`;
    try {
      // Дешёвая проверка кэша до парсинга; устаревший кэш выбрасываем
      // (WP-E/M4: иначе вернётся копия, изменённая другим процессом).
      const cached = this._plans.get(preKey);
      if (cached) {
        if (!(await this._isCacheStale(cached))) return cached;
        getLogger().warn(`[planmanager] Кэш плана по пути ${resolvedPath} устарел — перечитываю с диска`);
        this._forget(preKey, cached.id);
      }

      const plan = await this._loadFromPath(resolvedPath);
      if (!plan) return null;

      // Ключ: стандартная раскладка → совпадает с loadPlan; иначе file:-путь.
      // plan.id может отличаться от имени файла — берём id из данных.
      const key = hint ? this._cacheKey(hint.ctxId, plan.id) : `file::${resolvedPath}`;
      if (key !== preKey) {
        const existing = this._plans.get(key);
        if (existing) {
          if (!(await this._isCacheStale(existing))) return existing;
          this._forget(key, existing.id);
        }
      }

      plan._diskSnapshot = await this._statSnapshot(resolvedPath);
      this._remember(plan, key);

      return plan;
    } catch (e) {
      getLogger().error(`[planmanager] Ошибка загрузки плана по файлу ${resolvedPath}:`, e);
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  /**
   * Загрузить план из файла по пути. Читаем файл, парсим JSON с fallback на .prev,
   * создаём Plan из данных.
   *
   * WP-9 — семантика .prev синхронизирована с новым save(): Plan.save делает
   * бэкап КОПИЕЙ и удаляет .prev после успешного сохранения, поэтому .prev
   * существует только в окне «между copy и rename» или после падения записи.
   * Fallback остаётся именно для этого аварийного окна: основной файл битый —
   * восстанавливаем его из бэкапа атомарно (temp + fsync + rename) под
   * file-lock'ом (WP-E/M6: раньше восстановление писалось без лока и без
   * fsync — гонка с конкурентными писателями + нет гарантии durability)
   * и отдаём данные.
   * @param {string} filePath - Путь к файлу плана
   * @returns {Plan|null}
   */
  async _loadFromPath(filePath) {
    const content = await readFile(filePath, 'utf-8');
    if (!content || content.trim() === '') {
      throw new Error(`Plan file is empty: ${filePath}`);
    }

    let data;
    try {
      data = JSON.parse(content);
    } catch (parseError) {
      // Пытаемся загрузить резервную копию
      const backupFilePath = `${filePath}.prev`;
      if (fs.existsSync(backupFilePath)) {
        // WP-R3a (#30): бэкап читаем ОДИН раз в память — контент нужен и для
        // разбора данных, и для восстановления файла (раньше читался дважды:
        // parse + writeFile).
        let backupContent;
        let backupData;
        try {
          backupContent = await readFile(backupFilePath, 'utf-8');
          backupData = JSON.parse(backupContent);
        } catch (backupError) {
          throw new Error(
            `Failed to parse plan file and its backup (${backupError.message}): ${parseError.message}`
          );
        }
        getLogger().warn(`[planmanager] Файл плана ${filePath} повреждён — восстановление данных из ${backupFilePath}`);
        // WP-R3a (#30): восстановление основного файла — best-effort под
        // file-lock'ом с явным коротким тайм-аутом (RESTORE_LOCK_TIMEOUT_MS).
        // Если живой writer держит лок — recovery НЕ бросает исключение и не
        // ждёт default 5с: данные бэкапа уже в памяти и отдаются (read-only
        // восстановление безопаснее исключения), .prev сохраняется для повторной
        // попытки восстановления (удаляем только при успешной записи).
        const lockPath = `${filePath}.lock`;
        const restoreTimeout = Math.min(lockTimeoutMs(), RESTORE_LOCK_TIMEOUT_MS);
        const restoreTmp = `${filePath}.tmp-${Date.now()}-${process.pid}-${randomUUID().slice(0, 8)}`;
        let token = null;
        let restored = false;
        try {
          token = await acquireFileLock(lockPath, restoreTimeout, lockStaleMs());
          await writeFile(restoreTmp, backupContent, 'utf-8');
          const fh = await open(restoreTmp, 'r+');
          try {
            await fh.sync();
          } finally {
            await fh.close();
          }
          await rename(restoreTmp, filePath);
          restored = true;
        } catch (restoreErr) {
          getLogger().warn(
            `[planmanager] Восстановление плана ${filePath} из бэкапа пропущено (${restoreErr.message}) — данные отдаются из бэкапа без записи на диск`
          );
        } finally {
          // Tmp-файл и лок чистим только если захват прошёл (иначе tmp не создавался,
          // а лок — чужой).
          if (token !== null) {
            await unlink(restoreTmp, { force: true }).catch(() => {});
            await releaseFileLock(lockPath, token);
          }
        }
        if (restored) {
          await unlink(backupFilePath).catch(() => {});
        }
        data = backupData;
      } else {
        throw new Error(`Failed to parse plan file (no backup available): ${parseError.message}`);
      }
    }

    // WP-E/M6: точка миграции схемы (v0 без version → v1 и далее).
    // WP-R3a (#13): план и его шаги получают этот менеджер как владельца.
    return Plan.fromJSON(migratePlanSchema(data), filePath, this);
  }

}

/**
 * Default-экспорт — singleton, создаваемый при ИМПОРТЕ модуля: ROOT_DIR
 * вычисляется от cwd на момент импорта (WP-E/M7). Для явного управления
 * корнем preferable `new PlanManager({ contextsRoot })` или env
 * PLAN_MANAGER_CONTEXTS_ROOT до первого импорта. Оставлен для совместимости.
 * WP-R3a (#13): PlanStep.plan() использует singleton ТОЛЬКО как fallback —
 * шаги с владельцем (прокинутым от корня рекурсии) грузят подпланы через
 * свой менеджер.
 * @type {PlanManager}
 */
export default PlanManager.getInstance();
