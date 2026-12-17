export { PlanManager } from './planmanager.js';
export { Plan } from './plan.js';
export { PlanStep } from './planstep.js';
// WP-E/M6: подменяемый логгер компонента (сервер может routить в свой логгер).
export { getLogger, setLogger } from './logger.js';
// WP-E: default-экспорт singleton-а явным реэкспортом (раньше был доступен
// только внутри компонента через import('./planmanager.js')). ВНИМАНИЕ:
// singleton создаётся при импорте модуля — contextsRoot вычисляется от cwd/env;
// для изолированных экземпляров используйте new PlanManager({ contextsRoot }).
// WP-R3a (#13): embedded-подпланы грузятся через менеджера-владельца шага;
// singleton здесь — только fallback для шагов без владельца.
import planManagerSingleton from './planmanager.js';
export default planManagerSingleton;