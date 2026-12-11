import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { decode } from './record.js';
import type { Approval, ApprovalStore, Binding, Decision, Transition } from './types.js';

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
      if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 60000) throw new Error('Timeouts must be integers between 1 and 60000 milliseconds');
    }
  }

  async #transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.#pool.connect();
    let broken = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      await client.query(`SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $2, true),
        set_config('idle_in_transaction_session_timeout', $2, true), set_config('synchronous_commit', 'on', true)`,
      [`${this.#lockTimeout}ms`, `${this.#statementTimeout}ms`]);
      const result = await operation(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { broken = true; }
      throw error;
    } finally { client.release(broken); }
  }

  async create(binding: Binding, ttlMs: number): Promise<Approval> {
    return this.#transaction(async (client) => {
      const result = await client.query<Record<string, unknown>>(`
        WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)
        INSERT INTO approvalkit.approvals
          (id, tenant, actor, tool, arguments_json, digest, state, created_at, expires_at)
        SELECT $1, $2, $3, $4, $5, $6, 'pending', now, now + $7::bigint FROM time RETURNING *`,
      [randomUUID(), binding.tenant, binding.actor, binding.tool, binding.canonicalArguments, binding.digest, ttlMs]);
      const row = result.rows[0];
      if (!row) throw new Error('Inserted approval missing');
      return decode(row);
    });
  }

  async inspect(id: string, tenant: string): Promise<Approval | null> {
    return this.#transaction(async (client) => {
      const result = await client.query<Record<string, unknown>>('SELECT * FROM approvalkit.approvals WHERE id = $1 AND tenant = $2', [id, tenant]);
      return result.rows[0] ? decode(result.rows[0]) : null;
    });
  }

  async transition(id: string, tenant: string, transition: Transition): Promise<Decision> {
    return this.#transaction(async (client) => {
      const locked = await client.query('SELECT id FROM approvalkit.approvals WHERE id = $1 AND tenant = $2 FOR UPDATE', [id, tenant]);
      if (locked.rowCount === 0) return { ok: false, reason: 'denied' };
      const clock = 'WITH time AS MATERIALIZED (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint AS now)';
      let sql: string;
      let extra: string[];
      switch (transition.kind) {
        case 'approve':
          sql = `SET state = 'approved', approved_at = time.now, approved_by = $3 FROM time
            WHERE id = $1 AND tenant = $2 AND state = 'pending' AND expires_at > time.now AND created_at <= time.now`;
          extra = [transition.approvedBy];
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
      const result = await client.query<Record<string, unknown>>(`${clock} UPDATE approvalkit.approvals ${sql} RETURNING approvals.*`, [id, tenant, ...extra]);
      const row = result.rows[0];
      return row ? { ok: true, approval: decode(row) } : { ok: false, reason: 'denied' };
    });
  }
}
