// A small in-process sliding-window limiter.
//
// It is deliberately not a security boundary on its own: it slows credential stuffing and
// stops one client from monopolising the process. Phase 6 moves the counters to Redis so
// they survive a restart and are shared across instances; until then this is honest about
// being per-process, and the login path also has a database-backed lockout that does
// survive restarts.

type Bucket = { hits: number[]; blockedUntil: number };

export type LimitResult = { allowed: boolean; remaining: number; retryAfterSeconds: number };

export class SlidingWindowLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private lastSweep = Date.now();

  constructor(private readonly options: { limit: number; windowMs: number; maxKeys?: number } = { limit: 30, windowMs: 60_000 }) {}

  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [key, bucket] of this.buckets) {
      const fresh = bucket.hits.filter(at => now - at < this.options.windowMs);
      if (!fresh.length && bucket.blockedUntil < now) this.buckets.delete(key);
      else bucket.hits = fresh;
    }
  }

  consume(key: string, now = Date.now()): LimitResult {
    this.sweep(now);
    const max = this.options.maxKeys ?? 10_000;
    if (this.buckets.size >= max && !this.buckets.has(key)) return { allowed: false, remaining: 0, retryAfterSeconds: 60 };
    const bucket = this.buckets.get(key) ?? { hits: [], blockedUntil: 0 };
    bucket.hits = bucket.hits.filter(at => now - at < this.options.windowMs);
    if (bucket.blockedUntil > now) {
      this.buckets.set(key, bucket);
      return { allowed: false, remaining: 0, retryAfterSeconds: Math.ceil((bucket.blockedUntil - now) / 1000) };
    }
    if (bucket.hits.length >= this.options.limit) {
      // Exceeded: block for the remainder of the window rather than letting the caller
      // retry into a half-empty bucket every second.
      const oldest = bucket.hits[0] ?? now;
      bucket.blockedUntil = oldest + this.options.windowMs;
      this.buckets.set(key, bucket);
      return { allowed: false, remaining: 0, retryAfterSeconds: Math.max(1, Math.ceil((bucket.blockedUntil - now) / 1000)) };
    }
    bucket.hits.push(now);
    this.buckets.set(key, bucket);
    return { allowed: true, remaining: this.options.limit - bucket.hits.length, retryAfterSeconds: 0 };
  }

  /** Used after a successful login so a legitimate user is not punished for earlier typos. */
  reset(key: string): void { this.buckets.delete(key); }

  size(): number { return this.buckets.size; }
}

/**
 * Exponential backoff for repeated failed logins against one account. The lockout lives in
 * the database (auth.credential.locked_until) so it is not defeated by a restart, and this
 * function only computes the delay.
 */
export function lockoutMinutes(failedAttempts: number, maxAttempts: number): number {
  if (failedAttempts < maxAttempts) return 0;
  const over = failedAttempts - maxAttempts;
  return Math.min(60, 5 * 2 ** Math.min(over, 4));
}
