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

const LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function headerFirst(val: string | string[] | undefined): string | undefined {
  const s = Array.isArray(val) ? val[0] : val;
  return s?.split(",")[0]?.trim() || undefined;
}

/**
 * Best-effort client identity for rate limiting. Forwarding headers are only trusted when
 * the TCP socket itself comes from a local tunnel/proxy (loopback), and X-Forwarded-For is
 * read from right-to-left (proxy-appended hops) so callers cannot spoof left-most entries.
 */
export function clientKey(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? "";
  if (!LOOPBACK_ADDRS.has(remote)) {
    return remote || "unknown";
  }

  const cfIp = headerFirst(req.headers["cf-connecting-ip"]);
  if (cfIp) return cfIp;

  const realIp = headerFirst(req.headers["x-real-ip"]);
  if (realIp && !LOOPBACK_ADDRS.has(realIp)) return realIp;

  const xff = req.headers["x-forwarded-for"];
  const rawXff = Array.isArray(xff) ? xff.join(",") : xff;
  if (rawXff) {
    const hops = rawXff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      if (!LOOPBACK_ADDRS.has(hops[i]!)) {
        return hops[i]!;
      }
    }
  }

  return remote || "unknown";
}
