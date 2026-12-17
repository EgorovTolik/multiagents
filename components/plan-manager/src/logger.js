/**
 * Минимальный логгер компонента plan-manager (WP-E/M6).
 *
 * Зачем: раньше ошибки записи/бэкапа логились голым console.warn с e.message —
 * стек и контекст терялись, а вывод было некуда перенаправить. Теперь все
 * сообщения компонента идут через getLogger(); сервер (или тесты) может
 * подменить обработчики через setLogger(...) — например, писать в свой логгер.
 *
 * Префиксы («[plan]», «[planmanager]», «[step]») остаются на стороне
 * вызывающего кода — логгер только маршрутизирует.
 */

const defaultImpl = {
  debug: (...args) => console.debug(...args),
  info: (...args) => console.info(...args),
  warn: (...args) => console.warn(...args),
  error: (...args) => console.error(...args),
};

let impl = { ...defaultImpl };

/** @returns {{debug: Function, info: Function, warn: Function, error: Function}} Текущий логгер. */
export function getLogger() {
  return impl;
}

/**
 * Подменить обработчики логгера (частично или полностью).
 * @param {Partial<typeof defaultImpl>} [overrides]
 * @returns {typeof defaultImpl} Итоговый логгер.
 */
export function setLogger(overrides = {}) {
  impl = { ...impl, ...overrides };
  return impl;
}

/** @internal Вернуть default-обработчики (используется в тестах). */
export function resetLogger() {
  impl = { ...defaultImpl };
  return impl;
}