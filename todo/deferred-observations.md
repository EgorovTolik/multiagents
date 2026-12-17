# Отложенные наблюдения

## inChain=true в покое после возврата цепочки к оркестратору

- **Статус:** отложено (решение пользователя, 14.12, сессия f8befddb)
- **Описание:** флаг `inChain` гасится в runner только при `activeAgentId ≠ orchestrator`,
  поэтому после возврата цепочки к оркестратору в покое может оставаться `inChain=true`.
- **Риск:** низкий — recovery пропускает оркестратора, а флаг сбрасывается при следующем
  сообщении пользователя.
- **Где смотреть:** `server/src/runner.ts` — строка ~447 (гашение `inChain` в зависимости
  от `activeAgentId`) и ~284 (сброс при обработке следующего сообщения).
## Стейт-машина статусов планов/шагов (plan-manager)

- **Статус:** отложено (решение WP-E, 2026-12-17; официально записано как долг в секции WP-E `todo/review-fixes-plan.md`)
- **Описание:** `setStepStatus/setStepTask` принимают любой валидный статус без проверки
  допустимости перехода; переходы planning→approved→executing→completed ни с чем не связаны;
  рекурсивная валидация вложенных шагов в `PlanStep.getValidationErrors` закомментирована.
- **Риск:** средний — LLM/UI может выставить произвольный статус шага; данные не портятся
  (валидация enum на месте), но жизненный цикл плана фактически не контролируется.
- **Где смотреть:** `components/plan-manager/src/plan.js` (TODO над `setStepStatus`),
  `components/plan-manager/src/planstep.js:getValidationErrors`, интеграция — WP-D
  (`PUT /api/plans/:planId`).

## Web-долги после WP-G (ChatCore/поллинг/тосты)

- **Статус:** отложено (WP-G, 2026-12-17)
- **Описание:**
  1. Web vitest для критичных хуков: `useServerMessages` (таблица обработчиков + live-view deps-ref),
     `ChatCore` (ChatSurface/useChatSend/useStreamingIdx), `useFlowManagerApi` (in-flight ensureSession),
     `utils/plan.ts` (чистые рекурсии). Решение «Web vitest — долг» зафиксировано в review-fixes-plan;
     UI-флоу пока покрывает браузерный субагент.
  2. `SimpleChat` не подключён к ChatCore: read-only история со своими классами контейнера —
     частичное переиспользование возможно (rows/lightbox), но насилует форму; оставлен как есть.
  3. L6: `notify={NOOP}` в главном чате и обучении — тост «Скопировано» не показывается.
  4. L7: SimpleChat форсирует автоскролл вниз без учёта позиции пользователя.
  5. L10: dirty-guard (`guardedAction` + `beforeunload`) скопирован в AgentEditor/SkillsPage/SettingsPage
     → кандидат в хук `useDirtyFormGuard`.
- **Риск:** низкий — косметика/тестовое покрытие, поведение пользователей не затрагивает.
