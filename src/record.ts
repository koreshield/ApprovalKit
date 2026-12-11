import type { Approval, ApprovalState } from './types.js';

function number(value: unknown): number {
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) value = Number(value);
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('Invalid stored timestamp');
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid stored string');
  return value;
}

function nullableNumber(value: unknown): number | null {
  return value === null ? null : number(value);
}

function state(value: unknown): ApprovalState {
  if (value === 'pending' || value === 'approved' || value === 'revoked' || value === 'consumed') return value;
  throw new Error('Invalid stored state');
}

export function decode(row: Record<string, unknown>): Approval {
  return Object.freeze({
    id: text(row.id), tenant: text(row.tenant), actor: text(row.actor), tool: text(row.tool),
    canonicalArguments: text(row.arguments_json), digest: text(row.digest), state: state(row.state),
    createdAt: number(row.created_at), expiresAt: number(row.expires_at),
    approvedBy: row.approved_by === null ? null : text(row.approved_by),
    approvedAt: nullableNumber(row.approved_at), revokedAt: nullableNumber(row.revoked_at),
    consumedAt: nullableNumber(row.consumed_at),
  });
}
