# ApprovalKit

Action-bound, expiring, revocable, single-use approvals for AI agent workflows.

ApprovalKit provides both an independently usable TypeScript library and a complete PostgreSQL-backed service, durable execution ledger, outbox worker, provider adapter boundary, and Reviewer and Operator console.

## Components

- **Core library** (`@koreshield/approvalkit`, `./postgres`, `./sqlite`, `./migrate`): binds tenant, actor, tool, and canonical JSON arguments with SHA-256, and enforces atomic request, approve, reject, revoke, and single-use consumption transitions.
- **Execution ledger and worker** (`@koreshield/approvalkit/execution`): consumes an approved action and inserts an execution outbox record in one PostgreSQL transaction, prevents business-level duplicates, dispatches via `FOR UPDATE SKIP LOCKED`, records attempts and provider references, reaps expired worker leases to `uncertain`, and supports operator reconciliation without resetting consumed grants.
- **Authenticated HTTP service and UI** (`@koreshield/approvalkit/service`, `public/`): versioned `/v1/...` API with API-token and HS256 JWT authentication, role-based authorization (`requester`, `reviewer`, `executor`, `operator`), separation of duties, versioned tool allowlist (`stripe.refund.v1`, `webhook.dispatch.v1`), request idempotency, rate limiting, redacted JSON logs, `/healthz`, `/readyz`, and a responsive Reviewer and Operator console.
- **Provider adapters** (`@koreshield/approvalkit/providers`): `StripeRefundProvider` (`POST /v1/refunds` with `Idempotency-Key`) and `WebhookExecutionProvider` (HTTPS-only with HMAC-SHA256 signatures).

## Library integration

Requires Node.js 26 and PostgreSQL 16 or newer. Apply versioned migrations (`001`, `002`) with a separate migration credential before starting consumers.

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

## Running the service

Configure `APPROVALKIT_DATABASE_URL` (runtime credential without DDL or `DELETE` privileges), `APPROVALKIT_API_TOKENS_JSON` or `APPROVALKIT_JWT_SECRET`, and any provider credentials (`STRIPE_SECRET_KEY`, `APPROVALKIT_WEBHOOK_TARGETS_JSON`), then run:

```sh
npm run migrate
npm start
```

Container deployment configuration and encrypted Cloudflare R2 backup and isolated restore verification scripts live under `Dockerfile` and `deploy/`.

## Validation

```sh
npm ci --ignore-scripts
npm run check
npm run test:postgres:local
```

The PostgreSQL suite requires `APPROVALKIT_TEST_DATABASE_URL` pointing to an isolated test database with administrative test permissions, or `npm run test:postgres:local` with local PostgreSQL 16 binaries (`PG_BIN`).

Read the [approval and recovery contract](docs/architecture/approval-contract.md), [production PostgreSQL decision](docs/architecture/ADR-003-production-postgres.md), [service and execution ledger decision](docs/architecture/ADR-004-service-and-execution-ledger.md), and [contribution terms](CONTRIBUTING.md). License selection remains pending; no package has been published.
