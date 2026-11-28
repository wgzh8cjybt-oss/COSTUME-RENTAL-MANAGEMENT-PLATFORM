#!/usr/bin/env bash
# Throw-away local PostgreSQL for tests and development (no Docker needed).
# Usage: scripts/dev-pg.sh [start|stop|status]
# Port 54329, trust auth on 127.0.0.1 only. NEVER keep real data in this cluster.
# Overrides: PG_DEV_HOME (data dir), PG_DEV_PORT, PG_BIN (directory with initdb/pg_ctl).
set -euo pipefail

PG_DEV_HOME="${PG_DEV_HOME:-/var/lib/postgresql/costume-test}"
PG_DEV_PORT="${PG_DEV_PORT:-54329}"
PG_BIN="${PG_BIN:-$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1)}"

# PostgreSQL refuses to run as root, so inside a root container we switch to the postgres user.
run() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }

case "${1:-start}" in
  start)
    if "$PG_BIN/pg_isready" -q -h 127.0.0.1 -p "$PG_DEV_PORT"; then
      echo "already running on :$PG_DEV_PORT"; exit 0
    fi
    if [ "$(id -u)" = 0 ]; then
      install -d -o postgres -g postgres -m 700 "$PG_DEV_HOME" "$PG_DEV_HOME/sock"
    else
      mkdir -p -m 700 "$PG_DEV_HOME/sock"
    fi
    [ -d "$PG_DEV_HOME/data" ] || run "$PG_BIN/initdb" -D "$PG_DEV_HOME/data" -A trust -E UTF8 --locale=C >/dev/null
    run "$PG_BIN/pg_ctl" -D "$PG_DEV_HOME/data" -l "$PG_DEV_HOME/pg.log" -w \
      -o "-p $PG_DEV_PORT -k $PG_DEV_HOME/sock -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c full_page_writes=off" start
    ;;
  stop)
    run "$PG_BIN/pg_ctl" -D "$PG_DEV_HOME/data" -m fast stop
    ;;
  status)
    "$PG_BIN/pg_isready" -h 127.0.0.1 -p "$PG_DEV_PORT"
    ;;
  *)
    echo "usage: $0 [start|stop|status]" >&2; exit 2
    ;;
esac
