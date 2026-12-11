# ApprovalKit

Action-bound, expiring, single-use approvals for AI agent workflows.

A TypeScript library backed by PostgreSQL for production. Bind approval to the tenant, actor, tool, and exact action arguments; review it, then atomically consume it before execution. The host owns authentication, reviewer authorization, business validation, and execution recovery.

## Integration

Requires Node.js 26 and PostgreSQL 16 or newer. Apply the versioned migrations with a separate migration credential before starting consumers.

```ts
import { Pool } from 'pg';
import { ApprovalKit } from '@koreshield/approvalkit';
import { PostgresApprovalStore } from '@koreshield/approvalkit/postgres';

const connectionString = process.env.APPROVALKIT_DATABASE_URL;
if (!connectionString) throw new Error('APPROVALKIT_DATABASE_URL is required');
const pool = new Pool({
  connectionString,
  max: 5,
  connectionTimeoutMillis: 5000,
  application_name: 'approvalkit-host',
});
const kit = new ApprovalKit(new PostgresApprovalStore(pool));
```

Attach the host's error reporting to the pool's `error` event and close the pool during shutdown. Configure certificate-verified TLS when connecting across hosts. Use private database networking and a runtime credential without schema ownership.

Call `request`, authorize the reviewer before `approve`, and call `consume` with the exact action before dispatch. Execute the returned immutable argument snapshot. A successful claim does not guarantee exactly-once provider execution; persist an execution ledger and provider idempotency key.

## Validation

```sh
npm ci --ignore-scripts
npm run check
npm run test:postgres
```

The PostgreSQL suite requires `APPROVALKIT_TEST_DATABASE_URL` pointing to an isolated test database with administrative test permissions. It never falls back to SQLite. With local PostgreSQL binaries, `npm run test:postgres:local` creates and cleans up an isolated server; set `PG_BIN` if those binaries are not on PATH. CI runs the database suite against PostgreSQL.

`npm run migrate` uses `APPROVALKIT_MIGRATION_DATABASE_URL`. `npm run demo` exercises PostgreSQL using a migrated `APPROVALKIT_DEMO_DATABASE_URL`, retains a labeled example approval, and calls no refund provider. SQLite is available through the optional `./sqlite` entry point and `npm run demo:sqlite` for local use.

Read the [approval and recovery contract](docs/architecture/approval-contract.md), [production storage decision](docs/architecture/ADR-003-production-postgres.md), and [contribution terms](CONTRIBUTING.md). License selection remains pending; no package has been published.
