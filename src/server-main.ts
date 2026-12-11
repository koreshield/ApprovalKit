import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { PostgresExecutionLedger } from './execution/postgres-ledger.js';
import type { ExecutionProvider } from './execution/types.js';
import { ExecutionWorker } from './execution/worker.js';
import { PostgresApprovalStore } from './postgres.js';
import { StripeRefundProvider } from './providers/stripe.js';
import { WebhookExecutionProvider } from './providers/webhook.js';
import type { WebhookTargetConfig } from './providers/webhook.js';
import { Authenticator } from './service/auth.js';
import type { ApiTokenConfig, JwtAuthConfig } from './service/auth.js';
import { createJsonLogger } from './service/logger.js';
import { createApprovalServer } from './service/server.js';
import { ToolRegistry } from './service/tools.js';

function parseOptionalInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`Invalid numeric configuration value: expected integer between ${min} and ${max}`);
  }
  return parsed;
}

function loadApiTokens(): readonly ApiTokenConfig[] {
  const inline = process.env.APPROVALKIT_API_TOKENS_JSON;
  const filePath = process.env.APPROVALKIT_API_TOKENS_FILE;
  const raw = inline ?? (filePath ? readFileSync(filePath, 'utf8') : null);
  if (!raw) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error('APPROVALKIT_API_TOKENS_JSON must be a JSON array');
  return parsed as ApiTokenConfig[];
}

function loadJwtConfig(): JwtAuthConfig | undefined {
  const secret = process.env.APPROVALKIT_JWT_SECRET;
  if (!secret) return undefined;
  if (secret.length < 32) throw new Error('APPROVALKIT_JWT_SECRET must be at least 32 characters');
  return {
    secret,
    issuer: process.env.APPROVALKIT_JWT_ISSUER ?? 'approvalkit',
    audience: process.env.APPROVALKIT_JWT_AUDIENCE ?? 'approvalkit-api',
  };
}

function loadWebhookTargets(): ReadonlyMap<string, WebhookTargetConfig> {
  const raw = process.env.APPROVALKIT_WEBHOOK_TARGETS_JSON;
  const map = new Map<string, WebhookTargetConfig>();
  if (!raw) return map;
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('APPROVALKIT_WEBHOOK_TARGETS_JSON must be a JSON object');
  }
  for (const [name, cfg] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof cfg === 'object' && cfg !== null) {
      const rec = cfg as Record<string, unknown>;
      if (typeof rec.url === 'string' && typeof rec.signingSecret === 'string') {
        map.set(name, { url: rec.url, signingSecret: rec.signingSecret });
        continue;
      }
    }
    throw new Error(`Invalid webhook target config for "${name}"`);
  }
  return map;
}

export async function startProductionService(): Promise<void> {
  const logger = createJsonLogger();
  const connectionString = process.env.APPROVALKIT_DATABASE_URL;
  if (!connectionString) {
    throw new Error('APPROVALKIT_DATABASE_URL is required');
  }

  const host = process.env.APPROVALKIT_HOST ?? '127.0.0.1';
  const port = parseOptionalInt(process.env.APPROVALKIT_PORT, 8080, 0, 65535);
  const poolMax = parseOptionalInt(process.env.APPROVALKIT_POOL_MAX, 5, 1, 50);
  const enableWorker = process.env.APPROVALKIT_ENABLE_WORKER !== 'false';
  const secureCookies = process.env.APPROVALKIT_SECURE_COOKIES === 'true';

  const apiTokens = loadApiTokens();
  const jwt = loadJwtConfig();
  if (apiTokens.length === 0 && !jwt) {
    throw new Error('Configure APPROVALKIT_API_TOKENS_JSON, APPROVALKIT_API_TOKENS_FILE, or APPROVALKIT_JWT_SECRET');
  }

  const pool = new Pool({
    connectionString,
    max: poolMax,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30_000,
    application_name: 'approvalkit-service',
  });
  pool.on('error', (error) => {
    logger.error('postgres_pool_error', { error });
  });

  const store = new PostgresApprovalStore(pool);
  const ledger = new PostgresExecutionLedger(pool);
  const authenticator = new Authenticator({
    apiTokens,
    ...(jwt ? { jwt } : {}),
  });
  const tools = new ToolRegistry();

  const providers = new Map<string, ExecutionProvider>();
  if (process.env.STRIPE_SECRET_KEY) {
    providers.set(
      'stripe',
      new StripeRefundProvider({
        apiKey: process.env.STRIPE_SECRET_KEY,
        ...(process.env.STRIPE_API_BASE_URL ? { baseUrl: process.env.STRIPE_API_BASE_URL } : {}),
      }),
    );
  }
  const webhookTargets = loadWebhookTargets();
  if (webhookTargets.size > 0) {
    providers.set(
      'webhook',
      new WebhookExecutionProvider({
        targets: webhookTargets,
        allowInsecureLocalhost: process.env.APPROVALKIT_ALLOW_LOCAL_WEBHOOKS === 'true',
      }),
    );
  }

  const currentDir = dirname(fileURLToPath(import.meta.url));
  const uiDir = process.env.APPROVALKIT_UI_DIR ?? join(currentDir, '..', 'public');

  const server = createApprovalServer({
    pool,
    store,
    ledger,
    authenticator,
    tools,
    logger,
    uiDir,
    secureCookies,
  });

  const worker = enableWorker
    ? new ExecutionWorker(ledger, providers, {
        pollIntervalMs: parseOptionalInt(process.env.APPROVALKIT_WORKER_POLL_MS, 1000, 100, 60_000),
        leaseDurationMs: parseOptionalInt(process.env.APPROVALKIT_WORKER_LEASE_MS, 30_000, 5000, 300_000),
        providerTimeoutMs: parseOptionalInt(process.env.APPROVALKIT_PROVIDER_TIMEOUT_MS, 15_000, 1000, 120_000),
        onError: (error) => logger.error('worker_loop_error', { error }),
      })
    : null;

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  if (worker) worker.start();
  const address = server.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : port;
  logger.info('service_started', {
    host,
    port: boundPort,
    workerEnabled: enableWorker,
    registeredProviders: Array.from(providers.keys()),
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('service_stopping', { signal });
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    if (worker) await worker.stop();
    await pool.end();
    logger.info('service_stopped', { signal });
  };

  process.once('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
  process.once('SIGINT', () => {
    void shutdown('SIGINT');
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startProductionService().catch((error: unknown) => {
    const logger = createJsonLogger();
    logger.error('service_fatal', { error });
    process.exitCode = 1;
  });
}
