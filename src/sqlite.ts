import { decode } from './record.js';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Approval, ApprovalStore, Binding, Decision, Transition } from './types.js';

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
        if (version?.user_version !== 0 && version?.user_version !== 1) throw new Error('Unsupported ApprovalKit schema version');
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS approvals (
            id TEXT PRIMARY KEY,
            tenant TEXT NOT NULL,
            actor TEXT NOT NULL,
            tool TEXT NOT NULL,
            arguments_json TEXT NOT NULL,
            digest TEXT NOT NULL CHECK(length(digest) = 64),
            state TEXT NOT NULL CHECK(state IN ('pending', 'approved', 'revoked', 'consumed')),
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL CHECK(expires_at > created_at),
            approved_by TEXT,
            approved_at INTEGER,
            revoked_at INTEGER,
            consumed_at INTEGER,
            CHECK((approved_at IS NULL) = (approved_by IS NULL)),
            CHECK(state != 'pending' OR (approved_at IS NULL AND revoked_at IS NULL AND consumed_at IS NULL)),
            CHECK(state != 'approved' OR (approved_at IS NOT NULL AND revoked_at IS NULL AND consumed_at IS NULL)),
            CHECK(state != 'revoked' OR (revoked_at IS NOT NULL AND consumed_at IS NULL)),
            CHECK(state != 'consumed' OR (approved_at IS NOT NULL AND consumed_at IS NOT NULL AND revoked_at IS NULL))
          ) STRICT;
          PRAGMA user_version = 1;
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

  create(binding: Binding, ttlMs: number): Promise<Approval> {
    return Promise.resolve().then(() => this.#transaction(() => {
      const now = this.#now();
      const expiresAt = now + ttlMs;
      if (!Number.isSafeInteger(expiresAt)) throw new Error('Invalid expiry');
      const id = randomUUID();
      this.#db.prepare(`INSERT INTO approvals
        (id, tenant, actor, tool, arguments_json, digest, state, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`)
        .run(id, binding.tenant, binding.actor, binding.tool, binding.canonicalArguments, binding.digest, now, expiresAt);
      const approval = this.#read(id, binding.tenant);
      if (!approval) throw new Error('Inserted approval missing');
      return approval;
    }));
  }

  inspect(id: string, tenant: string): Promise<Approval | null> {
    return Promise.resolve().then(() => this.#read(id, tenant));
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
