export interface RateLimiterOptions {
  readonly windowMs: number;
  readonly maxRequests: number;
}

export interface RateLimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

export class SlidingWindowRateLimiter {
  readonly #windowMs: number;
  readonly #maxRequests: number;
  readonly #buckets = new Map<string, number[]>();

  constructor(options: RateLimiterOptions) {
    this.#windowMs = options.windowMs;
    this.#maxRequests = options.maxRequests;
  }

  check(key: string, now = Date.now()): RateLimitDecision {
    const cutoff = now - this.#windowMs;
    let timestamps = this.#buckets.get(key);
    if (!timestamps) {
      timestamps = [];
      this.#buckets.set(key, timestamps);
    }
    while (timestamps.length > 0 && (timestamps[0] ?? 0) <= cutoff) {
      timestamps.shift();
    }
    if (timestamps.length >= this.#maxRequests) {
      const oldest = timestamps[0] ?? now;
      const retryAfterMs = Math.max(1000, oldest + this.#windowMs - now);
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
      };
    }
    timestamps.push(now);
    if (this.#buckets.size > 10_000) {
      this.#prune(cutoff);
    }
    return {
      allowed: true,
      remaining: Math.max(0, this.#maxRequests - timestamps.length),
      retryAfterSeconds: 0,
    };
  }

  #prune(cutoff: number): void {
    for (const [key, list] of this.#buckets.entries()) {
      const latest = list[list.length - 1];
      if (latest === undefined || latest <= cutoff) {
        this.#buckets.delete(key);
      }
    }
  }
}
