# ADR-004: Production service, durable execution ledger, and review console

## Status

Accepted. Implemented and verified locally against PostgreSQL 16 and a contract-tested Stripe refund server. Live provider sandbox execution and production host deployment remain pending owner credentials and deployment authorization.

## Context

The core ApprovalKit library guarantees at-most-once approval consumption against PostgreSQL. On its own, a library does not enforce caller authentication, role authorization, tool allowlists, business-argument validation, human review workflows, or durable execution recovery.

Separating approval consumption from external tool dispatch creates a failure window. If a process crashes after committing consumption and before calling an external provider, or after a provider accepts a request and before the caller records the receipt, the grant is spent and the external outcome may be unknown.

## Decision

Wrap the standalone core library in a versioned HTTP service (`/v1/...`), a PostgreSQL execution ledger with a transactional outbox worker, a pluggable provider boundary, and an accessible Reviewer and Operator console served from `public/`. Keep the core library independently usable.

### Authentication and authorization

Derive tenant, actor, and roles exclusively from verified credentials (SHA-256 hashed API tokens compared in constant time, or HS256-signed session JWTs with `iss`, `aud`, `exp`, and `nbf` verification). Never accept tenant, actor, or reviewer identity from JSON request bodies.

Enforce explicit roles: `requester` creates approvals for its own actor; `reviewer` inspects, approves, rejects, and revokes approvals within its tenant; `executor` claims approved actions for dispatch; `operator` inspects executions and audit logs and performs manual reconciliation. By default, a requester cannot approve its own action.

### Tool allowlist and business uniqueness

Require every approval request and execution claim to match a registered versioned tool schema (`stripe.refund.v1`, `webhook.dispatch.v1`). Reject unknown tools and unknown argument properties. Derive a deterministic `business_key` from validated business arguments and enforce a partial unique index on active or completed executions (`executions_active_business_key`) so two separate approvals cannot execute the same business operation twice.

### Rejection state and request idempotency

Extend `approvalkit.approvals` in migration `002-rejections-and-executions.sql` with a `rejected` terminal state (`rejected_by`, `rejected_at`, `rejection_reason`), bounded optional `context_json` for reviewer display (excluded from the action digest), and optional `(tenant, actor, idempotency_key)` uniqueness so safe client retries return the original request while conflicting payloads return HTTP 409.

### Atomic claim and transactional outbox

When an executor calls `POST /v1/approvals/:id/execute`, execute approval consumption and insertion into `approvalkit.executions` in one PostgreSQL transaction. Copy `arguments_json` from the locked approved row into the execution snapshot. If the business-key unique index rejects a duplicate operation, the transaction rolls back and the approval is not consumed.

Each execution receives a durable `provider_idempotency_key` (`ak_<approval_id>`). Background workers claim runnable rows (`queued` or `failed_retryable` with `next_attempt_at <= now`) using `FOR UPDATE SKIP LOCKED`, record a `started` row in `approvalkit.execution_attempts`, and dispatch through the registered `ExecutionProvider`.

### Failure classification and reconciliation

Classify provider outcomes explicitly:

- `succeeded`: provider returned a durable reference.
- `failed_retryable`: definite transient error (such as HTTP 429 or 503); retried with backoff up to `max_attempts`, then moved to `uncertain`.
- `failed_permanent`: definite non-retryable rejection (such as HTTP 400 or 402).
- `uncertain`: ambiguous outcome (HTTP 500, network timeout, malformed response, or expired worker lease during `dispatching`).

Never reset a consumed approval to an executable state to retry execution. Operators with the `operator` role reconcile `uncertain` or `failed_permanent` executions via `POST /v1/executions/:id/reconcile` (`retry_dispatch` reusing the original `provider_idempotency_key`, `mark_succeeded` with a verified provider reference, or `mark_aborted` with an audit note).

### Audit trail and runtime privileges

Record lifecycle and execution transitions in an append-only `approvalkit.audit_events` table. Grant the runtime PostgreSQL role `SELECT, INSERT, UPDATE` on `approvals`, `executions`, and `execution_attempts`, and `SELECT, INSERT` only on `audit_events`. Grant no `DELETE` or DDL privileges to the runtime role.

## Consequences

- Consuming an approval and queuing execution are atomic in PostgreSQL, eliminating split-brain between grant consumption and outbox scheduling.
- External execution remains at-least-once/reconciled rather than magically exactly-once; duplicate prevention relies on both the `business_key` index and the provider's idempotency retention window (24 hours for Stripe `Idempotency-Key`).
- The service runs as a single Node.js 26 process with zero framework dependencies beyond `pg`, reducing supply-chain exposure while serving both the versioned JSON API and the static Reviewer/Operator console.

## Validation

- Provider contract tests verify Stripe form encoding, `Idempotency-Key` reuse, HTTP 200/402/429/500 handling, timeout classification, and Webhook HMAC-SHA256 signing.
- PostgreSQL end-to-end tests verify authentication, RBAC, tenant isolation, self-approval denial, request idempotency, business-key deduplication, worker retries, lease-expiry reaping, operator reconciliation, log redaction, and runtime role privilege restrictions.
- Browser verification exercises the Reviewer and Operator console across desktop and mobile viewports.
