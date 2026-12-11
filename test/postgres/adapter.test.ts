import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Pool } from 'pg';
import { ApprovalKit } from '@koreshield/approvalkit';
import { PostgresApprovalStore } from '@koreshield/approvalkit/postgres';
import { migratePostgres } from '@koreshield/approvalkit/migrate';
import { action } from '../fixture.ts';

const connectionString = process.env.APPROVALKIT_TEST_DATABASE_URL;
if (!connectionString) throw new Error('Set APPROVALKIT_TEST_DATABASE_URL to an isolated test database; this suite creates and removes fixtures');
const admin = new Pool({ connectionString, max: 4, connectionTimeoutMillis: 5000, application_name: 'approvalkit-integration' });
admin.on('error', (error) => { throw error; });

try {
  await migratePostgres(admin);
  await test('migrations are repeatable and reject checksum drift', async () => {
    await Promise.all([migratePostgres(admin), migratePostgres(admin)]);
    const before = await admin.query<Record<string, unknown>>('SELECT checksum FROM approvalkit.schema_migrations WHERE version = 1');
    await admin.query("UPDATE approvalkit.schema_migrations SET checksum = 'changed' WHERE version = 1");
    try { await assert.rejects(migratePostgres(admin), /changed/); }
    finally { await admin.query('UPDATE approvalkit.schema_migrations SET checksum = $1 WHERE version = 1', [before.rows[0]?.checksum]); }
  });

  function fixture(t: TestContext) {
    const tenant = `test-${randomUUID()}`;
    const kit = new ApprovalKit(new PostgresApprovalStore(admin));
    t.after(async () => { await admin.query('DELETE FROM approvalkit.approvals WHERE tenant = $1', [tenant]); });
    return { kit, tenant, target: { ...action, tenant } };
  }

  await test('PostgreSQL lifecycle, bindings, revocation, and immutable snapshots', async (t) => {
    const { kit, tenant, target } = fixture(t);
    const request = await kit.request(target, 60_000);
    assert.equal((await kit.consume(request.id, target)).ok, false);
    assert.equal(await kit.inspect(request.id, 'other'), null);
    assert.equal((await kit.approve(request.id, 'other', 'reviewer')).ok, false);
    assert.equal((await kit.approve(request.id, tenant, 'reviewer')).ok, true);
    for (const changed of [
      { ...target, tenant: 'other' }, { ...target, actor: 'other' }, { ...target, tool: 'other' },
      { ...target, arguments: { ...target.arguments, amountMinor: 2501 } },
      { ...target, arguments: { ...target.arguments, recipient: 'other' } },
    ]) assert.equal((await kit.consume(request.id, changed)).ok, false);
    const result = await kit.consume(request.id, target);
    assert.ok(result.ok);
    assert.ok(Object.isFrozen(result.approval));
    assert.equal(result.approval.approvedBy, 'reviewer');
    assert.equal((await kit.consume(request.id, target)).ok, false);
    assert.equal((await kit.revoke(request.id, tenant)).ok, false);
    for (const approve of [true, false]) {
      const next = await kit.request(target, 60_000);
      if (approve) await kit.approve(next.id, tenant, 'reviewer');
      assert.equal((await kit.revoke(next.id, tenant)).ok, true);
      assert.equal((await kit.consume(next.id, target)).ok, false);
      assert.equal((await kit.approve(next.id, tenant, 'reviewer')).ok, false);
    }
  });

  await test('expiry uses database time after acquiring the row lock', { timeout: 15000 }, async (t) => {
    const { kit, tenant, target } = fixture(t);
    const request = await kit.request(target, 800);
    await kit.approve(request.id, tenant, 'reviewer');
    const blocker = await admin.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM approvalkit.approvals WHERE id = $1 FOR UPDATE', [request.id]);
      const pending = kit.consume(request.id, target);
      await setTimeout(1000);
      await blocker.query('COMMIT');
      assert.equal((await pending).ok, false);
      assert.equal((await kit.inspect(request.id, tenant))?.state, 'approved');
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    const expired = await kit.request(target, 1);
    await setTimeout(10);
    assert.equal((await kit.approve(expired.id, tenant, 'reviewer')).ok, false);
  });

  async function workers(t: TestContext, id: string, tenant: string, modes: string[]) {
    const children = modes.map((mode) => fork(new URL('./contender.ts', import.meta.url), [id, tenant, mode], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
    t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
    await Promise.all(children.map((child) => once(child, 'message')));
    const results = children.map(async (child) => {
      const message = once(child, 'message');
      const exit = once(child, 'exit');
      const data: unknown[] = await message;
      assert.equal((await exit)[0], 0);
      const result = data[0];
      assert.ok(typeof result === 'object' && result !== null && 'ok' in result && typeof result.ok === 'boolean');
      return result.ok;
    });
    children.forEach((child) => child.send('go'));
    return Promise.all(results);
  }

  await test('independent processes and pools consume once; revocation serializes', { timeout: 20000 }, async (t) => {
    const { kit, tenant, target } = fixture(t);
    for (const modes of [Array<string>(8).fill('consume'), ['consume', 'revoke']]) {
      const request = await kit.request(target, 60_000);
      await kit.approve(request.id, tenant, 'reviewer');
      const results = await workers(t, request.id, tenant, modes);
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal((await kit.consume(request.id, target)).ok, false);
    }
  });

  await test('lock timeout fails closed and the pool remains usable', async (t) => {
    const { kit, tenant, target } = fixture(t);
    const request = await kit.request(target, 60_000);
    await kit.approve(request.id, tenant, 'reviewer');
    const blocker = await admin.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM approvalkit.approvals WHERE id = $1 FOR UPDATE', [request.id]);
      const impatient = new ApprovalKit(new PostgresApprovalStore(admin, { lockTimeoutMs: 50 }));
      await assert.rejects(impatient.consume(request.id, target), { code: '55P03' });
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    assert.equal((await kit.consume(request.id, target)).ok, true);
  });

  await test('process death after commit preserves consumption for a new connection', { timeout: 15000 }, async (t) => {
    const { kit, tenant, target } = fixture(t);
    const request = await kit.request(target, 60_000);
    await kit.approve(request.id, tenant, 'reviewer');
    const child = fork(new URL('./contender.ts', import.meta.url), [request.id, tenant, 'crash'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    await once(child, 'message');
    const exit = once(child, 'exit');
    child.send('go');
    assert.equal((await exit)[0], 17);
    const other = new Pool({ connectionString, max: 1 });
    try {
      assert.equal((await new ApprovalKit(new PostgresApprovalStore(other)).consume(request.id, target)).ok, false);
    } finally { await other.end(); }
  });

  await test('runtime role can operate grants but cannot alter schema or delete records', async (t) => {
    const { tenant, target } = fixture(t);
    const role = 'approvalkit_test_runtime';
    await admin.query(`CREATE ROLE ${role} LOGIN; GRANT CONNECT ON DATABASE postgres TO ${role};
      GRANT USAGE ON SCHEMA approvalkit TO ${role};
      GRANT SELECT, INSERT, UPDATE ON approvalkit.approvals TO ${role}`);
    const url = new URL(connectionString);
    url.username = role;
    url.password = '';
    const runtime = new Pool({ connectionString: url.toString(), max: 1 });
    try {
      const kit = new ApprovalKit(new PostgresApprovalStore(runtime));
      const request = await kit.request(target, 60000);
      assert.equal((await kit.approve(request.id, tenant, 'reviewer')).ok, true);
      assert.equal((await kit.consume(request.id, target)).ok, true);
      await assert.rejects(runtime.query('DELETE FROM approvalkit.approvals'), { code: '42501' });
      await assert.rejects(runtime.query('CREATE TABLE approvalkit.forbidden (id int)'), { code: '42501' });
      await assert.rejects(migratePostgres(runtime), { code: '42501' });
    } finally {
      await runtime.end();
      await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  });
} finally { await admin.end(); }
