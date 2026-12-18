# Mobile API Guide — подключение стороннего клиента к серверу multiagents

Документ для команд, строящих собственный UI (мобильное приложение, десктоп-клиент)
поверх **публичного HTTP/WS API** сервера. Код фронтенда `web/` при этом использовать
не обязательно — всё ниже работает для любого клиента.

Источники истины в коде:
- WS-контракт: `server/src/ws-types.ts`
- REST-роутеры: `server/src/api/*.ts`
- Аутентификация: `server/src/auth.ts`
- Формат ошибок: `server/src/error-types.ts`

---

## 1. Топология

```
Мобильный клиент
   │  1. GET  /api/auth/bootstrap?token=<TOKEN>      → handshake
   │  2. REST  + заголовок X-Token: <TOKEN>          → CRUD-данные
   │  3. WS    ws://HOST/ws?token=<TOKEN>            → чат и стриминг
   ▼
Сервер multiagents (Express + WebSocket), по умолчанию :3000
```

Отправка сообщений в чатpossible **только через WS** (REST для message не существует).
Всё остальное (агенты, история, планы, файлы, скиллы) — доступно и так, и так.

---

## 2. Аутентификация

Сервер поддерживает два режима (`auth.ts`, режимы 1–3 в шапке модуля):

| Режим config.json | Поведение |
|---|---|
| нет `authToken` + bind `127.0.0.1` | auth выключен, только Origin-check (разработка) |
| `authToken` задан | токен **обязателен везде**: REST — заголовок `X-Token`, WS — query `token` |
| bind ≠ loopback без токена | fail-fast, сервер не стартует |

### 2.1. Handshake (получение токена рабочим путём)

```
GET /api/auth/bootstrap?token=<ТОКЕН_ИЗ_CONFIG>
Origin/Host: должен быть в auth.allowedOrigins (или Origin вообще не слать)
→ 200 {"token": "***"}
→ 401 "Bootstrap доступен только loopback-клиенту или по ?token="
```

Правила bootstrap (`createBootstrapHandler`):
- **loopback remote** (клиент на той же машине): токен в query не нужен, отдаётся сразу;
- **не-loopback remote** (телефон из LAN): только ручной handshake — `?token=` должен
  совпадать с `config.json` (constant-time сверка);
- при непустом `auth.allowedOrigins` Host **или** Origin запроса обязаны быть в списке
  (защита от DNS-rebinding);
- для нативного мобильного приложения Origin-заголовок можно **не слать** —
  origin-less запросы прикрывает сам токен.

### 2.2. Дальнейшие запросы

```
REST:  X-Token: <ТОКЕН>            (любой /api/* кроме bootstrap)
WS:    ws://HOST:3000/ws?token=<ТОКЕН>
```

Ошибка аутентификации: `401 {"code":"VALIDATION_ERROR","message":"Требуется заголовок X-Token"}`.
Чужой Origin: `403 {"code":"...","message":"Origin «…» не в allowlist"}`.

### 2.3. Конфиг сервера (для развёртывания у клиента)

```jsonc
// config.json (в .gitignore!)
{
  "host": "0.0.0.0",            // слушать все интерфейсы
  "port": 3000,
  "authToken": "<48+ случайных hex>",   // openssl rand -hex 24
  "auth": {
    "allowedOrigins": [          // origins веб-виджета/прокси; нативному не нужны
      "http://192.168.1.50:3000"
    ]
  }
}
```

Токен хранится клиентом как secret (Keychain/Keystore). Ротация = смена `authToken`
в config + рестарт сервера (`./run.sh`); тогда старый токен перестанет проходить
handshake и все запросы.

---

## 3. REST API

Base URL: `http://HOST:PORT`. Все ответы — JSON. Ошибки единообразны:

```json
{ "code": "NOT_FOUND | VALIDATION_ERROR | …", "message": "человекочитаемо", "details?: {} }
```

### 3.1. Агенты

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/agents` | список агентов `{agents: [{id, name, description}]}` |
| GET | `/api/agents/:id/detail` | карточка агента (конфиг, модели) |
| PUT | `/api/agents/:id` | обновить конфиг агента |

### 3.2. Контексты (сессии диалога)

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/contexts/:id` | метаданные `{id, name, createdAt}`; id = hex 8 симв. |
| GET | `/api/contexts/:id/messages` | **вся история** `{messages: ChatMessage[]}` |
| GET | `/api/context-sizes` | размеры контекстов |
| GET | `/api/archive` | список архивов |
| GET | `/api/previews/:name` | превью архива |

`ChatMessage`:

```ts
{ role: "user" | "assistant" | "system", agentId?: string,
  text: string, thinking?: string, ts?: number, streaming?: boolean }
```

### 3.3. План-менеджер

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/contexts/:ctxId/plans` | планы контекста |
| GET | `/api/contexts/:ctxId/active-plan` | активный план |
| GET | `/api/plans/:planId` | план целиком (шаги, подпланы) |
| POST | `/api/plans` | создать: `{ctxId, title, description?, createdBy?}` |
| PUT | `/api/plans/:planId` | **транзакционный batch-edit** (см. ниже) |
| DELETE | `/api/plans/:planId` | удалить план |
| POST | `/api/plans/:planId/steps/:stepId/status` | смена статуса шага |

`PUT /api/plans/:planId` — все поля опциональны, применяются **атомарно**
(валидация всего тела до первой мутации; при ошибке — 400 и план не тронут):

```ts
{
  title?: string,
  description?: string,
  status?: "planning" | "approved" | "executing" | "completed" | "archived",
  statusUpdates?: Array<{ stepId: string, status: StepStatus }>,
  addStep?: { task: string, index?: number },
  removeStep?: string | string[],   // stepId(ы)
}
```

Любое изменение плана транслируется WS-подписчикам как `plan_updated` /
`plan_created` / `plan_deleted` — мобильный UI может подписаться на WS и не
опрашивать REST.

### 3.4. Прочее

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/api/files?ctx=<ctxId>&path=<rel>` | файл из рабочей директории контекста |
| GET/POST/PUT/DELETE | `/api/skills[/:id]`, `/api/skills/:id/detail` | скиллы |
| GET | `/api/tools`, POST `/api/tools/refresh` | тулзы агентов |
| GET | `/api/sessions`, POST `/api/sessions/reset` | сессии раннера |
| GET/PUT | `/api/config` | конфиг сервера (PUT — с рестартом) |
| GET | `/api/providers/:id/models` | модели провайдера |
| GET/POST | `/api/training/*`, `/api/mistakes/*`, `/api/work-on-mistakes/*` | обучение/ошибки |

---

## 4. WebSocket API

### 4.1. Подключение

```
ws://HOST:PORT/ws?token=<ТОКЕН>
```

- не-loopback клиент: query `token` **обязателен** (совпадение с config, constant-time);
- loopback без токена в режиме «auth выключен» — тоже работает;
- WS-upgrade проверяет Origin так же, как REST (bootstrap — исключение).

### 4.2. Жизненный цикл чата (минимальный клиент)

```text
connect → сервер шлёт: agents, skills, contexts, run_state   (снапшот)
→ { type: "create_context", name?: "Мой диалог" }
← { type: "context_created", context: { id, name, createdAt } }
→ { type: "load_context", ctxId }
← { type: "context_loaded", context?, messages: ChatMessage[] }   (история)
→ { type: "message", ctxId, text, files?: [{filename, content}] }
← { type: "message_received", ctxId }                             // ack приёма
← { type: "queued", ctxId, count }                                 // если оффлайн-очередь
← { type: "run_start", ctxId, agentId }
← { type: "message_start", ctxId, agentId, msgId }
← { type: "thinking_delta" | "delta", …, text }*                   // стриминг
← { type: "assistant_end", ctxId, agentId, msgId, text, thinking? } // финальный текст
← { type: "run_end", ctxId, agentId }
```

**Ack-семантика** (важно для мобильного UI):
- `message_received` = сервер принял сообщение в обработку;
- если соединения не было — `queued` (сообщение уйдёт при реконнекте);
- нет ни того, ни другого за ~15 с при живом сокете → сервер не подтвердил доставку
  (референс: watchdog фронтового клиента, 15s).

### 4.3. Сообщения клиент → сервер (все 11)

| type | Поля | Назначение |
|---|---|---|
| `list_contexts` | — | список контекстов |
| `create_context` | `name?` | новый контекст |
| `load_context` | `ctxId` | загрузить историю |
| `rename_context` | `ctxId, name?` | переименовать |
| `delete_context` | `ctxId` | удалить (отменяет и waiters) |
| `truncate_history` | `ctxId, fromIndex?` | обрезать историю |
| `message` | `ctxId, text, files?: [{filename, content}]` | отправить сообщение |
| `prepare_archive` | `ctxId` | архивировать контекст |
| `abort` | `ctxId?` | прервать выполнение агента |
| `cancel_handoff` | `ctxId` | отменить передачу диалога агенту |
| `apply_skills` | `ctxId?, skills: string[]` | применить скиллы |

### 4.4. Сообщения сервер → клиент

**Снапшот при коннекте**: `agents`, `skills`, `contexts`, `run_state`.

**Чат/раннер**: `message_received`, `queued`, `run_start`, `run_end`,
`message_start`, `delta`, `thinking_delta`, `assistant_end`,
`message` (системное сообщение с `Message`), `error`.

**Мультиагентность**: `handoff` / `handoff_pending` (передача диалога агенту),
`handoff_cancelled`, `chain_waiting`, `agent_wait_cancelled`,
`ask_user {question}` (агент ждёт ответа пользователя — ответ шлётся обычным
`message`), `agent_notification {message, sticky?}`.

**Реактор восстановления**: `recovery_started {brokenAgent, attempt, maxAttempts}`,
`recovery_completed {success, count, reason?}`, `recovery_decision {decision, targetAgent, reason}`.

**Планы**: `plan_created {planId}`, `plan_updated {planId}`, `plan_deleted {planId?}`.

**Прочее**: `context_created/deleted/loaded/renamed`, `history_truncated`,
`archive_status {state: queued|preparing|ready|error, url?}`,
`training_session_reopened`, `skills_applied`, `image {filename, url}`,
`system_notice {text}`.

### 4.5. Реконнект (обязателен к реализации!)

Референс-реализация — `web/src/api.ts`:
1. exponential backoff 1→2→4→…→30 c;
2. при reconнекте — `load_context` заново (история могла измениться);
3. оффлайн-очередь: неотправленные сообщения буферизуются и уходят после
   `onopen` (переполнение — вытесняется старейшее, клиент узнаёт об этом из
   собственного outbox-статуса);
4. если две+ неудачные попытки «connect→close до open» подряд при живом токене —
  做一次 bootstrap-захват заново (сервер мог ротировать токен): `episodeReauthDone`
   взводится после успешного `onopen`.

---

## 5. Готовый smoke-тест (bash, без зависимостей кроме curl+jq)

```bash
HOST=192.168.1.50:3000
TOKEN=<токен из config.json>

# 1. handshake
curl -s "http://$HOST/api/auth/bootstrap?token=$TOKEN"   # → {"token":***"}

# 2. агенты
curl -s -H "X-Token: ***" "http://$HOST/api/agents" | jq '.agents[].id'

# 3. контексты через WS (npx wscat или свой скрипт):
#    → {"type":"list_contexts"}
#    → {"type":"create_context","name":"smoke"}
#    → {"type":"message","ctxId":"<id>","text":"привет"}
#    ← ждём message_received / run_start / assistant_end

# 4. план
curl -s -X POST -H "X-Token: ***" -H "Content-Type: application/json" \
  -d '{"ctxId":"<id>","title":"Тест"}' "http://$HOST/api/plans"

# 5. история
curl -s -H "X-Token: ***" "http://$HOST/api/contexts/<id>/messages" | jq '.messages | length'
```

WS-цикл на любом стеке: connect с `?token=*** → JSON по `type` →
состояние машины из §4.2.

---

## 6. Ограничения и тонкости (честный список)

1. **Message — только WS.** REST не имеет POST для отправки сообщения в чат.
2. **История — GET'ом целиком** (пагинации нет): `context_loaded` тоже отдаёт всю
   историю; для больших контекстов закладывай виртуализацию списка на клиенте.
3. **Origin-allowlist**: нативный клиент Origin не шлёт — не проблема. Веб-виджет
   за своим доменом — добавь его origin в `auth.allowedOrigins`.
4. **Rate-limiting нет** (долг #27 в `todo/deferred-observations.md`): токен
   подбирается не быстро (48 hex), но brute-force protection отсутствует —
   наружу publikовать лучше через туннель с own auth либо в доверенный LAN.
5. **Формат `error` в WS** может нести `error?: object` — рендерй `message`,
   остальное — для логов.
6. **Версионирования API нет**: контракт меняется вместе с сервером; при
   обновлении сервера сверяй `ws-types.ts` (он — единственная правда).

---

## 7. Ссылки

- `server/src/ws-types.ts` — полный WS-контракт (типизирован)
- `server/src/auth.ts` — режимы auth, bootstrap, allowlist origin'ов
- `server/src/api/` — REST-роутеры (agents, contexts, plans, files, skills,
  tools, sessions, config, providers, training, mistakes)
- `web/src/api.ts` — эталонный WS-клиент (реконнект, outbox, rebootstrap)
- `README.md` → секция allowedOrigins — матрица fail-closed