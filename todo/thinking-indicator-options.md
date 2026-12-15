# Варианты UX для повторяющихся блоков «💭 Размышления»

**Статус:** реализовано (слияние)  
**Приоритет:** низкий/средний  
**Сложность:** низкая–средняя (чистый фронтенд)  
**Дата:** 14.12 — обсуждение после WP-13 / фикса `80190f6`

## Контекст проблемы

Раннер персистит и эмитит каждый сегмент `message_end` от pi SDK, включая
промежуточные **thinking-only** сегменты между tool-call'ами (text="" + thinking).
Каждый такой сегмент = отдельный пузырь в UI. После фикса `80190f6` (commit
`fix(web): collapse empty-text thinking bubbles into compact indicator`):

- подряд идущие thinking-only сегменты одного агента схлопнуты в один
  индикатор «💭 Размышления {агент} ×N» (`ThinkingIndicator.tsx`, `buildChatRows()`);
- активный стрим рендерится полноценным пузырём;
- пустой assistant без text/thinking не рендерится.

**Остающаяся проблема:** в длинных сессиях индикаторов много — у каждого хода
агента своя группа (уникальные размышления, не дубли: проверено по
contexts/6581612b — все thinking-блоки различны). Группировка разрывается
системными сообщениями («Передача: …») и текстовыми ответами между сегментами.

Файлы: `web/src/components/ThinkingIndicator.tsx` (buildChatRows,
ThinkingIndicatorRow), применён в ChatComponent / FlowManagerChat / SimpleChat.
Мемо MessageRow и стабильные ключи (messageKey) не ломать — группировка на
уровне списка через precomputed rows.

## Варианты решения

### A. Слияние групп через разделители
Объединять thinking-сегменты одного агента даже если между ними системные
«Передача»/короткие сообщения.
- ➕ минимальная правка правил группировки в buildChatRows
- ➖ порядок с handoff-строками может запутаться; семантика «цепочки» размывается

### B. Панель «журнал размышлений»  ← в комбинации с C рекомендован
Инлайн остаётся только **последний** индикатор; все предыдущие сворачиваются
в один раскрывающийся панель «💭 Журнал размышлений (N)» над/под чатом.
- ➕ чистый UI в длинных сессиях, ничего не теряется, доступ в 1 клик
- ➖ чуть больше кода (панель + состояние)

### C. Toggle «Показывать размышления»
По умолчанию indicators с пустым text не рендерятся вовсе; кнопка в шапке чата
включает показ.
- ➕ максимальный минимум шума
- ➖ информация спрятана (находится в один клик, но не видна по умолчанию)

### D. Серверный вариант (эмитить меньше)
Раннер не эмитит `assistant_end` для сегментов без текста (в messages.jsonl
персистит для восстановления истории агента).
- ➕ меньше WS-трафика и живых пузырей у всех клиентов
- ➖ при перезагрузке истории thinking-only записи снова появятся → всё равно
  нужен рендер-фильтр (т.е. B/C не заменяет, а дополняет)

## Рекомендация на момент отложения

**B+C комбинация:** последний индикатор виден (полезен во время и сразу после
хода агента), исторические уходят в сворачиваемый журнал, плюс toggle в шапке
чата для полного скрытия. Закрывает и шум, и сохраняет доступ к размышлениям.

## Как вернуться к теме

1. Открыть этот файл, выбрать вариант (или комбинацию).
2. Делегировать субагенту: зона — web/src/components/ThinkingIndicator.tsx +
   ChatComponent.tsx (+ шапка чата для toggle C/B).
3. Прогоны: tsc/build/lint (≤11 warnings), мемо/ключи не сломать, смоук HMR.
4. Проверка на реальной сессии: contexts/6581612b (три thinking-сегмента
   code-reviewer + оркестраторовские 1-3).

## Развязка (14.12)

**Подтверждённая причина шума №2** (проверено на живой сессии contexts/27bbfa44):
группировка индикаторов от `80190f6` работала корректно (26 сообщений → 13 строк,
4 индикатора), но из **21 из 26 сообщений имеют thinking**: 8 обычных текстовых
пузырей рендерили свой вложенный 💭-блок `<details open={streaming}>` в MessageRow →
«стена размышлений». Т.е. источник шума — не группировка индикаторов, а 💭-блоки
в текстовых пузырях + множественность исторических индикаторов.

**Финальное решение пользователя — слияние (комбинация B+C ОТМЕНЕНА):**

1. **Блоки размышлений не скрываются и не исчезают** — видны и во время стрима,
   и после завершения. Toggle «Показывать размышления», хук useShowThinking,
   панель ThinkingJournalPanel, компактные индикаторы kind:"thinking"-строкой и
   prop MessageRow.showThinking — всё УДАЛЕНО (B+C отменены).
2. **Слияние:** подряд идущие thinking-only сегменты одного agentId (assistant,
   text="", thinking≠"") = ОДИН визуальный блок: полноценный пузырь ассистента
   (тот же стиль, что MessageRow: агент-бейдж, время) с ОДНИМ 💭-блоком <details>,
   содержимое — thinking всех сегментов группы, между сегментами разделитель
   (тонкая линия + время сегмента). Персист messages.jsonl не тронут — слияние
   чисто на уровне рендера.
3. **Активный стрим** (index === streamingIdx, thinking-only, тот же агент)
   попадает в ту же группу автоматически (группа строится из единого списка
   committed+streaming); `active` = в группе есть стрим → 💭-блок раскрыт
   (`open`) с автопрокруткой; после завершения свёрнут, но читается по клику.
4. Пузырь с любым непустым text разрывает группу; user/system — обычные строки;
   пустой assistant без text и thinking — hidden (как раньше).
5. Memo/ключи: ThinkingGroupRow ключуется по messageKey головного сообщения
   группы (`tgg-…`), проп-ы примитивны/стабильны — memo(MessageRow)/memo целы.

### Реализация
- `web/src/components/ChatRows.tsx` (новый файл вместо ThinkingIndicator.tsx):
  `buildChatRows(messages, streamingIdx): ChatRow[]` — kind: "msg" | "thinking"
  (группа: headIndex/items/active) | "hidden"; компонент `ThinkingGroupRow`
  (memo, пузырь + 💭-блок с разделителями сегментов, автопрокрутка при active).
- `MessageRow.tsx` — 💭-блок рендерится всегда (при наличии thinking), проп
  showThinking удалён; user/system/keys не тронуты.
- `ChatHeader.tsx` — toggle-кнопка и проп-ы showThinking/onToggleThinking удалены.
- `ChatComponent.tsx`, `FlowManagerChat.tsx`, `SimpleChat.tsx` — рендер строк из
  buildChatRows, thinking-строки → ThinkingGroupRow; SimpleChat (streaming=-1)
  даёт свёрнутые читаемые группы; мини-шапка SimpleChat — без toggle.
- Удалены: `hooks/useShowThinking.ts`, `components/ThinkingIndicator.tsx`
  (ThinkingIndicatorRow/ThinkingJournalPanel/resolveJournalEntries/EMPTY_JOURNAL —
  больше не нужны: инлайн-журнал и компактный индикатор отменены).

Прогоны: tsc --noEmit ✓, vite build ✓, eslint 11 warnings / 0 errors ✓, смоук
buildChatRows (esbuild+node): сценарии а–е ✓ (слияние подряд, разрыв агентом,
разрыв текстом, active-стрим в группе, user/system не задеты, одиночная группа).

---

### Историческая справка: комбинация B+C (отменена)

**История — комбинация B+C** (реализована, затем ОТМЕНЕНА финальным решением;
commit `feat(web): thinking toggle + journal for historical indicators (B+C)`):

#### C — toggle «Показывать размышления»
- Кнопка 💭 в шапке чата: `ChatHeader.tsx` (chat props `showThinking`/`onToggleThinking`,
  опциональные) для ChatComponent и FlowManagerChat; в SimpleChat — своя
  строка шапки над списком (toggle виден и без title).
- Состояние — хук `hooks/useShowThinking.ts`: по умолчанию **false** (скрыто),
  персист в localStorage (ключ `multiagents.showThinking`), один ключ на все три
  контейнера — выбор согласован между чатами.
- При выключеном toggle: строки kind:"thinking" полностью пропускаются, 💭-блоки
  внутри текстовых пузырей скрыты (новый проп `MessageRow.showThinking?: boolean`,
  default true — прочие потребители не затронуты). kind:"hidden" — как раньше.
- Активный стрим (`index === streamingIdx`) при выключенном toggle рендерит пузырь
  с раскрытым thinking (`showThinking || isStreaming`): текстовый ответ агента часто
  приходит после thinking-сегментов, и «слепой» стрим выглядел бы зависшим. Живой
  ход виден; скрываются только история и индикаторы.

#### B — журнал исторических индикаторов
- `buildChatRows()` теперь возвращает `ChatRowLayout { rows, journalGroups,
  lastThinkingAt }` — единый источник для всех трёх потребителей: journalGroups —
  все thinking-группы кроме последней, lastThinkingAt — позиция последней
  thinking-строки в rows.
- При показе размышлений инлайн рендерится **только последний** индикатор; все
  исторические сворачиваются в панель «💭 Журнал размышлений (N)»
  (`ThinkingJournalPanel`, внутри — те же ThinkingIndicatorRow через
  `resolveJournalEntries`). Placement — непосредственно перед последним (единственным)
  инлайн-индикатором: рядом с актуальным контекстом, без прыжка к началу списка.
- Инварианты сохранены: memo(MessageRow)/ThinkingIndicatorRow целы — проп-ы
  примитивны, ключи tg-/messageKey стабильны, имена агентов резолвятся строкой;
  user/system не трогаются; пустые assistant по-прежнему hidden.

#### Файлы
- `web/src/components/ThinkingIndicator.tsx` — ChatRowLayout/journalGroups,
  resolveJournalEntries, ThinkingJournalPanel;
- `web/src/hooks/useShowThinking.ts` — новый хук (toggle + localStorage);
- `web/src/components/MessageRow.tsx` — проп showThinking;
- `web/src/components/ChatHeader.tsx` — кнопка toggle в шапке;
- `web/src/components/ChatComponent.tsx`, `FlowManagerChat.tsx`, `SimpleChat.tsx` —
  рендер строк с журналом и прокидывание toggle.

Прогоны: tsc --noEmit ✓, vite build ✓, eslint 11 warnings / 0 errors ✓, смоук
buildChatRows (esbuild+node) ✓.
