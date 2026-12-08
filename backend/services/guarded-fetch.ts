import type { LookupFunction } from 'net';
import { Agent, type Dispatcher } from 'undici';
import { guardedLookup, isPrivateHost, PRIVATE_ADDRESS_ERROR } from '../utils/private-host';
import { isSecretHeader } from './route-tools/specs/header-masking';

/** Redirects followed before giving up. */
export const MAX_REDIRECTS = 10;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * How a guarded fetch decides what is private. Production uses the defaults;
 * tests that talk to a loopback server inject their own.
 */
export interface NetGuard {
  /** Early check of each hop's host name or IP literal. Defaults to `isPrivateHost`. */
  isPrivateHost?: (hostname: string) => Promise<boolean>;
  /** DNS lookup for direct connections. Defaults to `guardedLookup`, which refuses private answers at connect time. */
  connectLookup?: LookupFunction;
}

export interface GuardedFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** Route through this dispatcher (a proxy) instead of connecting directly. */
  dispatcher?: Dispatcher | null;
}

const directAgents = new WeakMap<LookupFunction, Agent>();

/** One shared direct-connection agent per lookup, so keep-alive sockets are reused across calls. */
function directAgent(lookup: LookupFunction): Agent {
  let agent = directAgents.get(lookup);
  if (!agent) {
    agent = new Agent({ connect: { lookup } });
    directAgents.set(lookup, agent);
  }
  return agent;
}

function isPrivateAddressError(err: unknown): boolean {
  for (let e: any = err, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (e.code === 'EPRIVATEADDR') return true;
  }
  return false;
}

/**
 * `fetch` for requests an automation script asks for, refusing private and
 * internal network addresses (loopback, LAN, link-local/metadata, and the rest
 * `isPrivateIp` lists).
 *
 * - Every hop's host is checked before it is requested, which refuses IP
 *   literals and names that resolve to a private address.
 * - A direct connection resolves the name through `guardedLookup`, so the socket
 *   only ever connects to an address that was checked: a name that answers a
 *   public address to the early check and a private one at connect time (DNS
 *   rebinding) is still refused.
 * - Redirects are followed here, one hop at a time (at most `MAX_REDIRECTS`), so
 *   each hop gets both checks. A hop to another origin drops credential headers.
 * - Through a proxy, the proxy resolves and connects to the target, so the
 *   connect-time check cannot apply here; the early check by name or IP literal
 *   still runs on every hop. The local TLS-profile proxy pins the address itself
 *   (python/mitm_private_guard.py). A remote proxy's own lookup cannot be pinned.
 *   The proxy's own address is not checked: proxies come from the host's
 *   configuration, not from the script.
 */
export async function guardedFetch(url: string, init: GuardedFetchInit = {}, guard: NetGuard = {}): Promise<Response> {
  const checkHost = guard.isPrivateHost ?? isPrivateHost;
  const dispatcher = init.dispatcher ?? directAgent(guard.connectLookup ?? guardedLookup);
  let currentUrl = url;
  let method = (init.method ?? 'GET').toUpperCase();
  let headers: Record<string, string> = { ...(init.headers ?? {}) };
  let body = init.body;

  for (let hop = 0; ; hop++) {
    const target = new URL(currentUrl);
    if ((target.protocol === 'http:' || target.protocol === 'https:') && (await checkHost(target.hostname))) {
      throw new Error(PRIVATE_ADDRESS_ERROR);
    }

    let response: Response;
    try {
      response = await fetch(currentUrl, {
        method,
        headers,
        body,
        signal: init.signal,
        redirect: 'manual',
        // undici-specific: Node's fetch is undici, TypeScript's RequestInit does not know the option.
        dispatcher,
      } as RequestInit);
    } catch (err) {
      if (isPrivateAddressError(err)) throw new Error(PRIVATE_ADDRESS_ERROR);
      throw err;
    }

    const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get('location') : null;
    if (!location) return response;

    if (hop >= MAX_REDIRECTS) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Too many redirects (more than ${MAX_REDIRECTS})`);
    }
    await response.body?.cancel().catch(() => {});

    const next = new URL(location, currentUrl);
    // Like fetch: 303 always, and 301/302 after a POST, become a GET without a body.
    if (response.status === 303 ? method !== 'HEAD' : (response.status === 301 || response.status === 302) && method === 'POST') {
      method = 'GET';
      body = undefined;
      headers = Object.fromEntries(
        Object.entries(headers).filter(([k]) => !/^content-(type|encoding|language|location|length)$/i.test(k)),
      );
    }
    // Credentials go only to the origin they were sent to.
    if (next.origin !== target.origin) {
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !isSecretHeader(k) && !/^host$/i.test(k)));
    }
    currentUrl = next.toString();
  }
}
