/**
 * Bounds on a proxied request. The timeout is per hop, so the worst case for
 * one request is MAX_TIMEOUT_MS * (MAX_REDIRECTS + 1). Without a ceiling a
 * caller could hold a socket and a job slot open for as long as it liked, and
 * a batch of 100 such requests would tie up the service.
 */
export const PROXIED_REQUEST_LIMITS = Object.freeze({
  minTimeoutMs: 1_000,
  maxTimeoutMs: 60_000,
  defaultTimeoutMs: 30_000,
  maxRedirects: 10,
  defaultMaxRedirects: 5,
});

/**
 * Most requests a synchronous batch runs at once. Five maximum-size responses
 * (MAX_RESPONSE_HEAP_BYTES each, in proxied-request-service.ts) fill the
 * 512 MB in-flight budget; a test there checks the two stay in step.
 */
export const SYNC_BATCH_MAX_CONCURRENCY = 5;

/** Why `timeout` / `maxRedirects` are out of bounds, or null when they are fine (or absent). */
export function proxiedRequestLimitError(req: { timeout?: unknown; maxRedirects?: unknown }): string | null {
  const L = PROXIED_REQUEST_LIMITS;
  if (req.timeout !== undefined && req.timeout !== null) {
    const t = req.timeout;
    if (typeof t !== 'number' || !Number.isInteger(t) || t < L.minTimeoutMs || t > L.maxTimeoutMs) {
      return `timeout must be an integer from ${L.minTimeoutMs} to ${L.maxTimeoutMs} (ms, per hop)`;
    }
  }
  if (req.maxRedirects !== undefined && req.maxRedirects !== null) {
    const r = req.maxRedirects;
    if (typeof r !== 'number' || !Number.isInteger(r) || r < 0 || r > L.maxRedirects) {
      return `maxRedirects must be an integer from 0 to ${L.maxRedirects}`;
    }
  }
  return null;
}

/** The timeout and redirect limit to use, clamped into bounds whatever the caller sent. */
export function effectiveProxiedRequestLimits(req: { timeout?: number; maxRedirects?: number }): {
  timeout: number;
  maxRedirects: number;
} {
  const L = PROXIED_REQUEST_LIMITS;
  const clamp = (v: number | undefined, lo: number, hi: number, dflt: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.floor(v))) : dflt;
  return {
    timeout: clamp(req.timeout, L.minTimeoutMs, L.maxTimeoutMs, L.defaultTimeoutMs),
    maxRedirects: clamp(req.maxRedirects, 0, L.maxRedirects, L.defaultMaxRedirects),
  };
}
