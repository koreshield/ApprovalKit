CREATE TABLE approvalkit.approvals (
  id text PRIMARY KEY,
  tenant text NOT NULL CHECK (length(tenant) BETWEEN 1 AND 256),
  actor text NOT NULL CHECK (length(actor) BETWEEN 1 AND 256),
  tool text NOT NULL CHECK (length(tool) BETWEEN 1 AND 256),
  arguments_json text NOT NULL CHECK (octet_length(arguments_json) <= 65536),
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('pending', 'approved', 'revoked', 'consumed')),
  created_at bigint NOT NULL CHECK (created_at >= 0),
  expires_at bigint NOT NULL CHECK (expires_at > created_at),
  approved_by text CHECK (length(approved_by) BETWEEN 1 AND 256),
  approved_at bigint,
  revoked_at bigint,
  consumed_at bigint,
  CHECK ((approved_at IS NULL) = (approved_by IS NULL)),
  CHECK (state != 'pending' OR (approved_at IS NULL AND revoked_at IS NULL AND consumed_at IS NULL)),
  CHECK (state != 'approved' OR (approved_at IS NOT NULL AND revoked_at IS NULL AND consumed_at IS NULL)),
  CHECK (state != 'revoked' OR (revoked_at IS NOT NULL AND consumed_at IS NULL)),
  CHECK (state != 'consumed' OR (approved_at IS NOT NULL AND consumed_at IS NOT NULL AND revoked_at IS NULL))
);
CREATE INDEX approvals_tenant_created ON approvalkit.approvals (tenant, created_at, id);
CREATE INDEX approvals_live_expiry ON approvalkit.approvals (expires_at) WHERE state IN ('pending', 'approved');
