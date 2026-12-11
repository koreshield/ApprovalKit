import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

export async function migratePostgres(pool: Pool): Promise<void> {
  const sql = await readFile(new URL('../migrations/001-approvals.sql', import.meta.url), 'utf8');
  const checksum = createHash('sha256').update(sql).digest('hex');
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '30s'; SET LOCAL synchronous_commit = on");
    await client.query('SELECT pg_advisory_xact_lock(192837465, 1)');
    await client.query(`CREATE SCHEMA IF NOT EXISTS approvalkit;
      REVOKE ALL ON SCHEMA approvalkit FROM PUBLIC;
      CREATE TABLE IF NOT EXISTS approvalkit.schema_migrations (
        version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp()
      )`);
    const applied = await client.query<Record<string, unknown>>('SELECT version, checksum FROM approvalkit.schema_migrations ORDER BY version');
    if (applied.rows.some((row) => row.version !== 1 || row.checksum !== checksum)) throw new Error('Unknown or changed ApprovalKit migration');
    if (applied.rows.length === 0) {
      await client.query(sql);
      await client.query('INSERT INTO approvalkit.schema_migrations (version, checksum) VALUES (1, $1)', [checksum]);
    }
    await client.query('COMMIT');
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { broken = true; }
    throw error;
  } finally { client.release(broken); }
}
