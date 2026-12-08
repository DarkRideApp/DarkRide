import type { RouteToolSpec } from '../dispatch';
import { isSecretHeader, maskHeaderValue } from './header-masking';
import { MASKED_VALUE } from '../../secret-masking';
import { maskCapturedUrl, maskSampleBody } from '../../captured-sample-masking';

/**
 * Route-backed tools for saved traffic, capture and Frida status, and the
 * frames of a captured WebSocket connection.
 *
 * Saved traffic holds whole requests and responses, so header values that
 * carry credentials, secret query values and secret body fields are masked
 * and bodies are capped before anything is returned. WebSocket frame payloads
 * are masked the same way, and frame lists are capped in count and size.
 */

export { UNREADABLE_HEADERS } from './header-masking';
import { UNREADABLE_HEADERS } from './header-masking';

function capValue(value: unknown, max: number): unknown {
  if (Array.isArray(value)) return value.map((v) => capValue(v, max));
  return typeof value === 'string' && value.length > max ? `${value.slice(0, max)}[+${value.length - max} chars]` : value;
}

/** One header value masked by the shared rules (secret names, URL headers, token-shaped values), then cut. */
function maskValue(name: string, value: unknown, maxValueChars: number): unknown {
  const masked = maskHeaderValue(name, value);
  return isSecretHeader(name) ? masked : capValue(masked, maxValueChars);
}

/**
 * Stored headers (a JSON string, as the capture pipeline writes them) with
 * credential-bearing values masked. Accepts an object of name -> value (or
 * value array) and an array of [name, value] pairs. Anything that does not
 * parse into one of those is omitted, never returned raw. Other values are
 * cut to `maxValueChars`.
 */
export function maskHeaders(raw: unknown, maxValueChars = 2000): unknown {
  if (raw === null || raw === undefined || raw === '') return null;
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return UNREADABLE_HEADERS;
    }
  }
  if (Array.isArray(parsed)) {
    if (!parsed.every((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string')) return UNREADABLE_HEADERS;
    return parsed.map(([name, value]) => [name, maskValue(name, value, maxValueChars)]);
  }
  if (parsed && typeof parsed === 'object') {
    const out: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) out[name] = maskValue(name, value, maxValueChars);
    return out;
  }
  return UNREADABLE_HEADERS;
}

/** A body cut to `max` characters, with a note saying how much was dropped. */
export function capText(value: unknown, max: number): unknown {
  if (typeof value !== 'string') return value ?? null;
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n[truncated: showing ${max} of ${value.length} characters]`;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Captured text with secrets masked, then cut to `max` characters; anything that is not a string is returned as is. */
function maskCapturedText(value: unknown, max: number): unknown {
  return typeof value === 'string' ? maskSampleBody(value, max) : value;
}

/** Text that is valid UTF-8 and printable apart from tabs and line breaks. */
function printableText(bytes: Buffer): string | null {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text) ? null : text;
}

/**
 * A binary WebSocket frame as a caller sees it. The capture stores its bytes
 * as base64, which no field-by-field masker can see into. When the bytes are
 * plain text (JSON or STOMP sent in a binary frame) they are decoded and
 * masked like a text payload (payloadEncoding 'text'); anything else
 * (protobuf, MessagePack) is given only as its size, as binary bodies are.
 */
function maskBinaryFrame(frame: Record<string, unknown>, payloadChars: number): Record<string, unknown> {
  const { payload, ...rest } = frame;
  const bytes = typeof payload === 'string' ? Buffer.from(payload, 'base64') : null;
  const text = bytes ? printableText(bytes) : null;
  if (text !== null) return { ...rest, payload: maskCapturedText(text, payloadChars), payloadEncoding: 'text' };
  return { ...rest, payload: null, payloadOmitted: `binary payload omitted: ${bytes?.length ?? 0} bytes` };
}

/** A saved traffic row as a caller sees it: URL, headers and bodies masked, bodies capped. */
function formatSavedEntry(row: unknown, bodyChars: number, headerValueChars: number): unknown {
  if (!row || typeof row !== 'object') return row;
  const r = row as Record<string, unknown>;
  return {
    ...r,
    url: maskCapturedUrl(r.url),
    requestHeaders: maskHeaders(r.requestHeaders, headerValueChars),
    responseHeaders: maskHeaders(r.responseHeaders, headerValueChars),
    requestBody: maskCapturedText(r.requestBody, bodyChars),
    responseBody: maskCapturedText(r.responseBody, bodyChars),
  };
}

/**
 * Leading items whose serialised size fits `budget` characters (at least one),
 * so a long list stays a structured page instead of hitting the generic cut.
 */
export function takeWithinBudget<T>(items: T[], budget: number): T[] {
  const out: T[] = [];
  let used = 2;
  for (const item of items) {
    const size = (JSON.stringify(item) ?? '').length + 1;
    if (out.length > 0 && used + size > budget) break;
    out.push(item);
    used += size;
  }
  return out;
}

/** Room left for items under the 60k result cut, after the page's own fields. */
export const PAGE_BUDGET_CHARS = 50_000;

export const SAVED_LIST_DEFAULT_LIMIT = 20;
export const SAVED_LIST_MAX_LIMIT = 50;
export const SAVED_LIST_DEFAULT_BODY_CHARS = 300;
export const SAVED_LIST_MAX_BODY_CHARS = 500;
export const SAVED_LIST_HEADER_VALUE_CHARS = 200;
export const SAVED_LATEST_BODY_CHARS = 20_000;
export const SAVED_LATEST_HEADER_VALUE_CHARS = 1000;

export const WS_DEFAULT_LIMIT = 50;
export const WS_MAX_LIMIT = 200;
export const WS_DEFAULT_PAYLOAD_CHARS = 1000;
export const WS_MAX_PAYLOAD_CHARS = 4000;

/**
 * Sent with every saved-traffic lookup: the url filter runs on the masked
 * URL, the one these tools show, so a filter cannot test a guess at a masked
 * value. Applied after the caller's inputs, so they cannot change it.
 */
const MATCH_MASKED = { match: 'masked' } as const;

const SAVED_URL_CAVEAT =
  'The url filter is tried as a regular expression first and falls back to a plain substring only when it is not ' +
  'a valid regex, so escape regex characters such as ? and . or pass a short distinctive fragment such as a path. ' +
  `It matches the URL as shown, with secret values already ${MASKED_VALUE}, so a masked value cannot be searched for. ` +
  'On a very large saved-traffic list the match covers the newest entries only (list_saved_traffic then answers scanTruncated: true).';

/** The budget flags of a saved-traffic URL search, passed through to the tool result when set. */
function searchFlags(meta: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (meta.truncated === true) {
    out.truncated = true;
    if (typeof meta.truncatedReason === 'string') out.truncatedReason = meta.truncatedReason;
  }
  // The masked match read only the newest entries (its row or time cap).
  if (meta.scanTruncated === true) out.scanTruncated = true;
  if (meta.totalIsLowerBound === true) out.totalIsLowerBound = true;
  if (typeof meta.clippedInputs === 'number' && meta.clippedInputs > 0) out.clippedInputs = meta.clippedInputs;
  return out;
}

export const TRAFFIC_TOOLS: readonly RouteToolSpec[] = [
  {
    name: 'save_traffic',
    description:
      'Save (bookmark) one captured request into saved traffic, so automations and later sessions can reuse it. ' +
      'trafficId is a captured traffic entry id from search_traffic or query_session_traffic. The saved copy keeps ' +
      'the URL, method, headers, bodies, status and device. Saved traffic keeps one entry per method + URL + device: ' +
      'saving a request whose method and URL are already saved from the same device replaces that entry, while ' +
      'the same request from another device is kept beside it. Returns { saved: true } with no saved ' +
      'id; use list_saved_traffic with a url filter to find the entry afterwards.',
    method: 'POST',
    route: '/v1/traffic/saved',
    requiredScope: 'core.traffic:manage',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        trafficId: {
          type: 'number',
          description: 'Captured traffic entry id to save (the id field from search_traffic).',
        },
      },
      required: ['trafficId'],
    },
    bodyFrom: (args) => ({ id: args.trafficId }),
    mutates: true,
  },
  {
    name: 'list_saved_traffic',
    description:
      'List saved (bookmarked) traffic entries, newest first, optionally filtered by URL and device. Each entry has id (use ' +
      'with delete_saved_traffic), url, method, responseStatus, deviceId, savedAt, request/response headers and ' +
      'short body previews. Header values that carry credentials (Authorization, Cookie, Set-Cookie, tokens, API ' +
      'keys, sessions) are masked; header names are kept. Secret query values in url and secret-named body ' +
      `fields or token-shaped values in bodies are shown as ${MASKED_VALUE}. For a full body use get_latest_saved_traffic. ` +
      'To send one again, use send_proxied_request with fromSavedTrafficId set to its id; masked values are put back. ' +
      `${SAVED_URL_CAVEAT} A url filter that matches nothing fails with "404 No matching saved traffic", which ` +
      'only means there were no matches. A url search stops after a time budget: then truncated: true and ' +
      'totalIsLowerBound: true, the items are the newest matches found so far (possibly none), more may exist, and ' +
      'paging is approximate, so use a simpler url pattern. clippedInputs counts URLs matched on their first 4000 ' +
      'characters only. Returns { items, total, offset, returned, nextOffset }: total counts every ' +
      'match, nextOffset is null on the last page, and stoppedForSize: true means the page was cut short to stay ' +
      'readable, so lower limit or bodyChars, or page on from nextOffset.',
    method: 'GET',
    route: '/v1/traffic/saved',
    requiredScope: 'core.traffic:read',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Optional URL filter: an RE2 regex (no lookaround or backreferences), or plain text when it is not one. Omit to list everything.',
        },
        deviceId: { type: 'string', description: 'Optional: only entries saved from this device (id from list_devices).' },
        limit: {
          type: 'number',
          description: `Most entries to return (default ${SAVED_LIST_DEFAULT_LIMIT}, max ${SAVED_LIST_MAX_LIMIT}).`,
        },
        offset: { type: 'number', description: 'Entries to skip, for paging (default 0).' },
        bodyChars: {
          type: 'number',
          description: `Characters of each request/response body to include (default ${SAVED_LIST_DEFAULT_BODY_CHARS}, max ${SAVED_LIST_MAX_BODY_CHARS}).`,
        },
      },
    },
    query: ['url', 'deviceId', 'offset'],
    // The route pages too; ask it for no more than the tool will show.
    queryFrom: (args) => ({ limit: String(clampInt(args.limit, SAVED_LIST_DEFAULT_LIMIT, 1, SAVED_LIST_MAX_LIMIT)) }),
    // The tool shows masked URLs, so the url filter matches the masked URL too.
    fixedQuery: MATCH_MASKED,
    mutates: false,
    shape: (data, args, body) => {
      const rows = Array.isArray(data) ? data : [];
      const meta = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
      const limit = clampInt(args.limit, SAVED_LIST_DEFAULT_LIMIT, 1, SAVED_LIST_MAX_LIMIT);
      const bodyChars = clampInt(args.bodyChars, SAVED_LIST_DEFAULT_BODY_CHARS, 0, SAVED_LIST_MAX_BODY_CHARS);
      const offset = typeof meta.offset === 'number' ? meta.offset : 0;
      const total = typeof meta.total === 'number' ? meta.total : rows.length;
      const wanted = rows.slice(0, limit).map((r) => formatSavedEntry(r, bodyChars, SAVED_LIST_HEADER_VALUE_CHARS));
      const items = takeWithinBudget(wanted, PAGE_BUDGET_CHARS);
      const next = offset + items.length;
      return {
        items,
        total,
        offset,
        returned: items.length,
        nextOffset: next < total ? next : null,
        ...(items.length < wanted.length ? { stoppedForSize: true } : {}),
        ...searchFlags(meta),
      };
    },
  },
  {
    name: 'get_latest_saved_traffic',
    description:
      'Get the most recently saved traffic entry whose URL matches a pattern, with its headers and bodies. ' +
      'Header values that carry credentials (Authorization, Cookie, Set-Cookie, tokens, API keys, sessions) are ' +
      `masked, and so are secret query values in url and secret-named or token-shaped values in bodies (shown ` +
      `as ${MASKED_VALUE}); bodies are capped at ${SAVED_LATEST_BODY_CHARS} characters each with a note when cut. ` +
      'To send it again, use send_proxied_request with fromSavedTrafficId set to its id; masked values are put back. ' +
      `${SAVED_URL_CAVEAT} No match fails with "404 No matching saved traffic". A search that stops early before ` +
      'matching anything (out of its time budget, or scanTruncated on a very large list) returns { entry: null, ' +
      'totalIsLowerBound: true } with truncated/truncatedReason or scanTruncated instead: a match may exist, so use ' +
      'a simpler or more specific url pattern. Find candidate URLs with list_saved_traffic.',
    method: 'GET',
    route: '/v1/traffic/saved/latest',
    requiredScope: 'core.traffic:read',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'URL pattern to match (regex, or substring when not a valid regex). Required.',
        },
      },
      required: ['url'],
    },
    query: ['url'],
    fixedQuery: MATCH_MASKED,
    mutates: false,
    shape: (data, _args, body) => {
      const flags = searchFlags(body && typeof body === 'object' ? (body as Record<string, unknown>) : {});
      if (data == null) return { entry: null, ...flags };
      const entry = formatSavedEntry(data, SAVED_LATEST_BODY_CHARS, SAVED_LATEST_HEADER_VALUE_CHARS);
      return entry && typeof entry === 'object' ? { ...entry, ...flags } : entry;
    },
  },
  {
    name: 'delete_saved_traffic',
    description:
      'Delete one saved traffic entry by its saved id (the id field from list_saved_traffic, not a captured ' +
      'traffic id from search_traffic). The captured traffic itself is not touched. Fails with 404 when no saved ' +
      'entry has that id. Returns { success: true }.',
    method: 'DELETE',
    route: '/v1/traffic/saved/:id',
    requiredScope: 'core.traffic:manage',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Saved traffic entry id from list_saved_traffic.' },
      },
      required: ['id'],
    },
    mutates: true,
  },
  {
    name: 'get_capture_status',
    description:
      'Check whether traffic capture is running on a device. deviceId comes from list_devices. Returns ' +
      '{ capturing, sessionId, subsystems }: sessionId is the active capture session (null when not capturing), ' +
      'and subsystems gives the state of mitmproxy, certInjection, wireguard and connectivity (pending, ok, error, ' +
      'warning or skipped), or null when not capturing. Use it before start_capture, after stop_capture, or to see ' +
      'why a capture is not seeing traffic.',
    method: 'GET',
    route: '/v1/capture/status/:deviceId',
    requiredScope: 'core.traffic:read',
    context: ['devices', 'traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', description: 'Device id from list_devices.' },
      },
      required: ['deviceId'],
    },
    mutates: false,
  },
  {
    name: 'get_frida_status',
    description:
      'Check whether the Frida server on a device answers. deviceId comes from list_devices. It asks the device ' +
      'for its app list through Frida: { status: "running", appCount } means Frida is reachable and ready for ' +
      'run_frida_script; { status: "stopped", error } means the device bridge answered but the Frida call failed ' +
      '(frida-server not started, or crashed); { status: "unavailable", error } means the device is offline or its ' +
      'bridge could not be started or reached, so Frida was not asked. error says why. It does ' +
      'not say whether a script is currently attached; use get_frida_messages for script output. The first call ' +
      'for a device may take several seconds while its bridge starts.',
    method: 'GET',
    route: '/v1/frida/status/:deviceId',
    requiredScope: 'core.frida:read',
    context: ['frida', 'devices'],
    inputSchema: {
      type: 'object',
      properties: {
        deviceId: { type: 'string', description: 'Device id from list_devices.' },
      },
      required: ['deviceId'],
    },
    mutates: false,
    // A cold bridge waits up to ~10s for its health check before Frida is asked anything.
    timeoutMs: 45_000,
  },
  {
    name: 'get_websocket_messages',
    description:
      'List the frames of one captured WebSocket connection, oldest first. trafficId is the captured traffic id ' +
      'of the connection from search_traffic (WebSocket connections show responseStatus 101 there). Each frame has ' +
      'id, direction (send = app to server, receive = server to app), opcode, payload, isBinary, payloadSize and ' +
      'timestamp. Page with limit and offset; filter with direction. Secret-named fields and token-shaped values in ' +
      `payloads are shown as ${MASKED_VALUE}. A binary frame whose bytes are text is decoded and masked the same way ` +
      "(payloadEncoding 'text'); any other binary frame gives only its size (payloadOmitted). Payloads are cut to " +
      'payloadChars each, with ' +
      'a note when cut. Returns { items, total, offset, returned, nextOffset }: nextOffset is null on the last page, ' +
      'and stoppedForSize: true means the page was cut short to stay readable (page on from nextOffset). ' +
      'An id that is not a WebSocket connection, or not found, returns total 0.',
    method: 'GET',
    route: '/v1/traffic/ws-messages/:trafficId',
    requiredScope: 'core.traffic:read',
    context: ['traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        trafficId: { type: 'number', description: 'Captured traffic id of the WebSocket connection, from search_traffic.' },
        limit: {
          type: 'number',
          description: `Most frames to return (default ${WS_DEFAULT_LIMIT}, max ${WS_MAX_LIMIT}).`,
        },
        offset: { type: 'number', description: 'Frames to skip, for paging (default 0).' },
        direction: {
          type: 'string',
          enum: ['send', 'receive'],
          description: 'Only frames in this direction: send (app to server) or receive (server to app).',
        },
        payloadChars: {
          type: 'number',
          description: `Characters of each frame payload to include (default ${WS_DEFAULT_PAYLOAD_CHARS}, max ${WS_MAX_PAYLOAD_CHARS}).`,
        },
      },
      required: ['trafficId'],
    },
    // The tool always asks the route for its own max page and applies the caller's limit in `shape`.
    query: ['offset', 'direction'],
    fixedQuery: { limit: String(WS_MAX_LIMIT) },
    mutates: false,
    shape: (data, args) => {
      // The route answers { success, data: { items, total, limit, offset } }; older answers lacked `success`.
      const outer = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
      const inner = (outer.data && typeof outer.data === 'object' ? outer.data : outer) as Record<string, unknown>;
      const frames = Array.isArray(inner.items) ? inner.items : [];
      const limit = clampInt(args.limit, WS_DEFAULT_LIMIT, 1, WS_MAX_LIMIT);
      const payloadChars = clampInt(args.payloadChars, WS_DEFAULT_PAYLOAD_CHARS, 0, WS_MAX_PAYLOAD_CHARS);
      const offset = typeof inner.offset === 'number' ? Math.max(0, inner.offset) : 0;
      const total = typeof inner.total === 'number' ? inner.total : frames.length;
      const wanted = frames.slice(0, limit).map((f) => {
        if (!f || typeof f !== 'object') return f;
        const frame = f as Record<string, unknown>;
        if (frame.isBinary) return maskBinaryFrame(frame, payloadChars);
        return { ...frame, payload: maskCapturedText(frame.payload, payloadChars) };
      });
      const items = takeWithinBudget(wanted, PAGE_BUDGET_CHARS);
      const next = offset + items.length;
      return {
        items,
        total,
        offset,
        returned: items.length,
        nextOffset: next < total ? next : null,
        ...(items.length < wanted.length ? { stoppedForSize: true } : {}),
      };
    },
  },
];
