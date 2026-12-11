#!/usr/bin/env bash
set -euo pipefail

umask 077

: "${BACKUP_DUMP_FILE:?Set BACKUP_DUMP_FILE to the plaintext .dump file to verify}"
: "${ISOLATED_PG_URL:?Set ISOLATED_PG_URL to a disposable isolated PostgreSQL database URL}"

pg_restore --no-owner --no-acl --exit-on-error --dbname="$ISOLATED_PG_URL" "$BACKUP_DUMP_FILE"

psql "$ISOLATED_PG_URL" -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;
UPDATE approvalkit.approvals
SET state = 'revoked',
    revoked_at = floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
WHERE state IN ('pending', 'approved');
COMMIT;

SELECT state, count(*) FROM approvalkit.approvals GROUP BY state ORDER BY state;
SELECT status, count(*) FROM approvalkit.executions GROUP BY status ORDER BY status;
SQL

echo "Isolated restore verification succeeded and live restored approvals were invalidated"
