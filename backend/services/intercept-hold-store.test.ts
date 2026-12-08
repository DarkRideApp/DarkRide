import { describe, it, expect, beforeEach } from 'vitest';
import {
  hold,
  resolveHold,
  listHeld,
  dropAllHeld,
  getArmed,
  setArmed,
  holdMatches,
  resetHoldStore,
  DEFAULT_HOLD_TIMEOUT_MS,
} from './intercept-hold-store';
import type { HeldFlow } from '../../shared/types/websocket';

function makeFlow(over: Partial<HeldFlow> = {}): HeldFlow {
  return {
    flowId: 'flow-1',
    phase: 'request',
    deviceId: 'dev-1',
    sessionId: null,
    method: 'GET',
    url: 'https://api.example.com/v1/thing',
    headers: { 'content-type': 'application/json' },
    body: null,
    createdAt: Date.now(),
    ...over,
  };
}

describe('intercept-hold-store', () => {
  beforeEach(() => resetHoldStore());

  describe('hold + resolveHold', () => {
    it('resolves the pending promise with the resolution passed to resolveHold', async () => {
      const flow = makeFlow();
      const p = hold(flow);
      // Flow is now tracked as held
      expect(listHeld().map(f => f.flowId)).toEqual(['flow-1']);

      const ok = resolveHold('flow-1', { action: 'forward', modified: { url: 'https://x' } });
      expect(ok).toBe(true);

      const resolution = await p;
      expect(resolution).toEqual({ action: 'forward', modified: { url: 'https://x' } });
      // No longer held after resolve
      expect(listHeld()).toEqual([]);
    });

    it('supports a drop resolution', async () => {
      const p = hold(makeFlow());
      resolveHold('flow-1', { action: 'drop' });
      await expect(p).resolves.toEqual({ action: 'drop' });
    });

    it('fails open to forward on timeout', async () => {
      const p = hold(makeFlow(), { timeoutMs: 20 });
      const resolution = await p;
      expect(resolution).toEqual({ action: 'forward' });
      expect(listHeld()).toEqual([]);
    });

    it('exposes a sane default timeout shorter than the addon 300s ceiling', () => {
      expect(DEFAULT_HOLD_TIMEOUT_MS).toBeLessThan(300_000);
      expect(DEFAULT_HOLD_TIMEOUT_MS).toBeGreaterThan(60_000);
    });

    it('resolveHold returns false for an unknown / already-resolved flow (two UIs racing)', async () => {
      const p = hold(makeFlow());
      expect(resolveHold('flow-1', { action: 'forward' })).toBe(true);
      // Second resolve loses the race
      expect(resolveHold('flow-1', { action: 'drop' })).toBe(false);
      await p;
      expect(resolveHold('nope', { action: 'forward' })).toBe(false);
    });

    it('does not leave a dangling timer after an explicit resolve (no late double-resolve)', async () => {
      const p = hold(makeFlow(), { timeoutMs: 20 });
      resolveHold('flow-1', { action: 'drop' });
      const first = await p;
      expect(first).toEqual({ action: 'drop' });
      // Wait past the timeout window; the flow must stay resolved-as-drop, not re-forward
      await new Promise(r => setTimeout(r, 40));
      expect(listHeld()).toEqual([]);
    });
  });

  describe('listHeld', () => {
    it('lists all currently-held flows with their phase', () => {
      hold(makeFlow({ flowId: 'a', phase: 'request' }));
      hold(makeFlow({ flowId: 'b', phase: 'response', statusCode: 200 }));
      const held = listHeld();
      expect(held).toHaveLength(2);
      expect(held.find(f => f.flowId === 'a')?.phase).toBe('request');
      expect(held.find(f => f.flowId === 'b')?.phase).toBe('response');
    });
  });

  describe('dropAllHeld', () => {
    it('forwards every pending flow and clears the store (capture-stop fail-open)', async () => {
      const p1 = hold(makeFlow({ flowId: 'a' }));
      const p2 = hold(makeFlow({ flowId: 'b' }));
      dropAllHeld();
      await expect(p1).resolves.toEqual({ action: 'forward' });
      await expect(p2).resolves.toEqual({ action: 'forward' });
      expect(listHeld()).toEqual([]);
    });
  });

  describe('armed config', () => {
    it('defaults to disabled with both phases', () => {
      const armed = getArmed();
      expect(armed.enabled).toBe(false);
      expect(armed.phases).toEqual(['request', 'response']);
    });

    it('setArmed merges and normalizes phases', () => {
      const next = setArmed({ enabled: true, matchHostname: '*.example.com', phases: ['request'] });
      expect(next.enabled).toBe(true);
      expect(next.matchHostname).toBe('*.example.com');
      expect(next.phases).toEqual(['request']);
      expect(getArmed()).toEqual(next);
    });

    it('setArmed defaults phases to both when none supplied', () => {
      const next = setArmed({ enabled: true });
      expect(next.phases).toEqual(['request', 'response']);
    });
  });

  describe('holdMatches', () => {
    it('never matches when disabled', () => {
      setArmed({ enabled: false });
      expect(holdMatches(makeFlow(), 'request')).toBe(false);
    });

    it('matches any flow when enabled with no filters', () => {
      setArmed({ enabled: true });
      expect(holdMatches(makeFlow(), 'request')).toBe(true);
    });

    it('respects the phase filter', () => {
      setArmed({ enabled: true, phases: ['response'] });
      expect(holdMatches(makeFlow({ phase: 'request' }), 'request')).toBe(false);
      expect(holdMatches(makeFlow({ phase: 'response' }), 'response')).toBe(true);
    });

    it('matches hostname globs', () => {
      setArmed({ enabled: true, matchHostname: '*.example.com' });
      expect(holdMatches(makeFlow({ url: 'https://api.example.com/x' }), 'request')).toBe(true);
      expect(holdMatches(makeFlow({ url: 'https://other.com/x' }), 'request')).toBe(false);
    });

    it('matches path globs', () => {
      setArmed({ enabled: true, matchPath: '/v1/*' });
      expect(holdMatches(makeFlow({ url: 'https://a.com/v1/thing' }), 'request')).toBe(true);
      expect(holdMatches(makeFlow({ url: 'https://a.com/v2/thing' }), 'request')).toBe(false);
    });

    // A glob like *a*a*a*a*b is polynomial on a backtracking engine (seconds on this path);
    // matching runs on RE2, so it stays linear.
    it('a pathological path glob matches quickly', () => {
      const url = `https://a.com/${'a'.repeat(120)}c`;
      setArmed({ enabled: true, matchPath: '/*a*a*a*a*b' });
      let start = performance.now();
      expect(holdMatches(makeFlow({ url }), 'request')).toBe(false);
      expect(performance.now() - start).toBeLessThan(200);

      setArmed({ enabled: true, rules: [{ path: '/*a*a*a*a*b' }] });
      start = performance.now();
      expect(holdMatches(makeFlow({ url }), 'request')).toBe(false);
      expect(performance.now() - start).toBeLessThan(200);
    }, 60_000);

    it('glob characters other than * and ? stay literal; ? is one character', () => {
      setArmed({ enabled: true, matchPath: '/v1/(x)+.json' });
      expect(holdMatches(makeFlow({ url: 'https://a.com/v1/(x)+.json' }), 'request')).toBe(true);
      expect(holdMatches(makeFlow({ url: 'https://a.com/v1/xx.json' }), 'request')).toBe(false);
      setArmed({ enabled: true, matchPath: '/v?/thing' });
      expect(holdMatches(makeFlow({ url: 'https://a.com/v1/thing' }), 'request')).toBe(true);
      expect(holdMatches(makeFlow({ url: 'https://a.com/v12/thing' }), 'request')).toBe(false);
    });

    it('matches method case-insensitively', () => {
      setArmed({ enabled: true, matchMethod: 'post' });
      expect(holdMatches(makeFlow({ method: 'POST' }), 'request')).toBe(true);
      expect(holdMatches(makeFlow({ method: 'GET' }), 'request')).toBe(false);
    });

    it('matches when a flow satisfies ANY rule in the list', () => {
      setArmed({ enabled: true, rules: [
        { hostname: '*.stripe.com' },
        { hostname: 'api.foo.com', method: 'POST' },
      ] });
      expect(holdMatches(makeFlow({ url: 'https://js.stripe.com/x' }), 'request')).toBe(true);
      expect(holdMatches(makeFlow({ url: 'https://api.foo.com/x', method: 'POST' }), 'request')).toBe(true);
      // matches host but not method of the second rule, and not the first rule at all
      expect(holdMatches(makeFlow({ url: 'https://api.foo.com/x', method: 'GET' }), 'request')).toBe(false);
      expect(holdMatches(makeFlow({ url: 'https://other.com/x' }), 'request')).toBe(false);
    });

    it('requires ALL set fields within a single rule (AND)', () => {
      setArmed({ enabled: true, rules: [{ hostname: 'a.com', path: '/v1/*' }] });
      expect(holdMatches(makeFlow({ url: 'https://a.com/v1/x' }), 'request')).toBe(true);
      expect(holdMatches(makeFlow({ url: 'https://a.com/v2/x' }), 'request')).toBe(false);
    });

    it('treats an empty rules list as match-all', () => {
      setArmed({ enabled: true, rules: [] });
      expect(holdMatches(makeFlow(), 'request')).toBe(true);
    });

    it('drops rules that have no fields set on normalize', () => {
      const cfg = setArmed({ enabled: true, rules: [{ hostname: 'a.com' }, {}, { path: null, method: '' }] });
      expect(cfg.rules).toEqual([{ hostname: 'a.com', path: null, method: null }]);
    });
  });
});
