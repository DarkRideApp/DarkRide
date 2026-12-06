import type { RouteToolSpec } from '../dispatch';
import { DEFAULT_HOLD_TIMEOUT_MS, listHeld } from '../../intercept-hold-store';
import { capText, clampInt, maskHeaders, maskHeaderValue } from './replay';
import { MASKED_VALUE } from '../../secret-masking';

/**
 * Live interception ("breakpoints") tools. Wraps backend/api/intercept-live.ts.
 *
 * POST /v1/intercept/hold is deliberately not wrapped: it is the capture
 * addon's long-poll entry point, not a user action.
 *
 * Held flows carry live request/response headers and bodies. list_held_flows
 * masks secret header values and caps bodies. resolve_held_flow never needs
 * the raw values back: a header value sent exactly as list_held_flows showed
 * it is restored to the real value from the held flow before the verdict is
 * delivered, and header edits can be given as set/remove lists merged onto the
 * real headers. So masking costs the agent nothing when it edits a flow.
 */

const DEFAULT_HELD_BODY_CHARS = 4_000;
const MAX_HELD_BODY_CHARS = 20_000;

/** The marker capText appends; a body carrying it was cut for display and must not be sent back. */
const TRUNCATION_MARKER = '\n[truncated: showing ';

function shapeHeldFlow(f: unknown, maxBody: number, now: number): unknown {
  if (!f || typeof f !== 'object') return f;
  const flow = f as Record<string, unknown>;
  const body = capText(flow.body, maxBody);
  const out: Record<string, unknown> = { ...flow, headers: maskHeaders(flow.headers), body: body.value };
  if (body.totalChars !== undefined) out.bodyTotalChars = body.totalChars;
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

/**
 * Build the resolve body. `modified.headers` replaces the flow's whole header
 * set (that is what the addon does with it), so a value the agent copied from
 * list_held_flows in masked form is swapped back for the real one. setHeaders
 * and removeHeaders are applied on top, starting from the real headers when
 * `modified.headers` is absent.
 */
/** `a=1; b=2` -> Map(a -> 1, b -> 2). For Set-Cookie, each cookie's first pair. */
function cookieValues(name: string, value: string): Map<string, string> {
  const out = new Map<string, string>();
  const pairs = name.toLowerCase() === 'set-cookie'
    ? value.split(/,\s*(?=[^;,=\s]+=)/).map((c) => c.split(';')[0])
    : value.split(';');
  for (const p of pairs) {
    const eq = p.indexOf('=');
    if (eq > 0) out.set(p.slice(0, eq).trim(), p.slice(eq + 1));
  }
  return out;
}

/**
 * Put real values back into a header the agent sent. A value sent back exactly
 * as list_held_flows displayed it gets the original. For Cookie and Set-Cookie,
 * each `name=********` pair gets that cookie's original value, so editing one
 * cookie keeps the others.
 */
function restoreMasked(name: string, sent: string, original: string | undefined): string {
  if (original === undefined || !sent.includes(MASKED_VALUE)) return sent;
  if (sent === maskHeaderValue(name, original)) return original;
  const lower = name.toLowerCase();
  if (lower !== 'cookie' && lower !== 'set-cookie') return sent;
  const real = cookieValues(name, original);
  return sent.replace(/([^;,=\s]+)=\*{8}(?=;|,|$)/g, (whole, cookie: string) => {
    const v = real.get(cookie);
    return v === undefined ? whole : `${cookie}=${v}`;
  });
}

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

  if (raw.headers !== undefined || hasHeaderEdits) {
    const held = listHeld().find((f) => f.flowId === args.flowId);
    const original: Record<string, string> = held?.headers ?? {};
    let headers: Record<string, string>;
    if (raw.headers !== undefined) {
      headers = {};
      for (const [k, v] of Object.entries(asStringRecord(raw.headers, 'modified.headers'))) {
        const origKey = findHeader(original, k);
        const origVal = origKey !== undefined ? original[origKey] : undefined;
        headers[k] = restoreMasked(k, v, origVal);
      }
    } else {
      headers = { ...original };
    }
    if (Array.isArray(args.removeHeaders)) {
      for (const name of args.removeHeaders) {
        const key = typeof name === 'string' ? findHeader(headers, name) : undefined;
        if (key !== undefined) delete headers[key];
      }
    }
    if (args.setHeaders !== undefined) {
      for (const [k, v] of Object.entries(asStringRecord(args.setHeaders, 'setHeaders'))) {
        const key = findHeader(headers, k);
        if (key !== undefined) delete headers[key];
        headers[k] = v;
      }
    }
    for (const [k, v] of Object.entries(headers)) {
      const origKey = findHeader(original, k);
      if (v.includes(MASKED_VALUE) && (origKey === undefined || original[origKey] !== v)) {
        throw new Error(
          `header ${k} still contains the masked placeholder ${MASKED_VALUE}, which would be sent as is. ` +
            'Send it back unchanged to keep the original, or omit it from modified.headers.',
        );
      }
    }
    raw.headers = headers;
  }

  if (Object.keys(raw).length > 0) out.modified = raw;
  return out;
}

const RULE_SCHEMA = {
  type: 'object',
  description: 'One match rule; every field set must match (AND). Globs use * as the wildcard.',
  properties: {
    hostname: { type: 'string', description: 'Host glob, e.g. "api.example.com" or "*.example.com".' },
    path: { type: 'string', description: 'Path glob, e.g. "/v1/orders/*".' },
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
      'resolves is forwarded unchanged when that reaches 0 (about 280s after it was held). Secret header values ' +
      '(Authorization, Cookie, Set-Cookie, tokens, API keys) are masked with cookie names and auth scheme kept; bodies are ' +
      'capped at maxBodyChars. Release, edit or drop a flow with resolve_held_flow. Nothing is held unless interception is ' +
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
      'real headers. modified.body replaces the whole body; never send back a body list_held_flows showed as truncated ' +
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
            url: { type: 'string', description: 'Request phase: new absolute URL.' },
            headers: {
              type: 'object',
              additionalProperties: { type: 'string' },
              description: 'Full replacement header set. Masked values copied unchanged from list_held_flows are restored.',
            },
            body: { type: ['string', 'null'], description: 'Full replacement body text; null empties it.' },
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
    body: ['enabled', 'rules', 'phases'],
    mutates: true,
  },
];
