import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { IdempotencyConflictError, InvalidInputError } from './canonical.js';
import { decode, decodeCursor, encodeCursor } from './record.js';
import type {
  Approval,
  ApprovalPage,
  ApprovalStore,
  Binding,
  CreateOptions,
  Decision,
  ListApprovalsQuery,
  Transition,
} from './types.js';

export interface PostgresStoreOptions {
  readonly lockTimeoutMs?: number;
  readonly statementTimeoutMs?: number;
}

export class PostgresApprovalStore implements ApprovalStore {
  readonly #pool: Pool;
  readonly #lockTimeout: number;
  readonly #statementTimeout: number;

  constructor(pool: Pool, options: PostgresStoreOptions = {}) {
    this.#pool = pool;
    this.#lockTimeout = options.lockTimeoutMs ?? 5000;
    this.#statementTimeout = options.statementTimeoutMs ?? 10000;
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

  async create(binding: Binding, ttlMs: number, options?: CreateOptions): Promise<Approval> {
    const contextJson = options?.contextJson ?? null;
    const idempotencyKey = options?.idempotencyKey ?? null;
    const businessKey = options?.businessKey ?? null;

    return this.#transaction(async (client) => {
      if (idempotencyKey !== null) {
        const inserted = await client.query<Record<string, unknown>>(
          `WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)
          INSERT INTO approvalkit.approvals
            (id, tenant, actor, tool, arguments_json, digest, state, created_at, expires_at, context_json, idempotency_key, business_key)
          SELECT $1, $2, $3, $4, $5, $6, 'pending', now, now + $7::bigint, $8, $9, $10 FROM time
          ON CONFLICT (tenant, actor, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
          RETURNING *`,
          [
            randomUUID(),
            binding.tenant,
            binding.actor,
            binding.tool,
            binding.canonicalArguments,
            binding.digest,
            ttlMs,
            contextJson,
            idempotencyKey,
            businessKey,
          ],
        );
        const insertedRow = inserted.rows[0];
        if (insertedRow) return decode(insertedRow);

        const existing = await client.query<Record<string, unknown>>(
          `SELECT * FROM approvalkit.approvals
           WHERE tenant = $1 AND actor = $2 AND idempotency_key = $3`,
          [binding.tenant, binding.actor, idempotencyKey],
        );
        const existingRow = existing.rows[0];
        if (!existingRow) throw new Error('Idempotent approval missing after conflict');
        const approval = decode(existingRow);
        if (approval.digest !== binding.digest) {
          throw new IdempotencyConflictError('Idempotency key already used for a different action');
        }
        return approval;
      }

      const result = await client.query<Record<string, unknown>>(
        `WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)
        INSERT INTO approvalkit.approvals
          (id, tenant, actor, tool, arguments_json, digest, state, created_at, expires_at, context_json, idempotency_key, business_key)
        SELECT $1, $2, $3, $4, $5, $6, 'pending', now, now + $7::bigint, $8, NULL, $9 FROM time RETURNING *`,
        [
          randomUUID(),
          binding.tenant,
          binding.actor,
          binding.tool,
          binding.canonicalArguments,
          binding.digest,
          ttlMs,
          contextJson,
          businessKey,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error('Inserted approval missing');
      return decode(row);
    });
  }

  async inspect(id: string, tenant: string): Promise<Approval | null> {
    return this.#transaction(async (client) => {
      const result = await client.query<Record<string, unknown>>(
        'SELECT * FROM approvalkit.approvals WHERE id = $1 AND tenant = $2',
        [id, tenant],
      );
      return result.rows[0] ? decode(result.rows[0]) : null;
    });
  }

  async list(query: ListApprovalsQuery): Promise<ApprovalPage> {
    const limit = query.limit ?? 50;
    const decodedCursor = query.cursor !== undefined ? decodeCursor(query.cursor) : null;
    if (query.cursor !== undefined && !decodedCursor) {
      throw new InvalidInputError('Invalid pagination cursor');
    }

    return this.#transaction(async (client) => {
      const timeResult = await client.query<{ now: string }>(
        'SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now',
      );
      const serverTime = Number(timeResult.rows[0]?.now);
      if (!Number.isSafeInteger(serverTime)) throw new Error('Invalid database clock');

      const clauses: string[] = ['tenant = $1'];
      const params: unknown[] = [query.tenant];
      if (query.state !== undefined) {
        params.push(query.state);
        clauses.push(`state = $${params.length}`);
      }
      if (query.tool !== undefined) {
        params.push(query.tool);
        clauses.push(`tool = $${params.length}`);
      }
      if (query.actor !== undefined) {
        params.push(query.actor);
        clauses.push(`actor = $${params.length}`);
      }
      if (decodedCursor) {
        params.push(decodedCursor.timestamp, decodedCursor.id);
        clauses.push(`(created_at, id) < ($${params.length - 1}::bigint, $${params.length})`);
      }
      params.push(limit + 1);
      const sql = `SELECT * FROM approvalkit.approvals
        WHERE ${clauses.join(' AND ')}
        ORDER BY created_at DESC, id DESC
        LIMIT $${params.length}`;
      const result = await client.query<Record<string, unknown>>(sql, params);
      const hasMore = result.rows.length > limit;
      const pageRows = hasMore ? result.rows.slice(0, limit) : result.rows;
      const items = pageRows.map((row) => decode(row));
      const last = items[items.length - 1];
      const nextCursor = hasMore && last ? encodeCursor(last.createdAt, last.id) : null;
      return Object.freeze({ items: Object.freeze(items), nextCursor, serverTime });
    });
  }

  async countLivePending(tenant: string): Promise<number> {
    return this.#transaction(async (client) => {
      const result = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM approvalkit.approvals
         WHERE tenant = $1 AND state = 'pending'
           AND expires_at > floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint`,
        [tenant],
      );
      return Number(result.rows[0]?.count ?? '0');
    });
  }

  async transition(id: string, tenant: string, transition: Transition): Promise<Decision> {
    return this.#transaction(async (client) => {
      const locked = await client.query(
        'SELECT id FROM approvalkit.approvals WHERE id = $1 AND tenant = $2 FOR UPDATE',
        [id, tenant],
      );
      if (locked.rowCount === 0) return { ok: false, reason: 'denied' };
      const clock = 'WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)';
      let sql: string;
      let extra: (string | null)[];
      switch (transition.kind) {
        case 'approve':
          sql = `SET state = 'approved', approved_at = time.now, approved_by = $3 FROM time
            WHERE id = $1 AND tenant = $2 AND state = 'pending' AND expires_at > time.now AND created_at <= time.now`;
          extra = [transition.approvedBy];
          break;
        case 'reject':
          sql = `SET state = 'rejected', rejected_at = time.now, rejected_by = $3, rejection_reason = $4 FROM time
            WHERE id = $1 AND tenant = $2 AND state = 'pending' AND expires_at > time.now AND created_at <= time.now`;
          extra = [transition.rejectedBy, transition.reason];
          break;
        case 'revoke':
          sql = `SET state = 'revoked', revoked_at = time.now FROM time
            WHERE id = $1 AND tenant = $2 AND state IN ('pending', 'approved')`;
          extra = [];
          break;
        case 'consume':
          sql = `SET state = 'consumed', consumed_at = time.now FROM time
            WHERE id = $1 AND tenant = $2 AND state = 'approved' AND digest = $3 AND expires_at > time.now AND approved_at <= time.now`;
          extra = [transition.digest];
          break;
      }
      const result = await client.query<Record<string, unknown>>(
        `${clock} UPDATE approvalkit.approvals ${sql} RETURNING approvals.*`,
        [id, tenant, ...extra],
      );
      const row = result.rows[0];
      return row ? { ok: true, approval: decode(row) } : { ok: false, reason: 'denied' };
    });
  }
}
