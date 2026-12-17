# План итерации #3 (волна S) — доработки по двум независимым ревью

**Вход:** `docs/review-iteration-3-report-2026-12-17.md` (Qwen4 ×2, находки R1–R12) + `docs/code-review-rerun-2026-12-17-r2.md` (Inkling ×4, находки #1–#62). Бейзлайн: `fe54e03` (ветка `review/project-improvements`), гейты: server tsc 0 / eslint 0-0 / vitest 446/446 · компонент 111/111 · web tsc/eslint/build 0 · браузерный финал 0❌.

## Верификация оркестратором (live-зонды до плана)
| Находка | Вердикт |
|---|---|
| R2 SSRF `[::ffff:0:a9fe:a9fe]` → ok:true | ✅ **подтверждено live** (RFC 6052 обходит `parseHexMappedIPv4`) |
| R3/#7 SSRF `[::ffff:7f00:1]` → «private» | ✅ **подтверждено live** (hex-mapped loopback ложно отклонён) |
| R1/#3 rollback applyEditBatch на PlanStep-owner'ах | ✅ подтверждено чтением: `touchContainer(found.owner)` кладёт PlanStep в `dirtyEmbedded`; `_restoreInPlace`/`save()` — только у Plan → TypeError маскирует STEP_NOT_FOUND; Case B: embedded memory-мутация персистится |
| #10 run.sh rotation beyond MAX_LOGS | ✅ подтверждено: `seq 1..5`, файлы `.7`/`.9` не сканируются |
| #33 mutex stale chain_waiting | ❌ **устарело**: `agent_wait_cancelled` эмитится (mutex.ts:62, R3d). Закрыто |
| R7/#5 LAN-токен, #6/R11 sentText-wedge, #11 stale optimistic patch, #1/#2 fail-open allowlist | ✅ согласованно двумя ревью + чтением кода — в работу |

---

## Wave S1 · plan-manager: целостность батча ✅ (выполнена)

**Итоги (S1):**
- **#3/R1 (D-S1):** owner нормализуется до nearest Plan — `Plan._nearestPlanContainer()`
  (parentPlan-walk c depth-guard); `touchContainer` снапшотит/dirty-tracks только
  Plan-контейнеры, root покрыт rawRoot; owner-нормализация распространена и на
  orphanCandidates (refscan видит shared-ссылки внутри embedded-дерева). PlanStep
  больше не попадает в dirtyEmbedded/embedSnapshots.
- **#4:** force-stale `_forceStale` — ставится при catch-rollback ТОЛЬКО контейнерам,
  чей save() реально закоммичен (`committedEmbedded`): ошибка apply-фазы или собственный
  упавший embedded-save диск не трогает → память≡диск → кэш живёт (r3c identity-тесты
  зелёные). Проверки `_isCacheStale/_isCacheStaleSync` (planmanager.js) учитывают
  метку до stat; успешный `save()` метку снимает. getCachedPlan evict'ит,
  loadPlan перечитывает диск (partial-new disk state — в долгах).
- **#14:** re-parenting `step.parentPlan = owner` ОСТАВЛЕН с комментарием —
  идемпотентен в норме (owner — фактический контейнер списка, зеркалирует findStepById)
  и load-bearing для parentPlan-walk нормализации D-S1.
- **Тесты:** новый `tests/s1.test.js` — 6 тестов; 5 из них падают на HEAD-коде
  (валидность воспроизведения подтверждена swap'ом src на HEAD), после фикса все
  зелёные. Регресс: r3c/r3a/wp-e и прочие — без изменений.
- **Гейты:** компонент 117/117 (111 базовых + 6 новых); server `tsc --noEmit` = 0;
  d.ts не менялся (внутренние поля `_forceStale` в публичные типы не попали);
  ESLint компонента — конфига нет (lint покрывает server/src и web).
- Зона: `components/plan-manager/src/{plan.js,planmanager.js}` + новый `tests/s1.test.js`.
  planmanager.js затронут минимально (2 staleness-проверки) — механизм force-stale
  поTASK-у требует совместимости с `_isCacheStaleSync` из R3a.
**Зона:** `components/plan-manager/src/{plan.js,planstep.js}`, `plan-manager.d.ts`, `tests/` (новый `s1.test.js`)
1. **#3/R1 — rollback на PlanStep-owner'ах:** нормализовать owner до ближайшего `Plan`-владельца (`parentPlan`-walk) в `touchContainer`/`embedSnapshots`/save-фазе и catch; PlanStep больше не попадает в `dirtyEmbedded`; root-снапшот один (без redundant saves через parent-chain)
2. **#4 — snapshot-masking после partial commit:** embedded-save прошёл → root-save упал → при rollback каждый затронутый embedded-контейнер инвалидировать `_diskSnapshot` (force-stale), чтобы кэш не отдавал rolled-back memory как «fresh» поверх более свежего диска
3. **#14 — re-parenting во время lookup:** `step.parentPlan = owner` в `_locateBatchTarget` — идемпотентен в норме; оставить или убрать + комментарий-решение (accept допустим)
4. Тесты: глубокий nested-inline шаг + битый removeStep → STEP_NOT_FOUND (не TypeError); embedded success + root-save throw → память откачена И кэш не отдаёт stale-as-fresh; mixed-структура → ровно один save на файл

## Wave S2 · auth fail-closed + SSRF-парсинг 🟠 (до мерджа) ✅ ВЫПОЛНЕНО
**Зона:** `server/src/{auth.ts,ssrf-guard.ts,index.ts}`, `tests/`
1. ✅ **#1/#2/R4 — resolveAllowedOrigins:** возврат `AllowedOriginsResolution {origins, strictLoopback}`; матрица источников — первый заданный (`auth.allowedOrigins` → корень → env; env consulted при пустом/битом конфиг-массиве); задан-but-битый источник с 0 распарсенных → per-entry warn + loud warn «N записей, 0 распарсилось — fail-closed loopback-only» + флаг `strictLoopback`; consumers (`evaluateWsUpgrade`/`createAuthMiddleware`/`createBootstrapHandler`) получили строгую loopback-ветку (только loopback origins/Host, эвристика отключена); ничего не задано → прежняя Host-эвристика (#30)
2. ✅ **R2 — `[::ffff:0:X:X]` (RFC 6052):** единый `decodeMappedIPv4()` в ssrf-guard.ts: хвост 1–4 hex-групп, leading-zero padding отбрасывается (обход live-зонда закрыт), остаток ≠ 2 групп → `suspicious` → fail-closed блок; dotted+hex формы идут в один путь
3. ✅ **R3/#7 — hex-mapped loopback:** декодированный v4 проверяется до блок-листа (`::ffff:7f00:1`, `::ffff:127.0.0.1` → ALLOWED, политика D2); comment-claim теперь правдив для обеих веток
4. ✅ **R5 — express.json(50mb):** перенесён ПОСЛЕ auth-миддлвара (auth тело не читает — только заголовки/query); unauthenticated POST отклоняется 401 до парсинга
5. ✅ **R6:** все 7 `***`-плейсхолдеров в auth.ts (+2 в index.ts) заменены читаемыми формулировками; reason «WS: требуется токен (query-параметр token)»; #32 — Origin в REST-ответе middleware прогнан через `sanitizeReasonPart(origin, 120)` (WS-ветка уже была защищена)
6. ✅ Тесты: новый `tests/s2-auth-ssrf.test.ts` (форма-таблица SSRF с live-зондами + матрица resolveAllowedOrigins + strict-ветки consumers + порядок parser/auth + nits) + расширен `auth-allowlist.test.ts`; сервер: **484/484 vitest, tsc 0, eslint 0/0**

*Нюанс:* строгий bootstrap-режим при отсутствии Host-заголовка → 403 (fail-closed); Host обязателен в HTTP/1.1 — принято.

## Wave S3 · web: LAN-токен, wedge, optimistic ✅ (до мерджа)
**Зона:** `web/src/{api.ts,App.tsx,LearningPage.tsx}`, `components/{ChatCore,HelpTip,Field}.tsx`
1. ✅ **R7/#5 — LAN URL-токен:** хранить adopted-токен ОТДЕЛЬНО от cachedToken; `invalidateAuthToken()` его НЕ сбрасывает; 401-retry и WS initAuthToken используют `cachedToken ?? adoptedUrlToken`
2. ✅ **R8 — гонка параллельных 401:** захватить токен ДО await bootstrap и передать явно в retry (`fresh ?? captured` в apiFetch)
3. ✅ **#6/R11 — sentText-wedge:** `ClientApi.send` возвращает boolean (false = дроп из outbox) → useChatSend/MistakesPage.reset sentText + warn-тост «Сообщение не доставлено — соединение потеряно»
4. ✅ **#11 — optimistic patch из stale tree:** `setStepStatusInTree` применяется к `plansRef.current` (симметрично rollback-пути с guard current.id === plan.id)
5. ✅ **#13 — plansRef в useEffect** (concurrent-safe; присваивание после коммита)
6. ✅ **#12 — LearningPage explicitSelect fallback:** если wanted-сессия не найдена → fall-through в обычную логику выбора (URL → первая открытая → свежайшая)
7. ✅ **R12/#23:** notify-проп из App → LearningPage → ChatComponent; HelpTip aria-expanded/aria-haspopup="dialog"; trailing newline Field.tsx
8. ✅ **#21:** `{ type: "plan_deleted"; ctxId; planId? }` в web ServerMsg (синхронизация с WsMsgPlanDeleted)
9. ✅ **R9 (low):** invalidate+bootstrap только для первого-ever провала (соединения ещё не было, однократно); «сервер лежал» → обычный реконнект без invalidate (нюанс → deferred-observations)

*Гейты Wave S3:* web tsc 0 / eslint 0/0; build web OK; root typecheck/lint зелёные; тесты server 484/484 + plan-manager 117/117.

## Wave S4 · CI + серверные мелочи ✅ (quick wins)
**Зона:** `.github/workflows/ci.yml`, `run.sh`, `server/src/{plan-service.js,utils.ts}`, `server/tests/`, `components/plan-manager/src/planmanager.js` (typos)
1. ✅ **#10 — run.sh ротация:** glob `$LOG_FILE.*` вместо `seq 1..MAX_LOGS`; temp-суффиксы (`.rot.PID`) отсеиваются regex'ом; сортировка ЧИСЛОВАЯ (`.9` перед `.10`); блок под маркерами ROTATION-START/END + 6 симуляционных сценариев (/tmp/rot-test.sh, 12 проверок); ./run.sh перезапущен + WS-смоук зелёный
2. ✅ **#18/CI — gitleaks checksum:** sha256 `551f6fc8…470eb` (linux_x64) из официального gitleaks_8.30.1_checksums.txt, сверен локально с скачанным tar.gz; `sha256sum -c` в install-шаге
3. ✅ **#20 — deletePlan .prev unlink failure:** любая ошибка unlink .prev после успешного удаления основного файла → logger.warn + resolve(true) (идемпотентный успех, не 500); тест: .prev = директория (естественный EPERM/EISDIR без моков) + spy на console.warn
4. ✅/🔶 **#14b/#27 nits:** validateParam — dead-split убран (после reject «/» равенство «..»); typos planmanager.js ×3 (« phụcание» → «восстановление», строки 23/517/522); MessageRow.tsx:63 — **зона S3** (web/src), пропущен осознанно
5. ✅ **eslint tests/ (#19-R1):** решение — scope-comment в ci.yml (lint scope = server/src/; 13 error в tests/ задокументированы как отдельный долг, в CI-гейт не тащим)
6. ✅ **#19-R2 verify server lint job** — подтверждено: шаг `Lint` (`working-directory: server`, `run: npm run lint`) присутствует в джобе server

## Решения (предлагаемые, к подтверждению при запуске)
- **D-S1:** rollback-owner нормализуется до nearest Plan (без PlanStep._restoreInPlace)
- **D-S2:** битый allowlist → loopback-strict fail-closed + loud warn; env consulted при пустом/битом конфиг-массиве
- **D-S3:** adoptedUrlToken живёт отдельно; retry-token = cachedToken ?? adopted
- **Общие:** #33 закрыт устаревшим ревью; R10/#22 MessageRow-key trade-off, generation-guard usePlansState, pin-resolved-IP, cross-file atomicity wording (#9), bootstrap-строгость (#8), TOCTOU lock — **явно в долги** (`todo/deferred-observations.md`)

## Порядок и делегирование
Партия 1: **S1 + S2** (Qwen4 ×2, зоны не пересекаются) → регресс + смоук → коммит.
Партия 2: **S3 + S4** (S3 Qwen4, S4 Inkling 2 Mini) → регресс + ./run.sh + браузерный микро-тест (HelpTip aria/toast/LAN-путь по коду) → коммит → готовность к мерджу.
