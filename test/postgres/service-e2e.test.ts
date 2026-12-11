import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Pool } from 'pg';
import { migratePostgres } from '@koreshield/approvalkit/migrate';
import { PostgresApprovalStore } from '@koreshield/approvalkit/postgres';
import { ExecutionWorker, PostgresExecutionLedger } from '@koreshield/approvalkit/execution';
import type { ExecutionProvider } from '@koreshield/approvalkit/execution';
import { StripeRefundProvider } from '@koreshield/approvalkit/providers';
import {
  Authenticator,
  createApprovalServer,
  createJsonLogger,
  signHs256Token,
  ToolRegistry,
} from '@koreshield/approvalkit/service';

const connectionString = process.env.APPROVALKIT_TEST_DATABASE_URL;
if (!connectionString) {
  throw new Error('Set APPROVALKIT_TEST_DATABASE_URL to an isolated test database');
}

const admin = new Pool({
  connectionString,
  max: 6,
  connectionTimeoutMillis: 5000,
  application_name: 'approvalkit-e2e-test',
});
admin.on('error', (error) => {
  throw error;
});

try {
  await migratePostgres(admin);

  await test('end-to-end HTTP API, RBAC, idempotency, worker dispatch, lease expiry, and operator reconciliation', async (t) => {
    const tenantA = `tenant-a-${randomUUID()}`;
    const tenantB = `tenant-b-${randomUUID()}`;
    t.after(async () => {
      await admin.query('DELETE FROM approvalkit.audit_events WHERE tenant IN ($1, $2)', [tenantA, tenantB]);
      await admin.query('DELETE FROM approvalkit.execution_attempts WHERE tenant IN ($1, $2)', [tenantA, tenantB]);
      await admin.query('DELETE FROM approvalkit.executions WHERE tenant IN ($1, $2)', [tenantA, tenantB]);
      await admin.query('DELETE FROM approvalkit.approvals WHERE tenant IN ($1, $2)', [tenantA, tenantB]);
    });

    let stripeMode: 'ok' | '429_then_ok' | '500' = 'ok';
    let stripeCalls = 0;
    const stripeServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        stripeCalls += 1;
        res.setHeader('Content-Type', 'application/json');
        if (stripeMode === '429_then_ok' && stripeCalls === 1) {
          res.statusCode = 429;
          res.setHeader('Retry-After', '0');
          res.end(JSON.stringify({ error: { code: 'rate_limit', message: 'Slow down' } }));
          return;
        }
        if (stripeMode === '500') {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: { type: 'api_error', message: 'Unknown failure' } }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ id: `re_mock_${stripeCalls}`, status: 'succeeded' }));
      });
    });
    await new Promise<void>((resolve) => stripeServer.listen(0, '127.0.0.1', () => resolve()));
    t.after(() => new Promise<void>((resolve) => stripeServer.close(() => resolve())));
    const stripePort = (stripeServer.address() as AddressInfo).port;

    const reqTokenA = `req_token_${randomUUID()}`;
    const revTokenA = `rev_token_${randomUUID()}`;
    const execTokenA = `exec_token_${randomUUID()}`;
    const opTokenA = `op_token_${randomUUID()}`;
    const revTokenB = `rev_token_b_${randomUUID()}`;
    const jwtSecret = 'test-jwt-secret-key-with-at-least-32-chars!!';

    const logs: string[] = [];
    const logger = createJsonLogger((line) => logs.push(line));
    const store = new PostgresApprovalStore(admin);
    const ledger = new PostgresExecutionLedger(admin, { baseRetryDelayMs: 10 });
    const authenticator = new Authenticator({
      apiTokens: [
        { token: reqTokenA, tenant: tenantA, actor: 'agent-1', roles: ['requester'] },
        { token: revTokenA, tenant: tenantA, actor: 'human-reviewer', roles: ['reviewer'] },
        { token: execTokenA, tenant: tenantA, actor: 'refund-executor', roles: ['executor'] },
        { token: opTokenA, tenant: tenantA, actor: 'ops-admin', roles: ['operator', 'reviewer'] },
        { token: revTokenB, tenant: tenantB, actor: 'tenant-b-reviewer', roles: ['reviewer'] },
      ],
      jwt: { secret: jwtSecret, issuer: 'approvalkit-test', audience: 'approvalkit-api' },
    });
    const tools = new ToolRegistry();
    const providers = new Map<string, ExecutionProvider>([
      [
        'stripe',
        new StripeRefundProvider({
          apiKey: 'sk_test_mock_key_123456',
          baseUrl: `http://127.0.0.1:${stripePort}`,
        }),
      ],
    ]);

    const server = createApprovalServer({
      pool: admin,
      store,
      ledger,
      authenticator,
      tools,
      logger,
      uiDir: new URL('../../public', import.meta.url).pathname,
      rateLimitMaxRequests: 100,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    async function call(path: string, init: RequestInit = {}, token?: string) {
      const headers = new Headers(init.headers);
      if (token) headers.set('Authorization', `Bearer ${token}`);
      if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
      const response = await fetch(`${baseUrl}${path}`, { ...init, headers });
      const text = await response.text();
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
      return { status: response.status, json, headers: response.headers };
    }

    assert.equal((await call('/healthz')).status, 200);
    assert.equal((await call('/readyz')).status, 200);
    assert.equal((await call('/')).status, 200);
    assert.equal((await call('/v1/approvals')).status, 401);

    const jwtToken = signHs256Token(
      {
        sub: 'jwt-reviewer',
        tenant: tenantA,
        roles: ['reviewer'],
        iss: 'approvalkit-test',
        aud: 'approvalkit-api',
        exp: Math.floor(Date.now() / 1000) + 300,
      },
      jwtSecret,
    );
    const meJwt = await call('/v1/me', {}, jwtToken);
    assert.equal(meJwt.status, 200);

    const badTool = await call(
      '/v1/approvals',
      { method: 'POST', body: JSON.stringify({ tool: 'unknown.tool.v1', ttlMs: 60000, arguments: {} }) },
      reqTokenA,
    );
    assert.equal(badTool.status, 400);

    const refundArgs = {
      paymentIntentId: 'pi_e2e_1001',
      amountMinor: 4200,
      currency: 'usd',
      reason: 'requested_by_customer',
    };
    const idemKey = `idem-${randomUUID()}`;
    const created1 = await call(
      '/v1/approvals',
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idemKey },
        body: JSON.stringify({
          tool: 'stripe.refund.v1',
          ttlMs: 60_000,
          arguments: refundArgs,
          context: { ticketId: 'SUP-901' },
        }),
      },
      reqTokenA,
    );
    assert.equal(created1.status, 201);
    const approval1 = (created1.json as { approval: { id: string; state: string } }).approval;
    assert.equal(approval1.state, 'pending');

    const createdRetry = await call(
      '/v1/approvals',
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idemKey },
        body: JSON.stringify({
          tool: 'stripe.refund.v1',
          ttlMs: 60_000,
          arguments: refundArgs,
        }),
      },
      reqTokenA,
    );
    assert.equal(createdRetry.status, 201);
    assert.equal((createdRetry.json as { approval: { id: string } }).approval.id, approval1.id);

    const createdConflict = await call(
      '/v1/approvals',
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idemKey },
        body: JSON.stringify({
          tool: 'stripe.refund.v1',
          ttlMs: 60_000,
          arguments: { ...refundArgs, amountMinor: 4201 },
        }),
      },
      reqTokenA,
    );
    assert.equal(createdConflict.status, 409);

    assert.equal((await call(`/v1/approvals/${approval1.id}`, {}, revTokenB)).status, 404);
    assert.equal((await call(`/v1/approvals/${approval1.id}/approve`, { method: 'POST', body: '{}' }, reqTokenA)).status, 403);

    const approved = await call(
      `/v1/approvals/${approval1.id}/approve`,
      { method: 'POST', body: '{}' },
      revTokenA,
    );
    assert.equal(approved.status, 200);
    assert.equal((approved.json as { approval: { state: string } }).approval.state, 'approved');

    const secondApprove = await call(
      `/v1/approvals/${approval1.id}/approve`,
      { method: 'POST', body: '{}' },
      revTokenA,
    );
    assert.equal(secondApprove.status, 409);

    const wrongArgsExec = await call(
      `/v1/approvals/${approval1.id}/execute`,
      {
        method: 'POST',
        body: JSON.stringify({
          actor: 'agent-1',
          tool: 'stripe.refund.v1',
          arguments: { ...refundArgs, amountMinor: 9999 },
        }),
      },
      execTokenA,
    );
    assert.equal(wrongArgsExec.status, 409);

    const scheduled = await call(
      `/v1/approvals/${approval1.id}/execute`,
      {
        method: 'POST',
        body: JSON.stringify({
          actor: 'agent-1',
          tool: 'stripe.refund.v1',
          arguments: refundArgs,
        }),
      },
      execTokenA,
    );
    assert.equal(scheduled.status, 202);
    const exec1 = (scheduled.json as { execution: { id: string; status: string } }).execution;
    assert.equal(exec1.status, 'queued');

    const dupApproval = await call(
      '/v1/approvals',
      {
        method: 'POST',
        body: JSON.stringify({ tool: 'stripe.refund.v1', ttlMs: 60_000, arguments: refundArgs }),
      },
      reqTokenA,
    );
    const dupId = (dupApproval.json as { approval: { id: string } }).approval.id;
    assert.equal((await call(`/v1/approvals/${dupId}/approve`, { method: 'POST', body: '{}' }, revTokenA)).status, 200);
    const dupExec = await call(
      `/v1/approvals/${dupId}/execute`,
      {
        method: 'POST',
        body: JSON.stringify({ actor: 'agent-1', tool: 'stripe.refund.v1', arguments: refundArgs }),
      },
      execTokenA,
    );
    assert.equal(dupExec.status, 409);
    const dupInspect = await call(`/v1/approvals/${dupId}`, {}, revTokenA);
    assert.equal((dupInspect.json as { approval: { state: string } }).approval.state, 'approved');

    stripeMode = '429_then_ok';
    const worker = new ExecutionWorker(ledger, providers, { workerId: 'worker-e2e' });
    const after429 = await worker.runOnce();
    assert.equal(after429?.status, 'failed_retryable');
    await new Promise((r) => setTimeout(r, 25));
    const afterOk = await worker.runOnce();
    assert.equal(afterOk?.status, 'succeeded');
    assert.equal(afterOk?.providerReference, 're_mock_2');

    const toReject = await call(
      '/v1/approvals',
      {
        method: 'POST',
        body: JSON.stringify({
          tool: 'stripe.refund.v1',
          ttlMs: 60_000,
          arguments: { ...refundArgs, paymentIntentId: 'pi_e2e_reject' },
        }),
      },
      reqTokenA,
    );
    const rejectId = (toReject.json as { approval: { id: string } }).approval.id;
    const rejected = await call(
      `/v1/approvals/${rejectId}/reject`,
      { method: 'POST', body: JSON.stringify({ reason: 'Customer withdrew dispute' }) },
      revTokenA,
    );
    assert.equal(rejected.status, 200);
    assert.equal((rejected.json as { approval: { state: string; rejectionReason: string } }).approval.state, 'rejected');
    assert.equal(
      (rejected.json as { approval: { rejectionReason: string } }).approval.rejectionReason,
      'Customer withdrew dispute',
    );

    stripeMode = '500';
    const uncertainReq = await call(
      '/v1/approvals',
      {
        method: 'POST',
        body: JSON.stringify({
          tool: 'stripe.refund.v1',
          ttlMs: 60_000,
          arguments: { ...refundArgs, paymentIntentId: 'pi_e2e_uncertain' },
        }),
      },
      reqTokenA,
    );
    const uncertainApprovalId = (uncertainReq.json as { approval: { id: string } }).approval.id;
    await call(`/v1/approvals/${uncertainApprovalId}/approve`, { method: 'POST', body: '{}' }, revTokenA);
    const uncertainExecRes = await call(
      `/v1/approvals/${uncertainApprovalId}/execute`,
      {
        method: 'POST',
        body: JSON.stringify({
          actor: 'agent-1',
          tool: 'stripe.refund.v1',
          arguments: { ...refundArgs, paymentIntentId: 'pi_e2e_uncertain' },
        }),
      },
      execTokenA,
    );
    const uncertainExecId = (uncertainExecRes.json as { execution: { id: string } }).execution.id;
    const failed500 = await worker.runOnce();
    assert.equal(failed500?.status, 'uncertain');

    assert.equal(
      (
        await call(
          `/v1/executions/${uncertainExecId}/reconcile`,
          { method: 'POST', body: JSON.stringify({ action: 'retry_dispatch', note: 'Unauthorized attempt' }) },
          revTokenA,
        )
      ).status,
      403,
    );

    stripeMode = 'ok';
    const reconciledRetry = await call(
      `/v1/executions/${uncertainExecId}/reconcile`,
      { method: 'POST', body: JSON.stringify({ action: 'retry_dispatch', note: 'Verified absent in Stripe dashboard' }) },
      opTokenA,
    );
    assert.equal(reconciledRetry.status, 200);
    const afterRetry = await worker.runOnce();
    assert.equal(afterRetry?.status, 'succeeded');

    const approvalAfterRetry = await call(`/v1/approvals/${uncertainApprovalId}`, {}, opTokenA);
    assert.equal((approvalAfterRetry.json as { approval: { state: string } }).approval.state, 'consumed');

    const audit = await call('/v1/audit', {}, opTokenA);
    assert.equal(audit.status, 200);
    assert.ok((audit.json as { items: unknown[] }).items.length >= 6);

    const combinedLogs = logs.join('\n');
    assert.ok(!combinedLogs.includes(reqTokenA));
    assert.ok(!combinedLogs.includes('pi_e2e_1001'));
  });

  await test('worker lease expiry moves abandoned dispatching execution to uncertain', async (t) => {
    const tenant = `tenant-lease-${randomUUID()}`;
    t.after(async () => {
      await admin.query('DELETE FROM approvalkit.audit_events WHERE tenant = $1', [tenant]);
      await admin.query('DELETE FROM approvalkit.execution_attempts WHERE tenant = $1', [tenant]);
      await admin.query('DELETE FROM approvalkit.executions WHERE tenant = $1', [tenant]);
      await admin.query('DELETE FROM approvalkit.approvals WHERE tenant = $1', [tenant]);
    });

    const store = new PostgresApprovalStore(admin);
    const ledger = new PostgresExecutionLedger(admin);
    const action = {
      tenant,
      actor: 'agent-lease',
      tool: 'stripe.refund.v1',
      arguments: { paymentIntentId: 'pi_lease_1', amountMinor: 1000, currency: 'usd' },
    };
    const created = await store.create(
      {
        tenant,
        actor: action.actor,
        tool: action.tool,
        canonicalArguments: JSON.stringify(action.arguments),
        digest: 'a'.repeat(64),
      },
      60_000,
    );
    assert.ok(created.id);
    await admin.query('DELETE FROM approvalkit.approvals WHERE id = $1', [created.id]);

    const { ApprovalKit } = await import('@koreshield/approvalkit');
    const kit = new ApprovalKit(store);
    const req = await kit.request(action, 60_000);
    assert.equal((await kit.approve(req.id, tenant, 'reviewer')).ok, true);
    const claimed = await ledger.claimAndSchedule({
      approvalId: req.id,
      action,
      executorId: 'exec-1',
      providerName: 'stripe',
      businessKey: 'lease-test-1',
    });
    assert.ok(claimed.ok);

    const work = await ledger.claimNextRunnable('crashed-worker', 1000);
    assert.ok(work);
    await admin.query('UPDATE approvalkit.executions SET lease_expires_at = 1 WHERE id = $1', [work.execution.id]);
    const reaped = await ledger.reapExpiredLeases('recovery-worker');
    assert.equal(reaped, 1);

    const inspected = await ledger.getExecution(work.execution.id, tenant);
    assert.equal(inspected?.status, 'uncertain');
    assert.equal(inspected?.lastErrorCode, 'worker_lease_expired');
  });

  await test('runtime role privileges cover executions and append-only audit without DELETE', async (t) => {
    const tenant = `tenant-priv-${randomUUID()}`;
    const role = `approvalkit_rt_${randomUUID().slice(0, 8)}`;
    t.after(async () => {
      await admin.query('DELETE FROM approvalkit.audit_events WHERE tenant = $1', [tenant]);
      await admin.query('DELETE FROM approvalkit.execution_attempts WHERE tenant = $1', [tenant]);
      await admin.query('DELETE FROM approvalkit.executions WHERE tenant = $1', [tenant]);
      await admin.query('DELETE FROM approvalkit.approvals WHERE tenant = $1', [tenant]);
    });

    await admin.query(`
      CREATE ROLE ${role} LOGIN;
      GRANT CONNECT ON DATABASE postgres TO ${role};
      GRANT USAGE ON SCHEMA approvalkit TO ${role};
      GRANT SELECT, INSERT, UPDATE ON approvalkit.approvals TO ${role};
      GRANT SELECT, INSERT, UPDATE ON approvalkit.executions TO ${role};
      GRANT SELECT, INSERT, UPDATE ON approvalkit.execution_attempts TO ${role};
      GRANT SELECT, INSERT ON approvalkit.audit_events TO ${role};
    `);
    const url = new URL(connectionString);
    url.username = role;
    url.password = '';
    const runtimePool = new Pool({ connectionString: url.toString(), max: 2 });
    try {
      const ledger = new PostgresExecutionLedger(runtimePool);
      await ledger.recordAuditEvent({
        tenant,
        approvalId: null,
        executionId: null,
        eventType: 'test.event',
        actorId: 'tester',
        actorRole: 'operator',
        details: { ok: true },
      });
      await assert.rejects(runtimePool.query('DELETE FROM approvalkit.executions'), { code: '42501' });
      await assert.rejects(runtimePool.query('DELETE FROM approvalkit.audit_events'), { code: '42501' });
      await assert.rejects(runtimePool.query("UPDATE approvalkit.audit_events SET event_type = 'tampered'"), {
        code: '42501',
      });
    } finally {
      await runtimePool.end();
      await admin.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
    }
  });
} finally {
  await admin.end();
}
