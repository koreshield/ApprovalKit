import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { ApprovalKit } from '@koreshield/approvalkit';
import { PostgresApprovalStore } from '@koreshield/approvalkit/postgres';

const connectionString = process.env.APPROVALKIT_DEMO_DATABASE_URL;
if (!connectionString) throw new Error('Set APPROVALKIT_DEMO_DATABASE_URL to a migrated example database');
const pool = new Pool({ connectionString, max: 2, connectionTimeoutMillis: 5000, application_name: 'approvalkit-example' });
pool.on('error', () => { process.exitCode = 1; });
const kit = new ApprovalKit(new PostgresApprovalStore(pool));
const action = { tenant: `example-${randomUUID()}`, actor: 'refund-agent', tool: 'refund.issue:v1', arguments: { amountMinor: 2500, currency: 'NGN', recipient: 'synthetic-customer' } };
try {
  const request = await kit.request(action, 60_000);
  assert.equal((await kit.approve(request.id, action.tenant, 'synthetic-reviewer')).ok, true);
  assert.equal((await kit.consume(request.id, { ...action, arguments: { ...action.arguments, amountMinor: 5000 } })).ok, false);
  const claim = await kit.consume(request.id, action);
  assert.ok(claim.ok);
  assert.equal((await kit.consume(request.id, action)).ok, false);
  console.log('PostgreSQL approval lifecycle passed; no refund provider was called.');
  console.log('Retained example approval:', claim.approval.id);
} finally { await pool.end(); }
