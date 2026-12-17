/** Хост, на котором слушает сервер. По умолчанию только localhost (защита от доступа из LAN). */
export const DEFAULT_BIND_HOST = "127.0.0.1";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** WP-B: является ли хост привязки loopback (от этого зависит режим auth — см. auth.ts). */
export function isLoopbackBindHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/**
 * Разрешает хост привязки из config.json.
 * Пустое/некорректное значение → DEFAULT_BIND_HOST ("127.0.0.1").
 * Чтобы открыть доступ из LAN, явно укажите `"host": "0.0.0.0"` в config.json.
 */
export function resolveBindHost(config: { host?: unknown }): string {
  if (typeof config.host === "string" && config.host.trim().length > 0) {
    return config.host.trim();
  }
  return DEFAULT_BIND_HOST;
}