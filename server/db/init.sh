#!/bin/sh
# Runs once, as the Postgres superuser, when the database volume is first created.
# The app connects as `xgmem` (the name from before the rename to FlashMemory; kept so existing databases
# need no migration), a normal role (not superuser, no BYPASSRLS), so row-level security applies.
# On a managed Postgres (e.g. RDS), run the same SQL by hand.
set -e
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -v pw="${FLASHMEMORY_DB_PASSWORD:?FLASHMEMORY_DB_PASSWORD is required}" <<'SQL'
CREATE ROLE xgmem LOGIN PASSWORD :'pw';
CREATE DATABASE xgmem OWNER xgmem;
\connect xgmem
CREATE EXTENSION IF NOT EXISTS vector;
-- Separate database for `npm test`, so test organizations never land in the real one.
CREATE DATABASE xgmem_test OWNER xgmem;
\connect xgmem_test
CREATE EXTENSION IF NOT EXISTS vector;
SQL
