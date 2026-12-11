import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import type { Pool } from 'pg';
import { boundedText, IdempotencyConflictError, identifier, InvalidInputError } from '../canonical.js';
import type { PostgresExecutionLedger } from '../execution/postgres-ledger.js';
import type { ExecutionStatus, ReconcileCommand } from '../execution/types.js';
import { ApprovalKit } from '../index.js';
import type { PostgresApprovalStore } from '../postgres.js';
import type { Approval, ApprovalState } from '../types.js';
import { hasAnyRole } from './auth.js';
import type { Authenticator, Principal } from './auth.js';
import { createJsonLogger } from './logger.js';
import type { Logger } from './logger.js';
import { SlidingWindowRateLimiter } from './rate-limit.js';
import type { ToolRegistry } from './tools.js';

export interface ApprovalServerOptions {
  readonly pool: Pool;
  readonly store: PostgresApprovalStore;
  readonly ledger: PostgresExecutionLedger;
  readonly authenticator: Authenticator;
  readonly tools: ToolRegistry;
  readonly logger?: Logger;
  readonly uiDir?: string;
  readonly requireDistinctReviewer?: boolean;
  readonly maxPendingPerTenant?: number;
  readonly rateLimitWindowMs?: number;
  readonly rateLimitMaxRequests?: number;
  readonly maxBodyBytes?: number;
  readonly secureCookies?: boolean;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const VALID_APPROVAL_STATES: ReadonlySet<string> = new Set<ApprovalState>([
  'pending',
  'approved',
  'rejected',
  'revoked',
  'consumed',
]);

const VALID_EXECUTION_STATUSES: ReadonlySet<string> = new Set<ExecutionStatus>([
  'queued',
  'dispatching',
  'succeeded',
  'failed_retryable',
  'failed_permanent',
  'uncertain',
  'reconciled_succeeded',
  'reconciled_aborted',
]);

function setSecurityHeaders(res: ServerResponse, isUi: boolean): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (isUi) {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    );
  } else {
    res.setHeader('Cache-Control', 'no-store');
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  setSecurityHeaders(res, false);
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  const contentType = req.headers['content-type'];
  if (contentType !== undefined && !contentType.toLowerCase().includes('application/json')) {
    throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpError(413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  if (total === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_body', 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function parseLimit(value: string | null): number | undefined {
  if (value === null || value === '') return undefined;
  if (!/^[0-9]+$/.test(value)) throw new HttpError(400, 'invalid_limit', 'limit must be an integer between 1 and 100');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
    throw new HttpError(400, 'invalid_limit', 'limit must be an integer between 1 and 100');
  }
  return parsed;
}

function formatApproval(approval: Approval, tools: ToolRegistry, serverTime?: number): Record<string, unknown> {
  const toolDef = tools.get(approval.tool);
  let parsedArgs: unknown = null;
  let summary: readonly { readonly label: string; readonly value: string }[] = [];
  try {
    parsedArgs = JSON.parse(approval.canonicalArguments);
    if (toolDef) {
      summary = toolDef.summarize(toolDef.validateArguments(parsedArgs));
    }
  } catch {
    summary = [];
  }
  let parsedContext: unknown = null;
  if (approval.contextJson !== null) {
    try {
      parsedContext = JSON.parse(approval.contextJson);
    } catch {
      parsedContext = null;
    }
  }
  const effectiveNow = serverTime ?? Date.now();
  const isExpired =
    (approval.state === 'pending' || approval.state === 'approved') && approval.expiresAt <= effectiveNow;

  return {
    id: approval.id,
    tenant: approval.tenant,
    actor: approval.actor,
    tool: approval.tool,
    canonicalArguments: approval.canonicalArguments,
    arguments: parsedArgs,
    digest: approval.digest,
    state: approval.state,
    isExpired,
    createdAt: approval.createdAt,
    expiresAt: approval.expiresAt,
    approvedBy: approval.approvedBy,
    approvedAt: approval.approvedAt,
    rejectedBy: approval.rejectedBy,
    rejectedAt: approval.rejectedAt,
    rejectionReason: approval.rejectionReason,
    revokedAt: approval.revokedAt,
    consumedAt: approval.consumedAt,
    context: parsedContext,
    businessKey: approval.businessKey,
    summary,
  };
}

export function createApprovalServer(options: ApprovalServerOptions): Server {
  const kit = new ApprovalKit(options.store);
  const logger = options.logger ?? createJsonLogger();
  const requireDistinctReviewer = options.requireDistinctReviewer ?? true;
  const maxPendingPerTenant = options.maxPendingPerTenant ?? 500;
  const maxBodyBytes = options.maxBodyBytes ?? 131_072;
  const secureCookies = options.secureCookies ?? false;
  const uiDir = options.uiDir ? resolve(options.uiDir) : null;
  const rateLimiter = new SlidingWindowRateLimiter({
    windowMs: options.rateLimitWindowMs ?? 60_000,
    maxRequests: options.rateLimitMaxRequests ?? 120,
  });

  function requireAuth(req: IncomingMessage): Principal {
    const principal = options.authenticator.authenticateRequest(req);
    if (!principal) {
      throw new HttpError(401, 'unauthenticated', 'Valid authentication credentials are required');
    }
    const rate = rateLimiter.check(`${principal.tenant}:${principal.actor}`);
    if (!rate.allowed) {
      throw new HttpError(429, 'rate_limited', 'Rate limit exceeded', {
        retryAfterSeconds: rate.retryAfterSeconds,
      });
    }
    return principal;
  }

  async function serveStatic(pathname: string, res: ServerResponse): Promise<boolean> {
    if (!uiDir) return false;
    const targetFile =
      pathname === '/' || pathname === '/index.html'
        ? 'index.html'
        : pathname === '/app.js'
          ? 'app.js'
          : pathname === '/styles.css'
            ? 'styles.css'
            : null;
    if (!targetFile) return false;
    const fullPath = resolve(join(uiDir, targetFile));
    if (!fullPath.startsWith(uiDir)) return false;
    try {
      const content = await readFile(fullPath);
      setSecurityHeaders(res, true);
      const contentType = targetFile.endsWith('.html')
        ? 'text/html; charset=utf-8'
        : targetFile.endsWith('.js')
          ? 'application/javascript; charset=utf-8'
          : 'text/css; charset=utf-8';
      res.statusCode = 200;
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', content.length);
      res.end(content);
      return true;
    } catch {
      return false;
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://localhost');
    const pathname = url.pathname;

    if (method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (method === 'GET' && pathname === '/readyz') {
      try {
        await options.pool.query('SELECT 1');
        sendJson(res, 200, { status: 'ready' });
      } catch (error) {
        logger.error('readiness_check_failed', { error });
        sendJson(res, 503, { status: 'unavailable' });
      }
      return;
    }

    if (method === 'GET' && !pathname.startsWith('/v1/')) {
      const served = await serveStatic(pathname, res);
      if (served) return;
      sendJson(res, 404, { error: { code: 'not_found', message: 'Route not found' } });
      return;
    }

    if (method === 'POST' && pathname === '/v1/auth/session') {
      const body = await readJsonBody(req, 8192);
      const token = typeof body.token === 'string' ? body.token.trim() : '';
      const principal = token.length > 0 ? options.authenticator.verifyToken(token) : null;
      if (!principal) {
        throw new HttpError(401, 'invalid_credentials', 'Invalid credentials');
      }
      const cookieParts = [
        `${options.authenticator.sessionCookieName}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Strict',
        'Max-Age=28800',
      ];
      if (secureCookies) cookieParts.push('Secure');
      res.setHeader('Set-Cookie', cookieParts.join('; '));
      sendJson(res, 200, {
        principal: {
          tenant: principal.tenant,
          actor: principal.actor,
          roles: Array.from(principal.roles),
          authMethod: principal.authMethod,
        },
      });
      return;
    }

    if (method === 'POST' && pathname === '/v1/auth/logout') {
      const cookieParts = [
        `${options.authenticator.sessionCookieName}=`,
        'Path=/',
        'HttpOnly',
        'SameSite=Strict',
        'Max-Age=0',
      ];
      if (secureCookies) cookieParts.push('Secure');
      res.setHeader('Set-Cookie', cookieParts.join('; '));
      sendJson(res, 200, { ok: true });
      return;
    }

    const principal = requireAuth(req);

    if (method === 'GET' && pathname === '/v1/me') {
      sendJson(res, 200, {
        principal: {
          tenant: principal.tenant,
          actor: principal.actor,
          roles: Array.from(principal.roles),
          authMethod: principal.authMethod,
        },
      });
      return;
    }

    if (method === 'GET' && pathname === '/v1/tools') {
      sendJson(res, 200, { tools: options.tools.list() });
      return;
    }

    if (method === 'POST' && pathname === '/v1/approvals') {
      if (!hasAnyRole(principal, ['requester'])) {
        throw new HttpError(403, 'forbidden', 'Requester role is required to create approval requests');
      }
      const body = await readJsonBody(req, maxBodyBytes);
      const toolName = typeof body.tool === 'string' ? body.tool : '';
      const toolDef = options.tools.get(toolName);
      if (!toolDef) {
        throw new HttpError(400, 'tool_not_allowlisted', `Tool "${toolName}" is not allowlisted`);
      }
      const ttlMs = body.ttlMs;
      if (typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > toolDef.maxTtlMs) {
        throw new HttpError(400, 'invalid_ttl', `ttlMs must be an integer between 1 and ${toolDef.maxTtlMs}`);
      }
      const validatedArgs = toolDef.validateArguments(body.arguments);
      const businessKey = toolDef.deriveBusinessKey(validatedArgs);

      const idempotencyHeader = req.headers['idempotency-key'];
      const idempotencyKey =
        typeof idempotencyHeader === 'string' && idempotencyHeader.trim().length > 0
          ? identifier(idempotencyHeader.trim(), 'Idempotency-Key')
          : undefined;

      const pendingCount = await options.store.countLivePending(principal.tenant);
      if (pendingCount >= maxPendingPerTenant && idempotencyKey === undefined) {
        throw new HttpError(429, 'too_many_pending', 'Tenant has reached maximum live pending approvals');
      }

      const approval = await kit.request(
        {
          tenant: principal.tenant,
          actor: principal.actor,
          tool: toolDef.name,
          arguments: validatedArgs,
        },
        ttlMs,
        {
          ...(body.context !== undefined ? { context: body.context } : {}),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          businessKey,
        },
      );

      await options.ledger.recordAuditEvent({
        tenant: principal.tenant,
        approvalId: approval.id,
        executionId: null,
        eventType: 'approval.requested',
        actorId: principal.actor,
        actorRole: 'requester',
        details: { tool: approval.tool, ttlMs, expiresAt: approval.expiresAt },
      });

      logger.info('approval_requested', {
        tenant: principal.tenant,
        actor: principal.actor,
        approvalId: approval.id,
        tool: approval.tool,
      });

      sendJson(res, 201, { approval: formatApproval(approval, options.tools) });
      return;
    }

    if (method === 'GET' && pathname === '/v1/approvals') {
      const canSeeAll = hasAnyRole(principal, ['reviewer', 'operator']);
      if (!canSeeAll && !hasAnyRole(principal, ['requester'])) {
        throw new HttpError(403, 'forbidden', 'Insufficient role to list approvals');
      }
      const stateParam = url.searchParams.get('state');
      let state: ApprovalState | undefined;
      if (stateParam !== null && stateParam !== '') {
        if (!VALID_APPROVAL_STATES.has(stateParam)) {
          throw new HttpError(400, 'invalid_state', 'Invalid approval state filter');
        }
        state = stateParam as ApprovalState;
      }
      const toolParam = url.searchParams.get('tool') ?? undefined;
      const actorParam = canSeeAll ? (url.searchParams.get('actor') ?? undefined) : principal.actor;
      const cursorParam = url.searchParams.get('cursor') ?? undefined;
      const limit = parseLimit(url.searchParams.get('limit'));

      const page = await kit.list({
        tenant: principal.tenant,
        ...(state !== undefined ? { state } : {}),
        ...(toolParam ? { tool: toolParam } : {}),
        ...(actorParam ? { actor: actorParam } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursorParam ? { cursor: cursorParam } : {}),
      });

      sendJson(res, 200, {
        items: page.items.map((item) => formatApproval(item, options.tools, page.serverTime)),
        nextCursor: page.nextCursor,
        serverTime: page.serverTime,
      });
      return;
    }

    const approvalMatch = /^\/v1\/approvals\/([^/]+)(?:\/(approve|reject|revoke|execute))?$/.exec(pathname);
    if (approvalMatch) {
      const approvalId = decodeURIComponent(approvalMatch[1] ?? '');
      const actionVerb = approvalMatch[2];

      if (method === 'GET' && !actionVerb) {
        const canSeeAll = hasAnyRole(principal, ['reviewer', 'operator', 'executor']);
        if (!canSeeAll && !hasAnyRole(principal, ['requester'])) {
          throw new HttpError(403, 'forbidden', 'Insufficient role to inspect approval');
        }
        const approval = await kit.inspect(approvalId, principal.tenant);
        if (!approval || (!canSeeAll && approval.actor !== principal.actor)) {
          throw new HttpError(404, 'not_found', 'Approval not found');
        }
        const execution = await options.ledger.getExecutionByApprovalId(approval.id, principal.tenant);
        const attempts = execution ? await options.ledger.listAttempts(execution.id, principal.tenant) : [];
        const audit = hasAnyRole(principal, ['reviewer', 'operator'])
          ? (await options.ledger.listAuditEvents({ tenant: principal.tenant, approvalId: approval.id, limit: 50 })).items
          : [];
        sendJson(res, 200, {
          approval: formatApproval(approval, options.tools),
          execution,
          attempts,
          audit,
        });
        return;
      }

      if (method === 'POST' && actionVerb === 'approve') {
        if (!hasAnyRole(principal, ['reviewer'])) {
          throw new HttpError(403, 'forbidden', 'Reviewer role is required to approve');
        }
        const existing = await kit.inspect(approvalId, principal.tenant);
        if (!existing) {
          throw new HttpError(404, 'not_found', 'Approval not found');
        }
        if (requireDistinctReviewer && existing.actor === principal.actor) {
          throw new HttpError(403, 'self_approval_forbidden', 'Requesters cannot approve their own actions');
        }
        const decision = await kit.approve(approvalId, principal.tenant, principal.actor);
        if (!decision.ok) {
          const latest = await kit.inspect(approvalId, principal.tenant);
          throw new HttpError(409, 'transition_denied', 'Approval cannot be approved in its current state or is expired', {
            currentState: latest?.state ?? 'unknown',
          });
        }
        await options.ledger.recordAuditEvent({
          tenant: principal.tenant,
          approvalId: decision.approval.id,
          executionId: null,
          eventType: 'approval.approved',
          actorId: principal.actor,
          actorRole: 'reviewer',
          details: { tool: decision.approval.tool },
        });
        logger.info('approval_approved', {
          tenant: principal.tenant,
          reviewer: principal.actor,
          approvalId: decision.approval.id,
        });
        sendJson(res, 200, { approval: formatApproval(decision.approval, options.tools) });
        return;
      }

      if (method === 'POST' && actionVerb === 'reject') {
        if (!hasAnyRole(principal, ['reviewer'])) {
          throw new HttpError(403, 'forbidden', 'Reviewer role is required to reject');
        }
        const body = await readJsonBody(req, 16_384);
        const reason =
          body.reason !== undefined && body.reason !== null && body.reason !== ''
            ? boundedText(body.reason, 'reason', 1024)
            : undefined;
        const existing = await kit.inspect(approvalId, principal.tenant);
        if (!existing) {
          throw new HttpError(404, 'not_found', 'Approval not found');
        }
        const decision = await kit.reject(approvalId, principal.tenant, principal.actor, reason);
        if (!decision.ok) {
          const latest = await kit.inspect(approvalId, principal.tenant);
          throw new HttpError(409, 'transition_denied', 'Approval cannot be rejected in its current state or is expired', {
            currentState: latest?.state ?? 'unknown',
          });
        }
        await options.ledger.recordAuditEvent({
          tenant: principal.tenant,
          approvalId: decision.approval.id,
          executionId: null,
          eventType: 'approval.rejected',
          actorId: principal.actor,
          actorRole: 'reviewer',
          details: { tool: decision.approval.tool, hasReason: reason !== undefined },
        });
        logger.info('approval_rejected', {
          tenant: principal.tenant,
          reviewer: principal.actor,
          approvalId: decision.approval.id,
        });
        sendJson(res, 200, { approval: formatApproval(decision.approval, options.tools) });
        return;
      }

      if (method === 'POST' && actionVerb === 'revoke') {
        if (!hasAnyRole(principal, ['reviewer', 'operator'])) {
          throw new HttpError(403, 'forbidden', 'Reviewer or operator role is required to revoke');
        }
        const existing = await kit.inspect(approvalId, principal.tenant);
        if (!existing) {
          throw new HttpError(404, 'not_found', 'Approval not found');
        }
        const decision = await kit.revoke(approvalId, principal.tenant);
        if (!decision.ok) {
          const latest = await kit.inspect(approvalId, principal.tenant);
          throw new HttpError(409, 'transition_denied', 'Approval cannot be revoked in its current state', {
            currentState: latest?.state ?? 'unknown',
          });
        }
        const actorRole = principal.roles.has('operator') ? 'operator' : 'reviewer';
        await options.ledger.recordAuditEvent({
          tenant: principal.tenant,
          approvalId: decision.approval.id,
          executionId: null,
          eventType: 'approval.revoked',
          actorId: principal.actor,
          actorRole,
          details: { tool: decision.approval.tool },
        });
        logger.info('approval_revoked', {
          tenant: principal.tenant,
          actor: principal.actor,
          approvalId: decision.approval.id,
        });
        sendJson(res, 200, { approval: formatApproval(decision.approval, options.tools) });
        return;
      }

      if (method === 'POST' && actionVerb === 'execute') {
        if (!hasAnyRole(principal, ['executor'])) {
          throw new HttpError(403, 'forbidden', 'Executor role is required to claim and schedule execution');
        }
        const body = await readJsonBody(req, maxBodyBytes);
        const actor = identifier(body.actor, 'actor');
        const toolName = identifier(body.tool, 'tool');
        const toolDef = options.tools.get(toolName);
        if (!toolDef) {
          throw new HttpError(400, 'tool_not_allowlisted', `Tool "${toolName}" is not allowlisted`);
        }
        const validatedArgs = toolDef.validateArguments(body.arguments);
        const businessKey = toolDef.deriveBusinessKey(validatedArgs);

        const claimed = await options.ledger.claimAndSchedule({
          approvalId,
          action: {
            tenant: principal.tenant,
            actor,
            tool: toolDef.name,
            arguments: validatedArgs,
          },
          executorId: principal.actor,
          providerName: toolDef.provider,
          businessKey,
        });

        if (!claimed.ok) {
          if (claimed.reason === 'duplicate_business_key') {
            throw new HttpError(
              409,
              'duplicate_business_operation',
              'An active or completed execution already exists for this business operation',
            );
          }
          throw new HttpError(409, 'claim_denied', 'Approval claim denied');
        }

        logger.info('execution_scheduled', {
          tenant: principal.tenant,
          executor: principal.actor,
          approvalId: claimed.approval.id,
          executionId: claimed.execution.id,
          tool: claimed.execution.tool,
        });

        sendJson(res, 202, {
          approval: formatApproval(claimed.approval, options.tools),
          execution: claimed.execution,
        });
        return;
      }
    }

    if (method === 'GET' && pathname === '/v1/executions') {
      if (!hasAnyRole(principal, ['operator', 'executor', 'reviewer'])) {
        throw new HttpError(403, 'forbidden', 'Insufficient role to list executions');
      }
      const statusParam = url.searchParams.get('status');
      let status: ExecutionStatus | undefined;
      if (statusParam !== null && statusParam !== '') {
        if (!VALID_EXECUTION_STATUSES.has(statusParam)) {
          throw new HttpError(400, 'invalid_status', 'Invalid execution status filter');
        }
        status = statusParam as ExecutionStatus;
      }
      const toolParam = url.searchParams.get('tool') ?? undefined;
      const unresolvedOnly = url.searchParams.get('unresolvedOnly') === 'true';
      const cursorParam = url.searchParams.get('cursor') ?? undefined;
      const limit = parseLimit(url.searchParams.get('limit'));

      const page = await options.ledger.listExecutions({
        tenant: principal.tenant,
        ...(status !== undefined ? { status } : {}),
        ...(toolParam ? { tool: toolParam } : {}),
        unresolvedOnly,
        ...(limit !== undefined ? { limit } : {}),
        ...(cursorParam ? { cursor: cursorParam } : {}),
      });
      sendJson(res, 200, page);
      return;
    }

    const executionMatch = /^\/v1\/executions\/([^/]+)(?:\/(reconcile))?$/.exec(pathname);
    if (executionMatch) {
      const executionId = decodeURIComponent(executionMatch[1] ?? '');
      const verb = executionMatch[2];

      if (method === 'GET' && !verb) {
        if (!hasAnyRole(principal, ['operator', 'executor', 'reviewer'])) {
          throw new HttpError(403, 'forbidden', 'Insufficient role to inspect execution');
        }
        const execution = await options.ledger.getExecution(executionId, principal.tenant);
        if (!execution) {
          throw new HttpError(404, 'not_found', 'Execution not found');
        }
        const attempts = await options.ledger.listAttempts(execution.id, principal.tenant);
        sendJson(res, 200, { execution, attempts });
        return;
      }

      if (method === 'POST' && verb === 'reconcile') {
        if (!hasAnyRole(principal, ['operator'])) {
          throw new HttpError(403, 'forbidden', 'Operator role is required to reconcile executions');
        }
        const body = await readJsonBody(req, 16_384);
        const action = body.action;
        const note = boundedText(body.note, 'note', 1024);
        let command: ReconcileCommand;
        if (action === 'retry_dispatch') {
          command = { action: 'retry_dispatch', note };
        } else if (action === 'mark_succeeded') {
          const providerReference = boundedText(body.providerReference, 'providerReference', 512);
          command = { action: 'mark_succeeded', providerReference, note };
        } else if (action === 'mark_aborted') {
          command = { action: 'mark_aborted', note };
        } else {
          throw new HttpError(
            400,
            'invalid_reconcile_action',
            'action must be retry_dispatch, mark_succeeded, or mark_aborted',
          );
        }

        const result = await options.ledger.reconcile(executionId, principal.tenant, principal.actor, command);
        if (!result.ok) {
          if (result.reason === 'not_found') {
            throw new HttpError(404, 'not_found', 'Execution not found');
          }
          throw new HttpError(409, 'invalid_execution_state', 'Execution cannot be reconciled in its current state');
        }

        logger.info('execution_reconciled', {
          tenant: principal.tenant,
          operator: principal.actor,
          executionId: result.execution.id,
          action: command.action,
          newStatus: result.execution.status,
        });
        sendJson(res, 200, { execution: result.execution });
        return;
      }
    }

    if (method === 'GET' && pathname === '/v1/audit') {
      if (!hasAnyRole(principal, ['operator'])) {
        throw new HttpError(403, 'forbidden', 'Operator role is required to read audit logs');
      }
      const approvalId = url.searchParams.get('approvalId') ?? undefined;
      const cursor = url.searchParams.get('cursor') ?? undefined;
      const limit = parseLimit(url.searchParams.get('limit'));
      const page = await options.ledger.listAuditEvents({
        tenant: principal.tenant,
        ...(approvalId ? { approvalId } : {}),
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      sendJson(res, 200, page);
      return;
    }

    sendJson(res, 404, { error: { code: 'not_found', message: 'Route not found' } });
  }

  return createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (error instanceof HttpError) {
        if (error.status === 429 && error.details && typeof error.details.retryAfterSeconds === 'number') {
          res.setHeader('Retry-After', String(error.details.retryAfterSeconds));
        }
        sendJson(res, error.status, {
          error: {
            code: error.code,
            message: error.message,
            ...(error.details ? { details: error.details } : {}),
          },
        });
        return;
      }
      if (error instanceof InvalidInputError) {
        sendJson(res, 400, { error: { code: 'invalid_input', message: error.message } });
        return;
      }
      if (error instanceof IdempotencyConflictError) {
        sendJson(res, 409, { error: { code: 'idempotency_conflict', message: error.message } });
        return;
      }
      logger.error('unhandled_request_error', {
        method: req.method,
        path: req.url?.split('?')[0],
        error,
      });
      if (!res.headersSent) {
        sendJson(res, 500, { error: { code: 'internal_error', message: 'Internal server error' } });
      }
    });
  });
}
