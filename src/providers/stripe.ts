import type { Execution, ExecutionProvider, ProviderExecutionResult } from '../execution/types.js';
import { stripeRefundV1 } from '../service/tools.js';

export interface StripeRefundProviderOptions {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly stripeVersion?: string;
}

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds > 0 && seconds <= 300) {
    return Math.ceil(seconds * 1000);
  }
  return undefined;
}

function extractStripeError(body: unknown): { code: string; message: string } {
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const err = (body as { error?: unknown }).error;
    if (typeof err === 'object' && err !== null) {
      const rec = err as Record<string, unknown>;
      const code = typeof rec.code === 'string' ? rec.code : typeof rec.type === 'string' ? rec.type : 'stripe_error';
      const message = typeof rec.message === 'string' ? rec.message : 'Stripe API returned an error';
      return { code, message };
    }
  }
  return { code: 'stripe_error', message: 'Stripe API returned an error' };
}

export class StripeRefundProvider implements ExecutionProvider {
  readonly name = 'stripe';
  readonly idempotencyRetentionMs = TWENTY_FOUR_HOURS_MS;
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #stripeVersion: string | null;

  constructor(options: StripeRefundProviderOptions) {
    if (!options.apiKey || options.apiKey.length < 8) {
      throw new Error('Stripe API key is required');
    }
    this.#apiKey = options.apiKey;
    this.#baseUrl = (options.baseUrl ?? 'https://api.stripe.com').replace(/\/+$/, '');
    this.#stripeVersion = options.stripeVersion ?? null;
  }

  async execute(execution: Execution, signal: AbortSignal): Promise<ProviderExecutionResult> {
    if (execution.tool !== stripeRefundV1.name) {
      return {
        outcome: 'failed_permanent',
        errorCode: 'unsupported_tool',
        errorMessage: `StripeRefundProvider does not support tool ${execution.tool}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(execution.canonicalArguments);
    } catch {
      return {
        outcome: 'failed_permanent',
        errorCode: 'invalid_snapshot',
        errorMessage: 'Stored canonical arguments are not valid JSON',
      };
    }

    const args = stripeRefundV1.validateArguments(parsed);
    const form = new URLSearchParams();
    if (args.paymentIntentId) form.set('payment_intent', args.paymentIntentId);
    if (args.chargeId) form.set('charge', args.chargeId);
    form.set('amount', String(args.amountMinor));
    if (args.reason) form.set('reason', args.reason);
    form.set('metadata[approval_id]', execution.approvalId);
    form.set('metadata[execution_id]', execution.id);
    form.set('metadata[tenant]', execution.tenant);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#apiKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'Idempotency-Key': execution.providerIdempotencyKey,
    };
    if (this.#stripeVersion) {
      headers['Stripe-Version'] = this.#stripeVersion;
    }

    let response: Response;
    try {
      response = await fetch(`${this.#baseUrl}/v1/refunds`, {
        method: 'POST',
        headers,
        body: form.toString(),
        signal,
      });
    } catch (error) {
      return {
        outcome: 'uncertain',
        errorCode: signal.aborted ? 'stripe_timeout' : 'stripe_network_error',
        errorMessage: error instanceof Error ? error.message : 'Network error calling Stripe',
      };
    }

    let body: unknown = null;
    try {
      body = await response.json();
    } catch {
      return {
        outcome: 'uncertain',
        errorCode: 'stripe_invalid_response',
        errorMessage: `Stripe returned non-JSON response with HTTP ${response.status}`,
        httpStatus: response.status,
      };
    }

    if (response.status >= 200 && response.status < 300) {
      const id =
        typeof body === 'object' && body !== null && 'id' in body && typeof (body as { id?: unknown }).id === 'string'
          ? (body as { id: string }).id
          : null;
      if (!id) {
        return {
          outcome: 'uncertain',
          errorCode: 'stripe_missing_refund_id',
          errorMessage: 'Stripe succeeded without returning a refund id',
          httpStatus: response.status,
        };
      }
      return {
        outcome: 'succeeded',
        providerReference: id,
        httpStatus: response.status,
      };
    }

    const { code, message } = extractStripeError(body);
    if (response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      return {
        outcome: 'failed_retryable',
        errorCode: code,
        errorMessage: message,
        httpStatus: response.status,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    if (response.status >= 400 && response.status < 500) {
      return {
        outcome: 'failed_permanent',
        errorCode: code,
        errorMessage: message,
        httpStatus: response.status,
      };
    }

    return {
      outcome: 'uncertain',
      errorCode: code,
      errorMessage: message,
      httpStatus: response.status,
    };
  }
}
