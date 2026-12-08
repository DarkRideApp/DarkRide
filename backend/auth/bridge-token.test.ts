import { describe, it, expect } from 'vitest';
import { getBridgeToken, bridgeChildEnv, bridgeTokenMatches, BRIDGE_TOKEN_ENV, BRIDGE_TOKEN_HEADER } from './bridge-token';

describe('bridge-token', () => {
  it('makes one 256-bit hex secret per process', () => {
    const t = getBridgeToken();
    expect(t).toMatch(/^[0-9a-f]{64}$/);
    expect(getBridgeToken()).toBe(t);
  });

  it('names the env var and header the addon uses', () => {
    expect(BRIDGE_TOKEN_ENV).toBe('DARKRIDE_BRIDGE_TOKEN');
    expect(BRIDGE_TOKEN_HEADER).toBe('x-darkride-bridge-token');
  });

  it('child env carries the secret without changing process.env', () => {
    const before = process.env[BRIDGE_TOKEN_ENV];
    const env = bridgeChildEnv();
    expect(env[BRIDGE_TOKEN_ENV]).toBe(getBridgeToken());
    expect(env.PYTHONUNBUFFERED).toBe('1');
    expect(process.env[BRIDGE_TOKEN_ENV]).toBe(before);
  });

  it('matches only the exact secret', () => {
    const t = getBridgeToken();
    expect(bridgeTokenMatches(t, t)).toBe(true);
    expect(bridgeTokenMatches(t.toUpperCase(), t)).toBe(false);
    expect(bridgeTokenMatches(t + ' ', t)).toBe(false);
    expect(bridgeTokenMatches(t.slice(0, 63), t)).toBe(false);
    expect(bridgeTokenMatches('x', t)).toBe(false);
  });

  it('fails closed on missing, empty, non-string or unconfigured values', () => {
    const t = getBridgeToken();
    for (const presented of [undefined, null, '', [t], 42, {}]) {
      expect(bridgeTokenMatches(presented, t)).toBe(false);
    }
    for (const expected of [undefined, null, '']) {
      expect(bridgeTokenMatches('', expected)).toBe(false);
      expect(bridgeTokenMatches(t, expected)).toBe(false);
    }
  });
});
