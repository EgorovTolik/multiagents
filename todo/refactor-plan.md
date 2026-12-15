# План рефакторинга multiagents

> Составлен по результатам кода-ревью сервера (`server/src/`), фронта (`web/src/`) и компонента `plan-manager`.
> Пакеты (WP) спроектированы так, чтобы их можно было реализовывать независимо, с учётом зависимостей между собой.
> Статусы: `⬜ не начат` / `🟨 в работе` / `✅ готово`.

---

## Фаза 1 — Безопасность и целостность данных

### WP-1. Валидация путей и ctxId ✅ (critical C1, C2)
- Общий helper `resolveCtxDir(ctxId)` в `context-store.ts`: regex-проверка id + `path.resolve` + проверка, что итог внутри `contextsDir`.
- Все точки входа через него: REST `api/files.ts`, `training.ts`; WS-хендлеры `delete_context`, `truncate_history`, `apply_skills`, `message`.
- Дыры: path traversal в `/api/files` (скачивание произвольных файлов) и `delete_context` (рекурсивное удаление чужих директорий).
- Зависимости: нет. Критерий: тесты с `../../..` в ctxId отбиваются везде.

### WP-2. Закрытие HTTP/WS-поверхности ✅ (critical C3)
- `GET /api/config` — маскировать `apiKey` (`"***"`); отдельный путь для сохранения ключей без возврата на клиент.
- Bind по умолчанию `127.0.0.1`; опционально origin-check/bearer-токен для WS.
- Проверить, что SettingsPage/AgentEditor не ломаются.
- Зависимости: нет. Блокирует WP-11 (частично) и WP-14.

### WP-3. Валидация входящих сообщений WS + лимиты ✅ (medium M5)
- Discriminated-union парсер (zod или ручной) для всех типов сообщений. → ручной парсер `ws-validation.ts::parseClientMessage`, без новых зависимостей; мусорный payload → `{type:"error"}` + warn-лог, соединение живо.
- Явный `maxPayload` на WebSocketServer; проверка `typeof ctxId === 'string'`. → `computeMaxWsPayloadBytes(config.maxUploadSizeMb)` (×1.5 запас на base64 + 1 MB, default 50 MB); ctxId проверяется по `isValidCtxId`; дубль `prepare_archive` теперь отвечает явной ошибкой вместо повторного «queued». Тесты tests/ws-validation.test.ts.
- Зависимости: делать после WP-1, чтобы не переделывать валидацию дважды.

---

## Фаза 2 — Сервер: согласованность состояния

### WP-4. Починка runner: NPE и unhandled rejections ✅ (high H1, H2)
- Фильтрация сессий по `"ctxId/agentId"` в `invalidateContext`/`disposeContext` (`runner.ts:207`). → `AgentSessionManager.closeContext(ctxId, abortFirst)`; invalidate/dispose закрывают только сессии своего контекста, deliveredSkills консистентно.
- Guard на `store.get(ctxId)!` в `runner.ts:386`. → при delete_context во время run: очистка activeByCtx + dispatchQueue вместо NPE.
- `.catch()` на все `void this.run(...)` (`runner.ts:315, 366, 389`). → обёртка `safeRun()`: catch с логом, очисткой activeByCtx, условным снятием агентного мьютекса и dispatchQueue; применена во всех 4 точках запуска.
- Гарантия `dispatchQueue()` во всех ранних return (`chainBreakHandled`). → dispatch в ветках «контекст исчез до/во время run», «агент не найден» и «recovery исчерпан без продолжения цепочки»; ранние return с продолжением (handoff/chain-break → вложенный run) очереди не требуют.
- Зависимости: нет. Самый высокий «эффект/усилие» в плане. Блокирует WP-5, WP-15.
- Тесты: tests/runner-lifecycle.test.ts (7 тестов: изоляция invalidate/dispose/closeContext, delete-during-run, очередь удалённого контекста, safeRun-catch с освобождением мьютекса, error-prompt путь).

### WP-5. Recovery-подсистема целиком ✅ (high H4–H6)
- `recordActivity` при run_start; очистка `lastEventByCtx` и полей session-manager при deleteSession.
- Baseline при `last === undefined` (зависание до первого события).
- Единый источник `maxRecoveries` (убрать копию в RecoveryManager); заменить глобальную `MAX_HANDOFFS` на конфиг-сервис.
- Зависимости: после WP-4 (тот же runner.ts — иначе конфликты merge).
- Реализация: новый `recovery-config.ts` (RecoveryConfigService — единый источник maxHandoffs/maxRecoveries/stallTimeoutMs/recoveryMode, читается live движком, RecoveryManager и runner'ом; глобальная `let MAX_HANDOFFS` удалена, setMaxRecoveries/setStallTimeout убраны как мёртвые копии). H4: baseline recordActivity после acquire+run_start, clearActivity в finally рана / safeRun-catch / invalidate/disposeContext; при `last === undefined` baseline от первого наблюдения. H5: session-manager очищает pendingText/pendingThinking/msgIdCounter/currentHandoffId в closeSession/deleteSession/closeContext/closeAll (+clearAgentState/clearContextState с защитой от путаницы ctxId-префиксов). RecoveryEngine получил `isRecoveryLimitReached` (тесты recovery.test.ts звали её — это и был стартовый баг; ещё 2 падения — устаревший expect "handoff_file" и тест setMaxRecoveries под удалённый сеттер — переписаны). Тесты: recovery.test.ts +10 (watchdog baseline/очистка, лимит из конфиг-сервиса, очистка состояния session-manager), runner-lifecycle +2 (baseline при run_start, очистка в safeRun-catch); весь vitest 122/122, tsc чисто; живой смоук WS: message → run_start → run_end без watchdog-abort'ов.

### WP-6. create_agent / agent-tools ✅ (high H3, medium M7)
- Передача rules как `{name, content}` без конвертации (`agent-tools.ts:254`, `registry.ts:139`) — сейчас затираются друг другом.
- Очистка `currentHandoffId` после result (`handoff-manager.ts`); валидация `params.title`.
- Дедупликация task/result-файлов между `makeRouteTool` и `makeHandoffFileTool` (L3).
- Зависимости: нет (параллелен с WP-4/5, если не трогать runner.ts).

### WP-7. Провайдеры и модели ✅ (medium M3)
- Различать «сеть недоступна» и «моделей нет» в `fetchProviderModels`.
- Не мутировать config.json агентов при ошибке fetch (`providers.ts:144`).
- Типизация `ensureModelRegistered` (сейчас boolean vs Promise<void>).
- Зависимости: нет.

---

## Фаза 3 — Плановый слой

### WP-8. Plan-manager: сохранение на диск ✅ (critical)
- **Первым делом** добавить тесты персистентности (перезагрузить файл и проверить содержимое).
- Инвертированные условия: `PlanStep.save()` (`planstep.js:273`) и `addStep()` (`planstep.js:103`) — сейчас состояния шагов не сохраняются на диск.
- await там где нужен (`removeStep`, save в plan).
- `_deserializeStep` (`plan.js:195`): parentPlan должен указывать на шаг, а не на план.
- Зависимости: нет. Блокирует WP-9, WP-10.
- Реализация: новый tests/plan-persistence.test.js (9 тестов, 7 красных до фикса; изоляция через новую опцию `contextsRoot` у PlanManager, default — прежняя ROOT_DIR-эвристика). C5: `PlanStep.save()`/`addStep()` — инверсия `if (!this.parentPlan)` → `if (this.parentPlan) await this.parentPlan.save()` (цепочка делегирования до корневого Plan), `await` в `removeStep`; `plan.save()` внутри step.save теперь тоже с await. C4: `_deserializeStep(data, parent)` — вложенные шаги получают parentPlan = родительский PlanStep (плюс `PlanStep.findStepById` больше не перезатирает parentPlan inline-детей на дедов уровень; `PlanStep.addStep` вешает нового ребёнка на `this`). hasPlan() — инвертированная логика исправлена (`Boolean(this.planFile)`), нигде не использовалась (grep). Попутно: `Plan.setPlan` теперь await'ит `step.setPlan/setPlanFile` (раньше fire-and-forget → гонки), а `PlanStep.plan()` использует dynamic import вместо createRequire/require — под vitest require(ESM) создавал ВТОРОЙ экземпляр planmanager.js со своим singleton и пустым кэшем (устаревшие подпланы с диска).

### WP-9. Backup/lock/диск плана ✅ (high)
- Atomic-lock вместо spin-wait (`plan.js:21`); consideration для multi-process.
- Backup: copy вместо rename; удалять `.prev` после успеха; `existsSync` перед unlink.
- `attachTaskFile`/`attachResultFile` под локом; валидация filePath.
- Явный `plansDir` через env/параметр вместо cwd-эвристики `ROOT_DIR` (`planmanager.js:13`).
- Изоляция тестов (tmpdir) + очистка артефактов из `components/contexts/`.
- `hasPlan()` — инвертированная логика (`planstep.js:278`) — проверить использование.
- Зависимости: WP-8.
- Реализация (`101b6f3`): двухуровневый lock без зависимостей — reentrant promise-chain mutex (AsyncLocalStorage) внутри процесса + file-lock `open('wx')` с retry/stale-TTL(30с)/timeout(5с, env `PLAN_MANAGER_LOCK_*`), ошибка с именем файла при тайм-ауте; backup через copyFile (основной файл не двигается до atomic rename), `.prev` удаляется после успеха, temp-файл в finally; attachTaskFile/attachResultFile под локом + TypeError на битый filePath; setPlan — TypeError на неизвестный тип; plansDir = dirname(); contextsRoot: опция → env `PLAN_MANAGER_CONTEXTS_ROOT` → legacy-default; `_loadFromPath` синхронизирован с новой семантикой `.prev`; тесты locking-backup.test.js (+11), старые тесты на contextsRoot+cleanup, 683 артефакта из components/contexts/ удалены; vitest 66/66, сервер 162/162, tsc чисто, смоук ok. Хвост: старые `.prev` в живых contexts/ ротируются при первом успехе.

### WP-10. plan-service: интеграция ✅ (critical C4)
- Привести `server/src/plan-service.js` к реальному API PlanManager (или удалить обёртку, ходить в tools напрямую) — сейчас вызывает несуществующие методы (`savePlan`, `setStepStatus`, `addStep`, …).
- Синхронизировать `plan-manager.d.ts` и `plan-service.d.ts` с фактическими экспортами.
- Удалить мусорный `types.js`; решить судьбу `web/` демо внутри компонента (mockPlans, закоммиченный dist).
- Зависимости: WP-8.
- Реализация (`de3007f`): стратегия (б) — фасад PlanService оставлен, мёртвые делегаты починены как тонкие обёртки над реальным API Plan/PlanStep/PlanManager (потребители runner.ts/api/plans.ts не тронуты); deletePlan поверх plansDirFor+unlink (+.prev/кэш); опция contextsRoot для тестов; plan-manager.d.ts пересобран под факт (getOverallProgress→{done,total,percent}, countSteps, steps(), удалены фиктивные методы); plan-service.d.ts синхронизирован, типы импортируются из компонента; types.js удалён; README компонента переписан под реальный API; тесты plan-service.test.ts (12) + plans-api.test.ts (15); сервер 162/162, компонент 55/55, tsc чисто, смоук ok. Долг: судьба демо-UI компонента (web/ с dist + src/ui/) — отдельное решение.

---

## Фаза 4 — Фронтенд

### WP-11. WS-клиент: надёжность ✅ (high)
- `send()`: очередь-offline или блокировка кнопки + тост вместо тихой потери (`api.ts:209`).
- Относительный путь `/ws` через Vite-proxy (+ `ws: true`) вместо хардкода `:3000`.
- Backoff-реконнект + ресинхронизация после onopen (`load_context`, `run_state`).
- Убрать вторую независимую WS-сессию в MistakesPage/useFlowManagerApi (общий клиент).
- Зависимости: после WP-2 (auth/bind), концептуально после WP-3 (схема сообщений). Блокирует WP-13.
- Реализация (`ba0ba8d`): outbox в useServer (лимит 50, flush по порядку в onopen, warn при переполнении; guard из ChatComponent.handleSend снят); wsUrl()-хелпер `${ws|wss}://${location.host}/ws` + vite proxy /ws {ws:true} + серверный WebSocketServer noServer с upgrade-фильтром pathname==='/ws' (чужие пути → 404 destroy); экспоненциальный backoff 1s→30s с чистым nextReconnectDelayMs (3 юнит-теста) + onReconnect-колбэк: App.handleWsReconnect шлёт load_context активного контекста (run_state/agents/skills сервер пушит сам при connect); вторая WS-сессия ОБЪЕДИНЕНА — subscribe() реестр листенеров на общем сокете, useFlowManagerApi переписан (−130 строк своего WS). Долг WP-13: два независимых инстанса useServer (App и LearningPage = два сокета) — слить в один клиент. Прогоны: tsc web+server чисто, build ok, vitest 165/165, смоук через прокси :5173/ws + прямой :3000/ws + отказ /other.

### WP-12. Баги UI ✅ (high, быстрый пакет)
- Удаление навыка по `s.id`, а не `data!.id` из меню списка (`SkillsPage.tsx:229`).
- Стабильные `key` + `useCallback` для onImageClick/onTruncate/notify в списке сообщений — включить memo для MessageRow.
- `errors.slice(1)` → удаление по id; cleanup таймеров (App, AgentEditor, SettingsPage, SkillsPage, MessageRow).
- Мёртвый API: no-op `onMessage` (`api.ts:212`) — починить или удалить мёртвые обработчики; `_handleDeleteSession` в LearningPage.
- Зависимости: нет — можно делать параллельно с любой фазой.
- Реализация (`17690c0`): removeSkill(id,name) по s.id + guard вместо data!; messageKey()-хелпер (msgId/id/idx) + NOOP/useCallback в ChatComponent/FlowManagerChat/SimpleChat — memo(MessageRow) реально работает; ошибки {id,text}[] с удалением по id и Map-таймерами (стиль Toast); savedTimerRef/copyTimerRef cleanup в 4 компонентах; onMessage УДАЛЁН из ClientApi (App уже показывает все ошибки глобальным оверлеем; локальные баннеры дублировали бы его); мёртвые _handleDeleteSession+selectNextSession удалены; useFlowManagerApi: геттеры→значения messages/running, sessionId через ref (stale closure устранён), MistakesPage deps точечные. tsc чисто, build ok, lint 0 errors (16 warnings существующие), сервер 162/162, смоук curl 5173=200.

### WP-13. Дедупликация стриминга и App-декомпозиция ✅ (high)
- Один хук `useMessageStreamer` вместо 4 копий логики delta/thinking_delta/assistant_end (App.tsx:225, LearningPage.tsx:100, useFlowManagerApi.ts:63); удалить мёртвый `useChatMessages.ts`.
- Вынести WS-обработку из App.tsx (God-component ~790 строк) в хуки/редьюсеры; switch 30+ типов → таблица handlers.
- Helper `getJSON(url)` с проверкой `r.ok` — везде, где сейчас fetch без проверки.
- O(n·tokens): индексация стримящегося сообщения по msgId вместо findIndex + копия массива на токен.
- Зависимости: после WP-11 (иначе двойная переделка WS-слоя). Самый объёмный фронт-WP.
- Реализация (4 коммита): `8cdef95` — hooks/useMessageStreamer.ts (committed/streaming два слоя, O(1) patch дельты через in-place замену пузыря + useMemo-снапшот; мёртвый useChatMessages удалён; три потребителя переведены, −331/+193); `2632a87` — App.tsx 814→386 строк: useServerMessages (типизированная HandlerTable вместо switch на 34 типа), useRecoveryState, usePlansState, useArchiveState, useContextRenaming, useErrorOverlay, utils/download; `021bb6d` — fetchJSON/getJSON/postJSON с ApiError, все fetch без r.ok переведены, .catch(()=>{}) → console.warn; LearningPage получает api пропом (один WS на всё приложение, hash-роутинг внутри App) + guard ресинка для неглавных роутов. Попутный серверный фикс `b8d82e0`: /v1 в baseUrl провайдеров для pi-ai SDK (латентный баг: 404 на каждый prompt, тихий пустой run_end). Смоук: живой стрим 42 thinking_delta + 8 delta → assistant_end корректно собрался. Лint 0 errors/11 warnings (было 16), vitest 176/176. Долги: pending-resync при реконнекте на неглавном роуте; runner.forward глотает пустые error-ответы (кандидат WP-16); LearningPage-стрим не ресинкается при реконнекте.

### WP-14. Безопасность рендера ✅ (medium)
- Прокси или allowlist внешних изображений (трекинг по IP/fingerprint).
- Протокол-валидация для lightbox (`http/https/data:image/`).
- Маскирование api-key input (`type="password"`) и минимизация ключей на клиенте.
- Доступность (кратко): клавиатурные кнопки для div-строк LearningPage, Escape/focus-trap для Lightbox, aria-label иконочных кнопок.
- Зависимости: частично с WP-2 (что отдаёт `/api/config`).
- Реализация (`1e97b72`): utils/imageUrls.ts `isSafeImageUrl()` (allowlist http(s)/data:image/*/root-relative; отклоняются javascript:/blob://protocol-relative/data:text-html); MarkdownImg.tsx — заглушка «отклонено» вместо запроса + referrerPolicy=no-referrer + lazy для внешних; подключён в MessageRow (оба markdown-рендера) и MarkdownEditor-preview; Lightbox — валидация протокола до рендера, экран ошибки, role=dialog/aria-modal/Escape/focus-trap/возврат фокуса; ApiKeyInput.tsx — type=password + toggle + подсказка «ключ сохранён на сервере» (совпадает с merge-семантикой WP-2), логика сохранения не тронута; AgentEditor — ключей нет, правок не потребовалось. Долг: прокси-сервер изображений; div-строки LearningPage доступность. Тесты: tsc/build/lint 0 errors, vitest 175/175 (не задет), curl-смоук 200.

---

## Фаза 5 — Гигиена и производительность

### WP-15. Типизация сервера ✅ (medium/low)
- Убрать `any` из SessionManager (7/10 параметров конструктора) и agent-tools.
- Типизировать broadcast как `ServerToClientMessage`.
- Публичный API SDK вместо `(session as any).agent.state.messages` (`session-manager.ts:100`) или тест-страховка + документирование.
- Зависимости: после WP-4/5 (runner-код стабилизируется).
- Реализация (`6519d4a`, `2c257bb`): SessionManager — реальные классы (AgentRegistry/PromptBuilder/SkillInjector), PiModel выведен из публичной сигнатуры SDK, AgentSessionEvent, emit: ServerToClientMessage; agent-tools — HandoffIdSource (Pick из класса, type-only import), параметры инструментов выводятся из typebox-схем (Static<TParams>), catch→unknown+instanceof; broadcast типизирован по всей call-chain; история pi SDK — adapter pi-history.ts с structural-guard + комментарий о private-структуре v0.84.x + 5 тестов-страховок + живой e2e (рестарт → инжекция истории → агент вспомнил кодовое слово). Итог grep: 0 `any` в server/src. vitest 204/204, tsc чисто, смоук живого стрима + truncate PASS.

### WP-16. Logging и мёртвый код ✅ (low)
- Уровни логов (debug/info/error/warn) вместо console.log tool-call'ов (аргументы инструментов могут содержать секреты).
- Удалить мёртвый код: `key()` в runner, `getNextPlanStep`, `cancelHandoff` (дубль), неиспользуемые типы WS, `timeoutError`/`chainBrokenError`, `getAcquiredAgents`, `queue.clear`.
- Убрать фронтовые `[bubble]`-логи и debug-переменные (`App.tsx:91`).
- Зависимости: делать ближе к концу, после соответствующих WP.
- Реализация (`006c76c`, `96da758`): logger.ts — createLogger(module), LOG_LEVEL (default info), truncateForLog; tool-call логи → debug + маскировка аргументов; проглоченные catch'ы → warn/debug с контекстом. Удалено с grep-доказательствами: key(), getNextPlanStep, queue.clear (+тест), timeoutError/chainBrokenError, WsMsgText/WsMsgApiKey, дубль handoffManager.cancelHandoff. Живым не тронуто: getAcquiredAgents (safeRun+тесты), hasSession (test-гарнет). Баг forward(): пустой ответ stopReason:error → error-событие AGENT_RUN_ERROR вместо тихого run_end (+5 тестов). Фронт-остаток debug-лога удалён. vitest 199/199, tsc web+server, lint 0 errors, смоук живого стрима PASS.

### WP-17. Sync I/O в горячих путях ✅ (medium M8)
- Кэш context.json в памяти с инвалидацией; async fs в `list()`/`dirSize`.
- Синхронный обход `dirSize` в request-thread — фризы event loop при активном стриме.
- Зависимости: после функциональных правок context-store (WP-1, WP-4).
- Реализация (`627a33a`): кэш Map<path→{meta,mtimeMs,size}> со stat-валидацией (внешние мутации детектируются) + явная инвалидация в save/delete; list() без чтения JSON на прогретом кэше (spy-тест); dirSizeAsync() на fs.promises — /api/context-sizes async+Promise.all (единственный вызывающий, grep); публичные сигнатуры store не изменены. Замеры: list() ×4.1, get() ×4.3; WS load_context 0.8–2.2 мс. Тесты +14, vitest 190/190 на момент коммита.

### WP-18. Разделение training-роутов ✅ (medium, fullstack)
- Проблема: роут `GET /api/training/sessions/:sessionId` перегружен — один параметр означает то id сессии (`[0-9a-f]{8}`), то agentId (`flow-manager`). Логика ветвится по формату строки (`training.ts:87`), дизайн хрупкий: агентский id, совпадающий с hex-форматом, ошибочно трактуется как id сессии.
- Сервер: разделить на два роута — `GET /api/training/sessions/:sessionId` (только детали сессии, строгая валидация формата) и `GET /api/training/agents/:agentId/sessions` (список сессий агента). Старый перегруженный роут — удалить или пометить deprecated на переходный период.
- Фронт: обновить вызовы — `listTrainingSessions(agentId)` в `web/src/api.ts:252` и оба fetch в `LearningPage.tsx:253, 276` (там же парсинг `urlAgentIdPart`).
- Тесты: серверные на новые роуты (404/400 на невалидные id, список по агенту); UI-проверка LearningPage — отдельной работой.
- Зависимости: нет (можно параллельно с любым WP). Пересечение с WP-12/13 только в файлах LearningPage/api.ts — синхронизировать порядок, если берутся одновременно.
- Реализация (`f6e08fd`): `GET /sessions/:sessionId` — строго детали (400 на невалидный id, 404 не найдена, агентская ветка УДАЛЕНА); новый `GET /agents/:agentId/sessions` — список агента (404 неизвестный агент, [] без сессий); complete/delete/rename — без изменений (requireTrainingSession через isValidCtxId). Фронт: listTrainingSessions → новый URL; LearningPage resolveUrl + encodeURIComponent. Тесты training-api.test.ts (+10), vitest 175/175, tsc web+server, build ok, смоук curl подтвердил 400 на flow-manager в роли session-id.

---

## Карта зависимостей

```
WP-1 ──→ WP-3        WP-8 ──→ WP-9
WP-1 ──→ WP-11       WP-8 ──→ WP-10
WP-2 ──→ WP-11, WP-14
WP-4 ──→ WP-5, WP-15
WP-11 ──→ WP-13
```

## Параллельные потоки

- **Поток A (сервер):** WP-1 → 3 · 4 → 5 · 6 · 7
- **Поток B (план-слой):** WP-8 → 9, 10
- **Поток C (фронт):** WP-12 сразу; WP-11, 14 после серверных фиксов; WP-13 в конце
- **Фоновые:** WP-15, 16, 17 по мере освобождения; WP-18 — параллельно с любым потоком

## Прогресс

| WP | Статус | Комментарий |
|----|--------|-------------|
| WP-1 | ✅ | resolveCtxDir + isValidCtxId в context-store; валидация во всех REST-роутерах с ctx и в ArchiveQueue; тесты tests/ctx-validation.test.ts |
| WP-2 | ✅ | GET /api/config маскирует apiKey ("***"); PUT merge — masked/пустой ключ сохраняет существующий; host из config.json (default 127.0.0.1); тесты tests/config-api.test.ts. Origin-check/bearer для WS — отложено (решение пользователя) |
| WP-3 | ✅ | Ручной discriminated-union парсер ws-validation.ts (без zod); maxPayload привязан к maxUploadSizeMb (default ~76 MB); ArchiveQueue вынесен в archive-queue.ts; дубль prepare_archive → error-ответ; тесты tests/ws-validation.test.ts + живая WS-проверка |
| WP-4 | ✅ | closeContext(ctxId) в session-manager (фильтр по префиксу "ctxId/"); guard store.get после run; safeRun() c catch+очисткой activeByCtx/мьютекса+dispatchQueue во всех 4 void this.run(...); dispatchQueue во всех терминальных ранних return; тесты tests/runner-lifecycle.test.ts (7) + живой смоук delete-during-run |
| WP-5 | ✅ | RecoveryConfigService (единый конфиг, live-чтение engine+manager+runner, глобальный MAX_HANDOFFS удалён); watchdog baseline при run_start + clearActivity при завершении рана/safeRun-catch/dispose; baseline при undefined; очистка состояния session-manager во всех терминальных путях; isRecoveryLimitReached в движке; тесты recovery.test.ts (22) + runner-lifecycle (9), весь vitest 122/122 |
| WP-6 | ✅ | Rules/skills передаются как {name, content} — registry.create пишет каждое правило в свой файл (+санитизация имени и суффикс при коллизиях); consumeCurrentHandoffId в session-manager — номер result-файла консумируется один раз (два result подряд / пересозданная сессия → ошибка вместо перезаписи); фолбэк title для result («Результат передачи»); общий helper writeTaskOrResultFile для makeRouteTool/makeHandoffFileTool + дедуп фильтра list_contexts в index.ts; тесты tests/agent-tools.test.ts (11), весь vitest 135/135, tsc чисто, живой смоук (run.sh + PUT /api/agents + registry-скрипт) |
| WP-7 | ✅ | fetchProviderModels → typed-result {reachable, models}; correctAgentModels применяет коррекцию только при достижимом провайдере (warn + no-op при недоступности); empty list от достижимого провайдера — сброс model в null (документирован тестом); ensureModelRegistered типизирован Promise<boolean> (session-manager/runner); тесты providers.test.ts +3 |
| WP-8 | ✅ | Тесты персистентности tests/plan-persistence.test.js (9 тестов, изоляция tmpdir через опцию contextsRoot PlanManager); C5 (инвертированные save/addStep + await-дисциплина), C4 (parentPlan = родительский шаг после десериализации, + findStepById/addStep), hasPlan() исправлен (не использовался); Попутно: await в Plan.setPlan, dynamic import вместо require в PlanStep.plan (двойной singleton planmanager под vitest); весь vitest 55/55, tsc чисто, смоук run.sh + GET /api/plans |
| WP-9 | ✅ | Двухуровневый lock (promise-chain mutex + file-lock wx с stale-TTL/timeout), backup copyFile + ротация .prev, env PLAN_MANAGER_CONTEXTS_ROOT, cleanup тестов + 683 артефакта удалены; locking-backup.test.js (+11), vitest 66/66 |
| WP-10 | ✅ | Фасад PlanService спасён делегатами над реальным API; .d.ts пересобраны (plan-manager.d.ts + plan-service.d.ts); types.js удалён; README обновлён; тесты +27 (plan-service, plans-api); долг: демо-UI компонента |
| WP-11 | ✅ | Outbox (лимит 50); /ws через vite-proxy + серверный upgrade-фильтр; backoff 1s→30s + onReconnect load_context; вторая WS-сессия объединена (subscribe); тесты ws-reconnect, vitest 165/165 |
| WP-12 | ✅ | removeSkill по s.id; messageKey + NOOP/useCallback (memo работает); ошибки по id + Map-таймеры; onMessage удалён из ClientApi; мёртвый _handleDeleteSession удалён; useFlowManagerApi stale-closure через ref; tsc/build/lint/smoke ok |
| WP-13 | ✅ | useMessageStreamer (O(1) delta); App.tsx 814→386 (6 хуков + HandlerTable); getJSON везде; один WS-клиент (api пропом в LearningPage); бонус-фикс /v1 baseUrl; смоук живого стрима PASS |
| WP-14 | ✅ | isSafeImageUrl allowlist + MarkdownImg (заглушка вместо запроса) в MessageRow/MarkdownEditor; Lightbox протокол-валидация + dialog/Escape/focus-trap; ApiKeyInput password+toggle+подсказка «ключ сохранён»; долг: прокси изображений |
| WP-15 | ✅ | 0 any в server/src: реальные типы SessionManager/agent-tools (Static<TParams> из typebox), broadcast типизирован по call-chain, pi-history adapter + e2e тест страховки; vitest 204/204 |
| WP-16 | ✅ | logger.ts (LOG_LEVEL, truncateForLog); мёртвый код удалён с grep-доказательствами; forward() error → событие клиенту (+5 тестов); vitest 199/199 |
| WP-17 | ✅ | Кэш context.json (stat-mtime) + dirSizeAsync; list() ×4.1, get() ×4.3 быстрее; vitest +14 |
| WP-18 | ✅ | Роуты разделены: /sessions/:id строго детали (агентская ветка удалена) + /agents/:agentId/sessions список; фронт синхронизирован; тесты +10, vitest 175/175 |