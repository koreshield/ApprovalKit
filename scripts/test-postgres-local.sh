#!/usr/bin/env bash
set -euo pipefail
repo_root=$(cd "$(dirname "$0")/.." && pwd)
cd "$repo_root"
pg_bin=${PG_BIN:-$(dirname "$(command -v initdb)")}
mkdir -p .local
cluster=$(mktemp -d "$repo_root/.local/postgres.XXXXXX")
cleanup() {
  "$pg_bin/pg_ctl" -D "$cluster/data" -m fast -w stop >/dev/null 2>&1 || true
  rm -rf "$cluster"
}
trap cleanup EXIT
port=$(node --input-type=module -e 'import net from "node:net"; const server = net.createServer(); server.listen(0,"127.0.0.1",()=>{ console.log(server.address().port); server.close(); });')
"$pg_bin/initdb" -D "$cluster/data" --auth=trust --username=approvalkit_test --no-locale --encoding=UTF8 >"$cluster/init.log"
"$pg_bin/pg_ctl" -D "$cluster/data" -l "$cluster/server.log" -o "-h 127.0.0.1 -p $port -k $cluster" -w start
export APPROVALKIT_TEST_DATABASE_URL="postgresql://approvalkit_test@127.0.0.1:$port/postgres"
npm run test:postgres
APPROVALKIT_DEMO_DATABASE_URL="$APPROVALKIT_TEST_DATABASE_URL" npm run demo
