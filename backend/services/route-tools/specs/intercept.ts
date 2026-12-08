import type { RouteToolSpec } from '../dispatch';
import { DEFAULT_HOLD_TIMEOUT_MS, MAX_HOLD_RULES, listHeld } from '../../intercept-hold-store';
import { clampInt, maskHeaders } from './replay';
import { MASKED_VALUE } from '../../secret-masking';
import { maskCapturedUrl, maskSampleBody } from '../../captured-sample-masking';
import { isSecretHeader, maskHeaderValue } from './header-masking';
import { agentPathGlobRefusal } from '../../intercept-rule-policy';
import {
  assertNoNewPlaceholder,
  countPlaceholders,
  headerPairs,
  originOf,
  sameOrigin,
  originalHeaderValues,
  restoreBody,
  restoreHeaderValue,
  restoreUrl,
} from '../../masked-restore';

/**
 * Live interception ("breakpoints") tools. Wraps backend/api/intercept-live.ts.
 *
 * POST /v1/intercept/hold is deliberately not wrapped: it is the capture
 * addon's long-poll entry point, not a user action.
 *
 * Held flows carry live request/response URLs, headers and bodies.
 * list_held_flows masks secrets in all three (header values, query values and
 * user info, body fields and tokens) and then caps the body. resolve_held_flow
 * never needs the raw values back: every placeholder the agent leaves in an
 * edit is swapped for the value it hid (masked-restore.ts) before the verdict
 * is delivered, and header edits can be given as set/remove lists merged onto
 * the real headers. So masking costs the agent nothing when it edits a flow.
 */

const DEFAULT_HELD_BODY_CHARS = 4_000;
const MAX_HELD_BODY_CHARS = 20_000;

/** The marker maskSampleBody appends; a body carrying it was cut for display and must not be sent back. */
const TRUNCATION_MARKER = '\n[truncated: showing ';

function shapeHeldFlow(f: unknown, maxBody: number, now: number): unknown {
  if (!f || typeof f !== 'object') return f;
  const flow = f as Record<string, unknown>;
  const out: Record<string, unknown> = {
    ...flow,
    url: maskCapturedUrl(flow.url),
    headers: maskHeaders(flow.headers),
    body: typeof flow.body === 'string' ? maskSampleBody(flow.body, maxBody) : flow.body,
  };
  if (typeof flow.body === 'string' && flow.body.length > maxBody) out.bodyTotalChars = flow.body.length;
  if (typeof flow.createdAt === 'number') {
    out.autoForwardInMs = Math.max(0, flow.createdAt + DEFAULT_HOLD_TIMEOUT_MS - now);
  }
  return out;
}

function findHeader(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  return Object.keys(headers).find((k) => k.toLowerCase() === lower);
}

function asStringRecord(v: unknown, label: string): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${label} must be an object of header name to value`);
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (val === undefined || val === null) continue;
    out[k] = String(val);
  }
  return out;
}

const KEEP_HINT = 'Send it back unchanged to keep the original, or omit it.';

/**
 * The capture addon reparses `modified.url` with Python's urllib, which reads
 * some strings WHATWG accepts as another host (`https://a.example\@b.example/`
 * is a.example to WHATWG, b.example to urllib). The URL is sent on byte for
 * byte (a signed URL must stay exact), so refuse any whose host both parsers
 * might not agree on: a backslash, whitespace or control character, user info,
 * or an authority that is not exactly the host WHATWG reads.
 */
export function assertUnambiguousUrl(url: string, heldUrl?: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('modified.url is not a valid absolute URL');
  }
  if (/[\\\s\u0000-\u001f\u007f]/.test(url)) {
    throw new Error('modified.url must not contain a backslash, whitespace or control characters');
  }
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/.exec(url);
  const authority = m ? m[1] : null;
  if (authority === null || authority.includes('@')) {
    throw new Error('modified.url must be scheme://host[:port]/path, with no user name or password');
  }
  const defaultPort = parsed.protocol === 'https:' ? '443' : parsed.protocol === 'http:' ? '80' : '';
  const expected = [parsed.host.toLowerCase(), defaultPort ? `${parsed.hostname.toLowerCase()}:${defaultPort}` : null];
  // The held flow's own authority, sent back as it was, is the host the addon already dialled.
  const heldAuthority = typeof heldUrl === 'string' ? /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/?#]*)/.exec(heldUrl)?.[1] : undefined;
  if (!expected.includes(authority.toLowerCase()) && authority !== heldAuthority) {
    throw new Error(`modified.url names its host as "${authority}", which reads as ${parsed.host}; write the host plainly`);
  }
}

/** The value of the last header named `name` (any case) in a record, or undefined. */
function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return undefined;
  let found: string | undefined;
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === name && v !== undefined && v !== null) found = String(v);
  }
  return found;
}

/**
 * True when the forward would send a Host header naming another site than the
 * URL it goes to. A shared server or CDN answers for the Host it is given, so
 * that is a change of site even with the URL's origin unchanged. The held
 * flow's own Host, sent back unchanged to its own origin, is never a change.
 */
export function hostHeaderRetargets(
  url: string,
  heldUrl: string,
  heldHeaders: unknown,
  modifiedHeaders: unknown,
  setHeaders: unknown,
): boolean {
  const sent = headerValue(setHeaders, 'host') ?? headerValue(modifiedHeaders, 'host');
  if (sent === undefined) return false;
  const heldHost = headerPairs(heldHeaders).filter(([k]) => k.toLowerCase() === 'host').map(([, v]) => v);
  if (heldHost.includes(sent) && sameOrigin(url, heldUrl)) return false;
  try {
    const target = new URL(url);
    return new URL(`${target.protocol}//${sent.trim()}`).host !== target.host;
  } catch {
    return true;
  }
}

/**
 * Build the resolve body. Every placeholder the agent left in place is put
 * back from the held flow: in `modified.headers` (which replaces the flow's
 * whole header set), `modified.url` and `modified.body`. setHeaders and
 * removeHeaders are applied on top, starting from the real headers when
 * `modified.headers` is absent. A placeholder that cannot be put back is
 * refused, never forwarded.
 */
export function buildResolveBody(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { flowId: args.flowId, action: args.action };
  if (args.action !== 'forward') return out;

  const raw = args.modified && typeof args.modified === 'object' && !Array.isArray(args.modified)
    ? { ...(args.modified as Record<string, unknown>) }
    : {};
  const hasHeaderEdits = args.setHeaders !== undefined || (Array.isArray(args.removeHeaders) && args.removeHeaders.length > 0);

  if (typeof raw.body === 'string' && raw.body.includes(TRUNCATION_MARKER)) {
    throw new Error(
      'modified.body is the truncated display copy from list_held_flows; send the full body you want, or omit body to keep the original',
    );
  }

  const held = listHeld().find((f) => f.flowId === args.flowId);
  // A flow that is no longer held has nothing to restore from; the route answers 404.
  if (!held) {
    if (Object.keys(raw).length > 0) out.modified = raw;
    return out;
  }

  if (typeof raw.url === 'string') assertUnambiguousUrl(raw.url, held.url);

  // Restored values go back only to the flow's own origin: a forward that changes scheme, host or port,
  // or names another site in its Host header, must not carry the held flow's secrets (restored, or kept
  // from its headers or body) to the new server.
  const targetUrl = typeof raw.url === 'string' ? raw.url : held.url;
  const originChanged =
    (typeof raw.url === 'string' && !sameOrigin(raw.url, held.url)) ||
    hostHeaderRetargets(targetUrl, held.url, held.headers, raw.headers, args.setHeaders);
  const refuseCrossOrigin = (what: string): never => {
    throw new Error(
      `${what} would carry the held flow's real values to ${originOf(raw.url) ?? 'another origin'}, but the flow is for ` +
        `${originOf(held.url) ?? 'an unknown origin'}. When the scheme, host or port changes, give your own values ` +
        '(setHeaders, a body without masked values) or drop the secret headers with removeHeaders.',
    );
  };

  // Path, query and fragment values (in the URL and in URL headers such as Location) go back only for the
  // flow's own method and path.
  const sameMethod = typeof raw.method !== 'string' || raw.method.trim().toUpperCase() === (held.method ?? '').toUpperCase();
  if (typeof raw.url === 'string') {
    if (originChanged && countPlaceholders(raw.url) > 0) refuseCrossOrigin('modified.url');
    raw.url = restoreUrl(raw.url, held.url, { sameMethod });
    assertNoNewPlaceholder('modified.url', raw.url, held.url, KEEP_HINT);
  }

  if (typeof raw.body === 'string') {
    if (originChanged && countPlaceholders(raw.body) > 0) refuseCrossOrigin('modified.body');
    raw.body = restoreBody(raw.body, held.body);
    assertNoNewPlaceholder(
      'modified.body',
      raw.body,
      held.body,
      'Leave each masked value exactly as list_held_flows showed it, with the fields around it, to keep the original; or omit body.',
    );
  }

  const original = headerPairs(held.headers);
  // Header names whose outgoing value comes from the held flow, not from the agent.
  const fromOriginal = new Set<string>();
  if (raw.headers !== undefined || hasHeaderEdits) {
    let headers: Record<string, string>;
    if (raw.headers !== undefined) {
      headers = {};
      for (const [k, v] of Object.entries(asStringRecord(raw.headers, 'modified.headers'))) {
        headers[k] = restoreHeaderValue(k, v, originalHeaderValues(original, k), { sameMethod });
        if (headers[k] !== v) fromOriginal.add(k);
      }
    } else {
      headers = Object.fromEntries(original);
      for (const k of Object.keys(headers)) fromOriginal.add(k);
    }
    if (Array.isArray(args.removeHeaders)) {
      for (const name of args.removeHeaders) {
        const key = typeof name === 'string' ? findHeader(headers, name) : undefined;
        if (key !== undefined) {
          delete headers[key];
          fromOriginal.delete(key);
        }
      }
    }
    if (args.setHeaders !== undefined) {
      for (const [k, v] of Object.entries(asStringRecord(args.setHeaders, 'setHeaders'))) {
        const key = findHeader(headers, k);
        if (key !== undefined) {
          delete headers[key];
          fromOriginal.delete(key);
        }
        headers[k] = v;
      }
    }
    for (const [k, v] of Object.entries(headers)) {
      if (v.includes(MASKED_VALUE) && !originalHeaderValues(original, k).includes(v)) {
        throw new Error(
          `header ${k} still contains the masked placeholder ${MASKED_VALUE}, which would be sent as is. ` +
            'Send it back unchanged to keep the original, or omit it from modified.headers.',
        );
      }
    }
    raw.headers = headers;
  } else {
    // No header edits: the flow keeps its own headers.
    for (const [k] of original) fromOriginal.add(k);
  }

  if (originChanged) {
    // A header carries a secret when its name is secret, or when masking would change its value (a URL header with a code).
    const sentValue = (k: string): string | undefined =>
      raw.headers !== undefined ? (raw.headers as Record<string, string>)[k] : originalHeaderValues(original, k)[0];
    const secret = [...fromOriginal].filter((k) => {
      if (isSecretHeader(k)) return true;
      const v = sentValue(k);
      return v !== undefined && maskHeaderValue(k, v) !== v;
    });
    if (secret.length > 0) refuseCrossOrigin(`Forwarding with header${secret.length > 1 ? 's' : ''} ${secret.join(', ')}`);
    // The held body can carry what headers do (a password, a client secret): it goes on only when the agent gives it.
    if (raw.body === undefined && typeof held.body === 'string' && held.body.length > 0) {
      refuseCrossOrigin('Keeping the held body');
    }
  }

  if (Object.keys(raw).length > 0) out.modified = raw;
  return out;
}

const RULE_SCHEMA = {
  type: 'object',
  description: `One match rule; every field set must match (AND). Globs use * as the wildcard; every other character is literal. At most ${MAX_HOLD_RULES} rules.`,
  properties: {
    hostname: { type: 'string', description: 'Host glob, e.g. "api.example.com" or "*.example.com".' },
    path: { type: 'string', description: 'Path glob, e.g. "/v1/orders/*". * may stand only for a whole segment; ? and [ are refused.' },
    method: { type: 'string', description: 'HTTP method, e.g. "POST".' },
  },
};

export const INTERCEPT_TOOLS: readonly RouteToolSpec[] = [
  {
    name: 'list_held_flows',
    description:
      'List the flows live interception is holding right now (paused in flight, waiting for a verdict). Each has flowId, ' +
      'phase (request|response), deviceId, sessionId, method, url, headers (request headers in the request phase, response ' +
      'headers in the response phase), body, statusCode (response phase), createdAt and autoForwardInMs: a flow nobody ' +
      'resolves is forwarded unchanged when that reaches 0 (about 280s after it was held). Secrets are shown as ' +
      `${MASKED_VALUE}: header values (Authorization, Cookie, Set-Cookie, tokens, API keys; cookie names and auth scheme ` +
      'kept), URL user info and secret or token-like query values, and body fields with a secret-looking name or a ' +
      'token-like value. The body is masked, then capped at maxBodyChars. Release, edit or drop a flow with ' +
      'resolve_held_flow; masked values you send back unchanged are restored. Nothing is held unless interception is ' +
      'armed (get_intercept_armed) and a capture is running.',
    method: 'GET',
    route: '/v1/intercept/held',
    requiredScope: 'core.traffic:read',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        maxBodyChars: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_HELD_BODY_CHARS,
          description: `Longest body returned per flow. Default ${DEFAULT_HELD_BODY_CHARS}.`,
        },
      },
    },
    mutates: false,
    shape: (data, args) => {
      if (!Array.isArray(data)) return data;
      const maxBody = clampInt(args.maxBodyChars, DEFAULT_HELD_BODY_CHARS, 0, MAX_HELD_BODY_CHARS);
      const now = Date.now();
      return data.map((f) => shapeHeldFlow(f, maxBody, now));
    },
  },
  {
    name: 'resolve_held_flow',
    description:
      'Deliver the verdict for one held flow (flowId from list_held_flows). action "drop" answers the device with a 444 ' +
      'and never sends the request on (request phase) or never delivers the response (response phase). action "forward" ' +
      'lets it continue, optionally edited. Edits apply only to forward. In the request phase you can change method, url, ' +
      'headers and body; in the response phase statusCode, headers and body. modified.headers REPLACES the whole header ' +
      'set: copy every header from list_held_flows and change what you need; a value sent back exactly as it was shown ' +
      '(masked) is restored to the real value. For small header changes prefer setHeaders / removeHeaders, applied to the ' +
      'real headers. modified.url and modified.body work the same way: each masked value left exactly as shown is ' +
      'restored (JSON fields by path, form and query values by name), so you can edit one field of a masked body and ' +
      'send the rest back as shown. A placeholder that cannot be matched to the original is refused, never sent. ' +
      'If modified.url changes the scheme, host or port, or a Host header names another host, the real values stay ' +
      'behind: masked values are refused, the flow\'s secret headers (Authorization, Cookie, tokens) must be replaced ' +
      'with setHeaders or dropped with removeHeaders, and the held body must be replaced with modified.body ("" for none). ' +
      'Write modified.url plainly as scheme://host[:port]/path: a backslash, whitespace, user name or encoded host is refused. ' +
      'modified.body replaces the whole body; never send back a body list_held_flows showed as truncated ' +
      '(that is refused); omit body to keep the original. Returns {flowId, action, resolved: true}. Fails with 404 if the flow was already resolved or auto-forwarded.',
    method: 'POST',
    route: '/v1/intercept/resolve',
    requiredScope: 'core.traffic:manage',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        flowId: { type: 'string', description: 'Held flow id from list_held_flows.' },
        action: { type: 'string', enum: ['forward', 'drop'], description: 'forward (optionally with edits) or drop.' },
        modified: {
          type: 'object',
          description: 'Edits to apply when forwarding. Omit to forward unchanged.',
          properties: {
            method: { type: 'string', description: 'Request phase: new HTTP method.' },
            url: { type: 'string', description: 'Request phase: new absolute URL. Masked query values copied unchanged are restored.' },
            headers: {
              type: 'object',
              additionalProperties: { type: 'string' },
              description: 'Full replacement header set. Masked values copied unchanged from list_held_flows are restored.',
            },
            body: {
              type: ['string', 'null'],
              description: 'Full replacement body text; null empties it. Masked values copied unchanged from list_held_flows are restored.',
            },
            statusCode: { type: 'integer', minimum: 100, maximum: 599, description: 'Response phase: new status code.' },
          },
        },
        setHeaders: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'Forward only: headers to add or overwrite (name match ignores case), applied to the real headers.',
        },
        removeHeaders: {
          type: 'array',
          items: { type: 'string' },
          description: 'Forward only: header names to remove (case-insensitive).',
        },
      },
      required: ['flowId', 'action'],
    },
    bodyFrom: buildResolveBody,
    mutates: true,
    shape: (_data, args) => ({ flowId: args.flowId, action: args.action, resolved: true }),
  },
  {
    name: 'get_intercept_armed',
    description:
      'Read the live interception config: enabled, phases (request and/or response) and rules (a flow is held when it ' +
      'matches ANY rule; an empty list holds everything), plus legacy matchHostname/matchPath/matchMethod used only when ' +
      'rules is absent. This is the pause-and-edit breakpoint feature, separate from the automatic intercept rules in ' +
      'list_intercept_rules.',
    method: 'GET',
    route: '/v1/intercept/armed',
    requiredScope: 'core.traffic:read',
    context: ['traffic'],
    inputSchema: { type: 'object', properties: {} },
    mutates: false,
  },
  {
    name: 'set_intercept_armed',
    description:
      'Arm or disarm live interception. This REPLACES the whole config: anything omitted is reset (phases defaults to ' +
      'both). While enabled, every matching flow on a capturing device pauses until resolve_held_flow or the ~280s ' +
      'auto-forward, so the app stalls: arm with narrow rules (hostname and path), watch list_held_flows, and disarm ' +
      '(enabled=false) when done. rules empty or omitted means hold EVERY flow. Returns the config now in force. ' +
      'Disarming forwards every flow already held, and narrowing rules or phases forwards the held flows the new ' +
      'config no longer matches.',
    method: 'POST',
    route: '/v1/intercept/armed',
    requiredScope: 'core.traffic:manage',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true to arm, false to disarm.' },
        rules: { type: 'array', items: RULE_SCHEMA, description: 'Hold a flow that matches ANY rule. Empty or omitted holds everything.' },
        phases: {
          type: 'array',
          items: { type: 'string', enum: ['request', 'response'] },
          description: 'Which phases to pause. Default both.',
        },
      },
      required: ['enabled'],
    },
    // Agents may only use whole-segment wildcards in a path: a held flow shows the glob matched.
    bodyFrom: (args) => {
      const rules = Array.isArray(args.rules) ? args.rules : [];
      rules.forEach((rule, i) => {
        const r = rule && typeof rule === 'object' ? (rule as Record<string, unknown>) : {};
        const refusal = agentPathGlobRefusal(r.path, `rules[${i}].path`);
        if (refusal) throw new Error(refusal);
        if (r.hostname !== undefined && r.hostname !== null && typeof r.hostname !== 'string') {
          throw new Error(`rules[${i}].hostname must be a string`);
        }
      });
      const body: Record<string, unknown> = {};
      for (const k of ['enabled', 'rules', 'phases']) if (args[k] !== undefined) body[k] = args[k];
      return body;
    },
    mutates: true,
  },
];
