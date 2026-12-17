/**
 * Единый REST-контракт ошибок (WP-D).
 *
 * Все JSON-ответы об ошибках — ErrorObject {code, message, details?} из
 * error-types.ts. Здесь:
 *  - httpStatusForError() — код → HTTP-статус;
 *  - sendError() — «catch → JSON»: для INTERNAL_ERROR internals логируются
 *    серверно, клиенту уходит generic-сообщение (без утечки stack/paths);
 *  - apiErrorMiddleware() — express error-middleware: синхронные throw в
 *    роутерах дают JSON вместо HTML-500 от Express-default.ASYNC-rejection'ы
 *    express@4 автоматически не перехватывает — в async-роутерах нужен
 *    try/catch с sendError() (паттерн plan-utils/toolError сохраняется).
 */

import type { NextFunction, Request, Response, Router as ExpressRouter } from "express";
import { internalError, toErrorObject, type ErrorObject } from "./error-types";
import { createLogger } from "./logger";

const logger = createLogger("api");

/** HTTP-статус для кода ошибки ErrorObject. Неизвестный код → 500. */
export function httpStatusForError(code: string): number {
  switch (code) {
    case "VALIDATION_ERROR":
      return 400;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    default:
      return 500;
  }
}

interface ErrorLogContext {
  method?: string;
  url?: string;
}

/**
 * Единая точка «ошибка → JSON-ответ».
 * - Ошибки с прикладным кодом (VALIDATION_ERROR/NOT_FOUND/CONFLICT...) уходят
 *   клиенту целиком: {code, message, details}.
 * - INTERNAL_ERROR (в т.ч. произвольное исключение): internals логируются
 *   серверно, клиенту — generic-сообщение и код, без деталей исключения.
 */
export function sendError(res: Response, e: unknown, ctx?: ErrorLogContext): void {
  const err: ErrorObject = toErrorObject(e);
  if (httpStatusForError(err.code) === 500) {
    logger.error(
      `500 ${ctx?.method ?? "?"} ${ctx?.url ?? "?"}: ${err.message}`,
      e instanceof Error ? e : new Error(String(e)),
    );
    res.status(500).json(internalError("Внутренняя ошибка сервера"));
    return;
  }
  res
    .status(httpStatusForError(err.code))
    .json({ code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) });
}

/**
 * WP-R3d (N10): 500 с ПОНЯТНЫМ клиенту сообщением и internals только в логе.
 * Раньше роутеры клали String(e) в details 500-ответов — туда мог утекть путь
 * к файлу / errno / текст исключения. Здесь клиент получает {code: INTERNAL_ERROR,
 * message}, а исходная ошибка целиком уходит в серверный логгер.
 */
export function sendInternalError(res: Response, friendlyMessage: string, e: unknown, ctx?: ErrorLogContext): void {
  logger.error(
    `500 ${ctx?.method ?? "?"} ${ctx?.url ?? "?"}: ${friendlyMessage}`,
    e instanceof Error ? e : new Error(String(e)),
  );
  res.status(500).json(internalError(friendlyMessage));
}

/** Express error-middleware: синхронные throw (и next(err)) → JSON-контракт ошибок. */
export function apiErrorMiddleware(
  err: unknown,
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  if (res.headersSent) {
    next(err);
    return;
  }
  sendError(res, err, { method: req.method, url: req.originalUrl });
}

/**
 * Хвостовой страж роутера: `router.use(apiErrorMiddleware)` после всех
 * handler'ов — ловит sync-throw любого роута того же роутера (express@4
 * ищет error-layer внутри своего стека перед эскалацией наверх).
 */
export function withApiErrors(router: ExpressRouter): ExpressRouter {
  return router.use(apiErrorMiddleware);
}

/** Реэкспорт типа для удобства импорта из одного модуля. */
export type { ErrorObject };