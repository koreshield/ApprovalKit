import { Pool } from 'pg';
import { ApprovalKit } from '@koreshield/approvalkit';
import { PostgresApprovalStore } from '@koreshield/approvalkit/postgres';
import { action } from '../fixture.ts';

const [id, tenant, mode] = process.argv.slice(2);
if (!id || !tenant) throw new Error('Missing worker arguments');
const pool = new Pool({ connectionString: process.env.APPROVALKIT_TEST_DATABASE_URL, max: 1, connectionTimeoutMillis: 5000 });
pool.on('error', () => process.exit(1));
const kit = new ApprovalKit(new PostgresApprovalStore(pool));
await pool.query('SELECT 1');
process.send?.('ready');
process.once('message', () => {
  void (async () => {
    const result = mode === 'revoke' ? await kit.revoke(id, tenant) : await kit.consume(id, { ...action, tenant });
    if (mode === 'crash' && result.ok) process.exit(17);
    process.send?.({ ok: result.ok });
    await pool.end();
    process.disconnect?.();
  })().catch(() => process.exit(1));
});
