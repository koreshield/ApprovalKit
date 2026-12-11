import { Pool } from 'pg';
import { migratePostgres } from '@koreshield/approvalkit/migrate';

const connectionString = process.env.APPROVALKIT_MIGRATION_DATABASE_URL;
if (!connectionString) throw new Error('APPROVALKIT_MIGRATION_DATABASE_URL is required');
const pool = new Pool({ connectionString, max: 1, connectionTimeoutMillis: 5000, application_name: 'approvalkit-migrate' });
pool.on('error', () => { process.exitCode = 1; });
try {
  await migratePostgres(pool);
  console.log('ApprovalKit migrations applied');
} finally { await pool.end(); }
