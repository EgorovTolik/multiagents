# Unit-тесты для критической логики — ВЫПОЛНЕНО

**Статус:** ✅ выполнено (2026-12-17, волны 1–3 код-ревью)  
**Исходная оценка:** «нет тестовой инфраструктуры, только ручной QA» — устарела.

## Что есть сейчас

- **Инфраструктура:** Vitest в `server/` (`npm run test:run -w server`; корневой агрегат `npm test` = server + компонент plan-manager). CI: `.github/workflows/ci.yml`.
- **Покрытие:** ~391 тест в 30 файлах `server/tests/` — все сценарии из исходного плана закрыты:
  - MutexManager → `mutex.test.ts`
  - QueueManager → `queue.test.ts`
  - RecoveryEngine → `recovery.test.ts`
  - ProviderRegistry → `providers.test.ts`
  - ContextStore → `context-store.test.ts`, `context-store-cache.test.ts`
  - Плюс API-слой (agents/skills/plans/files/config/mistakes/training), WS-протокол
    (ws-auth/ws-validation/ws-reconnect), runner-lifecycle, ssrf-guard, attachments и др.
- **Компонент plan-manager:** отдельный набор (~78 тестов, `components/plan-manager/tests/`).

## Критерии готовности исходного плана

- [x] Тестовая инфраструктура настроена, тесты через `npm test`
- [x] Тесты MutexManager / QueueManager / RecoveryEngine / ProviderRegistry / ContextStore
- [x] Все тесты проходят (`npm test` зелёный: server 391 + компонент 78)
- [x] CI/CD интеграция (`.github/workflows/ci.yml`: job'ы server / plan-manager / web)

## Осталось за кадром (долги)

- Web vitest для критичных хуков — официально отложен (см. `todo/deferred-observations.md`,
  решение WP-G); UI-флоу покрывает браузерный субагент.
- Интеграционные тесты полного цикла handoff — покрываются смоуком `./run.sh` + WS-пробой.