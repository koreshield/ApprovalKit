import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { ApprovalKit, InvalidInputError } from '@koreshield/approvalkit';
import type { Action } from '@koreshield/approvalkit';
import { SqliteApprovalStore } from '@koreshield/approvalkit/sqlite';
import { action } from './fixture.ts';

async function fixture(t: TestContext, clock?: () => number) {
  const directory = await mkdtemp(join(tmpdir(), 'approvalkit-test-'));
  const path = join(directory, 'approvals.sqlite');
  const store = new SqliteApprovalStore(path, clock ? { clock } : {});
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  return { kit: new ApprovalKit(store), path };
}

async function approved(kit: ApprovalKit) {
  const request = await kit.request(action, 60_000);
  assert.equal((await kit.approve(request.id, action.tenant, 'human-reviewer')).ok, true);
  return request.id;
}

await test('request, inspect, approve, consume, and reject replay', async (t) => {
  const { kit } = await fixture(t);
  const request = await kit.request(action, 60_000);
  assert.equal(request.state, 'pending');
  assert.equal((await kit.consume(request.id, action)).ok, false);
  assert.equal(await kit.inspect(request.id, 'another-tenant'), null);
  assert.equal((await kit.approve(request.id, 'another-tenant', 'reviewer')).ok, false);
  assert.equal((await kit.approve(request.id, action.tenant, 'reviewer')).ok, true);
  assert.equal((await kit.approve(request.id, action.tenant, 'reviewer')).ok, false);
  const result = await kit.consume(request.id, action);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error('Expected consumption');
  assert.equal(result.approval.state, 'consumed');
  assert.equal(result.approval.approvedBy, 'reviewer');
  assert.deepEqual(JSON.parse(result.approval.canonicalArguments), action.arguments);
  assert.equal(Object.isFrozen(result.approval), true);
  assert.equal((await kit.consume(request.id, action)).ok, false);
  assert.equal((await kit.revoke(request.id, action.tenant)).ok, false);
});

await test('each binding change fails without spending the original approval', async (t) => {
  const { kit } = await fixture(t);
  const id = await approved(kit);
  const variants: Action[] = [
    { ...action, tenant: 'other' }, { ...action, actor: 'other' }, { ...action, tool: 'other' },
    { ...action, arguments: { ...action.arguments, amountMinor: 2501 } },
    { ...action, arguments: { ...action.arguments, recipient: 'other' } },
    { ...action, arguments: { ...action.arguments, currency: 'USD' } },
    { ...action, arguments: { ...action.arguments, extra: true } },
  ];
  for (const changed of variants) assert.equal((await kit.consume(id, changed)).ok, false);
  assert.equal((await kit.consume(id, action)).ok, true);
});

await test('equivalent key order matches; snapshots survive caller mutation', async (t) => {
  const { kit } = await fixture(t);
  const args = { b: 2, a: 1 };
  const request = await kit.request({ ...action, arguments: args }, 60_000);
  args.a = 3;
  assert.equal(request.canonicalArguments, '{"a":1,"b":2}');
  await kit.approve(request.id, action.tenant, 'reviewer');
  assert.equal((await kit.consume(request.id, { ...action, arguments: args })).ok, false);
  assert.equal((await kit.consume(request.id, { ...action, arguments: { a: 1, b: 2 } })).ok, true);
});

await test('expiry is enforced at approval and consumption, including the exact boundary', async (t) => {
  let now = 1000;
  const { kit } = await fixture(t, () => now);
  const pending = await kit.request(action, 10);
  const id = await approved(kit);
  now = 1010;
  assert.equal((await kit.approve(pending.id, action.tenant, 'reviewer')).ok, false);
  now = 61_000;
  assert.equal((await kit.consume(id, action)).ok, false);
});

await test('pending and approved grants can be revoked but cannot be revived', async (t) => {
  const { kit } = await fixture(t);
  for (const shouldApprove of [false, true]) {
    const request = await kit.request(action, 60_000);
    if (shouldApprove) await kit.approve(request.id, action.tenant, 'reviewer');
    assert.equal((await kit.revoke(request.id, 'other')).ok, false);
    assert.equal((await kit.revoke(request.id, action.tenant)).ok, true);
    assert.equal((await kit.approve(request.id, action.tenant, 'reviewer')).ok, false);
    assert.equal((await kit.consume(request.id, action)).ok, false);
    assert.equal((await kit.inspect(request.id, action.tenant))?.state, 'revoked');
  }
});

await test('invalid input and unknown grants fail closed', async (t) => {
  const { kit } = await fixture(t);
  for (const ttl of [0, -1, 1.5, NaN, Infinity, 86_400_001]) {
    await assert.rejects(kit.request(action, ttl), InvalidInputError);
  }
  await assert.rejects(kit.request({ ...action, actor: '' }, 100), InvalidInputError);
  await assert.rejects(kit.request({ ...action, arguments: undefined }, 100), InvalidInputError);
  assert.equal((await kit.consume('missing', action)).ok, false);
  assert.equal((await kit.revoke('missing', action.tenant)).ok, false);
});

await test('approved and consumed states persist across independent connections', async (t) => {
  const { kit, path } = await fixture(t);
  const id = await approved(kit);
  const second = new SqliteApprovalStore(path);
  assert.equal((await new ApprovalKit(second).consume(id, action)).ok, true);
  second.close();
  const reopened = new SqliteApprovalStore(path);
  try {
    assert.equal((await new ApprovalKit(reopened).consume(id, action)).ok, false);
    assert.equal((await kit.inspect(id, action.tenant))?.state, 'consumed');
  } finally { reopened.close(); }
});

async function contenders(t: TestContext, path: string, id: string, modes: string[]) {
  const workers = modes.map((mode) => fork(new URL('./contender.ts', import.meta.url), [path, id, mode], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }));
  t.after(() => { for (const worker of workers) if (worker.exitCode === null) worker.kill(); });
  await Promise.all(workers.map(async (worker) => {
    const messages: unknown[] = await once(worker, 'message');
    assert.equal(messages[0], 'ready');
  }));
  const results = workers.map(async (worker) => {
    const message = once(worker, 'message');
    const exit = once(worker, 'exit');
    const messages: unknown[] = await message;
    const exitValues: unknown[] = await exit;
    assert.equal(exitValues[0], 0);
    const data: unknown = messages[0];
    if (typeof data !== 'object' || data === null || !('ok' in data) || typeof data.ok !== 'boolean') throw new Error('Invalid worker result');
    return data.ok;
  });
  workers.forEach((worker) => worker.send('go'));
  return Promise.all(results);
}

await test('eight independent processes compete for one durable claim', { timeout: 20_000 }, async (t) => {
  const { kit, path } = await fixture(t);
  const id = await approved(kit);
  const results = await contenders(t, path, id, Array<string>(8).fill('consume'));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal((await kit.inspect(id, action.tenant))?.state, 'consumed');
});

await test('revocation and consumption serialize across processes', { timeout: 20_000 }, async (t) => {
  const { kit, path } = await fixture(t);
  const id = await approved(kit);
  const results = await contenders(t, path, id, ['revoke', 'consume']);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal((await kit.consume(id, action)).ok, false);
});

await test('process death after commit leaves the grant consumed', { timeout: 20_000 }, async (t) => {
  const { kit, path } = await fixture(t);
  const id = await approved(kit);
  const worker = fork(new URL('./contender.ts', import.meta.url), [path, id, 'crash'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { if (worker.exitCode === null) worker.kill(); });
  await once(worker, 'message');
  const exit = once(worker, 'exit');
  worker.send('go');
  assert.equal((await exit)[0], 17);
  assert.equal((await kit.consume(id, action)).ok, false);
  assert.equal((await kit.inspect(id, action.tenant))?.state, 'consumed');
});

await test('execution failure never restores a consumed approval', async (t) => {
  const { kit } = await fixture(t);
  const id = await approved(kit);
  const claim = await kit.consume(id, action);
  assert.ok(claim.ok);
  assert.throws(() => { throw new Error('Synthetic provider failure'); });
  assert.equal((await kit.consume(id, action)).ok, false);
  const record = await kit.inspect(id, action.tenant);
  assert.equal(record?.state, 'consumed');
  assert.equal(record?.canonicalArguments, claim.approval.canonicalArguments);
});

await test('storage failure rejects instead of granting permission', async (t) => {
  const { path } = await fixture(t);
  const store = new SqliteApprovalStore(path);
  const kit = new ApprovalKit(store);
  const id = await approved(kit);
  store.close();
  await assert.rejects(kit.consume(id, action));
});

await test('clock regression before approval time denies consumption', async (t) => {
  let now = 1000;
  const { kit } = await fixture(t, () => now);
  const id = await approved(kit);
  now = 999;
  assert.equal((await kit.consume(id, action)).ok, false);
});

await test('expiry is sampled after a contended write lock is acquired', { timeout: 20_000 }, async (t) => {
  const { kit, path } = await fixture(t);
  const request = await kit.request(action, 1500);
  assert.equal((await kit.approve(request.id, action.tenant, 'reviewer')).ok, true);
  const worker = fork(new URL('./contender.ts', import.meta.url), [path, request.id, 'consume'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => { if (worker.exitCode === null) worker.kill(); });
  await once(worker, 'message');
  const blocker = new DatabaseSync(path);
  const result = once(worker, 'message');
  const exit = once(worker, 'exit');
  try {
    blocker.exec('BEGIN IMMEDIATE');
    assert.ok(Date.now() < request.expiresAt);
    worker.send('go');
    await setTimeout(Math.max(1, request.expiresAt - Date.now() + 50));
    blocker.exec('COMMIT');
  } finally { blocker.close(); }
  const messages: unknown[] = await result;
  assert.deepEqual(messages[0], { ok: false, mode: 'consume' });
  assert.equal((await exit)[0], 0);
  assert.equal((await kit.inspect(request.id, action.tenant))?.state, 'approved');
});
