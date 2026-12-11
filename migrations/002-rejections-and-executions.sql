ALTER TABLE approvalkit.approvals
  DROP CONSTRAINT approvals_state_check,
  ADD CONSTRAINT approvals_state_check
    CHECK (state IN ('pending', 'approved', 'rejected', 'revoked', 'consumed')),
  ADD COLUMN rejected_by text CHECK (length(rejected_by) BETWEEN 1 AND 256),
  ADD COLUMN rejected_at bigint,
  ADD COLUMN rejection_reason text CHECK (length(rejection_reason) BETWEEN 1 AND 1024),
  ADD COLUMN context_json text CHECK (octet_length(context_json) <= 8192),
  ADD COLUMN idempotency_key text CHECK (length(idempotency_key) BETWEEN 1 AND 256),
  ADD COLUMN business_key text CHECK (length(business_key) BETWEEN 1 AND 256),
  DROP CONSTRAINT approvals_check1,
  ADD CONSTRAINT approvals_pending_check
    CHECK (state != 'pending' OR (approved_at IS NULL AND rejected_at IS NULL AND revoked_at IS NULL AND consumed_at IS NULL)),
  ADD CONSTRAINT approvals_rejected_pair_check
    CHECK ((rejected_at IS NULL) = (rejected_by IS NULL)),
  ADD CONSTRAINT approvals_rejected_reason_check
    CHECK (rejection_reason IS NULL OR rejected_at IS NOT NULL),
  ADD CONSTRAINT approvals_rejected_state_check
    CHECK (state != 'rejected' OR (rejected_at IS NOT NULL AND approved_at IS NULL AND revoked_at IS NULL AND consumed_at IS NULL)),
  ADD CONSTRAINT approvals_non_rejected_check
    CHECK (state = 'rejected' OR rejected_at IS NULL);

CREATE UNIQUE INDEX approvals_tenant_actor_idempotency
  ON approvalkit.approvals (tenant, actor, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX approvals_tenant_state_created
  ON approvalkit.approvals (tenant, state, created_at DESC, id DESC);

CREATE INDEX approvals_tenant_created_desc
  ON approvalkit.approvals (tenant, created_at DESC, id DESC);

CREATE TABLE approvalkit.executions (
  id text PRIMARY KEY,
  approval_id text NOT NULL UNIQUE REFERENCES approvalkit.approvals (id),
  tenant text NOT NULL CHECK (length(tenant) BETWEEN 1 AND 256),
  actor text NOT NULL CHECK (length(actor) BETWEEN 1 AND 256),
  executor_id text NOT NULL CHECK (length(executor_id) BETWEEN 1 AND 256),
  tool text NOT NULL CHECK (length(tool) BETWEEN 1 AND 256),
  arguments_json text NOT NULL CHECK (octet_length(arguments_json) <= 65536),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  business_key text CHECK (length(business_key) BETWEEN 1 AND 256),
  provider_name text NOT NULL CHECK (length(provider_name) BETWEEN 1 AND 128),
  provider_idempotency_key text NOT NULL UNIQUE CHECK (length(provider_idempotency_key) BETWEEN 1 AND 256),
  status text NOT NULL CHECK (
    status IN (
      'queued',
      'dispatching',
      'succeeded',
      'failed_retryable',
      'failed_permanent',
      'uncertain',
      'reconciled_succeeded',
      'reconciled_aborted'
    )
  ),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 20),
  next_attempt_at bigint NOT NULL CHECK (next_attempt_at >= 0),
  lease_owner text CHECK (length(lease_owner) BETWEEN 1 AND 256),
  lease_expires_at bigint CHECK (lease_expires_at IS NULL OR lease_expires_at >= 0),
  provider_reference text CHECK (length(provider_reference) BETWEEN 1 AND 512),
  last_error_code text CHECK (length(last_error_code) BETWEEN 1 AND 128),
  last_error_message text CHECK (length(last_error_message) BETWEEN 1 AND 1024),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  updated_at bigint NOT NULL CHECK (updated_at >= created_at),
  completed_at bigint CHECK (completed_at IS NULL OR completed_at >= created_at),
  reconciled_by text CHECK (length(reconciled_by) BETWEEN 1 AND 256),
  reconciled_at bigint CHECK (reconciled_at IS NULL OR reconciled_at >= created_at),
  reconciliation_note text CHECK (length(reconciliation_note) BETWEEN 1 AND 1024),
  CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
  CHECK ((reconciled_by IS NULL) = (reconciled_at IS NULL)),
  CHECK (status != 'dispatching' OR lease_owner IS NOT NULL),
  CHECK (
    status NOT IN ('reconciled_succeeded', 'reconciled_aborted')
    OR (reconciled_by IS NOT NULL AND reconciliation_note IS NOT NULL)
  )
);

CREATE UNIQUE INDEX executions_active_business_key
  ON approvalkit.executions (tenant, tool, business_key)
  WHERE business_key IS NOT NULL
    AND status NOT IN ('failed_permanent', 'reconciled_aborted');

CREATE INDEX executions_runnable
  ON approvalkit.executions (next_attempt_at, id)
  WHERE status IN ('queued', 'failed_retryable');

CREATE INDEX executions_active_leases
  ON approvalkit.executions (lease_expires_at, id)
  WHERE status = 'dispatching';

CREATE INDEX executions_tenant_created_desc
  ON approvalkit.executions (tenant, created_at DESC, id DESC);

CREATE INDEX executions_tenant_status_created_desc
  ON approvalkit.executions (tenant, status, created_at DESC, id DESC);

CREATE TABLE approvalkit.execution_attempts (
  id text PRIMARY KEY,
  execution_id text NOT NULL REFERENCES approvalkit.executions (id),
  tenant text NOT NULL CHECK (length(tenant) BETWEEN 1 AND 256),
  attempt_number integer NOT NULL CHECK (attempt_number >= 1),
  worker_id text NOT NULL CHECK (length(worker_id) BETWEEN 1 AND 256),
  started_at bigint NOT NULL CHECK (started_at >= 0),
  finished_at bigint CHECK (finished_at IS NULL OR finished_at >= started_at),
  outcome text NOT NULL CHECK (
    outcome IN ('started', 'succeeded', 'failed_retryable', 'failed_permanent', 'uncertain')
  ),
  provider_reference text CHECK (length(provider_reference) BETWEEN 1 AND 512),
  http_status integer CHECK (http_status IS NULL OR (http_status BETWEEN 100 AND 599)),
  error_code text CHECK (length(error_code) BETWEEN 1 AND 128),
  error_message text CHECK (length(error_message) BETWEEN 1 AND 1024),
  UNIQUE (execution_id, attempt_number)
);

CREATE INDEX execution_attempts_execution_started
  ON approvalkit.execution_attempts (execution_id, attempt_number DESC);

CREATE TABLE approvalkit.audit_events (
  id text PRIMARY KEY,
  tenant text NOT NULL CHECK (length(tenant) BETWEEN 1 AND 256),
  approval_id text CHECK (length(approval_id) BETWEEN 1 AND 256),
  execution_id text CHECK (length(execution_id) BETWEEN 1 AND 256),
  event_type text NOT NULL CHECK (length(event_type) BETWEEN 1 AND 128),
  actor_id text NOT NULL CHECK (length(actor_id) BETWEEN 1 AND 256),
  actor_role text NOT NULL CHECK (length(actor_role) BETWEEN 1 AND 64),
  occurred_at bigint NOT NULL CHECK (occurred_at >= 0),
  details_json text NOT NULL CHECK (octet_length(details_json) <= 8192)
);

CREATE INDEX audit_events_tenant_occurred_desc
  ON approvalkit.audit_events (tenant, occurred_at DESC, id DESC);

CREATE INDEX audit_events_approval
  ON approvalkit.audit_events (tenant, approval_id, occurred_at DESC)
  WHERE approval_id IS NOT NULL;
