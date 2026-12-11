import { InvalidInputError } from '../canonical.js';

export interface StripeRefundArgs {
  readonly paymentIntentId?: string;
  readonly chargeId?: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer';
}

export interface WebhookDispatchArgs {
  readonly target: string;
  readonly operationKey: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface ToolSummaryItem {
  readonly label: string;
  readonly value: string;
}

export interface ToolDefinition<TArgs = unknown> {
  readonly name: string;
  readonly version: string;
  readonly provider: string;
  readonly description: string;
  readonly maxTtlMs: number;
  validateArguments(input: unknown): TArgs;
  deriveBusinessKey(args: TArgs): string;
  summarize(args: TArgs): readonly ToolSummaryItem[];
}

function asPlainObject(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new InvalidInputError(`${field} must be a JSON object`);
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new InvalidInputError(`${field} must be a plain JSON object`);
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, context: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new InvalidInputError(`Unknown property "${key}" in ${context}`);
    }
  }
}

const STRIPE_REFUND_KEYS = new Set(['paymentIntentId', 'chargeId', 'amountMinor', 'currency', 'reason']);
const STRIPE_REASONS = new Set(['duplicate', 'fraudulent', 'requested_by_customer']);
const CURRENCY_RE = /^[a-z]{3}$/;
const PAYMENT_INTENT_RE = /^pi_[A-Za-z0-9_]{4,128}$/;
const CHARGE_RE = /^ch_[A-Za-z0-9_]{4,128}$/;

export const stripeRefundV1: ToolDefinition<StripeRefundArgs> = {
  name: 'stripe.refund.v1',
  version: '1',
  provider: 'stripe',
  description: 'Issue a Stripe refund against a specific payment intent or charge',
  maxTtlMs: 86_400_000,
  validateArguments(input: unknown): StripeRefundArgs {
    const obj = asPlainObject(input, 'arguments');
    rejectUnknownKeys(obj, STRIPE_REFUND_KEYS, 'stripe.refund.v1 arguments');

    const hasPi = obj.paymentIntentId !== undefined;
    const hasCh = obj.chargeId !== undefined;
    if (hasPi === hasCh) {
      throw new InvalidInputError('Provide exactly one of paymentIntentId or chargeId');
    }

    let paymentIntentId: string | undefined;
    let chargeId: string | undefined;
    if (hasPi) {
      if (typeof obj.paymentIntentId !== 'string' || !PAYMENT_INTENT_RE.test(obj.paymentIntentId)) {
        throw new InvalidInputError('paymentIntentId must match pi_<id>');
      }
      paymentIntentId = obj.paymentIntentId;
    }
    if (hasCh) {
      if (typeof obj.chargeId !== 'string' || !CHARGE_RE.test(obj.chargeId)) {
        throw new InvalidInputError('chargeId must match ch_<id>');
      }
      chargeId = obj.chargeId;
    }

    const amountMinor = obj.amountMinor;
    if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) || amountMinor < 1 || amountMinor > 100_000_000) {
      throw new InvalidInputError('amountMinor must be an integer between 1 and 100000000');
    }

    const currency = obj.currency;
    if (typeof currency !== 'string' || !CURRENCY_RE.test(currency)) {
      throw new InvalidInputError('currency must be a 3-letter lowercase ISO currency code');
    }

    let reason: StripeRefundArgs['reason'];
    if (obj.reason !== undefined) {
      if (typeof obj.reason !== 'string' || !STRIPE_REASONS.has(obj.reason)) {
        throw new InvalidInputError('reason must be duplicate, fraudulent, or requested_by_customer');
      }
      reason = obj.reason as StripeRefundArgs['reason'];
    }

    return Object.freeze({
      ...(paymentIntentId !== undefined ? { paymentIntentId } : {}),
      ...(chargeId !== undefined ? { chargeId } : {}),
      amountMinor,
      currency,
      ...(reason !== undefined ? { reason } : {}),
    });
  },
  deriveBusinessKey(args: StripeRefundArgs): string {
    const target = args.paymentIntentId ?? args.chargeId ?? 'unknown';
    return `stripe-refund:${target}:${args.amountMinor}:${args.currency}`;
  },
  summarize(args: StripeRefundArgs): readonly ToolSummaryItem[] {
    const major = (args.amountMinor / 100).toFixed(2);
    const items: ToolSummaryItem[] = [
      { label: 'Target', value: args.paymentIntentId ?? args.chargeId ?? '' },
      { label: 'Amount', value: `${major} ${args.currency.toUpperCase()} (${args.amountMinor} minor)` },
    ];
    if (args.reason) items.push({ label: 'Reason', value: args.reason });
    return items;
  },
};

const WEBHOOK_KEYS = new Set(['target', 'operationKey', 'payload']);
const TARGET_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const webhookDispatchV1: ToolDefinition<WebhookDispatchArgs> = {
  name: 'webhook.dispatch.v1',
  version: '1',
  provider: 'webhook',
  description: 'Dispatch a signed idempotent action payload to an allowlisted HTTPS webhook target',
  maxTtlMs: 86_400_000,
  validateArguments(input: unknown): WebhookDispatchArgs {
    const obj = asPlainObject(input, 'arguments');
    rejectUnknownKeys(obj, WEBHOOK_KEYS, 'webhook.dispatch.v1 arguments');

    if (typeof obj.target !== 'string' || !TARGET_RE.test(obj.target)) {
      throw new InvalidInputError('target must be a valid allowlisted target name');
    }
    if (
      typeof obj.operationKey !== 'string' ||
      obj.operationKey.length === 0 ||
      obj.operationKey.length > 128 ||
      !obj.operationKey.isWellFormed()
    ) {
      throw new InvalidInputError('operationKey must be a nonempty string of at most 128 characters');
    }
    const payload = asPlainObject(obj.payload, 'payload');
    return Object.freeze({
      target: obj.target,
      operationKey: obj.operationKey,
      payload,
    });
  },
  deriveBusinessKey(args: WebhookDispatchArgs): string {
    return `webhook:${args.target}:${args.operationKey}`;
  },
  summarize(args: WebhookDispatchArgs): readonly ToolSummaryItem[] {
    return [
      { label: 'Target', value: args.target },
      { label: 'Operation Key', value: args.operationKey },
    ];
  },
};

export class ToolRegistry {
  readonly #tools = new Map<string, ToolDefinition>();

  constructor(definitions: readonly ToolDefinition[] = [stripeRefundV1, webhookDispatchV1]) {
    for (const def of definitions) {
      if (this.#tools.has(def.name)) {
        throw new Error(`Duplicate tool registration: ${def.name}`);
      }
      this.#tools.set(def.name, def);
    }
  }

  get(name: string): ToolDefinition | undefined {
    return this.#tools.get(name);
  }

  list(): readonly {
    readonly name: string;
    readonly version: string;
    readonly provider: string;
    readonly description: string;
    readonly maxTtlMs: number;
  }[] {
    return Array.from(this.#tools.values()).map((tool) => ({
      name: tool.name,
      version: tool.version,
      provider: tool.provider,
      description: tool.description,
      maxTtlMs: tool.maxTtlMs,
    }));
  }
}
