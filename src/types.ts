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

export type ApprovalState = 'pending' | 'approved' | 'revoked' | 'consumed';

export interface Approval extends Binding {
  readonly id: string;
  readonly state: ApprovalState;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly approvedBy: string | null;
  readonly approvedAt: number | null;
  readonly revokedAt: number | null;
  readonly consumedAt: number | null;
}

export type Decision =
  | { readonly ok: true; readonly approval: Approval }
  | { readonly ok: false; readonly reason: 'denied' };

export type Transition =
  | { readonly kind: 'approve'; readonly approvedBy: string }
  | { readonly kind: 'revoke' }
  | { readonly kind: 'consume'; readonly digest: string };

export interface ApprovalStore {
  create(binding: Binding, ttlMs: number): Promise<Approval>;
  inspect(id: string, tenant: string): Promise<Approval | null>;
  transition(id: string, tenant: string, transition: Transition): Promise<Decision>;
}
