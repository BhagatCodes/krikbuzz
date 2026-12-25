import { Request, Response, NextFunction } from "express";

/**
 * Sliding-window rate limiter (in-memory, per process).
 * Deterministic and unit-testable: the clock is injectable.
 */
export class SlidingWindowRateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now
  ) {}

  /** Record a hit. Returns true if allowed, false if the limit is exceeded. */
  hit(key: string): boolean {
    const t = this.now();
    const arr = this.hits.get(key) ?? [];
    const cutoff = t - this.windowMs;
    while (arr.length > 0 && arr[0] <= cutoff) arr.shift();
    if (arr.length >= this.limit) {
      this.hits.set(key, arr);
      return false;
    }
    arr.push(t);
    this.hits.set(key, arr);
    return true;
  }

  /** Milliseconds until the oldest hit leaves the window (for Retry-After). */
  retryAfterMs(key: string): number {
    const arr = this.hits.get(key) ?? [];
    if (arr.length === 0) return 0;
    return Math.max(0, arr[0] + this.windowMs - this.now());
  }

  reset(key?: string): void {
    if (key === undefined) this.hits.clear();
    else this.hits.delete(key);
  }

  /** Drop stale keys (call periodically to bound memory). */
  sweep(): void {
    const cutoff = this.now() - this.windowMs;
    for (const [key, arr] of this.hits) {
      while (arr.length > 0 && arr[0] <= cutoff) arr.shift();
      if (arr.length === 0) this.hits.delete(key);
    }
  }
}

export interface RateLimitOptions {
  limit: number;
  windowMs: number;
  keyFn?: (req: Request) => string;
  message?: string;
}

/** Express middleware factory. Responds 429 with Retry-After when exceeded. */
export function rateLimit(opts: RateLimitOptions) {
  const limiter = new SlidingWindowRateLimiter(opts.limit, opts.windowMs);
  const keyFn = opts.keyFn ?? ((req: Request) => req.ip ?? "unknown");
  const timer = setInterval(() => limiter.sweep(), Math.max(opts.windowMs, 60_000));
  timer.unref?.();
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = keyFn(req);
    if (!limiter.hit(key)) {
      const retryAfter = Math.ceil(limiter.retryAfterMs(key) / 1000) || 1;
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({
        error: "rate_limited",
        message: opts.message ?? "Too many requests, slow down.",
      });
      return;
    }
    next();
  };
}

/** Share one limiter instance across routes when the window is shared. */
export function keyedLimit(
  limiter: SlidingWindowRateLimiter,
  keyFn: (req: Request) => string,
  message?: string
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = keyFn(req);
    if (!limiter.hit(key)) {
      const retryAfter = Math.ceil(limiter.retryAfterMs(key) / 1000) || 1;
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({ error: "rate_limited", message: message ?? "Too many requests, slow down." });
      return;
    }
    next();
  };
}
