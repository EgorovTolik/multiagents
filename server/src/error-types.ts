// ─── Типизированные ошибки системы Multiagents ──────────────────────────────

/** Базовый интерфейс для всех ошибок системы. */
export interface ErrorObject {
  code: string;        // Код ошибки (например "NOT_FOUND", "TIMEOUT")
  message: string;     // Человеческое описание
  details?: Record<string, unknown>;       // Дополнительные детали
}

/** Фабрика создания типизированных ошибок. */
export function createError(code: string, message: string, details?: Record<string, unknown>): ErrorObject {
  return { code, message, details };
}

// ─── Предопределённые коды ошибок ──────────────────────────────────────────

/** Ошибка не найдено (агент, контекст, файл и т.д.). */
export function notFoundError(message: string, details?: Record<string, unknown>): ErrorObject {
  return createError("NOT_FOUND", message, details);
}

/** Конфликт состояний (например, ресурс занят). */
export function conflictError(message: string, details?: Record<string, unknown>): ErrorObject {
  return createError("CONFLICT", message, details);
}

/** Внутренняя ошибка сервера (непредвиденное исключение). */
export function internalError(message: string, details?: Record<string, unknown>): ErrorObject {
  return createError("INTERNAL_ERROR", message, details);
}

/** Неверный запрос от клиента (validation error). */
export function validationError(message: string, details?: Record<string, unknown>): ErrorObject {
  return createError("VALIDATION_ERROR", message, details);
}

/** Сеть недоступна или провайдер не отвечает. */
export function networkError(message: string, details?: Record<string, unknown>): ErrorObject {
  return createError("NETWORK_ERROR", message, details);
}

/** Агент завис (нет событий от сессии). */
export function agentStalledError(agentId: string, timeoutMs: number): ErrorObject {
  return createError(
    "AGENT_STALLED",
    `Агент ${agentId} завис — ход прерван watchdog'ом. Отправьте сообщение ещё раз.`,
    { agentId, timeoutMs }
  );
}

/** Ошибка выполнения агента (run error). */
export function agentRunError(agentId: string, message: string, details?: Record<string, unknown>): ErrorObject {
  return createError(
    "AGENT_RUN_ERROR",
    `Ошибка выполнения агента ${agentId}: ${message}`,
    { agentId, ...details }
  );
}

/** Невозможно преобразовать произвольное значение в ErrorObject. */
export function toErrorObject(e: unknown): ErrorObject {
  if (e && typeof e === "object" && "code" in e) {
    return e as ErrorObject;
  }
  const message = typeof e === "string" ? e : (e && typeof e === "object" && "message" in e ? String(e.message) : "Неизвестная ошибка");
  return internalError(message, { original: e });
}
