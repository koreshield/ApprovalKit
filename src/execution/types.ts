import type { Action, Approval } from '../types.js';

export type ExecutionStatus =
  | 'queued'
  | 'dispatching'
  | 'succeeded'
  | 'failed_retryable'
  | 'failed_permanent'
  | 'uncertain'
  | 'reconciled_succeeded'
  | 'reconciled_aborted';

export type AttemptOutcome =
  | 'started'
  | 'succeeded'
  | 'failed_retryable'
  | 'failed_permanent'
  | 'uncertain';

export interface Execution {
  readonly id: string;
  readonly approvalId: string;
  readonly tenant: string;
  readonly actor: string;
  readonly executorId: string;
  readonly tool: string;
  readonly canonicalArguments: string;
  readonly digest: string;
  readonly businessKey: string | null;
  readonly providerName: string;
  readonly providerIdempotencyKey: string;
  readonly status: ExecutionStatus;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: number;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: number | null;
  readonly providerReference: string | null;
  readonly lastErrorCode: string | null;
  readonly lastErrorMessage: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly completedAt: number | null;
  readonly reconciledBy: string | null;
  readonly reconciledAt: number | null;
  readonly reconciliationNote: string | null;
}

export interface ExecutionAttempt {
  readonly id: string;
  readonly executionId: string;
  readonly tenant: string;
  readonly attemptNumber: number;
  readonly workerId: string;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly outcome: AttemptOutcome;
  readonly providerReference: string | null;
  readonly httpStatus: number | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

export interface AuditEvent {
  readonly id: string;
  readonly tenant: string;
  readonly approvalId: string | null;
  readonly executionId: string | null;
  readonly eventType: string;
  readonly actorId: string;
  readonly actorRole: string;
  readonly occurredAt: number;
  readonly detailsJson: string;
}

export interface ClaimExecutionInput {
  readonly approvalId: string;
  readonly action: Action;
  readonly executorId: string;
  readonly providerName: string;
  readonly businessKey: string | null;
  readonly maxAttempts?: number;
}

export type ClaimExecutionResult =
  | { readonly ok: true; readonly approval: Approval; readonly execution: Execution }
  | { readonly ok: false; readonly reason: 'denied' | 'duplicate_business_key' };

export type ReconcileCommand =
  | { readonly action: 'retry_dispatch'; readonly note: string }
  | { readonly action: 'mark_succeeded'; readonly providerReference: string; readonly note: string }
  | { readonly action: 'mark_aborted'; readonly note: string };

export type ReconcileResult =
  | { readonly ok: true; readonly execution: Execution }
  | { readonly ok: false; readonly reason: 'not_found' | 'invalid_state' };

export type ProviderExecutionResult =
  | { readonly outcome: 'succeeded'; readonly providerReference: string; readonly httpStatus?: number }
  | {
      readonly outcome: 'failed_retryable';
      readonly errorCode: string;
      readonly errorMessage: string;
      readonly retryAfterMs?: number;
      readonly httpStatus?: number;
    }
  | {
      readonly outcome: 'failed_permanent';
      readonly errorCode: string;
      readonly errorMessage: string;
      readonly httpStatus?: number;
    }
  | {
      readonly outcome: 'uncertain';
      readonly errorCode: string;
      readonly errorMessage: string;
      readonly httpStatus?: number;
    };

export interface ExecutionProvider {
  readonly name: string;
  readonly idempotencyRetentionMs: number;
  execute(execution: Execution, signal: AbortSignal): Promise<ProviderExecutionResult>;
}

export interface ListExecutionsQuery {
  readonly tenant: string;
  readonly status?: ExecutionStatus;
  readonly tool?: string;
  readonly unresolvedOnly?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ExecutionPage {
  readonly items: readonly Execution[];
  readonly nextCursor: string | null;
  readonly serverTime: number;
}

export interface ListAuditQuery {
  readonly tenant: string;
  readonly approvalId?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface AuditPage {
  readonly items: readonly AuditEvent[];
  readonly nextCursor: string | null;
}

export interface ClaimedWork {
  readonly execution: Execution;
  readonly attempt: ExecutionAttempt;
}
