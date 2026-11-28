#!/usr/bin/env bash
# Dev helper: applies prisma/migrations/*/migration.sql in order to a scratch database.
# Usage: scripts/apply-migrations.sh <dbname>   (uses PGHOST/PGPORT/PGUSER, defaults below)
set -euo pipefail
DB="${1:?database name}"
export PGHOST="${PGHOST:-127.0.0.1}" PGPORT="${PGPORT:-54329}" PGUSER="${PGUSER:-postgres}"
psql -X -q -d postgres -c "DROP DATABASE IF EXISTS \"$DB\" WITH (FORCE)" -c "CREATE DATABASE \"$DB\""
for f in "$(dirname "$0")"/../prisma/migrations/*/migration.sql; do
  echo "applying ${f#*migrations/}"
  psql -X -q -v ON_ERROR_STOP=1 -d "$DB" -f "$f"
done
