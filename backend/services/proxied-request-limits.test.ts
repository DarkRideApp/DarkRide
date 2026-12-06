import { describe, it, expect } from 'vitest';
import {
  PROXIED_REQUEST_LIMITS as L,
  proxiedRequestLimitError,
  effectiveProxiedRequestLimits,
} from './proxied-request-limits';

describe('proxiedRequestLimitError', () => {
  it('accepts absent values and the bounds themselves', () => {
    expect(proxiedRequestLimitError({})).toBeNull();
    expect(proxiedRequestLimitError({ timeout: null, maxRedirects: null })).toBeNull();
    expect(proxiedRequestLimitError({ timeout: L.minTimeoutMs, maxRedirects: 0 })).toBeNull();
    expect(proxiedRequestLimitError({ timeout: L.maxTimeoutMs, maxRedirects: L.maxRedirects })).toBeNull();
  });

  it.each([
    { timeout: L.maxTimeoutMs + 1 },
    { timeout: L.minTimeoutMs - 1 },
    { timeout: Infinity },
    { timeout: NaN },
    { timeout: 2000.5 },
    { timeout: '2000' },
  ])('refuses timeout %o', (req) => {
    expect(proxiedRequestLimitError(req)).toMatch(/^timeout must be/);
  });

  it.each([
    { maxRedirects: L.maxRedirects + 1 },
    { maxRedirects: -1 },
    { maxRedirects: 1.5 },
    { maxRedirects: true },
  ])('refuses maxRedirects %o', (req) => {
    expect(proxiedRequestLimitError(req)).toMatch(/^maxRedirects must be/);
  });
});

describe('effectiveProxiedRequestLimits', () => {
  it('uses the defaults when nothing is sent', () => {
    expect(effectiveProxiedRequestLimits({})).toEqual({ timeout: L.defaultTimeoutMs, maxRedirects: L.defaultMaxRedirects });
  });

  it('clamps whatever a caller that skipped the route sends', () => {
    expect(effectiveProxiedRequestLimits({ timeout: 86_400_000, maxRedirects: 10_000 }))
      .toEqual({ timeout: L.maxTimeoutMs, maxRedirects: L.maxRedirects });
    expect(effectiveProxiedRequestLimits({ timeout: 0, maxRedirects: -5 }))
      .toEqual({ timeout: L.minTimeoutMs, maxRedirects: 0 });
    expect(effectiveProxiedRequestLimits({ timeout: NaN, maxRedirects: Infinity }))
      .toEqual({ timeout: L.defaultTimeoutMs, maxRedirects: L.defaultMaxRedirects });
  });

  it('keeps an in-range value', () => {
    expect(effectiveProxiedRequestLimits({ timeout: 5000, maxRedirects: 2 })).toEqual({ timeout: 5000, maxRedirects: 2 });
  });
});
