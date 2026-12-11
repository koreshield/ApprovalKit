import { createHmac } from 'node:crypto';
import type { Execution, ExecutionProvider, ProviderExecutionResult } from '../execution/types.js';
import { webhookDispatchV1 } from '../service/tools.js';

export interface WebhookTargetConfig {
  readonly url: string;
  readonly signingSecret: string;
}

export interface WebhookProviderOptions {
  readonly targets: ReadonlyMap<string, WebhookTargetConfig>;
  readonly allowInsecureLocalhost?: boolean;
}

export class WebhookExecutionProvider implements ExecutionProvider {
  readonly name = 'webhook';
  readonly idempotencyRetentionMs = 24 * 60 * 60 * 1000;
  readonly #targets: ReadonlyMap<string, WebhookTargetConfig>;

  constructor(options: WebhookProviderOptions) {
    const validated = new Map<string, WebhookTargetConfig>();
    for (const [name, cfg] of options.targets.entries()) {
      const parsed = new URL(cfg.url);
      const isHttps = parsed.protocol === 'https:';
      const isLocal =
        options.allowInsecureLocalhost === true &&
        parsed.protocol === 'http:' &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
      if (!isHttps && !isLocal) {
        throw new Error(`Webhook target "${name}" must use HTTPS`);
      }
      if (cfg.signingSecret.length < 16) {
        throw new Error(`Webhook target "${name}" signingSecret must be at least 16 characters`);
      }
      validated.set(name, cfg);
    }
    this.#targets = validated;
  }

  async execute(execution: Execution, signal: AbortSignal): Promise<ProviderExecutionResult> {
    if (execution.tool !== webhookDispatchV1.name) {
      return {
        outcome: 'failed_permanent',
        errorCode: 'unsupported_tool',
        errorMessage: `WebhookExecutionProvider does not support tool ${execution.tool}`,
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
    const args = webhookDispatchV1.validateArguments(parsed);
    const target = this.#targets.get(args.target);
    if (!target) {
      return {
        outcome: 'failed_permanent',
        errorCode: 'unknown_target',
        errorMessage: `Webhook target "${args.target}" is not configured`,
      };
    }

    const timestamp = String(Math.floor(Date.now() / 1000));
    const bodyText = JSON.stringify({
      approvalId: execution.approvalId,
      executionId: execution.id,
      tenant: execution.tenant,
      actor: execution.actor,
      tool: execution.tool,
      operationKey: args.operationKey,
      payload: args.payload,
    });
    const signature = createHmac('sha256', target.signingSecret)
      .update(`${timestamp}.${bodyText}`)
      .digest('hex');

    let response: Response;
    try {
      response = await fetch(target.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': execution.providerIdempotencyKey,
          'X-ApprovalKit-Signature': `t=${timestamp},v1=${signature}`,
        },
        body: bodyText,
        signal,
      });
    } catch (error) {
      return {
        outcome: 'uncertain',
        errorCode: signal.aborted ? 'webhook_timeout' : 'webhook_network_error',
        errorMessage: error instanceof Error ? error.message : 'Network error calling webhook target',
      };
    }

    if (response.status >= 200 && response.status < 300) {
      const refHeader = response.headers.get('x-receipt-id') ?? `http-${response.status}-${execution.id}`;
      return {
        outcome: 'succeeded',
        providerReference: refHeader.slice(0, 512),
        httpStatus: response.status,
      };
    }

    if (response.status === 429 || response.status === 502 || response.status === 503 || response.status === 504) {
      return {
        outcome: 'failed_retryable',
        errorCode: `http_${response.status}`,
        errorMessage: `Webhook target returned HTTP ${response.status}`,
        httpStatus: response.status,
      };
    }

    if (response.status >= 400 && response.status < 500) {
      return {
        outcome: 'failed_permanent',
        errorCode: `http_${response.status}`,
        errorMessage: `Webhook target rejected request with HTTP ${response.status}`,
        httpStatus: response.status,
      };
    }

    return {
      outcome: 'uncertain',
      errorCode: `http_${response.status}`,
      errorMessage: `Webhook target returned ambiguous HTTP ${response.status}`,
      httpStatus: response.status,
    };
  }
}
