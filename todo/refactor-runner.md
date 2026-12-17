# Рефакторинг runner.ts — ВЫПОЛНЕНО (основные модули выделены)

**Статус:** ✅ выполнено (2026-12-17, Wave 1–3 код-ревью; WP-C/F дополняли)  
**Исходная оценка:** `runner.ts` = 1797 строк, все ответственности в одном файле.

## Что сделано

| План | Реальность |
|------|------------|
| MutexManager → `mutex.ts` | ✅ `server/src/mutex.ts` (+ `mutex.test.ts`) |
| RecoveryEngine → `recovery.ts` | ✅ `server/src/recovery.ts` + `recovery-manager.ts` + `recovery-config.ts` (watchdog, detectIncompleteTask, промпты router_agent/orchestrator_check) |
| ProviderRegistry → `providers.ts` | ✅ `server/src/providers.ts` (+ SSRF-guard в `ssrf-guard.ts`) |
| SkillInjector → `skills-injector.ts` | ✅ `server/src/skills-injector.ts` |
| QueueManager → `queue.ts` | ✅ `server/src/queue.ts` (+ `queue.test.ts`, dropForCtx при abort/delete — WP-C) |
| Оркестрация в AgentRunner | ✅ `runner.ts` сокращён 1797 → ~804 строки; дополнительно вынесены `session-manager.ts`, `handoff-manager.ts`, `prompt-builder.ts`, `image-manager.ts`, `utils-runner.ts` |

Регрессий нет: покрытие vitest (~391 тест server) + смоук `./run.sh`.

## Осталось (необязательный хвост)

- Довести `runner.ts` до ≤500 строк (сейчас ~804): кандидаты на дальнейший вынос —
  регистрация кастомных тулов и обработка входящих WS-сообщений. Приоритет низкий —
  файл читаем, все тяжёлые подсистемы уже в отдельных модулях с тестами.

## Критерии готовности исходного плана

- [x] runner.ts разбит на отдельные файлы
- [x] Чёткий публичный API модулей (юнит-тесты на mutex/queue/recovery/providers)
- [~] Размер runner.ts ≤ 500 строк — 804 (частично; долг зафиксирован выше)
- [x] Нет регрессий в поведении (тесты + ручное подтверждение через UI/run.sh)