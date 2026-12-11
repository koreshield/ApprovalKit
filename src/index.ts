import { createHash } from 'node:crypto';
import { canonicalize, identifier, InvalidInputError } from './canonical.js';
import type { Action, Approval, ApprovalStore, Binding, Decision } from './types.js';

export type { Action, Approval, ApprovalState, ApprovalStore, Binding, Decision, Transition } from './types.js';
export { canonicalize, InvalidInputError } from './canonical.js';

function bind(action: Action): Binding {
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

  async request(action: Action, ttlMs: number): Promise<Approval> {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 86_400_000) {
      throw new InvalidInputError('ttlMs must be an integer between 1 and 86400000');
    }
    return this.#store.create(bind(action), ttlMs);
  }

  async inspect(id: string, tenant: string): Promise<Approval | null> {
    return this.#store.inspect(identifier(id, 'id'), identifier(tenant, 'tenant'));
  }

  async approve(id: string, tenant: string, approvedBy: string): Promise<Decision> {
    return this.#store.transition(identifier(id, 'id'), identifier(tenant, 'tenant'), {
      kind: 'approve', approvedBy: identifier(approvedBy, 'approvedBy'),
    });
  }

  async revoke(id: string, tenant: string): Promise<Decision> {
    return this.#store.transition(identifier(id, 'id'), identifier(tenant, 'tenant'), { kind: 'revoke' });
  }

  async consume(id: string, action: Action): Promise<Decision> {
    const binding = bind(action);
    return this.#store.transition(identifier(id, 'id'), binding.tenant, { kind: 'consume', digest: binding.digest });
  }
}
