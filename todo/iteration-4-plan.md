# План итерации #4 — волна T (ревью-итерация #4: отчёты review-iteration-4 + rerun-r3)

Вход: `docs/review-iteration-4-report-2026-12-17.md` (S1–S6, W1–W5) +
`docs/code-review-rerun-2026-12-17-r3.md` (#1–#58). Вердикт обоих: R1–R12/R–S закрыты,
блокеров мерджа нет; новые находки low/trivial + 2 подтверждённых fail-open/регрессии.

## Верификация оркестратором (live-зонды, 2026-12-17)

| Находка | Зонд | Результат |
|---|---|---|
| B#1 `[::ffff:a9fe]`, `[::ffff:ffff]` | `validateProviderUrl` tsx | ✅ **FAIL-OPEN**: ALLOWED. Direct `isBlockedIp("::ffff:ffff")`=true (подстраховка), но URL-path передаёт decoded `0.0.0.<65535>` в isLoopback/isBlocked → «прочие v6» → allowed. Канонические 2-групповые формы (`::ffff:a9fe:a9fe`) — blocked корректно |
| A/S1 `::a9fe:a9fe` (bare ::/96) | isBlockedIp + validateProviderUrl | ✅ подтверждён: ALLOWED (literal и DNS-путь один) |
| B#2 re-parented parentPlan rollback | code-read | Частично: re-parenting идемпотентен (owner=фактический контейнер); gap = нет multi-embedded теста (#16) |
| B#3 LAN-токен окно регрессии | code-read api.ts:506-519 | ✅ `everConnected=true` глушит invalidate+bootstrap навсегда; ротация токена после первого коннекта = stale-cache цикл, recovery только через внешний 401 |
| B#4/W1 outbox drop | code-read | ✅ совпадает с долгом: дроп старейшего → current живёт в очереди → тост «не доставлено» лжёт |
| B#5 orphan fallback `?? found.owner` | code-read plan.js:976,1018 | ✅ raw PlanStep → ownerSteps=[] → refscan embedded-ссылок пропускается → сирота удаляется при живой ссылке |

Дополнительно проверено: `::ffff:a9fe.a9fe` dotted-tail — WHATWG `new URL` бросает
(невалидный), недостижим; длинные хвосты (`::ffff:1:f:...`) — тоже Invalid URL.

## Волны

### T1 — server: SSRF fail-open + ::/96 + auth-доки  [zона: server/src/ssrf-guard.ts, server/tests/s2-auth-ssrf.test.ts, server/src/auth.ts (только коммент/тесты), README.md]  ✅
- [x] #1: `decodeMappedIPv4`: одногрупповой tail > 0xff → `{kind:"suspicious"}` (fail-closed).
      Defense-in-depth в `validateProviderUrl`: decoded `checkIp` обязан быть валидным
      dotted-v4 (`parseIPv4 !== null`), иначе block. Live-регресс: `[::ffff:a9fe]`,
      `[::ffff:ffff]`, `[::ffff:100]` → blocked; `[::ffff:7f00:1]`, `::ffff:c0a8:1`-политика — без регрессей.
- [x] A/S1: политика ::/96 — **блокировать** v6-литералы, compress'нутые в `::`-префикс
      (norm.startsWith("::")), кроме `::1`; mapped-формы обрабатываются РАНЬШЕ (не задеть!).
      DNS-resolved адреса идут тем же isBlockedIp — покрыть тестом с инжектед lookup.
      Ограничение NAT64 (64:ff9b::/32) — задокументировать в шапке ssrf-guard.ts.
- [x] #12 README: fail-closed матрица allowedOrigins (битый source → strict loopback + warn;
      env при пустом/битом конфиге; per-entry skip; bootstrap strictLoopback для non-loopback).
- [x] #13/#14: комментарий о LOOPBACK_HOSTNAMES vs SSRF-политике + тест/коммент nested-null-семантики.

#### T1 — отчёт

Файлы: `server/src/ssrf-guard.ts`, `server/tests/s2-auth-ssrf.test.ts`, `server/src/auth.ts`
(только комментарии), `README.md`.

- **#1 (live fail-open закрыт, верифицировано зондом до/после):** `decodeMappedIPv4` —
  одногрупповой hex-tail > 0xff (`::ffff:a9fe`→0.0.0.43518 и т.п.) теперь
  `{kind:"suspicious"}`; в `validateProviderUrl` literal-path добавлен defense-in-depth:
  `dec.kind==="v4" && parseIPv4(dec.ip)===null` → block («невалидный декодированный v4»).
  Зонд: `[::ffff:a9fe]/v1/models`, `[::ffff:ffff]`, `[::ffff:100]` — до: ok=true (fail-open),
  после: ok=false со ссылкой на неканоничную форму. Регрессии: `[::ffff:7f00:1]` (loopback)
  ALLOWED, `[::ffff:0:a9fe:a9fe]`/`[::ffff:c0a8:1]` blocked, легитимный tail ≤ 0xff
  (`[::ffff:ff]`→0.0.0.255) по-прежнему 0/8-blocked.
- **A/S1 (::/96):** в `isBlockedIp` v6-ветка — всё с «::»-префиксом кроме `::1`/`0:...:1`
  блокируется (`::a9fe:a9fe`, `::`, `::2`). Mapped-формы декодируются РАНЬШЕ — семантика
  `::ffff:*` не задета (тест-регрессия). DNS-путь: инжектированный lookup →
  `{address:"::a9fe:a9fe"}` → host отклонён. Ограничение NAT64 (64:ff9b::/32 не начинается
  с «::», вне блока; `64:ff9b::a9fe:a9fe` остаётся allowed) — абзац в шапке «ОГРАНИЧЕНИЯ».
- **#12 README:** секция allowedOrigins переписана под fail-closed матрицу (первый заданный
  источник; битый → loud warn + strict loopback-only, Host-эвристика off; явный `[]` не глушит
  env-fallback; per-entry skip с warn; bootstrap strictLoopback режет manual bootstrap
  non-loopback клиентов). Несогласованное «`ws://host:3000/ws?token=<токен>`» заменено на
  «query WS-upgrade'а (query-параметр `token`)».
- **#13/#14 auth.ts:** комментарий у `LOOPBACK_HOSTNAMES` (набор = SSRF-политика strict-режима;
  `http://127.0.0.2:8080` отвергается — принято) и у `resolveAllowedOrigins` (`auth.allowedOrigins: null`
  → «задан но битый» → fail-closed); тест nested-null-семантики добавлен в s2-auth-ssrf.test.ts.

Тесты: +8 новых в `tests/s2-auth-ssrf.test.ts` (уровень validateProviderUrl, не только isBlockedIp).
Гейты: `tsc --noEmit` ✅ · `eslint src/` ✅ · `vitest run` ✅ **493/493** (было 485/485).

### T2 — plan-manager: multi-embedded тест + orphan fail-safe  [зона: components/plan-manager/src/plan.js, tests/t2.test.js]  ✅
- [x] #16: multi-embedded rollback тест — tests/t2.test.js (8 тестов): сценарий A
      (statusUpdates в sub1+sub2 + битый removeStep → STEP_NOT_FOUND после касания
      обоих: оба embedded откачены, диск побайтово цел, force-stale никому, save-счётчики
      = 0, subsequent save персистит исходное состояние) и B1/B2 (partial commit:
      sub1.save прошёл + sub2.save throw → force-stale только у committed, sub2 откачен
      без метки; факт-документация: root-save после цикла embedded → метка у ВСЕХ
      коммитнувшихся). Пробелов до фикса не выявил (S1-семантика держится на multi-
      embedded); B1 вскрыл stale-flag hazard самого фикса #6 → сброс evidence-флага
      в цикле save-фазы батча перед каждой попыткой.
- [x] #5: `orphanCandidates`: нормализация === null → кандидат НЕ пушится
      (conservative «do not delete») + debug-log + комментарий. Тест выявил пробел
      ДО фикса: spy-null на _nearestPlanContainer(owner удаления) + detached живая
      shared-ссылка → pre-fix «?? found.owner» удалял файл при живой ссылке;
      post-fix файл цел.
- [x] #6: классификация committed — выбран флаг-эвиденс `_lastSaveCommitted`
      (наименее инвазивно; stat-evidence хрупок: окно rename→stat, гранулярность
      mtime): сброс на входе save() И в цикле save-фазы батча, установка в
      _saveLocked сразу после успешного atomic rename; catch-цикла и root-save
      читают флаг. Тесты выявили пробел ДО фикса (3/3 red): post-rename throw без
      force-stale. Ограничение задокументировано: точечная инъекция «между
      rename и finally» в реальный _saveLocked без мока fs недоступна — wrapper
      на _saveLocked (реальный rename + бросок после) + UNIT-тесты флага
      покрывают логику классификации.
- [x] B#2: комментарий у `step.parentPlan = owner` (неидемпотентный edge —
      shared step object в двух списках, parentPlan «плавает»; поведение не
      меняем, решение #14) + тест идемпотентности: rollback + повторный locate →
      parentPlan совпадает с фактическим контейнером списка.
  Отчёт T2: гейт `npx vitest run` — 10 файлов / 125 тестов ✅ (было 9/117; +8 новых).
  ESLint: конфига/скрипта lint нет (компонент и корень) — пропущен. Зона правок:
  src/plan.js + tests/t2.test.js; git stage/commit НЕ выполнялись.

### T3 ✅ — web: LAN-токен regression + outbox-семантика  [web/src/api.ts, ChatCore.tsx, MistakesPage/FlowManagerChat/useFlowManagerApi/ChatComponent — прокидка]
- [x] #3: streak-based rebootstrap (iter4 #3, api.ts WS-эпизод): счётчик
      `closeBeforeOpenStreak` в useEffect-эпизоде — инкремент в onclose сокета, не
      открывавшегося (!everOpened), сброс в onopen; streak ≥ 2 + непустой токен +
      !episodeReauthDone → invalidateAuthToken()+fresh bootstrap ОДИН раз за эпизод.
      Старые `everConnected`/`startupReauthDone` слиты в единый `episodeReauthDone`
      (одна логика «invalidate once per episode», без дублей). Сервер-лежал → ретрай
      проходит, streak обнуляется onopen'ом → R9-шума нет; ротация токена после
      первого успешного коннекта больше не глушится (!everConnected).
- [x] #4/W1: `send()` → `{ delivered, evictedOlder }` (exported `SendResult`, api.ts).
      Потребители обновлены: useChatSend (ChatCore) — queued+evictedOlder → sentText
      сбрасывается (message физически в outbox, уйдёт при реконнекте) + инфо-тост
      «Очередь переполнена — самое старое сообщение удалено» (notify, не error);
      чисто queued и delivered — как раньше (sentText-guard до message_received).
      Прокидка: ChatComponent.onSend / FlowManagerChat.onSend → `SendResult | void`;
      useFlowManagerApi.send → SendResult; MistakesPage.handleFlowSend — явная проверка
      `!res.delivered && res.evictedOlder`. Полугового «lost current» больше нет.
- [x] #9 sentText-watchdog: СДЕЛАНО минимально (решение: дёшево) — useEffect в
      useChatSend (ChatCore): при connected=true и sentText≠null таймер 15с
      (`SENT_TEXT_ACK_TIMEOUT_MS`) без сброса по ack → тост «Сервер не подтвердил
      доставку»; sentText не трогает. Offline не конфликтует: cleanup гасит таймер
      на !connected, после реконнекта эффект перезаряжается.
- Гейты: `npx tsc --noEmit` exit=0 · `npx eslint src/` exit=0 · `npm run build -w web` exit=0.

### T4 — docs/nits ✅  [зона: todo/deferred-observations.md, .github/workflows/ci.yml, run.sh, web/src/components/HelpTip.tsx]
- [x] W4: долги занесены в todo/deferred-observations.md (8 секций в стиле файла):
      R10 index-key (generation/message keys — messageKey `-index` fallback + key={i}
      в InputArea/SettingsPage/SectionFiles/RecoveryHistoryModal); L-n1 generation-guard
      usePlansState/App.handlePlanStepStatus (inherent race rollback-vs-plan_updated);
      хвост R7 двойной ротации LAN (cachedToken||adoptedUrlToken — осознанный D-S3);
      #21 MessageRow key index-suffix vs memo (trade-off); #36 WS-токен в query string
      (принятый exposure); #26 loopback any-port origins; #27 bootstrap-token без
      rate-limit; NAT64 64:ff9b::/32 — одна строка с отсылкой на шапку ssrf-guard.ts
      (T1 уже описал). B#6-окно не заношено — закрыто в W1 (#4/W1 SendResult), остатков нет.
- [x] #15: ci.yml scope-comment обновлён по факту `cd server && npx eslint tests/`:
      «13 error / ~170 warnings» → «15 error / ~171 warnings» (факт: 186 problems —
      15 errors, 171 warnings).
- [x] #8: run.sh — (a) trailing newline проверен (xxd: 0x0a — файл уже корректен,
      правки не потребовались); (b) comment/code mismatch поправлен: комментарий
      «guarded (${arr[@]+...})» заменён на описание реальности `${#filtered[@]} -gt 0`;
      (c) cleanup .rot.PID-хвостов убитых ротаций при старте (marker-based regex
      `^(rot\.\d+|\d+\.rot\.\d+)$` по хвосту после лог-префикса — ловит обе формы
      server.log.rot.PID и server.log.N.rot.PID; .bak/.tmp не трогает). Проверка:
      bash -n OK; симуляция touch server.log.rot.99999 + server.log.3.rot.99998 +
      server.log.bak → ./run.sh вычистил rot-хвосты, .bak оставил.
- [x] #19: HelpTip aria-ownership — выбран ПЛЕННЫЙ вариант связки (портал рендерится
      из того же компонента): useId() → id={tipId} + role="tooltip" на тултипе,
      aria-controls={tipId} на кнопке (условно, только когда открыт). aria-haspopup=
      "dialog" УБРАН: это не диалог; паттерн button aria-expanded + aria-controls→tooltip
      полностью описывает поведение (обоснование в JSDoc-комменте компонента).
      Поведение открытия/закрытия и фокус-фикс label→input (span[role=button]) не
      тронуты. Гейты: cd web && npx tsc --noEmit ✓ · npx eslint src/ ✓ ·
      npm run build -w web ✓ (built in 567ms).

## Решения
- D-T1: ::/96 — блокировать (fail-closed стиль guard'а), NAT64-ограничение в доках.
- D-T2: orphan-null → conservative skip; committed-классификация по evidence после rename.
- D-T3: streak-based rebootstrap (2 неудачных close-before-open подряд → один bootstrap);
  evictedOlder ≠ lost — раздельные тосты.
- Параллельность: (T1 ∥ T2) Qwen4 → затем (T3 ∥ T4). Зоны файлов не пересекаются;
  правки плана — только своя секция, точечными edit.

## Статусы
- T1 ✅  · T2 ✅  · T3 ✅  · T4 ✅

## Долги итерации #4 (принято/отложено)
- B#7 explicit-select «ничего» vs «не найден» — harmless today → долг.
- #9 watchdog sentText — решён в T3 как фикс (useChatSend, 15с таймер при connected).
- #26 loopback any-port, #27 bootstrap-token любому local process — принятое.
- #29-#44 прочие nits — в deferred по triage T4/оркестратора.