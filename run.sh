#!/bin/bash
# Запуск сервера multiagents с синхронизацией компонентов в node_modules.
#
# Контракт (не ломать — см. AGENTS.md):
#   - блокирующий запуск; ждёт старта сервера и печатает «✅ Сервер успешно запущен»
#   - синхронизация plan-manager через npm link до старта
#   - сервер живёт после закрытия терминала (nohup)
# Гигиена (WP-H):
#   - лог не затирается: ротация server.log -> server.log.1..5 перед каждым запуском
#   - остановка старых процессов сужена до этого репозитория (PID-file + pkill по пути)

set -e
ROOT="$(cd "$(dirname "$0")" && pwd)"
PID_FILE="/tmp/multiagents-server-$(basename "$ROOT").pid"

# Останавливаем существующие процессы сервера ТОЛЬКО этого репозитория:
# 1) точечный kill по PID-file; 2) фолбэк pkill по паттерну с путём репозитория
#    (cmdline tsx-процесса содержит абсолютный путь $ROOT/node_modules/tsx/...).
echo "⏹ Остановка старых процессов..."
if [ -f "$PID_FILE" ]; then
  OLD_PID="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
fi
pkill -f "$ROOT.*tsx.*src/index.ts" 2>/dev/null || true
sleep 2

echo "🔗 Синхронизация компонента plan-manager..."
cd "$ROOT/components/plan-manager" && npm link 2>/dev/null | tail -1
cd "$ROOT/server" && npm link @multiagents/plan-manager 2>/dev/null | tail -1

echo "✅ Компоненты синхронизированы"
echo "🚀 Запуск сервера на http://localhost:3000..."

# Ротация лога с нумерацией (server.log -> .1 -> ... -> .5), без затирания истории
LOG_FILE="$ROOT/server.log"
MAX_LOGS=5
if [ -f "$LOG_FILE" ]; then
  i=$((MAX_LOGS - 1))
  while [ "$i" -ge 1 ]; do
    [ -f "$LOG_FILE.$i" ] && mv "$LOG_FILE.$i" "$LOG_FILE.$((i + 1))"
    i=$((i - 1))
  done
  mv "$LOG_FILE" "$LOG_FILE.1"
fi

# Запуск через nohup — сервер не остановится при закрытии терминала
cd "$ROOT/server" && nohup npx tsx src/index.ts > "$LOG_FILE" 2>&1 &
SERVER_PID=$!
echo "$SERVER_PID" > "$PID_FILE"
echo "📋 PID: $SERVER_PID"

# Ждём пока сервер начнёт слушать порт (до 30 секунд)
echo "⏳ Ожидание запуска сервера..."
for i in {1..30}; do
  if curl -s http://localhost:3000/api/agents > /dev/null 2>&1; then
    echo "✅ Сервер успешно запущен на http://localhost:3000"
    exit 0
  fi
  sleep 1
done

echo "❌ Сервер не запустился в течение 30 секунд"
tail -20 "$LOG_FILE"
exit 1
