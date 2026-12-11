import { createHash } from 'node:crypto';
import {
  boundedText,
  canonicalize,
  canonicalizeContext,
  identifier,
  InvalidInputError,
} from './canonical.js';
import type {
  Action,
  Approval,
  ApprovalPage,
  ApprovalStore,
  Binding,
  CreateOptions,
  Decision,
  ListApprovalsQuery,
  RequestOptions,
} from './types.js';

export type {
  Action,
  Approval,
  ApprovalPage,
  ApprovalState,
  ApprovalStore,
  Binding,
  CreateOptions,
  Decision,
  ListApprovalsQuery,
  RequestOptions,
  Transition,
} from './types.js';
export {
  boundedText,
  canonicalize,
  canonicalizeContext,
  IdempotencyConflictError,
  identifier,
  InvalidInputError,
} from './canonical.js';

export function bindAction(action: Action): Binding {
  const tenant = identifier(action.tenant, 'tenant');
  const actor = identifier(action.actor, 'actor');
  const tool = identifier(action.tool, 'tool');
  const canonicalArguments = canonicalize(action.arguments);
  const digest = createHash('sha256')
    .update(JSON.stringify(['approvalkit:v1', tenant, actor, tool, canonicalArguments]))
    .digest('hex');
  return Object.freeze({ tenant, actor, tool, canonicalArguments, digest });
}

export class ApprovalKit {
  readonly #store: ApprovalStore;

  constructor(store: ApprovalStore) {
    this.#store = store;
  }

  async request(action: Action, ttlMs: number, options?: RequestOptions): Promise<Approval> {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 86_400_000) {
      throw new InvalidInputError('ttlMs must be an integer between 1 and 86400000');
    }
    const createOptions: CreateOptions = {
      contextJson: options?.context !== undefined ? canonicalizeContext(options.context) : null,
      idempotencyKey: options?.idempotencyKey !== undefined ? identifier(options.idempotencyKey, 'idempotencyKey') : null,
      businessKey: options?.businessKey !== undefined ? identifier(options.businessKey, 'businessKey') : null,
    };
    return this.#store.create(bindAction(action), ttlMs, createOptions);
  }

  async inspect(id: string, tenant: string): Promise<Approval | null> {
    return this.#store.inspect(identifier(id, 'id'), identifier(tenant, 'tenant'));
  }

  async list(query: ListApprovalsQuery): Promise<ApprovalPage> {
    if (!this.#store.list) {
      throw new Error('Configured ApprovalStore does not support listing');
    }
    const tenant = identifier(query.tenant, 'tenant');
    const limit = query.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      throw new InvalidInputError('limit must be an integer between 1 and 100');
    }
    const normalized: ListApprovalsQuery = {
      tenant,
      limit,
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(query.tool !== undefined ? { tool: identifier(query.tool, 'tool') } : {}),
      ...(query.actor !== undefined ? { actor: identifier(query.actor, 'actor') } : {}),
      ...(query.cursor !== undefined ? { cursor: identifier(query.cursor, 'cursor') } : {}),
    };
    return this.#store.list(normalized);
  }

  async approve(id: string, tenant: string, approvedBy: string): Promise<Decision> {
    return this.#store.transition(identifier(id, 'id'), identifier(tenant, 'tenant'), {
      kind: 'approve',
      approvedBy: identifier(approvedBy, 'approvedBy'),
    });
  }

  async reject(id: string, tenant: string, rejectedBy: string, reason?: string): Promise<Decision> {
    return this.#store.transition(identifier(id, 'id'), identifier(tenant, 'tenant'), {
      kind: 'reject',
      rejectedBy: identifier(rejectedBy, 'rejectedBy'),
      reason: reason !== undefined ? boundedText(reason, 'reason', 1024) : null,
    });
  }

  async revoke(id: string, tenant: string): Promise<Decision> {
    return this.#store.transition(identifier(id, 'id'), identifier(tenant, 'tenant'), { kind: 'revoke' });
  }

  async consume(id: string, action: Action): Promise<Decision> {
    const binding = bindAction(action);
    return this.#store.transition(identifier(id, 'id'), binding.tenant, { kind: 'consume', digest: binding.digest });
  }
}
