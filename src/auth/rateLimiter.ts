import type { IncomingMessage } from "node:http";

/**
 * Sliding-window failure limiter. After `maxFailures` failed attempts inside `windowMs`,
 * the key is locked out for `lockoutMs`. Successful attempts do not count.
 */
export class FailureRateLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly lockedUntil = new Map<string, number>();

  constructor(
    private readonly maxFailures = 10,
    private readonly windowMs = 10 * 60 * 1000,
    private readonly lockoutMs = 15 * 60 * 1000
  ) {}

  /** Milliseconds remaining in lockout, or 0 if the key may try again. */
  retryAfterMs(key: string): number {
    const until = this.lockedUntil.get(key);
    if (!until) return 0;
    const remaining = until - Date.now();
    if (remaining <= 0) {
      this.lockedUntil.delete(key);
      return 0;
    }
    return remaining;
  }

  recordFailure(key: string): void {
    const now = Date.now();
    const recent = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    recent.push(now);
    if (recent.length >= this.maxFailures) {
      this.lockedUntil.set(key, now + this.lockoutMs);
      this.failures.delete(key);
    } else {
      this.failures.set(key, recent);
    }
    if (this.failures.size > 10_000) this.gc(now);
  }

  recordSuccess(key: string): void {
    this.failures.delete(key);
  }

  private gc(now: number): void {
    for (const [k, list] of this.failures) {
      if (list.every((t) => now - t >= this.windowMs)) this.failures.delete(k);
    }
    for (const [k, until] of this.lockedUntil) if (until <= now) this.lockedUntil.delete(k);
  }
}

/**
 * Best-effort client identity for rate limiting. Behind FRP/Coolify every request arrives from
 * 127.0.0.1, so the first X-Forwarded-For hop is preferred when present.
 */
export function clientKey(req: IncomingMessage): string {
  const xff = req.headers["x-forwarded-for"];
  const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
  const real = req.headers["x-real-ip"];
  const realStr = Array.isArray(real) ? real[0] : real;
  return first || realStr?.trim() || req.socket.remoteAddress || "unknown";
}
