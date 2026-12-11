export interface Action {
  readonly tenant: string;
  readonly actor: string;
  readonly tool: string;
  readonly arguments: unknown;
}

export interface Binding {
  readonly tenant: string;
  readonly actor: string;
  readonly tool: string;
  readonly canonicalArguments: string;
  readonly digest: string;
}

export interface RequestOptions {
  readonly context?: unknown;
  readonly idempotencyKey?: string;
  readonly businessKey?: string;
}

export interface CreateOptions {
  readonly contextJson: string | null;
  readonly idempotencyKey: string | null;
  readonly businessKey: string | null;
}

export type ApprovalState = 'pending' | 'approved' | 'rejected' | 'revoked' | 'consumed';

export interface Approval extends Binding {
  readonly id: string;
  readonly state: ApprovalState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly approvedBy: string | null;
  readonly approvedAt: number | null;
  readonly rejectedBy: string | null;
  readonly rejectedAt: number | null;
  readonly rejectionReason: string | null;
  readonly revokedAt: number | null;
  readonly consumedAt: number | null;
  readonly contextJson: string | null;
  readonly idempotencyKey: string | null;
  readonly businessKey: string | null;
}

export interface ListApprovalsQuery {
  readonly tenant: string;
  readonly state?: ApprovalState;
  readonly tool?: string;
  readonly actor?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ApprovalPage {
  readonly items: readonly Approval[];
  readonly nextCursor: string | null;
  readonly serverTime: number;
}

export type Decision =
  | { readonly ok: true; readonly approval: Approval }
  | { readonly ok: false; readonly reason: 'denied' };

export type Transition =
  | { readonly kind: 'approve'; readonly approvedBy: string }
  | { readonly kind: 'reject'; readonly rejectedBy: string; readonly reason: string | null }
  | { readonly kind: 'revoke' }
  | { readonly kind: 'consume'; readonly digest: string };

export interface ApprovalStore {
  create(binding: Binding, ttlMs: number, options?: CreateOptions): Promise<Approval>;
  inspect(id: string, tenant: string): Promise<Approval | null>;
  transition(id: string, tenant: string, transition: Transition): Promise<Decision>;
  list?(query: ListApprovalsQuery): Promise<ApprovalPage>;
}
