# План доработок по итогам двух независимых код-ревью (2026-12-17)

**Входы:** `docs/code-review-report-2026-12-17.md` (Qwen4, 4 прохода) + `docs/code-review-kling-2026-12-17.md` (Inkling-2-Mini-Basalt, 5 проходов).
**Ветка:** `review/project-improvements`.
**Метод:** находки верифицированы по текущему коду (12 точечных проверок — все подтверждены, кроме уточнения по ключам: origin/GitHub чист, goodline жив). Дедуплицировано ~52 находки → 8 пакетов работ (WP-A…WP-H) + Wave 0 (действия пользователя).

---

## Статусы находок после верификации

| Утверждение ревью | Реальность на 2026-12-17 |
|---|---|
| Ключи в ~5 ветках origin | **Устарело**: GitHub = одна ветка `master` = `75ccfa4` (orphan, без config.json). Локальные tracking-ref'ы `origin/*` устарели → prune |
| Ключи в goodline/* | **Подтверждено**: 5 живых веток (master, develop, teach-screen, feat/work-on-mistakes-master, feature/plan-system-integration), `git grep` находит ключ в tip-коммитах |
| handoff_file в system-промптах | **Подтверждено**: `system/30-handoff-files.md` целиком про удалённый тул; то же в `docs/system/AGENTS-GUIDE.md`, `PROJECT-README.md` |
| mediaType "" (index.ts:317) | Подтверждено |
| modelRuntime значением до init (runner.ts:116 vs init():156) | Подтверждено |
| recovery: ctxId вместо ctxDir + `() => ""` (recovery-manager.ts:90,117) | Подтверждено |
| PUT /api/agents затирает конфиг, без try/catch | Подтверждено |
| skill-registry: isValidId только в create() | Подтверждено (:107,:112) |
| registry.delete без валидации id (rmSync recursive) | Подтверждено; доступно LLM через makeDeleteAgentTool |
| planmanager.js plansDirFor — сырой join(ctxId, planId) | Подтверждено (:56-59) |
| files.ts: SVG inline в imageExts; containment строковый без realpath | Подтверждено |
| PUT /api/plans/:planId — no-op `{success:true}` | Подтверждено |

---

## Wave 0 — Секреты и remotes (действия пользователя, до кода)

| # | Действие | Кто |
|---|---|---|
| W0.1 | **Ротация ключей**: litellm (`sk-koS7…`), gl-hub (`agents/auth.json`, боевой), eac-* — лежали в истории goodline | пользователь |
| W0.2 | **Зачистка goodline**: ✅ РЕШЕНИЕ — удалить 5 веток на git.eltc.ru (после ротации W0.1) | пользователь |
| W0.3 | `git remote prune origin` + удаление устаревших локальных веток с ключами (`develop`, `feat/*`, `feature/*`, `server/refactor`, `teach-screen`) | после W0.2 можно субагентом |
| W0.4 | **`archive/full-history`** ✅ РЕШЕНИЕ: **оставить** — нужна пользователю как историяideas/отложенных доработок, к которым можно вернуться | пользователь |
| W0.5 | gitleaks pre-commit hook — входёт в WP-H | субагент |

> Одна ротация без зачистки goodline проблему не закрывает (и наоборот).

---

## Wave 1 — параллельно (зоны файлов не пересекаются)

### WP-A 🔴 Валидация id в реестрах + IDOR планов
**Статус: ✅ ЗАВЕРШЁН (2026-12-17)** — skill-registry (isValidId+containment на всех публичных методах), AgentRegistry.delete (формат+containment до rmSync), plans router (UUID-валидация planId + containment; plansDirFor — containment ctxId), PUT /api/agents merge-семантика + JSON 500. Тесты: skills-api.test.ts и agents-api.test.ts (новые), plans-api.test.ts (расширен). Сервер: tsc 0 ошибок, vitest 251/251. Открытые вопросы: (1) planId от LLM-тулов (plan-utils/delete-plan) не UUID-валидируется — правки в tools/planmanager.loadPlan = зона WP-F/WP-E; (2) `delete cfg.tools` в PUT agents убран (legacy-ключ `tools` теперь сохраняется как неизвестный — инертен); (3) компонентные тесты plan-manager: 3 падения в зоне подпланов/рекурсии — работа WP-E, к plansDirFor отношения не имеют.

**Файлы:** `server/src/skill-registry.ts`, `server/src/registry.ts`, `api/skills.ts`, `api/agents.ts`, `api/plans.ts`, `components/plan-manager/src/planmanager.js` (+ тесты)
- `isValidId` на входе ВСЕХ публичных методов SkillRegistry: get/update/writeFiles/delete + containment-проверка пути (эталон — `ContextStore.resolveInside`)
- `AgentRegistry.delete`: валидация id до `rmSync(recursive)` (триггерится LLM-тулом!)
- `api/plans.ts` + `planmanager.js plansDirFor`: `%2F`-декод planId → чтение чужих контекстов; allowlist/hex-validation + containment резолвленного пути
- PUT /api/agents/:id — merge-семантика (читать существующий config, мержить, `!== undefined`), try/catch
- Тесты: traversal skills/agents/plans роутеров, merge PUT agents, валидация planId

**Закрывает:** R1#3(=#2 критич), R2#1, R2#2, R1-H(api agents), R1-M3(api)

### WP-C 🟠 Баги серверного ядра
**Файлы:** `server/src/{runner,session-manager,recovery-manager,mutex,queue,context-store,image-manager}.ts` (+ тесты)
- `modelRuntime`: геттер `() => this.modelRuntime` вместо значения (runner.ts:116)
- **Abort через очередь**: проверка `aborted` после mutex-acquire; отмена waiters (`mutex.ts`); drop очереди контекста при abort/delete_context (queue.ts API удаления); `.catch` на watchdog-abort (recovery-manager:60)
- Recovery-аргументы: `detectIncompleteTask(ctxDir, …)` вместо ctxId; реальный `getCtxDir` в buildRouterPrompt
- Delete-race (index.ts:245-252): дождаться close/abort перед rm; suppress событий удалённого ctx *(файл index.ts — только этот блок; остальной index.ts = WP-B; синхронизировать порядок)*
- getSession: in-flight promise-кэш (check-then-act race)
- truncateHistory: толерантность к битым jsonl-строкам; атомарный save context-store (tmp+rename)
- Коллизия id контекста (crypto…slice(0,8) без loop-проверки)
- Мелочи: ложный handoff_cancelled (L3), msgId:0 у flushPendingImages (L4), утечка pendingStartMsgIds при delete (L11)

**Статус: ✅ ЗАВЕРШЁН (2026-12-17)** — все пункты закрыты: modelRuntime-геттер; abort через очереди (mutex.cancelContextWaiters + queue.dropForCtx + guard в run() после acquire + .catch watchdog-abort); recovery-аргументы (реальный getCtxDir в detectIncompleteTask/buildRouterPrompt через новый параметр RecoveryManager); delete-race — выбран вариант «await close перед rm + suppress в ContextStore.appendMessage» (guard: удаление контекста не пересоздаёт messages.jsonl; index.ts:await runner.disposeContext; disposeContext теперь возвращает Promise); getSession in-flight promise-кэш; truncateHistory фильтрует битые jsonl-строки; save() атомарный (tmp+rename); allocateCtxId с loop-проверкой занятости; L3/L4/L11. Новые тесты: session-manager.test.ts, image-manager.test.ts + расширения mutex/queue/recovery/runner-lifecycle/context-store. Сервер: tsc 0 ошибок, vitest 260/260.

**Закрывает:** R1#4(mediaType? НЕТ — mediaType это WP-B), R1-H2/H3, R1-M1..M6, R2#3, R2#4

### WP-E 🟠 plan-manager: корректность

> **Статус: ✅ выполнен (агент WP-E, 2026-12-17).** Тесты компонента: 78 зелёных
> (66 прежних + 12 новых в `tests/wp-e.test.js`). Файлы: `src/{plan,planstep,planmanager,index,logger}.js`,
> `src/plan-manager.d.ts`, тесты. Решения по спорным пунктам:
> - **M8 mutex timeout — ПОЧИНЕН** (не задокументирован): отложенное освобождение слота
>   тайм-аутнувшего ждающего — следующий входит только после фактического завершения держателя
>   (тест в `wp-e.test.js`). Цена: при зависшем держателе очередь замирает — предпочтительнее гонки.
> - **Singleton — предупреждение, не пересоздание:** `getInstance(options)` после первого создания
>   с другим contextsRoot логирует warn и возвращает существующий (пересоздание осиротило бы кэши);
>   default-export помечен @deprecated (cwd-зависимость при импорте), PlanStep.plan() переведён
>   на явный `PlanManager.getInstance()`.
> - **Lost update — дешёвая версия:** mtime+size-снапшот при загрузке, eviction+перечитывание
>   при расхождении (один stat на loadPlan). Строгий re-read-before-save под локом — возможный
>   будущий шаг; семантика last-write-wins для конкурентных save() сохранена (сущ. тесты).
> - **M7 сироты:** removeStep удаляет файл подплана best-effort — смена семантики относительно
>   старого теста «файл сохраняется для истории» (тест обновлён, комментарий в нём есть).
> - **Стейт-машина:** не реализована (официальный долг) → запись в `todo/deferred-observations.md`
>   + TODO-комментарий над `Plan.setStepStatus`.
> - `plansDirFor` не тронут (зона WP-A — containment уже применён параллельно).

**Файлы:** `components/plan-manager/src/*.js` (+ тесты компонента 66 → больше)
- `Plan.addPlan()` — реальное сохранение подплана на диск (сейчас только комментарий)
- Циклы planFile A→B→A: visited-set в countSteps/detailed/findStepById (stack overflow)
- releaseFileLock: owner-check (pid/токен) — сейчас безусловный unlink чужого свежего лока
- Lost update: re-read-before-save / mtime-проверка `_plans` кэша; ключ кэша ctxId+planId (коллизия между контекстами)
- Schema `version: 1` + точка миграции; fsync до rename в _saveLocked; corrupt-restore под локом
- Удаление шага с planFile — откат сироты подплана
- Singleton getInstance: опции после первого вызова игнорируются; import-time ROOT_DIR от cwd
- mutex timeout → два писателя (документировать или починить)
- ~~State-machine статусов~~ ✅ РЕШЕНИЕ: **долг** → записать в `todo/deferred-observations.md` (большая фича, не крит. баг)

**Закрывает:** R1#12, R1-M1..M7(pm), R2#9, R2#18, R2#19, R2#27

---

## Wave 2 — параллельно (после Wave 1 в неё не пересекаться)

### WP-B 🔴 Периметр: auth WS/REST + лимиты + SSRF

**Статус: ✅ ЗАВЕРШЁН (2026-12-17).** Все пункты закрыты:
- **Auth WS/REST (C1):** новый модуль `server/src/auth.ts` (trust-модель в шапке). Режимы: (1) нет authToken + loopback-bind → auth выключен, работает Origin-check; (2) authToken задан → обязателен везде (WS `?token=*** REST `X-Token`, constant-time сравнение); (3) bind≠loopback без токена → **fail-fast при старте** (выбран вместо сюрприз-генерации — детерминированный конфиг предсказуемее записи в config.json). Origin-allowlist: origin == Host сервера + localhost/127.0.0.1/::1 любой порт (vite :5173). Токен web-клиент получает `GET /api/auth/bootstrap` — только loopback remoteAddress (+Origin-check), для не-loopback устройств — ручной `?token=*** сверкой с конфигом. Веб-клиент (`web/src/api.ts`): initAuthToken() перед connect(), `apiFetch`/authHeader() прокинуты во все REST-хелперы api.ts + прямые fetch в SettingsPage/SkillsPage/useFlowManagerApi; reconnect/backoff сохранён.
- **SSRF-guard (kling#5):** `server/src/ssrf-guard.ts` — схема http/https, credentials запрещены, порт 1–65535, literal/резолв-проверка: loopback разрешён (eac-mac-ai localhost:44221), private/link-local/metadata (10/8, 172.16/12, 192.168/16, 169.254/16 incl. 169.254.169.254, CGNAT, multicast/reserved, fc00::/7, fe80::/10, fec0::/12) заблокированы; NXDOMAIN/таймаут резолва (2.5с, .local на macOS ~5с!) → пропуск. Применён: PUT /api/config (url-без-изменений не перепроверяются), providers.ts (registerProjectProviders/ensureModelRegistered перед fetch), api/providers.ts GET models. Ограничение DNS-rebinding задокументировано в шапке.
- **Config-валидация (M5/kling#7):** `validateConfigValues` — port int 1–65535, maxHandoffs/maxRecoveries int ≥0, stallTimeoutMs >0, maxUploadSizeMb >0, recoveryMode enum, model строка → 400 с details по полям; authToken: masked/absent→оставить, ""→очистить, <8 симв→400; запись config.json атомарно (`writeJsonAtomic` tmp+rename в utils.ts; также resetAgentModel/correctAgentModels в providers.ts); GET маскирует authToken как apiKey.
- **WS-лимиты (kling#13):** `computeWsLimits(maxUploadSizeMb)` — maxTextChars 200K (константа), maxFiles 20, maxFileBytes = maxUploadSizeMb (после base64-decode); нарушение → ws error-событие через существующий parseClientMessage-путь (соединение живо).
- **mediaType вложений (H1/L6):** `server/src/attachments.ts` — magic-bytes sniff (png/jpeg/gif/webp/bmp) приоритетнее расширения; index.ts прокидывает реальный mime + реальный размер байт (точная формула по base64, без decode) в imageFiles → runner promptOpts.images; уникализатор имён в runner.ts (randomHex(3) в `${ms}-{rand}-{stamp}${ext}`).
- Тесты: новые ws-auth.test.ts / ssrf-guard.test.ts / attachments.test.ts + расширены config-api (валидация/authToken/SSRF), ws-validation (лимиты), providers (mock renameSync). Сервер: tsc 0, vitest 378/378; web: tsc 0, eslint 0 errors.

**Файлы:** `server/src/index.ts`, `bind-host.ts`, `api/config.ts`, `providers.ts`, `web/src/api.ts` (+ новые auth.ts/ssrf-guard.ts/attachments.ts и тесты)
- Origin-check в ws-upgrade + shared-token (REST middleware); **обязательная auth при host≠localhost**; токен в web-клиенте
- SSRF: валидация url провайдеров (scheme/host; приватные/link-local/metadata-эндпоинты или allowlist)
- PUT /api/config: валидация значений (port, maxHandoffs, stallTimeoutMs, maxUploadSizeMb), атомарная запись
- WS-лимиты: макс. длина msg.text, число/размер files[] (сейчас синхронная запись всего на диск)
- mediaType вложений: index.ts:317 — реальный mime по расширению/magic-bytes → картинки пользователя доходят до модели *(H1 R1)*

### WP-D 🟠 API-контракты и ошибки
**Файлы:** `api/files.ts`, `api/mistakes.ts`, `api/training.ts`, `api/contexts.ts`, новый error-middleware, `api/{skills,agents,plans}.ts` (только формат ошибок)

> **Статус: ✅ ЗАВЕРШЁН (2026-12-17)** — все пункты закрыты:
> - Новый модуль `server/src/api-error.ts`: `sendError()` (единый «catch → JSON»: ErrorObject для прикладных кодов; INTERNAL_ERROR — internals только в лог, клиенту generic), `httpStatusForError()`, `apiErrorMiddleware()` (sync-throw роутеров → JSON вместо HTML-500; подключён хвостом во всех роутерах зоны). Express@4 async-rejection автоматически не ловит — в async-handler'ах try/catch + sendError.
> - files.ts: SVG (превью) → **attachment** + nosniff + CSP `default-src 'none'` (raster inline сохранён); symlink-containment через `fs.realpathSync` обеих сторон (ctxDir и full, а также PREVIEWS_DIR); `\` добавлен в блок-лист имён превью.
> - PUT /api/plans/:planId — реальный endpoint: title/description/status + statusUpdates[]/addStep/removeStep через делегаты PlanService; валидация всего тела до первой мутации (частичной мутации нет); broadcast `plan_updated` (second arg createPlansRouter; index.ts — one-line wiring).
> - Новый клиентский путь: POST /api/contexts/:ctxId/plans/:planId/steps/:stepId/status {status} → setStepStatus → broadcast `plan_updated` (фронт-вайринг — WP-G).
> - mistakes: POST /api/mistakes/sessions (+ совместимый POST work-on-mistakes-алиас, GET помечен deprecated) с in-flight promise-кэшем против race; `activeAgentId="flow-manager"` → константа.
> - training: complete прокидывает ошибку (ErrorObject 500, internals в лог); deleteTraining — await disposeContext ПЕРЕД удалением (паттерн WP-C/M4); `updatedAt = new Date()` сверено с ContextMeta (поле объявлено как Date — корректно).
> - contexts/sessions/tools/skills/agents — формат выровнен на ErrorObject+sendError; reset-сессий получил in-flight guard (409 при параллельном сбросе).
> - Тесты: plans-api (PUT мутации/валидация/broadcast/IDOR + POST step-status), files-api (новый: SVG-заголовки, symlink-outside, `\` в превью), mistakes-api (новый: race = одна сессия), training-api (complete-ошибка видна клиенту; порядок dispose→delete). Один существующий ассерт plans-api переведён с `{error}` на `{code,message}`. Сервер: tsc 0 (зона D), vitest — зона D вся зелёная.
- Единый формат ошибок `ErrorObject{code,message,details}` + middleware; убрать `String(e)` (утечка internals) с 500; HTML-500 от Express-default
- files.ts: SVG → attachment/nosniff/CSP `default-src 'none'`; realpath-containment (symlink escape); `\` в именах превью
- **Доделать `PUT /api/plans/:planId`** ✅ РЕШЕНИЕ (не удалять — недоделанная фича): реальный endpoint влияния пользователя на состояние плана из UI (статусы/структура шагов), поверх готовых делегатов PlanService (`setStepStatus`/`addStep`/`removeStep` — сейчас никем не вызываются) + broadcast `plan_updated`; delete-семантика tool vs PlanService унифицировать (детали тулов — WP-F)
- **Новый клиентский путь апдейта статуса шага** (решение #4): WS-хендлер `update_plan_step` или REST POST → `PlanService.setStepStatus` → сохранение → broadcast `plan_updated`; фронт-вайринг — WP-G
- mistakes: GET→POST для создания сессии; in-flight кэш создания (race)
- training complete: не глотать ошибку

---

## Wave 3 — параллельно

### WP-F 🟡 Промпты / конфиги агентов / тулы

> **Статус: ✅ ЗАВЕРШЁН (2026-12-17).** Все пункты закрыты:
> - **handoff_file в промптах:** `system/30-handoff-files.md` переписан целиком под реальный протокол `route_to_agent(to, reason, type, title, body)` (сам создаёт task/result-файл, нумерация `ctx.taskCounter`, коллизии закрыты инкрементом номера); синхронно почищены `docs/system/AGENTS-GUIDE.md`, `PROJECT-README.md` (+ заодно устаревшие таблицы инструментов: shared_store→artifact_store, subagent_* закрыты серверным denylist'ом) и `docs/mcp-access-for-agents.md`.
> - **01-working-directory.md:** хардкод `/Users/anatoliy/…` убран; терминам разведены в 00-environment.md («рабочая директория» = «директория контекста» — одно и то же, путь из начала системного промпта).
> - **denylist ×11 → серверный дефолт:** `DEFAULT_AGENT_DISABLED_TOOLS` (22 имени) + чистая `resolveAgentExcludeTools()` в registry.ts; merge выполняется в session-manager.createSession (серверный дефолт ∪ дельта конфига); runner.defaultDisabledToolNames() — объединение статического фолбэка с динамической группой pi-SDK "subagents" (fail-safe). В конфигах остались только дельты: feature-planner [bash, edit, write]; у остальных 10 — ключ удалён. create_agent больше не пишет denylist в config.json (дефолт применяется автоматически). Эквивалентность закреплена тестами (agent-tools.test.ts: константа = прежний блок; конфиги реальных агентов — таблица до/после).
> - **deployer:** осмысленное description (SSH-публикация согласованных артефактов — для роутинга). **model null-vs-absent:** нормализация в registry.ts (null/""/не-строка → undefined = дефолтная модель) + док AgentDef.model; конфиги chain-router (null) и git-manager (строка) не тронуты.
> - **Тулы:** `isValidPlanId`+PLAN_ID_PATTERN вынесены в tools/plan-utils.ts (единый источник для api/plans.ts и тулов; UUID-чек planId в getTargetPlan/delete_plan — закрыт open-question WP-A); delete_plan переписан — isError на всех ошибках + семантика PlanService.deletePlan (удаляет файл + .prev, чистит кэш, снимает активную ссылку); embed_subplan — подплан в `<plans>/subplans/<id>.json` (невидим listPlans/UI) + откат сироты при падении setPlan (L3); ручная typeof/trim-валидация поверх TypeBox убрана в 6 тулах; 4 реализации ok/err → toolOk/toolError в plan-utils (toolError теперь ВСЕГДА isError — фикс M7 для всех тулов); update_plan_step: status сделан required (расхождение описание↔поведение, L1).
> - **Тесты:** новый `server/tests/plan-tools.test.ts` (11 тестов: delete_plan isError+семантика, embed_subplan изоляция+откат, UUID-валидация/traversal, хелперы) + расширение agent-tools.test.ts (denylist-эквивалентность ×11, resolveAgentExcludeTools, model-нормализация). Сервер: tsc 0, vitest 391/391.

**Файлы:** `system/*.md`, `docs/system/*`, `agents/*/config.json`, `server/src/tools/*`, `plan-utils.ts`
- ~~`30-handoff-files.md` — переписать под реальный `route_to_agent(type,title,body)`; синхронно AGENTS-GUIDE.md, PROJECT-README.md~~ ✅
- ~~`01-working-directory.md` — хардкод `/Users/anatoliy/…`; развести термины с 00-environment.md~~ ✅
- ~~denylist ×11 копий → дефолт в сервере, в конфигах только отклонения~~ ✅
- ~~deployer: пустое description (роутинг вслепую); семантика model null-vs-absent зафиксировать (registry)~~ ✅
- ~~Тулы: isError в delete-plan (+ реальная delete-семантика по решению WP-D); embed_subplan — изолировать от списка планов; убрать ручную валидацию поверх TypeBox; 4 реализации ok/err → plan-utils~~ ✅

### WP-G ✅ Web (выполнен, не закоммичен)
**Файлы:** `web/src/**`
- LearningPage: stale-deps handleMsg (depsRef-паттерн) ✅; impure updater setSessions → чистый выбор до setState ✅; hashchange-листener (hash стал reactive state) ✅
- ChatCore из ChatComponent/FlowManagerChat (~85% дубль; lightbox+connected-check разошлись) ✅ → `components/ChatCore.tsx` (ChatSurface + useStreamingIdx/useChatSend/useAutoFocusInput); SimpleChat осознанно НЕ подключён (read-only, свои классы — долг ниже); ☰-кнопка теперь рендерится только при реальном onOpenSidebar (App включает мобильный сайдбар; mistakes/обучение — скрыт)
- SkillsPage: рендерить ошибки (`_error`) ✅ + error-баннер с ✕; detail-гонки AgentEditor/SkillsPage/SettingsPage (cancelled-flag) ✅; double-submit guard (saving) ✅
- MistakesPage: sentText double-send ✅ (сброс по assistant_end/message_received через api.subscribe); in-flight promise-кэш создания ✅; переезд на POST /api/mistakes/sessions (GET-алиас больше не зовётся), loadExistingSession+createSession → ensureSession (find-or-create); баннер sessionError ✅
- api.ts outbox: возвращать остаток при обрыве во время flush ✅ (+ closed-guard setStatus)
- PlanEditorModal ✅ РЕШЕНИЕ: **подключено** onStatusChange → POST .../steps/:stepId/status; optimistic + откат снапшота + тост ✅; дедуп рекурсии прогресса → `utils/plan.ts` (planProgressOf/setStepStatusInTree/stepStatusAt/findStep); сентинел PUT «пустое тело → 400»: фронт шлёт только POST статуса (структурные мутации — будущая работа, PUT не зовётся)
- ☰ hamburger: включён в главном чате (App → setSidebarOpen), скрыт там, где сайдбара нет ✅; HandlerTable → строится ОДИН раз через live-view deps-ref ✅; поллинг (fetchContextSizes 10с, sessions 5с) — пауза при document.hidden ✅
- Мёртвый код: agentColor(api.ts) ✅ удалён, ChatComponent.md ✅, _recoveryHistory/onAgentResponseReceived/_saving/_saved ✅, borderClass-дубли → utils/style.ts ✅; any×6 ✅ (App/LearningPage/SettingsPage/useFlowManagerApi — typified/unknown); label htmlFor ✅ (Field: неявная ассоциация <label> без ~30 правок call-sites); русские регулярки system-сообщений → `utils/systemMessageParser.ts` (протокол не тронут) ✅; messageKey idx-фолбэк → контентный ключ (ts+роль+агент+хэш текста) ✅
- Auth-race: сырые fetch→apiFetch в SkillsPage/SettingsPage/useFlowManagerApi ✅ (голый fetch остался только внутри api.ts bootstrap/apiFetch)
- Проверки: tsc 0; eslint 0 errors / 0 warnings (было 11 — все закрыты, включая Toast ref); vite build ✅; POST step-status против живого :3000 (200/400 ErrorObject) ✅
- **Долги (записать):** Web vitest для useServerMessages/ChatCore/useFlowManagerApi; SimpleChat — потенциальное частичное переиспользование ChatSurface; L6 notify=NOOP (тост «Скопировано»); L7 SimpleChat форс-автоскролл; L10 useDirtyFormGuard хук (guardedAction ×3)

<details><summary>Исходный список WP-G</summary>
- LearningPage: stale-deps handleMsg (depsRef-паттерн), impure updater setSessions
- ChatCore из ChatComponent/FlowManagerChat/SimpleChat (~85% дубль; lightbox+connected-check разошлись)
- SkillsPage: рендерить ошибки (`_error`); detail-гонки AgentEditor/SkillsPage/SettingsPage (cancelled-flag)
- MistakesPage: sentText double-send + гонка создания сессии
- api.ts outbox: возвращать остаток при обрыве во время flush
- PlanEditorModal ✅ РЕШЕНИЕ: **подключить** `onStatusChange` к реальному апдейту шагов (серверная часть — WP-D endpoint; здесь — wiring App.tsx вместо пустого TODO); дедуп подсчёта прогресса
- ☰ hamburger: включить или убрать; HandlerTable → useMemo; поллинг — пауза при скрытой вкладке
- Мёртвый код: agentColor(api.ts), ChatComponent.md, _recoveryHistory и др.; any×6; label htmlFor (~30 полей)
- ~~Web vitest~~ ✅ РЕШЕНИЕ: **долг** (выгода невелика; UI-флоу покрывает браузерный субагент) → `todo/deferred-observations.md`
</details>

---

## Wave 4 — гигиена и завершение

### WP-H 🟢 CI / docs / мусор

> **Статус: ✅ ЗАВЕРШЁН (2026-12-17).** Все пункты закрыты:
> - **CI:** `.github/workflows/ci.yml` — 3 параллельных job'а: server (npm ci + link plan-manager → tsc --noEmit + vitest run), plan-manager (npm ci + npm test), web (npm ci → tsc + eslint + vite build). Node «26» — сверен с локальной v26.3.0 (пакеты: vite 6/vitest 5/ts 5.7 требуют ≥20). Root `package.json`: добавлены агрегаты `typecheck`/`lint`/`test` (+ `typecheck`-скрипты в server/web, `setup-hooks`); dev/build/start не тронуты.
> - **Gitleaks pre-commit (W0.5):** gitleaks 8.30.1 установлен (brew). Механизм: версионируемый `.githooks/pre-commit` (скан staged-диффа `gitleaks protect --staged --redact`) + одноразовый `git config core.hooksPath .githooks` (`npm run setup-hooks`, задокументировано в README). Fail-open при отсутствии бинаря (не блокирует коммиты без gitleaks). Проверено: чистый индекс проекта → exit 0; песочный staged-приватный-ключ → exit 1 (блок). Без --no-verify легитимные коммиты не блокируются.
> - **run.sh (контракт сохранён):** ротация лога server.log → .1..5 (*.log.* в .gitignore), остановка только процессов этого репозитория (PID-file /tmp/multiagents-server-<имя>.pid + pkill-фолбэк по паттерну с путём репозитория). Блокирующий запуск, npm link-синхронизация и «✅ Сервер успешно запущен» — на месте; перезапуск выполнен, WS-смоук (create_context → «Ответь одним словом: ок» → assistant_end → delete_context) — 10.0s OK.
> - **Мусор удалён (всё gitignored, кроме отмеченного):** ma-model.mjs/ma-test*.mjs (3), server/ws-*.mjs (15 incl. .tmp), server/test/test_task_result_detection.sh (tracked — покрыт vitest: recovery.test.ts detectIncompleteTask; каталог server/test опустел и удалён).
> - **Lint:** server eslint 0 errors / 0 warnings (prefer-const recovery-manager.ts; мёртвый eslint-disable в auth.ts убран).
> - **AgentEditor label (хвост WP-F):** подсказки denylist переведены на дельта-семантику («пусто = серверный дефолт применяется», «разрешить из дефолта нельзя») + комментарий к типу AgentDetail.disabledTools.
> - **Docs:** README.md актуализирован (11 агентов, 9 system-файлов, recoveryMode=router_agent по умолчанию + fallback orchestrator_check, tools-таблица с планированием/artifact_store/notify, конфиг agents = disabledTools-дельта вместо устаревшего allowlist tools, скрипты typecheck/lint/test/setup-hooks/run.sh); docs/project-overview.md — 11 агентов, 9 system-файлов, новые модули (mutex/queue/recovery-manager/auth/ssrf-guard/tools), ~6100 строк, режим recovery router_agent. todo/add-unit-tests.md и todo/refactor-runner.md переписаны в «выполнено» (391 тест; runner 1797→804, хвост ≤500 зафиксирован как необязательный долг).
> - **Политика docs/ (решение принято и задокументировано):** `docs/` остаётся в .gitignore и как есть — локальная база знаний (review-отчёты содержат фрагменты ключей/токенов провайдеров!). Отслеживаемые 4 файла (mcp-access-for-agents, project-overview, testability-report, todo) живут потому, что уже в индексе git; README ссылается только на отслеживаемые/существующие страницы.
> - **Финальный регресс:** server tsc 0 / eslint 0-0 / vitest 391/391; компонент 78/78; web tsc 0 / eslint 0-0 / build OK; root typecheck/lint OK; ./run.sh + WS-смоук OK.

<details><summary>Исходный список WP-H</summary>
- CI workflow (lint+tsc+vitest server, тесты компонента, build web) + root scripts
- Lint-фикс `recovery-manager.ts:46 prefer-const`; run.sh: лог append + узкий pkill + PID-file
- Удалить мусор: `ma-*.mjs`, `server/ws-*.mjs` (~12, включая .tmp), test_task_result_detection.sh
- gitleaks pre-commit (W0.5)
- Docs: политика `docs/` (игнор vs трекаются 4 файла vs ссылки из README); актуализировать README (13 агентов), PLAN-MANAGER.md, project-overview.md, todo.md; устаревшие todo/*-файлы
- Незакоммиченные правки chain-router/git-manager config — **решение пользователя** (включить/откатить)

</details>

### Финал
- Полный регресс: tsc ×2 пакета, vitest 217+, компонент 66+, lint, `./run.sh` смоук + живой WS-ран
- UI-тесты браузерным субагентом (Chrome :9222, изолированный контекст)

---

## Сводная карта «находка → WP»

| WP | Находки (R1 = отчёт Qwen4, R2 = kling) |
|---|---|
| W0 | ключи/goodline/prune/archive |
| A | R1#3 C3, R1 H1(api-agents), R1 M3 форматы(chастично), R2 #1 #2 |
| B | R1 #2 C1(auth), R1 H1(mediaType), R1 M5(config валидация), R1 M4(delete-race), R2 #5 SSRF, R2 #7(config atomic), R2 #13 WS-лимиты, R2 #14 |
| C | R1 #6 H2(modelRuntime), R1 #7 H3(abort/queue), R1 M1 M2 M3 M5 M6, R1 L3 L4 L5 L11, R2 #3 #4, R2 #7(context-store atomic) |
| D | R1 #11 + #18(M3 форматы), R1 H2(SVG+symlink), R1 API-M1 M2, R2 #6 #8 #12, R2 #9(fsync частично) |
| E | R1 #12 M1-M7(pm), R2 #9 #18 #19 #27 |
| F | R1 #5(M-H1 prommpts), R1 M8 M9, R1 tools M6 M7 L1-L6, R2 #10 #11 |
| G | R1 #13 #14 H1-H2 M1-M9 L1-L10, R2 #16 #17 |
| H | R1 L1-L10, R2 #20-26, CI, gitleaks, мусор, docs |

## Решения (обновлено после обсуждения, 2026-12-17)
1. ✅ **goodline**: удалить ветки (после ротации ключей)
2. ✅ **PUT /api/plans**: доделать как реальный endpoint — пользователь должен влиять на состояние плана сам, не только через тулы агентов
3. ✅ **Стейт-машина статусов**: долг → `todo/deferred-observations.md`
4. ✅ **PlanEditorModal**: подключить onStatusChange к реальному апдейту шагов (endpoint — WP-D, wiring — WP-G)
5. ✅ **Web vitest**: долг → `todo/deferred-observations.md`; браузерные тесты субагентом
6a. ✅ **`archive/full-history`**: оставить (история ideas/доработок для будущего возврата)
6b. ✅ **Включены в коммит `101a91b`** (AGENTS.md правило goodline + model chain-router/git-manager)

## Новые долги (записать в todo/deferred-observations.md на Wave 1)
- Стейт-машина статусов плана (allowlist-переходы + рекурсивная валидация вложенных шагов в plan-manager)
- Web vitest для критичных хуков (useServerMessages / useMessageStreamer / ChatCore после дедупа)

## Рекомендованный порядок
W0 (пользователь) → Wave 1: A ∥ C ∥ E → Wave 2: B ∥ D → Wave 3: F ∥ G → Wave 4: H → финальный регресс + UI-браузерные тесты.
Общие правила: каждый субагент обновляет этот файл (статус WP), не стейджит его; смоук только `./run.sh`; коммиты — по явной команде пользователя ( ideally по одному на WP).
## QA-fixes (браузерное QA-тестирование, статус: ✅ применено, web-only, не закоммичено)

1. **✅ Вложения из UI терялись молча** — фронт слал `files:[{name,mediaType,data,size}]`, сервер ждёт `{filename,content}` (ws-validation.ts checkFiles). Фикс: хелперы `toWsFiles`/`readFilesAsAttached` в `InputArea.tsx`; маппинг в точках отправки (`App.tsx`, `MistakesPage.tsx`, `LearningPage.tsx`). Энд-to-end по коду: message.files → runner.handleMessage (mime magic-bytes, размер base64ByteLength) → файл + markdown-ссылка в тексте user-сообщения (пузырь рендерит img через MessageRow) → imageFiles → promptOpts.images.
2. **✅ WS `{type:"error"}` без обратной связи** — обработчик в useServerMessages был (`pushError`→ErrorOverlay), но оверлей+тосты рендерились только на главном роуте; на #/agents/#/settings/#/skills/#/training/#/mistakes ошибки были невидимы. Фикс: общий слой фидбэка `wsFeedback` в App — рендерится на всех ветках роутинга.
3. **✅ Мёртвая кнопка 📎 в mistakes-чате** — MistakesPage: реальный `addFlowFiles` (FileReader→превью), `handleFlowSend(text, files)` шлёт `files: toWsFiles(files)` через общий ws-путь flow-сессии; тип send в useFlowManagerApi расширен files?. UX «подключить» (кнопку не убрали). Заодно подключён тот же noop-📎 в LearningPage (обучающие сессии) + там же применён toWsFiles.
4. **✅ PlanStatusBadge «executing» вместо фактического статуса** — ChatHeader хардкодил `status="executing"`. Фикс: `PlanProgress.status` (+`planProgressOf` отдаёт `plan.status`, тот же источник что PlanEditorModal), ChatHeader прокидывает его в бейдж.

Гейты: web tsc 0 / eslint 0-0 / build OK. Сервер не менялся — серверные гейты не перепроверялись. Smoke по коду для пути files — без разрывов контрактов.
