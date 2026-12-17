# Multiagents

Мультиагентная чат-система на базе [pi coding agent SDK](https://github.com/earendil-works/pi-coding-agent). Веб-интерфейс + сервер, где оркестратор маршрутизирует задачи специализированным агентам, а пользователь видит и контролирует всю цепочку.

## Возможности

- **Оркестратор** — принимает сообщение пользователя, маршрутизирует его специализированному агенту через `route_to_agent`
- **Цепочка передач** — агент может передать задачу другому агенту; пользователь видит всю цепочку в UI и может прервать передачу
- **Регистр агентов** — файловая система: каждый агент = подкаталог с `AGENT.md` (системный промпт) и `config.json` (название, инструменты)
- **Агент-создатель** — создаёт, редактирует и удаляет агентов в рантайме; UI обновляется мгновенно
- **Контексты задач** — директории на диске, где все агенты в цепочке работают; пользователь переключается между контекстами
- **Глобальный мьютекс** — один агент работает за раз (один локальный LLM-сервер)
- **Восстановление цепочки** — если агент завершил ход без маршрутизации, оркестратор автоматически проверяет состояние
- **ask_user** — любой агент может задать вопрос пользователю и ждать ответа без срабатывания восстановления
- **Веб-исследование** — агент web-researcher работает через Chrome (MCP chrome-devtools)
- **Загрузка файлов** — изображения (мультимодальный ввод) и любые файлы (скачивание по ссылке)
- **Lightbox** — клик по изображению открывает просмотр на весь экран с кнопкой скачивания
- **Markdown** — рендеринг ответов (GFM, подсветка кода)
- **Мобильный UI** — drawer-сайдбар, адаптивные пузыри, smart auto-scroll

## Архитектура

```
┌─────────────────────────────────────────────────────────────────┐
│                        Веб-клиент (React)                       │
│  Sidebar (контексты, агенты)  │  Чат (стрим, lightbox, файлы)   │
└───────────────────────────────┬─────────────────────────────────┘
                                │ WebSocket
┌───────────────────────────────▼─────────────────────────────────┐
│                        Сервер (Express + WS)                    │
│  ┌─────────────┐  ┌──────────────┐  ┌────────────────────────┐  │
│  │  Registry   │  │ ContextStore │  │      AgentRunner       │  │
│  │ (файловая   │  │ (директории  │  │  (мьютекс, handoff,    │  │
│  │  система)   │  │  на диске)   │  │   watchdog, recovery)  │  │
│  └─────────────┘  └──────────────┘  └───────────┬────────────┘  │
└──────────────────────────────────────────────────┼──────────────┘
                                                   │ pi SDK
┌──────────────────────────────────────────────────▼──────────────┐
│                    Pi Coding Agent Sessions                      │
│  ┌────────────┐ ┌────────────┐ ┌────────────┐ ┌─────────────┐  │
│  │Orchestrator│ │Code Worker │ │Web Research│ │  Git Manager │  │
│  └────────────┘ └────────────┘ └────────────┘ └─────────────┘  │
│                    (каждый со своими инструментами)              │
└──────────────────────────────────────────────────────────────────┘
```

### Ключевые компоненты

| Файл | Роль |
|------|------|
| `server/src/runner.ts` | AgentRunner: оркестрация хода агента, кастомные инструменты |
| `server/src/mutex.ts` / `queue.ts` | Глобальный мьютекс и очередь сообщений |
| `server/src/recovery-manager.ts` | Watchdog + восстановление цепочки (режимы router_agent/orchestrator_check) |
| `server/src/registry.ts` | AgentRegistry: файловый регистр агентов + серверный дефолт-denylist инструментов |
| `server/src/context-store.ts` | ContextStore: контексты как директории, maskPaths, messages.jsonl |
| `server/src/index.ts` | Express + WebSocket: API, WS-протокол, статика |
| `server/src/auth.ts` | Auth WS/REST: Origin-check + опциональный токен |
| `web/src/App.tsx` | UI: sidebar, чат, стрим, lightbox, файлы, мобильный drawer |
| `web/src/api.ts` | WebSocket-клиент, типы сообщений |

## Структура проекта

```
multiagents/
├── config.json              # Глобальная конфигурация (модель, порт)
├── agents/                  # Регистр агентов (файловая система) — 11 агентов
│   ├── orchestrator/        #   Оркестратор (маршрутизация)
│   ├── chain-router/       #   Маршрутизатор (recovery-роутинг при обрыве цепочки)
│   ├── agent-creator/      #   Агент-создатель (CRUD агентов)
│   ├── code-worker/        #   Кодовый исполнитель
│   ├── code-reviewer/      #   Код-ревьюер
│   ├── deployer/           #   Публикатор артефактов (SSH)
│   ├── feature-planner/    #   Планировщик фич
│   ├── flow-manager/       #   Менеджер потока обучения (mistakes)
│   ├── git-manager/        #   Git-менеджер
│   ├── team-manager/       #   Менеджер команды агентов
│   └── web-researcher/     #   Веб-исследователь (Chrome MCP)
├── system/                  # Глобальные системные файлы — 9 файлов (инжект в каждого агента)
│   ├── 00-environment.md    #   Окружение, рабочая директория, пользователь
│   ├── 01-working-directory.md # Термины рабочей директории контекста
│   ├── 05-agent-list.md     #   Список агентов системы
│   ├── 10-file-links.md     #   Правила ссылок на файлы
│   ├── 15-links.md          #   Правила markdown-ссылок
│   ├── 20-ask-user.md       #   Инструкция по ask_user
│   ├── 25-self-skills.md    #   Навыки агента
│   ├── 30-handoff-files.md  #   Протокол route_to_agent (task/result-файлы)
│   └── 35-shared-store.md   #   Общее хранилище артефактов
├── contexts/                # Контексты задач (создаются в рантайме)
│   └── <ctxId>/
│       ├── context.json     #   Метаданные (активный агент, цепочка, handoffs)
│       ├── messages.jsonl   #   История сообщений
│       ├── files/           #   Прикреплённые файлы пользователя
│       └── ...              #   Рабочие файлы агентов
├── previews/                # Превью файлов для UI (вне контекстов)
├── components/
│   └── plan-manager/        # Компонент планирования (@multiagents/plan-manager — npm-workspace, линкуется в server)
├── server/
│   └── src/
│       ├── index.ts         # Express + WS сервер
│       ├── runner.ts        # AgentRunner (ядро)
│       ├── registry.ts      # AgentRegistry
│       └── context-store.ts # ContextStore
├── web/
│   └── src/
│       ├── App.tsx          # Основной UI
│       ├── api.ts           # WS-клиент + типы
│       └── index.css        # Tailwind + markdown стили
└── package.json             # npm workspaces (server, web)
```

## Как это работает

### Цикл сообщения

1. **Пользователь** отправляет сообщение (текст + опционально файлы)
2. **Сервер** сохраняет файлы в `contexts/<id>/files/`, копирует в `previews/`, формирует markdown-ссылки
3. **AgentRunner** берёт сообщение из очереди (глобальный мьютекс), запускает сессию текущего агента
4. **Агент** работает: использует инструменты (bash, read, write, MCP, ask_user, route_to_agent)
5. **Стриминг**: события `message_update` → WS `delta` → UI обновляет пузырь в реальном времени
6. **Handoff**: `route_to_agent` планирует передачу (`pendingHandoff`); после завершения хода `run()` выполняет `doHandoff()`
7. **Восстановление**: если агент завершил ход без `route_to_agent` и без `ask_user` — оркестратор получает автопроверку (до 2 раз)

### Handoff (передача задачи)

```
Пользователь → Оркестратор → route_to_agent(code-worker)
                                ↓
                          code-worker работает
                                ↓
                    route_to_agent(code-reviewer)
                                ↓
                          code-reviewer работает
                                ↓
                    route_to_agent(orchestrator)  ← отчёт
                                ↓
                          Оркестратор → Пользователь
```

- Лимит: 200 передач в одной цепочке
- Пользователь может **отменить** ожидающую передачу (кнопка в UI)
- Пользователь может **прервать** текущий агент (кнопка ⏹)

### ask_user

Агент вызывает `ask_user` → сервер ставит флаг `awaitingUser` → агент завершает ход → пользователь видит вопрос → ответ уходит тому же агенту (цепочка не сбрасывается).

### Восстановление цепочки

Если агент «в цепочке» (запущен handoff'ом) завершил ход без `route_to_agent`:
1. По умолчанию (`recoveryMode: "router_agent"`) задачу принимает **chain-router** — лёгкий маршрутизатор, который решает: завершить / передать дальше / спросить пользователя; если chain-router не справился — fallback на оркестратора (`orchestrator_check`)
2. Альтернативный режим `orchestrator_check` — автопроверку сразу делает оркестратор
3. Лимит восстановлений на цепочку — `maxRecoveries` (по умолчанию 2, настраивается в `config.json` и UI)

## WS-протокол

### Client → Server

| Тип | Поля | Описание |
|-----|------|----------|
| `message` | `ctxId`, `text`, `files?` | Сообщение пользователя |
| `create_context` | — | Создать контекст |
| `delete_context` | `ctxId` | Удалить контекст |
| `load_context` | `ctxId` | Загрузить контекст |
| `abort` | `ctxId` | Прервать текущего агента |
| `cancel_handoff` | `ctxId` | Отменить ожидающую передачу |
| `list_contexts` | — | Список контекстов |
| `rename_context` | `ctxId`, `name` | Переименовать контекст |

### Server → Client

| Тип | Поля | Описание |
|-----|------|----------|
| `agents` | `agents[]` | Список агентов |
| `contexts` | `contexts[]` | Список контекстов |
| `context_created` | `ctxId`, `name` | Контекст создан |
| `context_deleted` | `ctxId` | Контекст удалён |
| `context_loaded` | `ctxId`, `messages[]` | Контекст загружен |
| `context_renamed` | `ctxId`, `name` | Контект переименован |
| `message` | `ctxId`, `message` | Новое сообщение |
| `delta` | `ctxId`, `agentId`, `text` | Стриминг (приращение) |
| `assistant_end` | `ctxId`, `agentId` | Конец хода агента |
| `run_start` | `ctxId`, `agentId` | Агент начал работу |
| `run_end` | `ctxId`, `agentId` | Агент завершил работу |
| `run_state` | `active` | Состояние мьютекса (при подключении) |
| `handoff` | `ctxId`, `from`, `to`, `reason` | Передача состоялась |
| `handoff_pending` | `ctxId`, `to`, `reason` | Передача ожидает |
| `handoff_cancelled` | `ctxId` | Передача отменена |
| `ask_user` | `ctxId`, `agentId`, `question` | Агент задаёт вопрос |
| `message_received` | `ctxId` | Подтверждение получения |
| `error` | `ctxId`, `message` | Ошибка |

## Кастомные инструменты

| Инструмент | Доступен | Описание |
|------------|----------|----------|
| `route_to_agent` | Все (кроме agent-creator) | Маршрутизация задачи другому агенту (создаёт task/result-файлы) |
| `ask_user` | Все | Задать вопрос пользователю, ждать ответа |
| `list_agents` | Все | Список агентов системы |
| `artifact_store` / `notify` | Все | Общее хранилище артефактов / уведомление пользователю |
| `list_skills` / `use_skill` | Все | Навыки (глобальные и личные) |
| `create_plan`, `add_step`, `update_plan_step`, … (11 тулов) | Все | Планирование: планы, шаги, подпланы (`server/src/tools/`) |
| `create_agent` / `delete_agent` | agent-creator | CRUD агентов (защита: orchestrator, agent-creator) |

Инструменты pi-группы `subagents` отключены у всех агентов серверным дефолтным denylist'ом (`DEFAULT_AGENT_DISABLED_TOOLS` в `server/src/registry.ts`).

## Конфигурация

### `config.json` (корень)

```json
{
  "model": "eac-mac-ai/Qwen3.6-27B-Q4_K_M.gguf",
  "port": 3000
}
```

- `model` — идентификатор модели (провайдер/модель), определяется в `~/.pi/agent/models.json`
- `port` — порт HTTP + WebSocket

### `agents/<id>/config.json`

```json
{
  "name": "Кодовый исполнитель",
  "model": "eac-basalt/Inkling 2 Mini",
  "disabledTools": ["bash", "edit", "write"],
  "forgetSessionAfterStep": false
}
```

- `name` — отображаемое имя (на русском)
- `description` — описание для роутинга оркестратора
- `disabledTools` — **дельта** запретов к серверному дефолтному denylist'а; пусто = ровно серверный дефолт («разрешить» инструмент из дефолта нельзя)
- `model` — своя модель агента (null/отсутствует = глобальная)

### `agents/<id>/AGENT.md`

Системный промпт агента. Глобальные файлы из `system/*.md` добавляются автоматически (алфавитный порядок).

## Безопасность

Сервер — powerful control surface (WS/REST запускают pi-агентов с тулами `bash`/`write`),
поэтому auth-слой (см. `server/src/auth.ts`) различает три режима:

1. **Нет `authToken` + bind на loopback** (`host` = `127.0.0.1`/`localhost`/`::1`, дефолт) —
   auth выключен, работает только Origin-check (Origin отсутствует — curl/скрипты — допустим).
2. **`authToken` задан** — токен обязателен везде: WS `?token=*** REST `X-Token`.
   Веб-клиент получает токен через `GET /api/auth/bootstrap` (loopback-only).
3. **Bind ≠ loopback без токена** — fail-fast при старте: добавьте `"authToken"` в
   `config.json` (минимум 32 символа) или привяжитесь явно к `127.0.0.1`.

### `allowedOrigins` — защита от DNS-rebinding

Origin-check по умолчанию эвристический: разрешены loopback-origin'ы и origin, равный
`http(s)://<Host>` сервера. Эвристика фальсифицируема при **DNS-rebinding**: страница
`attacker.com`, зарезолвившаяся в `127.0.0.1`, шлёт `Origin: http://attacker.com` при
`Host: attacker.com:3000` — совпадение есть. Чтобы закрыть дыру, задайте строгий allowlist:

```jsonc
// config.json
{ "auth": { "allowedOrigins": ["http://localhost:5173", "http://localhost:3000"] } }
```

- Значения — полные origins (`scheme://host[:port]`), без path/slash; non-http(s) entry
  пропускаются при разборе (per-entry skip с warn — битая запись не роняет auth).
- Матрица источников (fail-closed): **первый заданный** из `auth.allowedOrigins` →
  корневой `allowedOrigins` → env `MULTIAGENTS_ALLOWED_ORIGINS` (comma-separated).
  Секция `auth.*` перекрывает корневую даже если пуста/битая («задана»);
  явный пустой `[]` больше не глушит env-fallback — env consulted, пока ни один
  источник не дал распарсенных origins.
- Битый источник (entries были, но 0 распарсилось) → loud warn + строгий
  loopback-only режим (Host-эвристика отключается) — вместо тихого отката на
  открытую эвристику. В этом режиме manual bootstrap для non-loopback клиентов
  отклоняется (403): токен отдаётся только loopback Host/Origin.
- Ничего не задано = прежнее loopback-поведение Host-эвристикой
  (обратная совместимость).
- При непустом списке: Origin запроса обязан строго входить в allowlist (Host-эвристика
  отключается), а **bootstrap отдаёт токен только если Host или Origin запроса ∈ allowlist**
  (rebinding с подделанным Host получает 403 без токена). Origin-less запросы (curl/native)
  проходят как раньше — их прикрывает токен. Смена применится после перезапуска сервера.

### Exposure токена в URL

Токен передаётся query WS-upgrade'а (query-параметр `token`) — это значит, что он попадёт
в **логи прокси/DevTools/историю браузера**. Рекомендации:

- для non-loopback bind задавайте `allowedOrigins` со списком именно тех origin'ов,
  откуда открываете UI (иначе bootstrap будет отдавать токен и «чужим» Host);
- не публикуйте короткоживущие ссылки с `?token=*** пересылайте токен отдельно;
- ротируйте `authToken` при компрометации логов.

## Запуск

### Требования

- Node.js 20+
- LLM-сервер (например, llama.cpp с OpenAI-совместимым API)
- Конфигурация модели в `~/.pi/agent/models.json`

### Установка

```bash
npm install
```

### Разработка

```bash
npm run dev
# Сервер: http://localhost:3000 (WS + HTTP)
# Vite HMR: http://localhost:5173 (прокси на 3000)

# Быстрый перезапуск только сервера с синхронизацией plan-manager (см. AGENTS.md):
./run.sh   # блокирующий; печатает «✅ Сервер успешно запущен»
```

### Проверки (CI-скрипты)

```bash
npm run typecheck   # tsc --noEmit: server + web
npm run lint        # eslint: server + web
npm test            # vitest: server + компоненты plan-manager
```

То же самое гоняет `.github/workflows/ci.yml` (GitHub Actions, job'ы server / plan-manager / web / gitleaks).

### Pre-commit хук секретов (gitleaks)

Хук версионирован в `.githooks/`, но git требует одноразовой локальной настройки после clone:

```bash
npm run setup-hooks    # = git config core.hooksPath .githooks
brew install gitleaks  # если ещё не установлен (иначе хук предупредит и пропустит)
```

Локальный хук **fail-open**: без установленного бинаря gitleaks он предупреждает и
пропускает commit (намеренно — не блокировать разработчиков без gitleaks). Жёсткий
паритет обеспечивает CI-джоба `gitleaks` (`.github/workflows/ci.yml`): pinned-бинарь,
скан истории от бейзлайна коммита `8b88bba` (untrack корневого config.json) до HEAD
с exit-code 1 — находки красят пайплайн. Конфиг правил — `.gitleaks.toml`
(extend default + allowlist только при подтверждённых ложных срабатываниях).

### Продакшен

```bash
npm run build -w web   # Собрать фронтенд в web/dist
npm run start -w server # Запустить сервер (сервит web/dist)
# http://localhost:3000
```

## Технологии

- **Ядро**: `@earendil-works/pi-coding-agent` (pi SDK) — сессии агентов, инструменты, MCP
- **Сервер**: Express 4, WebSocket (ws), TypeScript, tsx (ESM)
- **Фронтенд**: React 18, Vite 6, Tailwind CSS 4, react-markdown + remark-gfm + rehype-highlight
- **Модель**: локальный LLM через OpenAI-совместимый API (llama.cpp / vLLM)
- **MCP**: chrome-devtools (веб-исследование)

## Известные особенности локальной модели

Локальные модели (Qwen 27B) имеют ограничения:
- Иногда завершают ход без tool call (решается recovery)
- Игнорируют инструкции «не делай сам, маршрутизируй» (решается строгими промптами)
- Не всегда используют `ask_user` (решается явными правилами в AGENT.md)
- Пишут стихи вместо кратких имён (решается примерами в промпте)
