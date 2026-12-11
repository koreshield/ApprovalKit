import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { PostgresExecutionLedger } from './postgres-ledger.js';
import type { Execution, ExecutionProvider, ProviderExecutionResult } from './types.js';

export interface ExecutionWorkerOptions {
  readonly workerId?: string;
  readonly pollIntervalMs?: number;
  readonly leaseDurationMs?: number;
  readonly providerTimeoutMs?: number;
  readonly onError?: (error: unknown) => void;
}

export class ExecutionWorker {
  readonly #ledger: PostgresExecutionLedger;
  readonly #providers: ReadonlyMap<string, ExecutionProvider>;
  readonly #workerId: string;
  readonly #pollIntervalMs: number;
  readonly #leaseDurationMs: number;
  readonly #providerTimeoutMs: number;
  readonly #onError: (error: unknown) => void;
  #running = false;
  #stopController: AbortController | null = null;
  #loopPromise: Promise<void> | null = null;

  constructor(
    ledger: PostgresExecutionLedger,
    providers: ReadonlyMap<string, ExecutionProvider>,
    options: ExecutionWorkerOptions = {},
  ) {
    this.#ledger = ledger;
    this.#providers = providers;
    this.#workerId = options.workerId ?? `worker-${randomUUID()}`;
    this.#pollIntervalMs = options.pollIntervalMs ?? 500;
    this.#leaseDurationMs = options.leaseDurationMs ?? 30_000;
    this.#providerTimeoutMs = options.providerTimeoutMs ?? 15_000;
    this.#onError = options.onError ?? (() => undefined);
  }

  get workerId(): string {
    return this.#workerId;
  }

  async runOnce(): Promise<Execution | null> {
    await this.#ledger.reapExpiredLeases(this.#workerId);
    const work = await this.#ledger.claimNextRunnable(this.#workerId, this.#leaseDurationMs);
    if (!work) return null;

    const { execution, attempt } = work;
    const provider = this.#providers.get(execution.providerName);
    let result: ProviderExecutionResult;
    if (!provider) {
      result = {
        outcome: 'failed_permanent',
        errorCode: 'unknown_provider',
        errorMessage: `No execution provider registered for ${execution.providerName}`,
      };
    } else {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.#providerTimeoutMs);
      try {
        result = await provider.execute(execution, controller.signal);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unexpected provider error';
        const code = controller.signal.aborted ? 'provider_timeout' : 'provider_exception';
        result = {
          outcome: 'uncertain',
          errorCode: code,
          errorMessage: message,
        };
      } finally {
        clearTimeout(timer);
      }
    }

    return this.#ledger.recordAttemptOutcome(execution.id, attempt.id, this.#workerId, result);
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#stopController = new AbortController();
    const signal = this.#stopController.signal;
    this.#loopPromise = (async () => {
      while (!signal.aborted) {
        try {
          const processed = await this.runOnce();
          if (processed) continue;
        } catch (error) {
          this.#onError(error);
        }
        try {
          await delay(this.#pollIntervalMs, undefined, { signal });
        } catch {
          break;
        }
      }
    })();
  }

  async stop(): Promise<void> {
    if (!this.#running) return;
    this.#running = false;
    this.#stopController?.abort();
    await this.#loopPromise;
    this.#stopController = null;
    this.#loopPromise = null;
  }
}
