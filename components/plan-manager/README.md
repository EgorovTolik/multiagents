# PlanManager

Модуль для управления планами в системе multiagents: создание, загрузка, сохранение и модификация планов с поддержкой вложенных подпланов. Работает с JSON-файлами внутри `contexts/<ctxId>/plans/`.

## Архитектура

- **PlanManager** — singleton-менеджер: кэш загруженных планов, операции создания/загрузки/списка планов по `ctxId`. Директория контекстов настраивается опцией `contextsRoot` (default — эвристика от `cwd`, см. WP-9 плана рефакторинга).
- **Plan** — план: шаги верхнего уровня, атомарное сохранение на диск (tmp → verify → `.prev`-бэкап → rename), операции над шагами (`addStep`, `setStepStatus`, `findStepById`, …).
- **PlanStep** — шаг с поддержкой вложенности: inline-подшаги (`_steps`) и/или встроенный подплан через `planFile` (ленивая загрузка + кэш). Сохранение делегируется вверх по цепочке родителей до корневого Plan.

Компонент не зависит от ContextStore или других модулей сервера.

## Структура файлов

```
components/plan-manager/
├── src/
│   ├── index.js            # Публичный API (PlanManager, Plan, PlanStep)
│   ├── planmanager.js      # Singleton-менеджер планов
│   ├── plan.js             # Класс Plan
│   ├── planstep.js         # Класс PlanStep
│   ├── plan-manager.d.ts   # Типы
│   └── ui/                 # Опциональный React-редактор планов
├── tests/                  # Unit-тесты (vitest)
├── package.json
└── README.md
```

## API

### Инициализация
```javascript
import { PlanManager } from '@multiagents/plan-manager';

// Singleton (default contextsRoot = <cwd>/../contexts)
const pm = PlanManager.getInstance();

// Либо выделенный менеджер со явным корнем контекстов
const isolated = new PlanManager({ contextsRoot: '/path/to/contexts' });
```

### Создание и загрузка планов (PlanManager)
```javascript
// ctxId обязателен: planosDirFor(ctxId) = <contextsRoot>/<ctxId>/plans
const plan = await pm.createPlan(ctxId, {
  title: 'Реализация API авторизации',
  description: 'План разработки модуля авторизации',
  createdBy: 'orchestrator',
}); // → Plan, уже сохранён на диск и в кэш

const loaded = await pm.loadPlan(ctxId, plan.id);   // из кэша или с диска
const list = await pm.listPlans(ctxId);             // [{ id, title, description, createdBy, createdAt, status }]
const byFile = await pm.loadPlanByFile('/abs/path/plan.json');

pm.getCachedPlan(plan.id);   // Plan | null — без чтения диска
pm.removeCachedPlan(plan.id); // вычистить кэш (файл на диске остаётся)
```

Удаления файла плана у PlanManager нет — это ответственность внешнего кода
(например, `PlanService.deletePlan` на сервере: unlink файла + removeCachedPlan).

### Работа с шагами (объектный API Plan/PlanStep)

Операции над шагами живут на самом плане/шаге, а не на менеджере:

```javascript
const step = await plan.addStep('Реализовать роуты');       // Plan.addStep(task, index?)
const sub = await plan.addSubStep(step.id, 'Создать тесты'); // Plan.addSubStep(parentStepId, task, index?)

await plan.setStepStatus(step.id, 'in_progress');  // рекурсивный поиск + сохранение на диск
await plan.setStepTask(step.id, 'Новый текст');
await plan.findStepById(sub.id);                    // PlanStep | null, включая подпланы
await plan.removeStep(step.id);                     // Promise<void>, бросает STEP_NOT_FOUND

// Прогресс и подсчёт (включая вложенные шаги)
await plan.getOverallProgress(); // { done, total, percent }
await plan.countSteps('done');   // number

// Привязка файлов задания/результата к шагу
await plan.attachTaskFile(step.id, 'tasks/auth-routes.md');
await plan.attachResultFile(step.id, 'results/auth-done.md');

// Встраивание подплана в шаг: путь к файлу или объект Plan
await plan.setPlan(step.id, '/abs/path/subplan.json');
await plan.setPlan(step.id, anotherPlan);
await plan.addPlan(anotherPlan); // готовый план как шаг с planFile
```

У PlanStep есть собственные `addStep`/`removeStep`/`findStepById` для inline-подшагов
и встроенного подплана; сохранение (`step.save()`, `setPlanFile`, …) идёт через цепочку
родителей до корневого Plan.

### Кэширование подпланов
При обращении к шагу с `planFile` подплан загружается лениво и кэшируется.
Если планы изменены другим процессом — сбросьте кэш:
```javascript
plan.resetCache();          // рекурсивно обнуляет загруженные подпланы
pm.removeCachedPlan(id);    // план менеджера
```

### Валидация
```javascript
plan.isValid();               // boolean
plan.getValidationErrors();   // [{ stepId?, error }]
step.isValid();
step.getValidationErrors();
```

## Тестирование

```bash
cd components/plan-manager
npm install
npm test            # vitest run
npm run test:watch
```

## Файловая структура данных

```
contexts/<ctxId>/
├── context.json              # Конфигурация контекста (управляется внешним кодом)
└── plans/
    ├── <plan-id>.json        # Основной план (+ .prev — резервная копия)
    └── <subplan-id>.json     # Вложенный подплан
```

Файлы в `plans/` создаются автоматически при первом создании плана.