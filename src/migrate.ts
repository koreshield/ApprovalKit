import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

interface MigrationSpec {
  readonly version: number;
  readonly filename: string;
}

const MIGRATIONS: readonly MigrationSpec[] = [
  { version: 1, filename: '001-approvals.sql' },
  { version: 2, filename: '002-rejections-and-executions.sql' },
];

export async function migratePostgres(pool: Pool): Promise<void> {
  const loaded = await Promise.all(
    MIGRATIONS.map(async (spec) => {
      const sql = await readFile(new URL(`../migrations/${spec.filename}`, import.meta.url), 'utf8');
      const checksum = createHash('sha256').update(sql).digest('hex');
      return { ...spec, sql, checksum };
    }),
  );
  const expectedByVersion = new Map(loaded.map((item) => [item.version, item]));

  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    await client.query(
      "SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s'; SET LOCAL synchronous_commit = on",
    );
    await client.query('SELECT pg_advisory_xact_lock(192837465, 1)');
    await client.query(`CREATE SCHEMA IF NOT EXISTS approvalkit;
      REVOKE ALL ON SCHEMA approvalkit FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS approvalkit.schema_migrations (
        version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`);
    const applied = await client.query<Record<string, unknown>>(
      'SELECT version, checksum FROM approvalkit.schema_migrations ORDER BY version',
    );
    const appliedVersions = new Set<number>();
    for (const row of applied.rows) {
      const version = typeof row.version === 'number' ? row.version : Number(row.version);
      const expected = expectedByVersion.get(version);
      if (!expected || row.checksum !== expected.checksum) {
        throw new Error('Unknown or changed ApprovalKit migration');
      }
      appliedVersions.add(version);
    }
    for (const migration of loaded) {
      if (!appliedVersions.has(migration.version)) {
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO approvalkit.schema_migrations (version, checksum) VALUES ($1, $2)',
          [migration.version, migration.checksum],
        );
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { broken = true; }
    throw error;
  } finally { client.release(broken); }
}
