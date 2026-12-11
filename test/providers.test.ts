import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Execution } from '@koreshield/approvalkit/execution';
import { StripeRefundProvider, WebhookExecutionProvider } from '@koreshield/approvalkit/providers';

function sampleExecution(overrides: Partial<Execution> = {}): Execution {
  return Object.freeze({
    id: 'exec-1',
    approvalId: 'appr-1',
    tenant: 'tenant-a',
    actor: 'agent-1',
    executorId: 'exec-worker',
    tool: 'stripe.refund.v1',
    canonicalArguments: JSON.stringify({
      amountMinor: 2500,
      currency: 'usd',
      paymentIntentId: 'pi_test_12345',
      reason: 'requested_by_customer',
    }),
    digest: '0'.repeat(64),
    businessKey: 'stripe-refund:pi_test_12345:2500:usd',
    providerName: 'stripe',
    providerIdempotencyKey: 'ak_appr-1',
    status: 'dispatching',
    attemptCount: 1,
    maxAttempts: 3,
    nextAttemptAt: 0,
    leaseOwner: 'worker-1',
    leaseExpiresAt: 60_000,
    providerReference: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    createdAt: 1000,
    updatedAt: 1000,
    completedAt: null,
    reconciledBy: null,
    reconciledAt: null,
    reconciliationNote: null,
    ...overrides,
  });
}

await test('StripeRefundProvider sends form-encoded refund with Idempotency-Key and classifies outcomes', async (t) => {
  let mode: 'ok' | '402' | '429' | '500' | 'hang' = 'ok';
  const seenKeys = new Map<string, string>();
  let lastAuth = '';
  let lastBody = '';

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      lastAuth = req.headers.authorization ?? '';
      lastBody = Buffer.concat(chunks).toString('utf8');
      const idemKey = String(req.headers['idempotency-key'] ?? '');

      if (mode === 'hang') {
        return;
      }
      if (mode === '402') {
        res.statusCode = 402;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { code: 'charge_already_refunded', message: 'Already refunded' } }));
        return;
      }
      if (mode === '429') {
        res.statusCode = 429;
        res.setHeader('Retry-After', '3');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { code: 'rate_limit', message: 'Too many requests' } }));
        return;
      }
      if (mode === '500') {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { type: 'api_error', message: 'Internal Stripe error' } }));
        return;
      }
      const existing = seenKeys.get(idemKey) ?? `re_${seenKeys.size + 1}`;
      seenKeys.set(idemKey, existing);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: existing, status: 'succeeded' }));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;

  const provider = new StripeRefundProvider({
    apiKey: 'sk_test_example_key_1234',
    baseUrl: `http://127.0.0.1:${port}`,
  });

  const exec = sampleExecution();
  const ok1 = await provider.execute(exec, AbortSignal.timeout(5000));
  assert.equal(ok1.outcome, 'succeeded');
  assert.equal(ok1.providerReference, 're_1');
  assert.equal(lastAuth, 'Bearer sk_test_example_key_1234');
  const params = new URLSearchParams(lastBody);
  assert.equal(params.get('payment_intent'), 'pi_test_12345');
  assert.equal(params.get('amount'), '2500');
  assert.equal(params.get('reason'), 'requested_by_customer');
  assert.equal(params.get('metadata[approval_id]'), 'appr-1');

  const ok2 = await provider.execute(exec, AbortSignal.timeout(5000));
  assert.equal(ok2.outcome, 'succeeded');
  assert.equal(ok2.providerReference, 're_1');

  mode = '402';
  const perm = await provider.execute(exec, AbortSignal.timeout(5000));
  assert.equal(perm.outcome, 'failed_permanent');
  assert.equal(perm.errorCode, 'charge_already_refunded');

  mode = '429';
  const retry = await provider.execute(exec, AbortSignal.timeout(5000));
  assert.equal(retry.outcome, 'failed_retryable');
  assert.equal(retry.retryAfterMs, 3000);

  mode = '500';
  const uncertain = await provider.execute(exec, AbortSignal.timeout(5000));
  assert.equal(uncertain.outcome, 'uncertain');

  mode = 'hang';
  const timedOut = await provider.execute(exec, AbortSignal.timeout(100));
  assert.equal(timedOut.outcome, 'uncertain');
  assert.equal(timedOut.errorCode, 'stripe_timeout');
});

await test('WebhookExecutionProvider signs payloads with HMAC-SHA256 and enforces HTTPS', async (t) => {
  assert.throws(() => {
    new WebhookExecutionProvider({
      targets: new Map([['billing', { url: 'http://example.com/hook', signingSecret: 'super-secret-signing-key' }]]),
    });
  }, /HTTPS/);

  const secret = 'super-secret-signing-key-1234';
  let verifiedSig = false;

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const sigHeader = String(req.headers['x-approvalkit-signature'] ?? '');
      const match = /^t=([0-9]+),v1=([0-9a-f]{64})$/.exec(sigHeader);
      if (match) {
        const expected = createHmac('sha256', secret).update(`${match[1]}.${body}`).digest('hex');
        verifiedSig = expected === match[2];
      }
      res.statusCode = 200;
      res.setHeader('x-receipt-id', 'rcpt_999');
      res.end('ok');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;

  const provider = new WebhookExecutionProvider({
    targets: new Map([['billing', { url: `http://127.0.0.1:${port}/hook`, signingSecret: secret }]]),
    allowInsecureLocalhost: true,
  });

  const exec = sampleExecution({
    tool: 'webhook.dispatch.v1',
    providerName: 'webhook',
    canonicalArguments: JSON.stringify({
      operationKey: 'op-42',
      payload: { invoice: 'inv_1' },
      target: 'billing',
    }),
  });

  const result = await provider.execute(exec, AbortSignal.timeout(5000));
  assert.equal(result.outcome, 'succeeded');
  assert.equal(result.providerReference, 'rcpt_999');
  assert.equal(verifiedSig, true);
});
