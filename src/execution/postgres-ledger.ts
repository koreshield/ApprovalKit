import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { boundedText, canonicalizeContext, identifier, InvalidInputError } from '../canonical.js';
import { bindAction } from '../index.js';
import { decode, decodeCursor, encodeCursor } from '../record.js';
import type {
  AttemptOutcome,
  AuditEvent,
  AuditPage,
  ClaimedWork,
  ClaimExecutionInput,
  ClaimExecutionResult,
  Execution,
  ExecutionAttempt,
  ExecutionPage,
  ExecutionStatus,
  ListAuditQuery,
  ListExecutionsQuery,
  ProviderExecutionResult,
  ReconcileCommand,
  ReconcileResult,
} from './types.js';

export interface PostgresLedgerOptions {
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
  readonly baseRetryDelayMs?: number;
}

function asNumber(value: unknown): number {
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) value = Number(value);
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Invalid stored integer');
  }
  return value;
}

function asNullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : asNumber(value);
}

function asText(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid stored text');
  return value;
}

function asNullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : asText(value);
}

const VALID_STATUSES: ReadonlySet<string> = new Set<ExecutionStatus>([
  'queued',
  'dispatching',
  'succeeded',
  'failed_retryable',
  'failed_permanent',
  'uncertain',
  'reconciled_succeeded',
  'reconciled_aborted',
]);

const VALID_OUTCOMES: ReadonlySet<string> = new Set<AttemptOutcome>([
  'started',
  'succeeded',
  'failed_retryable',
  'failed_permanent',
  'uncertain',
]);

function asExecutionStatus(value: unknown): ExecutionStatus {
  if (typeof value === 'string' && VALID_STATUSES.has(value)) {
    return value as ExecutionStatus;
  }
  throw new Error('Invalid execution status');
}

function asAttemptOutcome(value: unknown): AttemptOutcome {
  if (typeof value === 'string' && VALID_OUTCOMES.has(value)) {
    return value as AttemptOutcome;
  }
  throw new Error('Invalid attempt outcome');
}

function decodeExecution(row: Record<string, unknown>): Execution {
  return Object.freeze({
    id: asText(row.id),
    approvalId: asText(row.approval_id),
    tenant: asText(row.tenant),
    actor: asText(row.actor),
    executorId: asText(row.executor_id),
    tool: asText(row.tool),
    canonicalArguments: asText(row.arguments_json),
    digest: asText(row.digest),
    businessKey: asNullableText(row.business_key),
    providerName: asText(row.provider_name),
    providerIdempotencyKey: asText(row.provider_idempotency_key),
    status: asExecutionStatus(row.status),
    attemptCount: asNumber(row.attempt_count),
    maxAttempts: asNumber(row.max_attempts),
    nextAttemptAt: asNumber(row.next_attempt_at),
    leaseOwner: asNullableText(row.lease_owner),
    leaseExpiresAt: asNullableNumber(row.lease_expires_at),
    providerReference: asNullableText(row.provider_reference),
    lastErrorCode: asNullableText(row.last_error_code),
    lastErrorMessage: asNullableText(row.last_error_message),
    createdAt: asNumber(row.created_at),
    updatedAt: asNumber(row.updated_at),
    completedAt: asNullableNumber(row.completed_at),
    reconciledBy: asNullableText(row.reconciled_by),
    reconciledAt: asNullableNumber(row.reconciled_at),
    reconciliationNote: asNullableText(row.reconciliation_note),
  });
}

function decodeAttempt(row: Record<string, unknown>): ExecutionAttempt {
  return Object.freeze({
    id: asText(row.id),
    executionId: asText(row.execution_id),
    tenant: asText(row.tenant),
    attemptNumber: asNumber(row.attempt_number),
    workerId: asText(row.worker_id),
    startedAt: asNumber(row.started_at),
    finishedAt: asNullableNumber(row.finished_at),
    outcome: asAttemptOutcome(row.outcome),
    providerReference: asNullableText(row.provider_reference),
    httpStatus: asNullableNumber(row.http_status),
    errorCode: asNullableText(row.error_code),
    errorMessage: asNullableText(row.error_message),
  });
}

function decodeAudit(row: Record<string, unknown>): AuditEvent {
  return Object.freeze({
    id: asText(row.id),
    tenant: asText(row.tenant),
    approvalId: asNullableText(row.approval_id),
    executionId: asNullableText(row.execution_id),
    eventType: asText(row.event_type),
    actorId: asText(row.actor_id),
    actorRole: asText(row.actor_role),
    occurredAt: asNumber(row.occurred_at),
    detailsJson: asText(row.details_json),
  });
}

function isPgUniqueViolation(error: unknown, constraint: string): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const pgError = error as { code?: unknown; constraint?: unknown };
  return pgError.code === '23505' && pgError.constraint === constraint;
}

function truncateText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen);
}

export class PostgresExecutionLedger {
  readonly #pool: Pool;
  readonly #lockTimeout: number;
  readonly #statementTimeout: number;
  readonly #baseRetryDelayMs: number;

  constructor(pool: Pool, options: PostgresLedgerOptions = {}) {
    this.#pool = pool;
    this.#lockTimeout = options.lockTimeoutMs ?? 5000;
    this.#statementTimeout = options.statementTimeoutMs ?? 10000;
    this.#baseRetryDelayMs = options.baseRetryDelayMs ?? 2000;
    for (const timeout of [this.#lockTimeout, this.#statementTimeout]) {
      if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000) {
        throw new Error('Timeouts must be integers between 1 and 60000 milliseconds');
      }
    }
  }

  async #transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    let broken = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query(
        `SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true),
        set_config('idle_in_transaction_session_timeout', $2, true), set_config('synchronous_commit', 'on', true)`,
        [`${this.#lockTimeout}ms`, `${this.#statementTimeout}ms`],
      );
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { broken = true; }
      throw error;
    } finally { client.release(broken); }
  }

  async #insertAudit(
    client: PoolClient,
    params: {
      readonly tenant: string;
      readonly approvalId: string | null;
      readonly executionId: string | null;
      readonly eventType: string;
      readonly actorId: string;
      readonly actorRole: string;
      readonly details: Record<string, unknown>;
    },
  ): Promise<void> {
    const detailsJson = canonicalizeContext(params.details);
    await client.query(
      `INSERT INTO approvalkit.audit_events
        (id, tenant, approval_id, execution_id, event_type, actor_id, actor_role, occurred_at, details_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint, $8)`,
      [
        randomUUID(),
        params.tenant,
        params.approvalId,
        params.executionId,
        params.eventType,
        params.actorId,
        params.actorRole,
        detailsJson,
      ],
    );
  }

  async recordAuditEvent(params: {
    readonly tenant: string;
    readonly approvalId: string | null;
    readonly executionId: string | null;
    readonly eventType: string;
    readonly actorId: string;
    readonly actorRole: string;
    readonly details: Record<string, unknown>;
  }): Promise<void> {
    await this.#transaction(async (client) => {
      await this.#insertAudit(client, params);
    });
  }

  async claimAndSchedule(input: ClaimExecutionInput): Promise<ClaimExecutionResult> {
    const approvalId = identifier(input.approvalId, 'approvalId');
    const executorId = identifier(input.executorId, 'executorId');
    const providerName = boundedText(input.providerName, 'providerName', 128);
    const businessKey = input.businessKey !== null ? identifier(input.businessKey, 'businessKey') : null;
    const maxAttempts = input.maxAttempts ?? 3;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
      throw new InvalidInputError('maxAttempts must be an integer between 1 and 20');
    }
    const binding = bindAction(input.action);

    try {
      return await this.#transaction(async (client) => {
        const locked = await client.query(
          'SELECT id FROM approvalkit.approvals WHERE id = $1 AND tenant = $2 FOR UPDATE',
          [approvalId, binding.tenant],
        );
        if (locked.rowCount === 0) {
          return { ok: false, reason: 'denied' } as const;
        }
        const consumed = await client.query<Record<string, unknown>>(
          `WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)
          UPDATE approvalkit.approvals
          SET state = 'consumed', consumed_at = time.now
          FROM time
          WHERE id = $1 AND tenant = $2 AND state = 'approved'
            AND digest = $3 AND expires_at > time.now AND approved_at <= time.now
          RETURNING approvals.*`,
          [approvalId, binding.tenant, binding.digest],
        );
        const approvalRow = consumed.rows[0];
        if (!approvalRow) {
          return { ok: false, reason: 'denied' } as const;
        }
        const approval = decode(approvalRow);
        const executionId = randomUUID();
        const providerIdempotencyKey = `ak_${approval.id}`;
        const effectiveBusinessKey = businessKey ?? approval.businessKey;
        const insertedExecution = await client.query<Record<string, unknown>>(
          `WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)
          INSERT INTO approvalkit.executions (
            id, approval_id, tenant, actor, executor_id, tool, arguments_json, digest,
            business_key, provider_name, provider_idempotency_key, status,
            attempt_count, max_attempts, next_attempt_at, created_at, updated_at
          )
          SELECT
            $1, $2, $3, $4, $5, $6, $7, $8,
            $9, $10, $11, 'queued',
            0, $12, time.now, time.now, time.now
          FROM time
          RETURNING *`,
          [
            executionId,
            approval.id,
            approval.tenant,
            approval.actor,
            executorId,
            approval.tool,
            approval.canonicalArguments,
            approval.digest,
            effectiveBusinessKey,
            providerName,
            providerIdempotencyKey,
            maxAttempts,
          ],
        );
        const executionRow = insertedExecution.rows[0];
        if (!executionRow) throw new Error('Inserted execution missing');
        const execution = decodeExecution(executionRow);

        await this.#insertAudit(client, {
          tenant: approval.tenant,
          approvalId: approval.id,
          executionId: execution.id,
          eventType: 'approval.consumed',
          actorId: executorId,
          actorRole: 'executor',
          details: { tool: approval.tool, providerName, providerIdempotencyKey },
        });
        await this.#insertAudit(client, {
          tenant: approval.tenant,
          approvalId: approval.id,
          executionId: execution.id,
          eventType: 'execution.queued',
          actorId: executorId,
          actorRole: 'executor',
          details: { tool: approval.tool, providerName, maxAttempts },
        });

        return { ok: true, approval, execution } as const;
      });
    } catch (error) {
      if (isPgUniqueViolation(error, 'executions_active_business_key')) {
        return { ok: false, reason: 'duplicate_business_key' };
      }
      throw error;
    }
  }

  async claimNextRunnable(workerId: string, leaseDurationMs: number): Promise<ClaimedWork | null> {
    const safeWorkerId = identifier(workerId, 'workerId');
    if (!Number.isSafeInteger(leaseDurationMs) || leaseDurationMs < 1000 || leaseDurationMs > 300_000) {
      throw new InvalidInputError('leaseDurationMs must be between 1000 and 300000');
    }

    return this.#transaction(async (client) => {
      const candidate = await client.query<{ id: string }>(
        `SELECT id FROM approvalkit.executions
         WHERE status IN ('queued', 'failed_retryable')
           AND next_attempt_at <= floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
         ORDER BY next_attempt_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1`,
      );
      const id = candidate.rows[0]?.id;
      if (!id) return null;

      const updated = await client.query<Record<string, unknown>>(
        `WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)
        UPDATE approvalkit.executions
        SET status = 'dispatching',
            attempt_count = attempt_count + 1,
            lease_owner = $2,
            lease_expires_at = time.now + $3::bigint,
            updated_at = time.now
        FROM time
        WHERE id = $1
        RETURNING executions.*`,
        [id, safeWorkerId, leaseDurationMs],
      );
      const executionRow = updated.rows[0];
      if (!executionRow) throw new Error('Claimed execution missing');
      const execution = decodeExecution(executionRow);

      const attemptResult = await client.query<Record<string, unknown>>(
        `INSERT INTO approvalkit.execution_attempts
          (id, execution_id, tenant, attempt_number, worker_id, started_at, outcome)
         VALUES ($1, $2, $3, $4, $5, $6, 'started')
         RETURNING *`,
        [
          randomUUID(),
          execution.id,
          execution.tenant,
          execution.attemptCount,
          safeWorkerId,
          execution.updatedAt,
        ],
      );
      const attemptRow = attemptResult.rows[0];
      if (!attemptRow) throw new Error('Inserted execution attempt missing');
      const attempt = decodeAttempt(attemptRow);

      await this.#insertAudit(client, {
        tenant: execution.tenant,
        approvalId: execution.approvalId,
        executionId: execution.id,
        eventType: 'execution.attempt_started',
        actorId: safeWorkerId,
        actorRole: 'worker',
        details: { attemptNumber: execution.attemptCount, providerName: execution.providerName },
      });

      return Object.freeze({ execution, attempt });
    });
  }

  async recordAttemptOutcome(
    executionId: string,
    attemptId: string,
    workerId: string,
    result: ProviderExecutionResult,
  ): Promise<Execution | null> {
    const safeExecutionId = identifier(executionId, 'executionId');
    const safeAttemptId = identifier(attemptId, 'attemptId');
    const safeWorkerId = identifier(workerId, 'workerId');

    return this.#transaction(async (client) => {
      const locked = await client.query<Record<string, unknown>>(
        `SELECT * FROM approvalkit.executions
         WHERE id = $1 AND status = 'dispatching' AND lease_owner = $2
         FOR UPDATE`,
        [safeExecutionId, safeWorkerId],
      );
      const existingRow = locked.rows[0];
      if (!existingRow) return null;
      const current = decodeExecution(existingRow);

      let nextStatus: ExecutionStatus;
      let nextAttemptDelayMs = 0;
      let providerReference: string | null = current.providerReference;
      let errorCode: string | null = null;
      let errorMessage: string | null = null;
      const httpStatus: number | null = result.httpStatus ?? null;
      let markCompleted = false;

      switch (result.outcome) {
        case 'succeeded':
          nextStatus = 'succeeded';
          providerReference = truncateText(result.providerReference, 512);
          markCompleted = true;
          break;
        case 'failed_retryable':
          errorCode = truncateText(result.errorCode, 128);
          errorMessage = truncateText(result.errorMessage, 1024);
          if (current.attemptCount < current.maxAttempts) {
            nextStatus = 'failed_retryable';
            nextAttemptDelayMs =
              result.retryAfterMs ?? this.#baseRetryDelayMs * Math.pow(2, Math.max(0, current.attemptCount - 1));
          } else {
            nextStatus = 'uncertain';
          }
          break;
        case 'failed_permanent':
          nextStatus = 'failed_permanent';
          errorCode = truncateText(result.errorCode, 128);
          errorMessage = truncateText(result.errorMessage, 1024);
          markCompleted = true;
          break;
        case 'uncertain':
          nextStatus = 'uncertain';
          errorCode = truncateText(result.errorCode, 128);
          errorMessage = truncateText(result.errorMessage, 1024);
          break;
      }

      await client.query(
        `UPDATE approvalkit.execution_attempts
         SET finished_at = floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint,
             outcome = $2,
             provider_reference = $3,
             http_status = $4,
             error_code = $5,
             error_message = $6
         WHERE id = $1 AND execution_id = $7`,
        [
          safeAttemptId,
          result.outcome,
          providerReference,
          httpStatus,
          errorCode,
          errorMessage,
          safeExecutionId,
        ],
      );

      const updated = await client.query<Record<string, unknown>>(
        `WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)
        UPDATE approvalkit.executions
        SET status = $2,
            lease_owner = NULL,
            lease_expires_at = NULL,
            provider_reference = COALESCE($3, provider_reference),
            last_error_code = $4,
            last_error_message = $5,
            next_attempt_at = time.now + $6::bigint,
            updated_at = time.now,
            completed_at = CASE WHEN $7::boolean THEN time.now ELSE completed_at END
        FROM time
        WHERE id = $1
        RETURNING executions.*`,
        [
          safeExecutionId,
          nextStatus,
          providerReference,
          errorCode,
          errorMessage,
          Math.max(0, Math.floor(nextAttemptDelayMs)),
          markCompleted,
        ],
      );
      const updatedRow = updated.rows[0];
      if (!updatedRow) throw new Error('Updated execution missing');
      const execution = decodeExecution(updatedRow);

      await this.#insertAudit(client, {
        tenant: execution.tenant,
        approvalId: execution.approvalId,
        executionId: execution.id,
        eventType: `execution.${nextStatus}`,
        actorId: safeWorkerId,
        actorRole: 'worker',
        details: {
          attemptNumber: execution.attemptCount,
          outcome: result.outcome,
          ...(providerReference !== null ? { providerReference } : {}),
          ...(errorCode !== null ? { errorCode } : {}),
          ...(httpStatus !== null ? { httpStatus } : {}),
        },
      });

      return execution;
    });
  }

  async reapExpiredLeases(workerId: string): Promise<number> {
    const safeWorkerId = identifier(workerId, 'workerId');
    return this.#transaction(async (client) => {
      const stale = await client.query<Record<string, unknown>>(
        `SELECT id, tenant, approval_id FROM approvalkit.executions
         WHERE status = 'dispatching'
           AND lease_expires_at <= floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint
         ORDER BY lease_expires_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 25`,
      );
      for (const row of stale.rows) {
        const id = asText(row.id);
        const tenant = asText(row.tenant);
        const approvalId = asText(row.approval_id);
        await client.query(
          `WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)
          UPDATE approvalkit.executions
          SET status = 'uncertain',
              lease_owner = NULL,
              lease_expires_at = NULL,
              last_error_code = 'worker_lease_expired',
              last_error_message = 'Worker lease expired during dispatch; external outcome is unknown',
              updated_at = time.now
          FROM time
          WHERE id = $1`,
          [id],
        );
        await client.query(
          `UPDATE approvalkit.execution_attempts
           SET finished_at = floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint,
               outcome = 'uncertain',
               error_code = 'worker_lease_expired',
               error_message = 'Worker lease expired before completion'
           WHERE execution_id = $1 AND outcome = 'started'`,
          [id],
        );
        await this.#insertAudit(client, {
          tenant,
          approvalId,
          executionId: id,
          eventType: 'execution.lease_expired',
          actorId: safeWorkerId,
          actorRole: 'worker',
          details: { reason: 'worker_lease_expired' },
        });
      }
      return stale.rows.length;
    });
  }

  async reconcile(
    executionId: string,
    tenant: string,
    operatorId: string,
    command: ReconcileCommand,
  ): Promise<ReconcileResult> {
    const safeExecutionId = identifier(executionId, 'executionId');
    const safeTenant = identifier(tenant, 'tenant');
    const safeOperatorId = identifier(operatorId, 'operatorId');
    const note = boundedText(command.note, 'note', 1024);

    return this.#transaction(async (client) => {
      const locked = await client.query<Record<string, unknown>>(
        'SELECT * FROM approvalkit.executions WHERE id = $1 AND tenant = $2 FOR UPDATE',
        [safeExecutionId, safeTenant],
      );
      const row = locked.rows[0];
      if (!row) return { ok: false, reason: 'not_found' } as const;
      const current = decodeExecution(row);

      if (
        current.status !== 'uncertain' &&
        current.status !== 'failed_permanent' &&
        current.status !== 'failed_retryable'
      ) {
        return { ok: false, reason: 'invalid_state' } as const;
      }

      let updatedResult;
      if (command.action === 'retry_dispatch') {
        if (current.status === 'failed_retryable') {
          return { ok: false, reason: 'invalid_state' } as const;
        }
        updatedResult = await client.query<Record<string, unknown>>(
          `WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)
          UPDATE approvalkit.executions
          SET status = 'queued',
              max_attempts = LEAST(20, attempt_count + 1),
              next_attempt_at = time.now,
              lease_owner = NULL,
              lease_expires_at = NULL,
              completed_at = NULL,
              reconciled_by = $2,
              reconciled_at = time.now,
              reconciliation_note = $3,
              updated_at = time.now
          FROM time
          WHERE id = $1
          RETURNING executions.*`,
          [safeExecutionId, safeOperatorId, note],
        );
      } else if (command.action === 'mark_succeeded') {
        const providerReference = boundedText(command.providerReference, 'providerReference', 512);
        updatedResult = await client.query<Record<string, unknown>>(
          `WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)
          UPDATE approvalkit.executions
          SET status = 'reconciled_succeeded',
              provider_reference = $2,
              completed_at = time.now,
              lease_owner = NULL,
              lease_expires_at = NULL,
              reconciled_by = $3,
              reconciled_at = time.now,
              reconciliation_note = $4,
              updated_at = time.now
          FROM time
          WHERE id = $1
          RETURNING executions.*`,
          [safeExecutionId, providerReference, safeOperatorId, note],
        );
      } else {
        updatedResult = await client.query<Record<string, unknown>>(
          `WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)
          UPDATE approvalkit.executions
          SET status = 'reconciled_aborted',
              completed_at = time.now,
              lease_owner = NULL,
              lease_expires_at = NULL,
              reconciled_by = $2,
              reconciled_at = time.now,
              reconciliation_note = $3,
              updated_at = time.now
          FROM time
          WHERE id = $1
          RETURNING executions.*`,
          [safeExecutionId, safeOperatorId, note],
        );
      }

      const updatedRow = updatedResult.rows[0];
      if (!updatedRow) throw new Error('Reconciled execution missing');
      const execution = decodeExecution(updatedRow);

      await this.#insertAudit(client, {
        tenant: execution.tenant,
        approvalId: execution.approvalId,
        executionId: execution.id,
        eventType: 'execution.reconciled',
        actorId: safeOperatorId,
        actorRole: 'operator',
        details: {
          action: command.action,
          previousStatus: current.status,
          newStatus: execution.status,
          ...(execution.providerReference !== null ? { providerReference: execution.providerReference } : {}),
        },
      });

      return { ok: true, execution } as const;
    });
  }

  async getExecution(id: string, tenant: string): Promise<Execution | null> {
    const safeId = identifier(id, 'id');
    const safeTenant = identifier(tenant, 'tenant');
    return this.#transaction(async (client) => {
      const result = await client.query<Record<string, unknown>>(
        'SELECT * FROM approvalkit.executions WHERE id = $1 AND tenant = $2',
        [safeId, safeTenant],
      );
      return result.rows[0] ? decodeExecution(result.rows[0]) : null;
    });
  }

  async getExecutionByApprovalId(approvalId: string, tenant: string): Promise<Execution | null> {
    const safeApprovalId = identifier(approvalId, 'approvalId');
    const safeTenant = identifier(tenant, 'tenant');
    return this.#transaction(async (client) => {
      const result = await client.query<Record<string, unknown>>(
        'SELECT * FROM approvalkit.executions WHERE approval_id = $1 AND tenant = $2',
        [safeApprovalId, safeTenant],
      );
      return result.rows[0] ? decodeExecution(result.rows[0]) : null;
    });
  }

  async listAttempts(executionId: string, tenant: string): Promise<readonly ExecutionAttempt[]> {
    const safeExecutionId = identifier(executionId, 'executionId');
    const safeTenant = identifier(tenant, 'tenant');
    return this.#transaction(async (client) => {
      const result = await client.query<Record<string, unknown>>(
        `SELECT * FROM approvalkit.execution_attempts
         WHERE execution_id = $1 AND tenant = $2
         ORDER BY attempt_number DESC`,
        [safeExecutionId, safeTenant],
      );
      return Object.freeze(result.rows.map((row) => decodeAttempt(row)));
    });
  }

  async listExecutions(query: ListExecutionsQuery): Promise<ExecutionPage> {
    const tenant = identifier(query.tenant, 'tenant');
    const limit = query.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new InvalidInputError('limit must be an integer between 1 and 100');
    }
    const decodedCursor = query.cursor !== undefined ? decodeCursor(query.cursor) : null;
    if (query.cursor !== undefined && !decodedCursor) {
      throw new InvalidInputError('Invalid pagination cursor');
    }

    return this.#transaction(async (client) => {
      const timeResult = await client.query<{ now: string }>(
        'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now',
      );
      const serverTime = Number(timeResult.rows[0]?.now);
      const clauses: string[] = ['tenant = $1'];
      const params: unknown[] = [tenant];

      if (query.status !== undefined) {
        params.push(query.status);
        clauses.push(`status = $${params.length}`);
      } else if (query.unresolvedOnly) {
        clauses.push("status IN ('queued', 'dispatching', 'failed_retryable', 'failed_permanent', 'uncertain')");
      }
      if (query.tool !== undefined) {
        params.push(identifier(query.tool, 'tool'));
        clauses.push(`tool = $${params.length}`);
      }
      if (decodedCursor) {
        params.push(decodedCursor.timestamp, decodedCursor.id);
        clauses.push(`(created_at, id) < ($${params.length - 1}::bigint, $${params.length})`);
      }
      params.push(limit + 1);
      const result = await client.query<Record<string, unknown>>(
        `SELECT * FROM approvalkit.executions
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC, id DESC
         LIMIT $${params.length}`,
        params,
      );
      const hasMore = result.rows.length > limit;
      const pageRows = hasMore ? result.rows.slice(0, limit) : result.rows;
      const items = pageRows.map((row) => decodeExecution(row));
      const last = items[items.length - 1];
      const nextCursor = hasMore && last ? encodeCursor(last.createdAt, last.id) : null;
      return Object.freeze({ items: Object.freeze(items), nextCursor, serverTime });
    });
  }

  async listAuditEvents(query: ListAuditQuery): Promise<AuditPage> {
    const tenant = identifier(query.tenant, 'tenant');
    const limit = query.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new InvalidInputError('limit must be an integer between 1 and 100');
    }
    const decodedCursor = query.cursor !== undefined ? decodeCursor(query.cursor) : null;
    if (query.cursor !== undefined && !decodedCursor) {
      throw new InvalidInputError('Invalid pagination cursor');
    }

    return this.#transaction(async (client) => {
      const clauses: string[] = ['tenant = $1'];
      const params: unknown[] = [tenant];
      if (query.approvalId !== undefined) {
        params.push(identifier(query.approvalId, 'approvalId'));
        clauses.push(`approval_id = $${params.length}`);
      }
      if (decodedCursor) {
        params.push(decodedCursor.timestamp, decodedCursor.id);
        clauses.push(`(occurred_at, id) < ($${params.length - 1}::bigint, $${params.length})`);
      }
      params.push(limit + 1);
      const result = await client.query<Record<string, unknown>>(
        `SELECT * FROM approvalkit.audit_events
         WHERE ${clauses.join(' AND ')}
         ORDER BY occurred_at DESC, id DESC
         LIMIT $${params.length}`,
        params,
      );
      const hasMore = result.rows.length > limit;
      const pageRows = hasMore ? result.rows.slice(0, limit) : result.rows;
      const items = pageRows.map((row) => decodeAudit(row));
      const last = items[items.length - 1];
      const nextCursor = hasMore && last ? encodeCursor(last.occurredAt, last.id) : null;
      return Object.freeze({ items: Object.freeze(items), nextCursor });
    });
  }
}
