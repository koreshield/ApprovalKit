import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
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

export class SqliteApprovalStore implements ApprovalStore {
  readonly #db: DatabaseSync;
  readonly #clock: () => number;

  constructor(path: string, options: { clock?: () => number } = {}) {
    this.#clock = options.clock ?? Date.now;
    this.#db = new DatabaseSync(path);
    try {
      this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
      this.#transaction(() => {
        const version = this.#db.prepare('PRAGMA user_version').get();
        if (version?.user_version !== 0 && version?.user_version !== 2) {
          throw new Error('Unsupported ApprovalKit schema version');
        }
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS approvals (
            id TEXT PRIMARY KEY,
            tenant TEXT NOT NULL,
            actor TEXT NOT NULL,
            tool TEXT NOT NULL,
            arguments_json TEXT NOT NULL,
            digest TEXT NOT NULL CHECK(length(digest) = 64),
            state TEXT NOT NULL CHECK(state IN ('pending', 'approved', 'rejected', 'revoked', 'consumed')),
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
            approved_by TEXT,
            approved_at INTEGER,
            rejected_by TEXT,
            rejected_at INTEGER,
            rejection_reason TEXT,
            revoked_at INTEGER,
            consumed_at INTEGER,
            context_json TEXT,
            idempotency_key TEXT,
            business_key TEXT,
            CHECK((approved_at IS NULL) = (approved_by IS NULL)),
            CHECK((rejected_at IS NULL) = (rejected_by IS NULL)),
            CHECK(rejection_reason IS NULL OR rejected_at IS NOT NULL),
            CHECK(state != 'pending' OR (approved_at IS NULL AND rejected_at IS NULL AND revoked_at IS NULL AND consumed_at IS NULL)),
            CHECK(state != 'approved' OR (approved_at IS NOT NULL AND rejected_at IS NULL AND revoked_at IS NULL AND consumed_at IS NULL)),
            CHECK(state != 'rejected' OR (rejected_at IS NOT NULL AND approved_at IS NULL AND revoked_at IS NULL AND consumed_at IS NULL)),
            CHECK(state != 'revoked' OR (revoked_at IS NOT NULL AND rejected_at IS NULL AND consumed_at IS NULL)),
            CHECK(state != 'consumed' OR (approved_at IS NOT NULL AND consumed_at IS NOT NULL AND rejected_at IS NULL AND revoked_at IS NULL))
          ) STRICT;
          CREATE UNIQUE INDEX IF NOT EXISTS approvals_tenant_actor_idempotency
            ON approvals (tenant, actor, idempotency_key)
            WHERE idempotency_key IS NOT NULL;
          PRAGMA user_version = 2;
        `);
      });
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #transaction<T>(operation: () => T): T {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #now(): number {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) throw new Error('Invalid clock');
    return now;
  }

  #read(id: string, tenant: string): Approval | null {
    const row = this.#db.prepare('SELECT * FROM approvals WHERE id = ? AND tenant = ?').get(id, tenant);
    return row ? decode(row) : null;
  }

  create(binding: Binding, ttlMs: number, options?: CreateOptions): Promise<Approval> {
    const contextJson = options?.contextJson ?? null;
    const idempotencyKey = options?.idempotencyKey ?? null;
    const businessKey = options?.businessKey ?? null;
    return Promise.resolve().then(() => this.#transaction(() => {
      if (idempotencyKey !== null) {
        const existingRow = this.#db
          .prepare('SELECT * FROM approvals WHERE tenant = ? AND actor = ? AND idempotency_key = ?')
          .get(binding.tenant, binding.actor, idempotencyKey);
        if (existingRow) {
          const existing = decode(existingRow);
          if (existing.digest !== binding.digest) {
            throw new IdempotencyConflictError('Idempotency key already used for a different action');
          }
          return existing;
        }
      }
      const now = this.#now();
      const expiresAt = now + ttlMs;
      if (!Number.isSafeInteger(expiresAt)) throw new Error('Invalid expiry');
      const id = randomUUID();
      this.#db.prepare(`INSERT INTO approvals
        (id, tenant, actor, tool, arguments_json, digest, state, created_at, expires_at, context_json, idempotency_key, business_key)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`)
        .run(
          id,
          binding.tenant,
          binding.actor,
          binding.tool,
          binding.canonicalArguments,
          binding.digest,
          now,
          expiresAt,
          contextJson,
          idempotencyKey,
          businessKey,
        );
      const approval = this.#read(id, binding.tenant);
      if (!approval) throw new Error('Inserted approval missing');
      return approval;
    }));
  }

  inspect(id: string, tenant: string): Promise<Approval | null> {
    return Promise.resolve().then(() => this.#read(id, tenant));
  }

  list(query: ListApprovalsQuery): Promise<ApprovalPage> {
    const limit = query.limit ?? 50;
    const decodedCursor = query.cursor !== undefined ? decodeCursor(query.cursor) : null;
    if (query.cursor !== undefined && !decodedCursor) {
      return Promise.reject(new InvalidInputError('Invalid pagination cursor'));
    }
    return Promise.resolve().then(() => this.#transaction(() => {
      const serverTime = this.#now();
      const clauses: string[] = ['tenant = ?'];
      const params: (string | number)[] = [query.tenant];
      if (query.state !== undefined) {
        clauses.push('state = ?');
        params.push(query.state);
      }
      if (query.tool !== undefined) {
        clauses.push('tool = ?');
        params.push(query.tool);
      }
      if (query.actor !== undefined) {
        clauses.push('actor = ?');
        params.push(query.actor);
      }
      if (decodedCursor) {
        clauses.push('(created_at < ? OR (created_at = ? AND id < ?))');
        params.push(decodedCursor.timestamp, decodedCursor.timestamp, decodedCursor.id);
      }
      params.push(limit + 1);
      const rows = this.#db
        .prepare(`SELECT * FROM approvals WHERE ${clauses.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(...params);
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map((row) => decode(row));
      const last = items[items.length - 1];
      const nextCursor = hasMore && last ? encodeCursor(last.createdAt, last.id) : null;
      return Object.freeze({ items: Object.freeze(items), nextCursor, serverTime });
    }));
  }

  transition(id: string, tenant: string, transition: Transition): Promise<Decision> {
    return Promise.resolve().then(() => this.#transaction(() => {
      const now = this.#now();
      let changes: number | bigint;
      switch (transition.kind) {
        case 'approve':
          changes = this.#db.prepare(`UPDATE approvals SET state = 'approved', approved_by = ?, approved_at = ?
            WHERE id = ? AND tenant = ? AND state = 'pending' AND expires_at > ? AND created_at <= ?`)
            .run(transition.approvedBy, now, id, tenant, now, now).changes;
          break;
        case 'reject':
          changes = this.#db.prepare(`UPDATE approvals SET state = 'rejected', rejected_by = ?, rejected_at = ?, rejection_reason = ?
            WHERE id = ? AND tenant = ? AND state = 'pending' AND expires_at > ? AND created_at <= ?`)
            .run(transition.rejectedBy, now, transition.reason, id, tenant, now, now).changes;
          break;
        case 'revoke':
          changes = this.#db.prepare(`UPDATE approvals SET state = 'revoked', revoked_at = ?
            WHERE id = ? AND tenant = ? AND state IN ('pending', 'approved')`)
            .run(now, id, tenant).changes;
          break;
        case 'consume':
          changes = this.#db.prepare(`UPDATE approvals SET state = 'consumed', consumed_at = ?
            WHERE id = ? AND tenant = ? AND state = 'approved' AND digest = ? AND expires_at > ? AND approved_at <= ?`)
            .run(now, id, tenant, transition.digest, now, now).changes;
          break;
      }
      if (changes === 0) return { ok: false, reason: 'denied' };
      const approval = this.#read(id, tenant);
      if (!approval) throw new Error('Transitioned approval missing');
      return { ok: true, approval };
    }));
  }

  close(): void {
    this.#db.close();
  }
}
