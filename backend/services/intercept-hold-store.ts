/**
 * In-memory store for interactive request/response interception ("breakpoints").
 *
 * This is separate from the rule-based Intercept feature (intercept-rules.ts).
 * A flow is "held" when the mitmproxy addon pauses it in-flight and long-polls
 * POST /v1/intercept/hold. Node keeps that HTTP response open until a user
 * resolves the flow (forward / drop, optionally with edits) or a server-side
 * timeout fires — the timeout is deliberately shorter than the addon's own
 * ceiling so the addon always receives a verdict instead of erroring out.
 *
 * Everything here is ephemeral: held flows never touch the database. On capture
 * stop the store is cleared and every pending flow is failed open to `forward`.
 */

import type { HeldFlow, InterceptArmedConfig, InterceptMatchRule } from '../../shared/types/websocket';
import { cachedGlob } from './caller-regex';
import { createLoggers } from '../logs';

const { log } = createLoggers('intercept-hold');

/** Most hold rules one armed config may carry (checked by POST /v1/intercept/armed). */
export const MAX_HOLD_RULES = 50;

export type Phase = 'request' | 'response';

/** Fields the addon may apply back to a flow when a user forwards with edits. */
export interface HoldModified {
  method?: string;
  url?: string;
  headers?: Record<string, string>;
  body?: string | null;
  statusCode?: number | null;
}

/** The verdict returned to the addon for a held flow. */
export interface HoldResolution {
  action: 'forward' | 'drop';
  modified?: HoldModified;
}

/**
 * Server-side hold timeout. Kept comfortably below the addon's 300s ceiling so
 * Node always resolves first (returning `forward`) rather than the addon
 * timing out mid-request.
 */
export const DEFAULT_HOLD_TIMEOUT_MS = 280_000;

interface HeldEntry {
  flow: HeldFlow;
  phase: Phase;
  createdAt: number;
  resolve: (r: HoldResolution) => void;
  timer: ReturnType<typeof setTimeout>;
}

const heldFlows = new Map<string, HeldEntry>();

let armed: InterceptArmedConfig = {
  enabled: false,
  matchHostname: null,
  matchPath: null,
  matchMethod: null,
  phases: ['request', 'response'],
};

/**
 * Register a held flow and return a promise that settles with the resolution.
 * If the flow id is already held (duplicate hook), the previous holder is
 * failed open to `forward` so it never dangles.
 */
export function hold(
  flow: HeldFlow,
  opts: { timeoutMs?: number } = {},
): Promise<HoldResolution> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_HOLD_TIMEOUT_MS;

  // Defensive: if this flow id is somehow already held, forward the old one.
  const existing = heldFlows.get(flow.flowId);
  if (existing) {
    clearTimeout(existing.timer);
    heldFlows.delete(flow.flowId);
    existing.resolve({ action: 'forward' });
  }

  return new Promise<HoldResolution>((resolve) => {
    const timer = setTimeout(() => {
      if (heldFlows.delete(flow.flowId)) {
        resolve({ action: 'forward' });
      }
    }, timeoutMs);
    // Don't keep the event loop alive on the hold timer alone.
    if (typeof timer.unref === 'function') timer.unref();

    heldFlows.set(flow.flowId, {
      flow,
      phase: flow.phase,
      createdAt: flow.createdAt,
      resolve,
      timer,
    });
  });
}

/**
 * Resolve a held flow. Returns false if the flow is unknown or already
 * resolved — this is how a second UI racing the same flow learns it lost.
 */
export function resolveHold(flowId: string, resolution: HoldResolution): boolean {
  const entry = heldFlows.get(flowId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  heldFlows.delete(flowId);
  entry.resolve(resolution);
  return true;
}

/** Snapshot of the currently-held flows (safe to serialise for a new client). */
export function listHeld(): HeldFlow[] {
  return Array.from(heldFlows.values()).map((e) => e.flow);
}

/** Forward every pending flow and clear the store (called on capture stop). */
export function dropAllHeld(): void {
  const entries = Array.from(heldFlows.values());
  heldFlows.clear();
  for (const entry of entries) {
    clearTimeout(entry.timer);
    entry.resolve({ action: 'forward' });
  }
}

/**
 * Forward every held flow the current armed config no longer matches, and
 * return their ids. Called after the armed config changes: disarming releases
 * everything, and narrowing the rules releases what falls outside them, so a
 * device's traffic is never left waiting on a breakpoint nobody has set.
 */
export function releaseUnmatched(): string[] {
  const released: string[] = [];
  for (const [flowId, entry] of Array.from(heldFlows.entries())) {
    if (holdMatches(entry.flow, entry.phase)) continue;
    clearTimeout(entry.timer);
    heldFlows.delete(flowId);
    entry.resolve({ action: 'forward' });
    released.push(flowId);
  }
  return released;
}

export function getArmed(): InterceptArmedConfig {
  return armed;
}

/** Update the armed config. Missing `phases` defaults to both phases. */
export function setArmed(config: Partial<InterceptArmedConfig>): InterceptArmedConfig {
  const bothPhases: Phase[] = ['request', 'response'];
  const filtered = Array.isArray(config.phases)
    ? config.phases.filter((p): p is Phase => p === 'request' || p === 'response')
    : [];
  armed = {
    enabled: !!config.enabled,
    rules: config.rules !== undefined ? normalizeRules(config.rules) : undefined,
    matchHostname: config.matchHostname ?? null,
    matchPath: config.matchPath ?? null,
    matchMethod: config.matchMethod ?? null,
    phases: filtered.length > 0 ? filtered : bothPhases,
  };
  return armed;
}

/** Keep only rules with at least one field set; blank/absent fields become null. */
function normalizeRules(rules: InterceptArmedConfig['rules']): InterceptMatchRule[] {
  if (!Array.isArray(rules)) return [];
  return rules
    .map(r => ({
      hostname: (r.hostname ?? '').trim() || null,
      path: (r.path ?? '').trim() || null,
      method: (r.method ?? '').trim() || null,
    }))
    .filter(r => r.hostname || r.path || r.method);
}

/** Does a single flow satisfy one rule (all set fields must match)? */
function ruleMatches(rule: InterceptMatchRule, hostname: string, pathname: string, method: string): boolean {
  if (rule.hostname) {
    if (!hostname || !globMatches(rule.hostname, hostname)) return false;
  }
  if (rule.path) {
    if (!pathname || !globMatches(rule.path, pathname)) return false;
  }
  if (rule.method) {
    if ((method || '').toUpperCase() !== rule.method.toUpperCase()) return false;
  }
  return true;
}

/** Does a simple glob (`*` wildcard) match the whole value? Runs on RE2, so matching is linear time. */
function globMatches(glob: string, value: string): boolean {
  // POST /v1/intercept/armed refuses a bad glob, so this only fires for state that
  // predates a tightened limit; it is logged once, and the rule never matches.
  return cachedGlob(glob, (g, reason) => log(`Hold rule glob ${JSON.stringify(g)} is inactive: ${reason}`))?.test(value) ?? false;
}

/**
 * Decide whether a flow should be held given the current armed config. This is
 * a defensive server-side mirror of the addon's own local check — if a stale
 * addon posts a flow that no longer matches, Node forwards it immediately
 * instead of hanging the device's traffic.
 */
export function holdMatches(flow: HeldFlow, phase: Phase): boolean {
  if (!armed.enabled) return false;
  if (!armed.phases.includes(phase)) return false;

  let hostname = '';
  let pathname = '';
  try {
    const u = new URL(flow.url);
    hostname = u.hostname;
    pathname = u.pathname;
  } catch {
    // Non-URL (e.g. WireGuard IP-only) — hostname/path filters can't apply.
  }

  // Rules take precedence: a flow is held when it matches ANY rule. An empty
  // rule list means match-all. Fall back to the legacy single-match fields only
  // when no `rules` array was supplied.
  if (Array.isArray(armed.rules)) {
    if (armed.rules.length === 0) return true;
    return armed.rules.some(r => ruleMatches(r, hostname, pathname, flow.method || ''));
  }

  if (armed.matchHostname) {
    if (!hostname || !globMatches(armed.matchHostname, hostname)) return false;
  }
  if (armed.matchPath) {
    if (!pathname || !globMatches(armed.matchPath, pathname)) return false;
  }
  if (armed.matchMethod) {
    if ((flow.method || '').toUpperCase() !== armed.matchMethod.toUpperCase()) return false;
  }
  return true;
}

/** Test-only — reset all state between tests. */
export function resetHoldStore(): void {
  for (const entry of heldFlows.values()) {
    clearTimeout(entry.timer);
    entry.resolve({ action: 'forward' });
  }
  heldFlows.clear();
  armed = {
    enabled: false,
    matchHostname: null,
    matchPath: null,
    matchMethod: null,
    phases: ['request', 'response'],
  };
}
