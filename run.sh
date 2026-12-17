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

# Ротация лога с ПЕРЕСЧЁТОМ индексов (#22, добор #10): собираем ВСЕ существующие
# ротированные логи через glob $LOG_FILE.* (а не seq 1..MAX_LOGS — раньше файл
# server.log.7/.9 с индексом за окном никогда не сканировался и жил вечно),
# сортируем newest-first по ЧИСЛОВОМУ индексу и перенумеровываем в .1..MAX_LOGS.
# Temp-суффиксы (.rot.PID от прерванной ротации) в выборку не попадают.
# ROTATION-START (блок вынесен под маркер для симуляционных тестов в /tmp)
LOG_FILE="$ROOT/server.log"
MAX_LOGS=5
# Cleanup .rot.PID-хвостов от УБИТЫХ ротаций (#8): mv атомарен по файлу, но
# убитый посреди блока процесс оставляет часть временных файлов с суффиксом
# .rot.<PID> — в обеих формах: «server.log.rot.PID» (первый проход mv самого
# лога) и «server.log.N.rot.PID». Живой процесс такие хвосты не создаёт
# (ротация — миллисекунды на старте, и свои .rot.$$ она сама выкидывает в
# конце), поэтому marker-based фильтр (regex по хвосту, как в основном
# glob'е ниже) — удаляем ВСЕ такие файлы, чужие .bak/.tmp не трогаем.
shopt -s nullglob
for f in "$LOG_FILE".*; do
  suf="${f#"$LOG_FILE".}"
  [[ "$suf" =~ ^(rot\.[0-9]+|[0-9]+\.rot\.[0-9]+)$ ]] && rm -f "$f"
done
shopt -u nullglob
if [ -f "$LOG_FILE" ]; then
  shopt -s nullglob
  # Отбираем только ТОЧНЫЕ имена server.log.<число>: любой прочий хвост
  # (.rot.1234, .bak и т.п.) отсеивается regex'ом — temp-файлы не трогаем.
  filtered=()
  for f in "$LOG_FILE".*; do
    suf="${f#"$LOG_FILE".}"
    [[ "$suf" =~ ^[0-9]+$ ]] && filtered+=("$f")
  done
  shopt -u nullglob
  # Newest-first = по возрастанию числового индекса. Сортировка ЧИСЛОВАЯ
  # (sort -n), а не лексикографическая: иначе «.10» встал бы раньше «.9».
  # set -u в bash ≥4.4 переживает разворот пустого массива, но для переносимости
  # с ветками на «сыром» ${arr[@]} проверяем длину явно: тело сортировки
  # исполняем только если filtered непуст.
  ordered=("$LOG_FILE")
  if [ "${#filtered[@]}" -gt 0 ]; then
    while IFS=$'\t' read -r _idx path; do
      ordered+=("$path")
    done < <(for f in "${filtered[@]}"; do printf '%s\t%s\n' "${f##*.}" "$f"; done | sort -t$'\t' -k1,1n)
  fi
  total=${#ordered[@]}
  # Окно хранения: максимум MAX_LOGS нумерованных логов (старейшая — за окном — отбрасывается)
  keep=$(( total < MAX_LOGS ? total : MAX_LOGS ))
  # Два прохода через временные имена — чтобы перенумерация не затирала файлы на ходу
  # (имя выкинутого log.5 может совпасть с целевым именем свежего .5 — поэтому
  # временное имя получают ВСЕ файлы, удаление — только по временным именам)
  sfx=".rot.$$"
  tmps=()
  j=0
  while [ "$j" -lt "$total" ]; do
    mv "${ordered[$j]}" "${ordered[$j]}$sfx"
    tmps+=("${ordered[$j]}$sfx")
    j=$((j + 1))
  done
  j=0
  while [ "$j" -lt "$keep" ]; do
    mv "${tmps[$j]}" "$LOG_FILE.$((j + 1))"
    j=$((j + 1))
  done
  # Вычистка лишнего: всё, что не влезло в окно (включая stale-индексы из дыр)
  if [ "$total" -gt "$keep" ]; then
    for f in "${tmps[@]:$keep}"; do rm -f "$f"; done
  fi
fi
# ROTATION-END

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
