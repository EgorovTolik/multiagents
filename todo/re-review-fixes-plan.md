# План доработок по повторному ревью (re-review 2026-12-17)

**Ветка:** `review/project-improvements` (HEAD `ba5317f`) · **Источник:** два независимых повторных ревью
(`docs/re-review-report-2026-12-17.md` — Qwen4 ×2, сервер/фронт; `docs/code-review-rerun-2026-12-17.md` — Inkling ×4 прохода).
**Вердикты ревьюеров:** качество волн 1–4 высокое, все High/Medium первого ревью закрыты; найдены 2 дыры защитного слоя + регрессии новых фиксов. Ни одна находка не блокирует мердж **при явной пометке долгов** — но R1-волну делаем до мерджа.

## Бейзлайн (проверено на момент составления плана)
server tsc 0 · vitest 391/391 · eslint 0/0 · план-менеджер 78/78 · web tsc 0 / eslint 0-0 / build OK · смоук ок.

## Верификация находок (выборочно, по коду)
- ✅ SSRF: `ssrf-guard.ts:66` mapped-regex `^::ffff:(\d+\.\d+\.\d+\.\d+)$` только dotted-quad → hex-группы `[::ffff:a9fe:a9fe]` падают в IPv6-ветку (`head=0`) → metadata разрешён (оба ревьюера подтвердили живым прогоном)
- ✅ `Plan.removeStep` (plan.js:584) — `return;` (undefined) при успехе + `if (removed)` в цикле подшагов → embedded-удаление кончается STEP_NOT_FOUND
- ✅ `Field.tsx` — `<label>` оборачивает произвольные children (multi-control ломаются)
- ✅ `skills-injector.ts:98` — `skillRegistry.get(params.skillId)` без try/catch (registry.get теперь бросает)
- ✅ ChatCore connected-guard: `!connected` → early return молча, outbox не используется

---

## Решения (зафиксировать до старта)

| # | Вопрос | Решение |
|---|--------|---------|
| D1 | Поведение отправки при `!connected` (rerun #6 vs comment) | **В outbox** (изначальный дизайн api.ts): guard убрать, `api.send` уже сам складывает в offline-outbox с flush при reconnect; плюс разовый тост «Нет соединения — сообщение в очереди». Комментарий в ChatCore поправить |
| D2 | SSRF-политика mixed-DNS (rerun #7 vs N7) | **Единое правило:** адрес разрешён, если ВСЕ resolved-адреса — loopback или non-blocked диапазоны; т.е. reject-if-any-(blocked∧non-loopback). Это чинит оба бага: `[::ffff:a9fe:a9fe]`+mixed пassити в блок, `*.local`→127.x остаётся разрешённым (loopback by policy) |
| D3 | Auth allowlist-конфиг | `auth.allowedOrigins: string[]` (опционально, `config.json`/env `MULTIAGENTS_ALLOWED_ORIGINS`): пустой = текущая эвристика (loopback-совместимость); непустой = только listed origins + bootstrap не отдаёт токен при Host ∉ allowlist. LAN-сценарий: web подхватывает `?token=*** из своего URL (history.replaceState чистит) |
| D4 | PUT /api/plans транзакционность (rerun #9) | Собирать операции и применять **под одним exclusive-локом + один save** (prevalidation уже есть); при ошибке — ничего не применено |
| D5 | Shared subplan deletion (rerun #11) | Перед `removeSubplanFile(removed.planFile)` — scan дерева родителя на остальные ссылки на тот же файл; удалять только если ссылок нет (O(steps) — дёшево). Inline-подшаги без planFile — leak принять и задокументировать |
| D6 | plan-manager в server deps (rerun #19) | Декларировать `"@multiagents/plan-manager": "*"` в server/package.json (npm workspaces резолвит локально; CI-линк-шаг остаётся как страховка). Проверить, что `npm ci` в свежем clone резолвит import |

---

## Wave R1 — блокеры мерджа (security + регрессии новых фиксов)

### WP-R1a · SSRF-guard: hex-mapped IPv6 + единая политика ✅
`server/src/ssrf-guard.ts`
- Декодировать `[::ffff:X:X]` (hex-группы после `::ffff:`) в dotted-quad перед range-checks ( BOTH dotted и hex формы; учётом регистра)
- Политика по D2: reject-if-any-blocked-non-loopback вместо every-blocked; loopback-only → разрешить (чинит ложный отказ `*.local`)
- Тесты: `[::ffff:a9fe:a9fe]`, `[::ffff:0a00:0001]`, `[::ffff:c0a8:0101]`, mixed-DNS (public+private), loopback-only домен, existing-тесты не сломать
- Зона: `server/src/ssrf-guard.ts`, `server/tests/ssrf-guard.test.ts`

**Итог (✅):** `parseHexMappedIPv4` декодирует `::ffff:X:X` (любой регистр, скобки опц.) в dotted-quad → общие v4-range-checks (`blockedIPv4Range`); DNS-логика — `some(blocked ∧ ¬loopback)` вместо `every(blocked)`. Тесты +10: server vitest **401/401**, tsc 0, plan-manager 78/78. Старые тесты не правились (D2 их не ломает).

### WP-R1b · Auth: DNS-rebinding ✅
`server/src/auth.ts`, `server/src/index.ts`, `server/src/bind-host.ts`(или где конфиг)
- `auth.allowedOrigins` (D3): непустой список → origin только из него; bootstrap: токен выдавать только если Host ∈ allowlist (или allowlist пуст + remote loopback, как сейчас)
- Санитизировать origin в reason-line WS-upgrade reject (rerun #26 — CRLF уже режет Node, но интерполяция user-строки в HTTP-status-line → чистить/обрезать)
- Документировать exposure токена в `?token=*** (rerun #35 / N9) — раздел безопасности README + комментарий в api.ts
- Зона: `server/src/auth.ts`, `server/src/index.ts`, `server/tests/ws-auth.test.ts` (+ новый auth-allowlist тест), README (безопасность)

**Итог (✅):** `resolveAllowedOrigins(config, env)` — источники по приоритету: `auth.allowedOrigins` → корневой `allowedOrigins` → env `MULTIAGENTS_ALLOWED_ORIGINS` (comma-separated, fallback; образцом служил LOG_LEVEL); нормализация через `URL.origin`, дедуп, non-http(s)/битые entry пропускаются. Пустой список = прежняя loopback-эвристика (`isAllowedOrigin` не тронута — регрессия ws-auth.test.ts зелёная). Непустой: WS-upgrade и REST-middleware — origin строго из allowlist (Host-эвристика отключена именно ради rebinding-пары origin==http(s)://Host); bootstrap — токен только если Host или Origin ∈ allowlist (Host покрывает rebinding без Origin-заголовка: адресная строка/нативный GET; Origin — vite-proxy changeOrigin), иначе 403 без токена; origin-less запросы (curl) — прежняя логика, прикрывается токеном. `sanitizeReasonPart`: C0/DEL-фильтр + обрезка 64 симв., reason строится уже с чистым origin'ом. README: новый раздел «Безопасность» (режимы auth, allowedOrigins+env, exposure токена в `?token=*** рекомендации для non-loopback bind). Новый `tests/auth-allowlist.test.ts` — 16 тестов (resolveAllowedOrigins×5, isOriginInAllowlist×1, evaluateWsUpgrade×4, санитизация×2, интеграция middleware/bootstrap×4 — включая rebinding-сценарий с подделанным Host через raw http.request). Гейты: server tsc 0, vitest 428/428 (база 401 + R1b 16 + параллельный R1d 11), eslint src/ 0/0. Комментарий про ?token= в web/api.ts отложен в R2c (вне зоны R1b).

### WP-R1c · plan-manager: removeStep boolean + _diskSnapshot ✅
`components/plan-manager/src/plan.js`, `planstep.js`, `plan-manager.d.ts`
- Фикс 1: `Plan.removeStep` возвращает `true` при успехе на обоих путях (direct-hit и «удалено из подшагов/embedded»); `PlanStep.removeStep` глотает только `STEP_NOT_FOUND:` (нормальный ход поиска), прочие ошибки (IO/save/nestingDepthError) пробрасывает наверх с контекстом (исходная — в `cause`). d.ts: `Plan.removeStep → Promise<boolean>`
- Фикс 2: `_diskSnapshot` обновляется внутри `Plan.save()` после успешной записи (`_refreshDiskSnapshot`: stat после rename) — save делает план «свежим»; ложный staleness в loadPlan/loadPlanByFile/getCachedPlan устранён (warn-спам и identity-churn ушли), реальное внешнее изменение по-прежнему детектируется; семантика задокументирована в коде
- Итог: тесты `tests/r1c.test.js` — 9 новых (embedded-удаление true на всех уровнях рекурсии + файл подплана обновлён; STEP_NOT_FOUND для отсутствующего шага сохраняется; error-masking: IO/save-ошибка внутри embedded и на корне пробрасывается; load/loadPlanByFile после save — тот же объект без re-read/warn; страховка: внешнее изменение файла по-прежнему выбрасывает кэш). Гейты: компонент **87/87** (78+9), сервер vitest **401/401**, server tsc --noEmit = 0
- Зона: `components/plan-manager/**`, новый `tests/r1c.test.js`

### WP-R1d · skills-injector: toolError вместо throw 🟠 — ✅ ЗАВЕРШЁН
`server/src/skills-injector.ts`
- `use_skill` execute: try/catch вокруг `skillRegistry.get(params.skillId)` → `toolError("Навык не найден: …")` — **готово** (id обрезан до 64 символов, internals не leaking)
- Аудит: добавлен `getSkillSafe()` — небросающий доступ для путей `inject()`/`:32/:41` (id из сохранённого состояния контекста: legacy до WP-A и apply_skills из WS без валидации — defensively пропускаем битый id, инъекция не роняет сборку промпта); `tools/**` проверен — там `store.get(ctxId)` берёт id из раннера, не от ЛЛМ-строки, не требует правок; api-роутеры уже в try/catch
- Тесты: `server/tests/skills-injector.test.ts` — 11 тестов (malformed: `../secret`, `../../outside`, traversal, `A B`, путь → isError «не найден», execute не reject'ится; валидный id — как раньше)
- Гейты: server tsc 0, skills-injector.test 11/11
- Примечание: субагент упал на транспорте после выполнения работы — остаток (план+сводка) закрыт оркестратором

---

## Wave R2 — фронтенд

### WP-R2a · Field.tsx: label только для single-control 🟠 — ✅ ЗАВЕРШЁН
- Фикс: проп `as?: "label" | "div"` (дефолт `"label"`) — implicit-ассоциация сохранена для всех single-control вызовов (SettingsPage и большинство полей не тронуты); multi-control переведены на `as="div"` (визуально идентично, `className="block"`)
- Переведены на `as="div"`: SectionFiles (покрывает правила/навыки AgentEditor + доп. файлы SkillsPage), секции инструментов AgentEditor («Инструменты системы»/«Планирования»/«PI» — вложенные label + кнопка «⟳ Обновить»), «Забывать сессию…» (вложенный label), поля с MarkdownEditor (кнопки табов «Редактор»/«Предпросмотр» — labelable-потомки до textarea; AgentEditor «Системный промпт», SkillsPage «Тело навыка»)
- Примечание: htmlFor/генерируемые id не потребовались — дефолтная implicit-ассоциация работает для одиночных контролов
- Зона: `web/src/components/Field.tsx` (+ вызовы при необходимости id), смоук кликов браузером
- **Итог:** гейты web tsc 0 / eslint 0-0 / build OK

### WP-R2b · Offline-send по D1 🟠 — ✅ ЗАВЕРШЁН
- ChatCore `useChatSend`: молчаливый early-return убран; `!connected` → тот же путь onSend → api.send(useServer) → offline-outbox + flush при reconnect; sentText ставится на обоих путях (сброс по message_received), плюс тост «Нет соединения — сообщение в очереди» через новый опциональный notify-проп (L6-канал)
- Комментарий/док useChatSend и UseChatSendOptions.connected поправлены под фактическое поведение
- Нюанс: кнопка InputArea при !connected остаётся disabled (зона параллельного агента не тронута) — offline-отправка достижима через Enter; повторные попытки блокирует sentText-guard до подтверждения сервера (тост фактически разовый на сообщение)
- Зона: `web/src/components/ChatCore.tsx`, при необходимости `web/src/api.ts`

### WP-R2c · Auth-токен: инвалидация при 401 + ?token= 🔶 — ✅ ЗАВЕРШЁН
- `api.ts`: экспорт `invalidateAuthToken()` (сброс cachedToken+authInit); `apiFetch` при 401 → инвалидация → повторный bootstrap → повтор запроса РОВНО один раз (retry-ветка не рекурсивна — цикла re-auth нет); WS-reconnect: close до первого onopen при токене → инвалидация кэша, перед каждой попыткой реконнекта резолвится initAuthToken() (свежий bootstrap); обычный разрыв после успешного onopen кэш не трогает
- `?token=` adoptUrlToken() (новый экспорт api.ts) — вызов в main.tsx до рендера: токен из location.search → кэш, history.replaceState вычищает из URL (hash сохранён), токен не логируется; bootstrap после adoption пропускается (иначе LAN-клиент затёр бы рабочий токен на null)
- Комментарий про exposure `?token=*** в WS-url добавлен к wsUrl() (отчётность R1b/rerun #35)
- Зона: `web/src/api.ts`, `web/src/main.tsx`

### WP-R2d · Optimistic-откат статуса шага 🔶 — ✅ ЗАВЕРШЁН
- `App.tsx handlePlanStepStatus`: добавлен `plansRef` (latest-ref снапшот usePlansState, паттерн как в LearningPage WS-handler); catch-откат читает ТЕКУЩЕЕ дерево из ref (`current.steps`), патчит `setStepStatusInTree` только статусом своего шага; guard `current.id === plan.id` — если план за pending-запрос был заменён/удалён, откат пропускается (серверное состояние приедет по plan_updated)
- Чужие успешные правки, прилетевшие между кликом и ошибкой, больше не затираются
- Зона: `web/src/App.tsx`
- **Итог:** гейты web tsc 0 / eslint 0-0 / build OK

### WP-R2e · L6/L7/L10 пакет 🔷 — ✅ ЗАВЕРШЁН
- **L6:** реальный toast-канал (App useToasts) прокинут notify-пропом: App→ChatComponent→ChatSurface/useChatSend и App→MistakesPage→SimpleChat/FlowManagerChat (опциональный проп, default NOOP — поведение без провайдера не меняется). Кнопка «Копировать» в MessageRow даёт тост на всех чатах; ToastContainer уже рендерится на всех роутах (wsFeedback)
- **L7:** SimpleChat автоскролл с позиционным guard'ом: stickBottomRef (порог 120px) обновляется onScroll пользователя, эффект скроллит только «прижатый к низу»; старт — прижат (история грузится снизу); пользователь, читающий историю сверху, больше не утягивается вниз
- **L10:** новый хук `web/src/hooks/useDirtyFormGuard.ts` (`useDirtyFormGuard(dirty, confirmText?)` → `{ guard }`): beforeunload preventDefault+returnValue (слушатель живёт только при dirty) + guard(action) с confirm — семантика 1-в-1 со старыми guardedAction; AgentEditor/SkillsPage — дефолтный текст, SettingsPage — свой короткий (как было); saved-state/anyDirty-логика страниц не тронута
- Зона: `web/src/components/{ChatCore,SimpleChat,ChatComponent,FlowManagerChat}.tsx`, новый `web/src/hooks/useDirtyFormGuard.ts`, 3 страницы (+ точечная прокидка MistakesPage.tsx/App.tsx/main.tsx)

### WP-R2f · Мелочи фронта 🔷 — ✅ ЗАВЕРШЁН
- FlowManagerChat dead-prop `ctxId` (rerun #17): prop убран из `FlowManagerChatProps` и из вызова MistakesPage (компонент его не читал; synthetic-ctx для ChatHeader остаётся внутри компонента — session id через другие props недоступен, показывать его в header негде без нового prop-потока)
- MessageRow key (rerun #15/#36): в контентный fallback-ключ добавлен индекс среди siblings (`-${index}`, параметр `_index` → `index`; вызывающие ChatCore уже прокидывают row.index/headIndex) — коллизия двух одинаковых сообщений в одну мс исключена; комментарий «内容的-хэш» → «Хэш содержимого», tiebreaker задокументирован. Нюанс: индекс — доп. суффикс контентного ключа, positional-прилипание WP-G/L1 не возвращается (msgId/id-ветки приоритетнее)
- LearningPage delete-session (#16): kebab-handler читает список из `sessionsRef` (latest-ref, как activeSessionRef); целевой hash вычисляется и присваивается только если отличается от текущего (иначе setState уже выставил состояние явно, лишний hashchange/loadSessions не гоняется); перед навигацией ставится одноразовый флаг `explicitSelectRef` — loadSessions потребляет его ДО priority-логики авто-reselect (выбирает именно явно выбранную сессию или ничего), перебивание чужой/другой сессии исключено
- Trailing newlines (#42): добавлены финальные переводы строк — `run.sh`, `system/01-working-directory.md`, `system/30-handoff-files.md`, 10 × `agents/*/config.json` (JSON валидность проверена)
- Зона: `web/src/**`
- **Итог:** гейты web tsc 0 / eslint 0-0 / build OK

---

## Wave R3 — plan-manager hardening + API

### WP-R3a · Subplan lifecycle & depth 🟡 — ✅ ЗАВЕРШЁН
- Shared subplan deletion по D5 (scan-ссылок перед removeSubplanFile)
- findStepById: nestingDepthError пробрасывать (не «not found») — консистентно с countSteps/detailed (#12)
- Embedded subplans грузить через менеджер вызывающего, не глобальный singleton (#13)
- getCachedPlan: staleness-check как у loadPlan (#31)
- Corrupt-restore: fallback на чтение без живого лока / явный timeout-путь (#30); releaseFileLock TOCTOU — сузить окно или задокументировать (#29)
- Зона: `components/plan-manager/src/**`, тесты
- **Итог:**
  - **#11/D5:** `subplanFileStillReferenced` (plan.js) — resolved-path scan дерева после splice перед `removeSubplanFile`; inline-ветка PlanStep сканирует дерево-владельца (`_ownerTreeSteps`: вверх по parentPlan до Plan-корня), рекурсия во embedded-подплан прокидывает `_outerScans` (scan-контекст внешних деревьев), так что удаление внутри подплана видит shared-ссылки соседей внешнего дерева. Obход embedded через `step.plan()` (кэш/менеджер), при превышении глубины — консервативно «есть ссылка» (файл не удаляем). Leak inline-подшагов задокументирован в doc removeSubplanFile (принятый долг, D5)
  - **#12:** маркер `err.isNestingDepthError` на nestingDepthError; embedded-catch в PlanStep.findStepById пробрасывает его наверх (обычный miss — по-прежнему null). Тест цикла A→B обновлён в wp-e.test.js (бывший assert «resolves null» заменён на throw+маркер)
  - **#13:** `_ownerManager` прокидывается Plan→шаги: createPlan/loadPlanByFile → `Plan.fromJSON(data, filePath, ownerManager)` → `_deserializeStep`/addStep/addPlan/setPlan; PlanStep.plan() грузит через менеджера-владельца, singleton — только fallback для шагов без владельца (тест: getInstance mock-throws — не вызывается)
  - **#31:** `getCachedPlan` со staleness-check (`_isCacheStaleSync`, statSync + общий компаратор `_snapshotMismatch`): устаревшая запись выбрасывается → null (re-read — работа loadPlan; getter остаётся синхронным — серверный plan-service/test rely на sync-контракт)
  - **#30:** corrupt-restore — бэкап читается ОДИН раз в память; захват лока с явным коротким тайм-аутом `min(PLAN_MANAGER_LOCK_TIMEOUT_MS, 2000)`: при занятом live-локе данные из .prev отдаются без исключения (read-only phụcание), файл+`.prev` целы, восстановление completes после освобождения лока
  - **#29:** TOCTOU releaseFileLock — осознанно принятый risk задокументирован в doc-блоке (compare+unlink подряд без промежуточного IO; userspace compare-and-unlink невозможен)
  - **Тесты:** новый `tests/r3a.test.js` (15 тестов); план-менеджер 102/102 · server tsc 0 · server vitest 440/440

### WP-R3b · REST DELETE /api/plans/:planId 🔷 — ✅ ЗАВЕРШЁН
- Добавить endpoint (owner — REST как явный пользовательский путь; tool delete_plan остаётся); broadcast `plan_deleted` консистентно (всегда при удалении активного) (#28)
- delete-plan tool: переиспользовать PlanService runner'а вместо `new PlanService()` на pi-сессию (N15)
- Зона: `server/src/api/plans.ts`, `server/src/tools/delete-plan.ts`, тесты
- **Итог:** DELETE /api/plans/:planId?ctxId=… — валидация ctxId/planId + containment (общий validatePlanTarget), удаление через PlanService.deletePlan (та же реализация, что у тула), сброс активной ссылки контекста, `plan_deleted` ВСЕГДА при успешном удалении (REST и тул консистентны; ws-types: planId опционален). N15: lazy-singleton PlanService модуля в delete-plan.ts (эквивалентен раннеровому — оба на singleton PlanManager). Тесты: +7 (plans-api DELETE), план-тулы расширены. Гейты: tsc 0 / vitest 440 / eslint 0-0

### WP-R3c · PUT /api/plans транзакционность по D4 🟡 — ✅ ЗАВЕРШЁН
- Все операции (statusUpdates/addStep/removeStep) собирать и применять под одним exclusive-локом + один save; ошибка → zero-mutation
- Зона: `server/src/api/plans.ts`, `components/plan-manager/src/plan-service.*`, тесты
- **Итог:**
  - Выбран вариант 1 (batch-делегат): новый метод `Plan.applyEditBatch(ops)` (plan.js) — все правки под `runExclusive(_lockKey())`; примитивы применения БЕЗ промежуточных save'ов (`_locateBatchTarget` — поиск шага с возвратом контейнера для splice, обход зеркалит findStepById); фаза сохранения — один save корневого плана + по одному на каждый мутированный embedded-контейнер; делегат `PlanService.applyPlanEdit(plan, ops)` — тонкий.
  - Zero-mutation: снапшоты `toJSON()`-до мутаций (корень + каждый затронутый embedded, снимается первым касанием); ЛЮбая ошибка фазы применения/сохранения → `_restoreInPlace` из снапшотов НА МЕСТЕ (идентичность объектов Plan и кэш-менеджера сохранены), диск не тронут. Orphan-cleanup сирот подплана (refscan R3a #11/D5) — после успешного коммита, семантика removeStep сохранена (для удалений из embedded скан и своего дерева, и внешнего дерева-владельца).
  - API: PUT собирает те же превалидации (400/404 до мутаций, пустое тело → 400) и вместо пооперационных делегатов зовёт `applyPlanEdit` ОДНИМ вызовом; broadcast `plan_updated` ровно один раз после успеха; контракт ответа `{ok, plan: detailed, addedStepId}` не изменён.
  - Долг (задокументирован в doc plan.js): multi-file атомарность через embedded-подпланы не обеспечивается (успех save embedded + отказ save корня → файл embedded остаётся записанным) — two-phase commit вне объёма.
  - Тесты: новый `components/plan-manager/tests/r3c.test.js` (9 тестов: составной батч+один save, zero-mutation при STEP_NOT_FOUND/IO-отказе save-фазы, embedded success/rollback, refscan shared-subplan в батче, удаление внутри embedded), новый `server/tests/plans-put-transactional.test.ts` (6 тестов: составной PUT/один save/один broadcast, mid-batch throw через stub-setter → диск+GET исходны, падение save-фазы, превалидация 404 без мутаций), +1 делегат-тест в plan-service.test.ts. Гейты: план-менеджер **111/111**, server tsc 0 / vitest **446/446** / eslint 0-0.

### WP-R3d · Серверные мелочи 🔷 — ✅ ЗАВЕРШЁН
- config.ts:124,183 `String(e)` в details 500 → общие sendError-принципы (internals только лог) (N10)
- providers.ts console.* → logger (#46-гигиена)
- mutex cancelContextWaiters: emit'ить событие отмены, чтобы UI не залипал в chain_waiting (#27)
- validateParam: `..`-субстрат режет легитимные «my..file.md» → проверять сегментами (#46-гигиена)
- delete_context await disposeContext — liveness-заметка задокументировать (или timeout-race)
- Зона: `server/src/**`, тесты
- **Итог:** api-error.ts +`sendInternalError` (понятное сообщение клиенту, internals в логгер; config.ts оба catch переведены, код ответа VALIDATION_ERROR→INTERNAL_ERROR — корректнее для 500). providers.ts → createLogger("providers") (LOG_LEVEL-совместимо, префикс [providers] сохранён форматом логгера). mutex: additive-событие `agent_wait_cancelled {ctxId, agentId}` на каждого отменённого waiter'а (новый тип в ws-types, фронт игнорит). validateParam: «/» по-прежнему запрещён целиком, «..» — проверка сегмента split('/') (new tests/utils.test.ts: «my..file.md» валиден). delete_context: timeout-race 5s (withDisposeTimeout в index.ts) — залипший dispose не блокирует удаление, остаточный рант прикрыт стражем ContextStore.appendMessage. Остатки e.message в клиентах вне зоны: index.ts WS `{type:"error", message}` и archive-queue status.error — существующая конвенция, не тронуты. Гейты: tsc 0 / vitest 440 / eslint 0-0

---

## Wave R4 — CI / гигиена / docs

### WP-R4a · CI 🟡 — ✅ ЗАВЕРШЁН
- server-job: + `eslint src/` (rerun #18); permissions block (contents: read) + concurrency cancel-in-progress (#21)
- `.gitleaks.toml` (baseline-правила проекта: примеры ключей в тестах/доках) + джоба `gitleaks detect` в CI; решение по fail-open хука (оставить fail-open локально, но CI детектит жёстко) (#20/N12)
- plan-manager зависимость server по D6
- run.sh: ротация логов вычищает stale .5 если промежуточных ротаций не было (#22)
- Зона: `.github/workflows/ci.yml`, `.githooks/`, `.gitleaks.toml`, `run.sh`, package.json'ы
**Итог:** lint в server-job ✓; permissions+concurrency ✓; gitleaks-джоба на pinned-бинаре 8.30.1 с диапазоном от `8b88bba` (до-бейзлайновая история — процессная зачистка Wave 0; 2 findings в историческом config.json уйдут с ротацией/зачисткой); workspaces-резолв plan-manager проверен fresh-copy `npm ci` (446/446 без link-шага); #39 accept (cross-workspace импорт web/src/api.ts в серверном тесте — комментарий в ci.yml); ротация run.sh через перенумерацию (5 тест-сценариев) + живой перезапуск PID 10554 + WS-смоук ✓

### WP-R4b · Docs 🔷 — ✅ ЗАВЕРШЁН
- README: раздел «Безопасность» — токен в ?token=*** WS-URL, SSRF-limitations (pin-resolved-IP out of scope), auth-mode матрица
- README parity: «То же самое гоняет ci.yml» — только после #18
- system/00 vs 01 cross-reference примечание (#43); contexts/*/tasks runtime-артефакты со старым handoff_file (#23) — data-note в долгах
- Зона: `README.md`, `docs/**` (локально), `todo/deferred-observations.md`
**Итог:** README parity-фраза обновлена (4 джобы incl. gitleaks); раздел Безопасности сверен с api.ts; #43 — абсолютных путей уже нет (grep пуст) → data-note; #23 (~102 runtime-файла со старым handoff_file) и #43 → deferred-observations; AGENTS.md актуализирован под workspaces

---

## Браузерный финальный тест (R1–R4) — ✅ 0❌ / 6✅ / 3⚠️
- ✅ Чекбоксы плана после R3c (persist + live-бейдж + select); бонус REST DELETE plans → план исчезает live (plan_updated), активная ссылка очищена
- ✅ Field labels (#/agents, #/skills): ложные refreshTools/«+файл» устранены; single-control фокус сохранён
- ✅ Тост «Скопировано» в главном чате (L6); ⚠️ mistakes-тост пропущен (дорогая подготовка данных; код-путь идентичен)
- ✅ SimpleChat автоскролл: scrollTop держится на 0 при отправке из верха истории (L7)
- ✅ Dirty-guard #/agents и #/skills: confirm/отмена/подтверждение корректны (L10); среда автоакцептит native confirm
- ✅ LearningPage delete-session: один hash-переход, одна пара GET — без двойных загрузок (R2f)
- ⚠️ Offline-send: браузер-имитация пропущена (эмуляция offline рвёт только новые запросы, established WS живёт); код-путь проверен (outbox/flush/тост)
- ✅ Console: 0 JS-ошибок на всех роутах (единственная 502 — внешний мёртвый провайдер eac-mac-ai)
- **Фикс по находке 2в:** HelpTip — button→span[role=button][tabindex] внутри label: клик по подписи больше не фокусит «?», а активирует настоящий input (доступность сохранена)

## Долги (осознанно отложить → `todo/deferred-observations.md`)
- Стейт-машина статусов плана (большая фича)
- L2 русскоязычный контракт парсинга systemMessageParser (документирован)
- SSRF: pin resolved IP на коннекте SDK + guard чат-вызовов SDK в момент соединения (только PUT /v1/models покрыты)
- base64ByteLength edge-cases malformed input (#8) — soft bound под checkFiles
- steps()/toJSON() divergence (by design — Dokumentировать в plan-manager.d.ts) (#33)
- SimpleChat/ChatCore унификация (SimpleChat read-only, осознанно)
- Ручной plan-service.d.ts; синхронный listPlans; migratePlanSchema unknown-versions (#32 частично)
- Mobile-навигация LearningPage (☰ списка сессий)
- MistakesPage кратковременный stale sessionId окно (#в-5)

## Wave 0 (остатки, действия пользователя — не код)
- Ротация ключей: litellm `sk-koS7…`, gl-hub (`agents/auth.json`), eac-* провайдеры
- Удалить 5 веток с ключами на goodline (после ротации) + `git remote prune origin` + удаление stale локальных веток (`develop`, `feat/*`, `feature/*`)
- `archive/full-history` — оставлена по решению #6a

---

## Карта «находка → WP» (склейка двух отчётов)

| Находка | Отчёт | WP |
|---|---|---|
| SSRF hex-mapped IPv6 (#1) / N2 | оба | R1a |
| Mixed-DNS every() (#7) / N7 loopback-ложь | оба | R1a |
| DNS-rebinding auth (N1) / #24 #25 origins | оба | R1b |
| Origin в reason-line (#26) | rerun | R1b |
| Токен в ?token=*** #35/N9) | оба | R1b(docs)+R2c(LAN) |
| removeStep boolean (N3/#3) | оба | R1c |
| Error masking removal (#10) | rerun | R1c |
| _diskSnapshot после save (N4/#4) | оба | R1c |
| use_skill throw (N8/#2) | оба | R1d |
| Field label (#5) | rerun | R2a |
| connected-guard vs outbox (#6/L-n2) | оба | R2b |
| Токен 401-инвалидация (N5/M-n1) | re-review | R2c |
| Optimistic-rollback stale (N6/#14) | оба | R2d |
| L6 notify / L7 scroll / L10 dirty-guard (N13/N14) | re-review | R2e |
| Dead ctxId prop (#17), key collision (#15), LearningPage ordering (#16), nits (#36,#42) | оба | R2f |
| Shared subplan deletion (#11) | rerun | R3a |
| Depth guard findStepById (#12), singleton (#13), getCachedPlan (#31), restore lock (#30), lock TOCTOU (#29) | rerun | R3a |
| REST DELETE plans (N11), PlanService-per-session (N15/#28) | оба | R3b |
| PUT plans partial mutation (#9) | rerun | R3c |
| String(e) config.ts (N10), console.* providers, mutex cancel UI (#27), validateParam | оба | R3d |
| CI lint/permissions/gitleaks.toml (#18-21)/plan-manager dep (#19)/run.sh rotation (#22) | оба | R4a |
| Docs security/parity/newlines | оба | R4b |

## Рекомендованный порядок
1. **Wave R1** (4 WP, до мерджа): R1a и R1c — на Qwen4; R1b и R1d — парално тоже можно (≤2 на Qwen4: пара [R1a+R1b] сервер-auth/ssrf зона пересекается только index.ts → разнести зонами или последовательно; рабочая раскладка: [R1a] + [R1c] параллельно, затем [R1b+R1d] одним агентом)
2. Регресс + смоук → **коммит R1**
3. **Wave R2** (R2a..R2f: два агента × 3 WP) → регресс+браузер-смоук → коммит
4. **Wave R3** (R3a..R3d) → коммит
5. **Wave R4** (R4a+R4b один агент) → финальный полный регресс + браузер-тест → коммит → **мердж в master**