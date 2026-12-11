import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApprovalKit } from '@koreshield/approvalkit';
import { SqliteApprovalStore } from '@koreshield/approvalkit/sqlite';

interface Refund {
  amountMinor: number;
  currency: string;
  recipient: string;
  orderId: string;
}

function refund(value: unknown): Refund {
  if (typeof value !== 'object' || value === null ||
      !('amountMinor' in value) || typeof value.amountMinor !== 'number' || !Number.isSafeInteger(value.amountMinor) || value.amountMinor <= 0 ||
      !('currency' in value) || value.currency !== 'NGN' ||
      !('recipient' in value) || typeof value.recipient !== 'string' ||
      !('orderId' in value) || typeof value.orderId !== 'string') throw new Error('Invalid refund arguments');
  return { amountMinor: value.amountMinor, currency: value.currency, recipient: value.recipient, orderId: value.orderId };
}

const directory = await mkdtemp(join(tmpdir(), 'approvalkit-demo-'));
const store = new SqliteApprovalStore(join(directory, 'approvals.sqlite'));
const kit = new ApprovalKit(store);
const action = {
  tenant: 'synthetic-shop', actor: 'refund-agent', tool: 'refund.issue:v1',
  arguments: { amountMinor: 2500, currency: 'NGN', recipient: 'synthetic-customer', orderId: 'order-001' },
};
const ledger = new Map<string, Refund>();

try {
  const request = await kit.request(action, 60_000);
  console.log('Requested:', request.state);
  const review = await kit.inspect(request.id, action.tenant);
  assert.ok(review);
  console.log('Review exact action:', review.tool, review.canonicalArguments);
  assert.equal((await kit.approve(request.id, action.tenant, 'synthetic-reviewer')).ok, true);
  console.log('Approved by synthetic reviewer');
  const changed = await kit.consume(request.id, { ...action, arguments: { ...action.arguments, amountMinor: 5000 } });
  assert.equal(changed.ok, false);
  console.log('Changed amount:', changed.reason);
  const claim = await kit.consume(request.id, action);
  if (!claim.ok) throw new Error('Expected approval claim');
  const payload = refund(JSON.parse(claim.approval.canonicalArguments));
  const idempotencyKey = claim.approval.id;
  if (!ledger.has(idempotencyKey)) ledger.set(idempotencyKey, payload);
  assert.equal(ledger.size, 1);
  console.log('Synthetic refund recorded:', ledger.get(idempotencyKey));
  const replay = await kit.consume(request.id, action);
  assert.equal(replay.ok, false);
  console.log('Replay:', replay.reason);
} finally {
  store.close();
  await rm(directory, { recursive: true, force: true });
}
