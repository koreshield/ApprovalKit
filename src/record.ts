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
  return value === null || value === undefined ? null : number(value);
}

function nullableText(value: unknown): string | null {
  return value === null || value === undefined ? null : text(value);
}

function state(value: unknown): ApprovalState {
  if (
    value === 'pending' ||
    value === 'approved' ||
    value === 'rejected' ||
    value === 'revoked' ||
    value === 'consumed'
  ) {
    return value;
  }
  throw new Error('Invalid stored state');
}

export function decode(row: Record<string, unknown>): Approval {
  return Object.freeze({
    id: text(row.id),
    tenant: text(row.tenant),
    actor: text(row.actor),
    tool: text(row.tool),
    canonicalArguments: text(row.arguments_json),
    digest: text(row.digest),
    state: state(row.state),
    createdAt: number(row.created_at),
    expiresAt: number(row.expires_at),
    approvedBy: nullableText(row.approved_by),
    approvedAt: nullableNumber(row.approved_at),
    rejectedBy: nullableText(row.rejected_by),
    rejectedAt: nullableNumber(row.rejected_at),
    rejectionReason: nullableText(row.rejection_reason),
    revokedAt: nullableNumber(row.revoked_at),
    consumedAt: nullableNumber(row.consumed_at),
    contextJson: nullableText(row.context_json),
    idempotencyKey: nullableText(row.idempotency_key),
    businessKey: nullableText(row.business_key),
  });
}

export function encodeCursor(timestamp: number, id: string): string {
  return Buffer.from(JSON.stringify([timestamp, id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): { readonly timestamp: number; readonly id: string } | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [ts, id] = parsed as [unknown, unknown];
    if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts < 0) return null;
    if (typeof id !== 'string' || id.length === 0 || id.length > 256 || !id.isWellFormed()) return null;
    return { timestamp: ts, id };
  } catch {
    return null;
  }
}
