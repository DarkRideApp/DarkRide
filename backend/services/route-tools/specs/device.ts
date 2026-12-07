import type { RouteToolSpec } from '../dispatch';
import { parseXml, type XmlNode } from '../../ios/wda-source';
import { MASKED_VALUE } from '../../secret-masking';
import { SETUP_APPS } from '../../../api/ios-capture';
import type { DOMNode } from '../../../../shared/types/automation';

/**
 * Device UI inspection (Android and iOS) and iOS capture, crash and process
 * tools. All wrap routes in api/devices.ts and api/ios-capture.ts.
 *
 * Left out on purpose:
 * - GET /v1/device/ios-capture/:id/profile returns the capture profile, which
 *   holds the tunnel's WireGuard private key. Nothing an agent needs.
 * - GET /v1/device/wg-qr/:id is the same key as a QR code.
 */

const DEVICE_ID = {
  type: 'string',
  description: 'Device id (the `id` field from list_devices: an ADB serial for Android, a UDID for iOS).',
};

// ---- UI hierarchy ----------------------------------------------------------

export const DOM_DEFAULT_MAX_NODES = 300;
export const DOM_MAX_NODES = 2000;
/** Character budget for the outline lines; well under the 60k cut so the result stays a whole object. */
export const DOM_OUTLINE_CHAR_BUDGET = 40_000;
const FIELD_MAX = 200;

/** One element of either platform's hierarchy, in a common shape. */
interface UiNode {
  className: string;
  text: string;
  resourceId: string;
  description: string;
  bounds: [number, number, number, number] | null;
  flags: string[];
  secure: boolean;
  pkg?: string;
  children: UiNode[];
}

function clip(value: string): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > FIELD_MAX ? `${flat.slice(0, FIELD_MAX)}…` : flat;
}

/** "[0,63][1080,210]" -> [0,63,1080,210]. */
function androidBounds(raw: string | undefined): [number, number, number, number] | null {
  const m = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(raw ?? '');
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])] : null;
}

const ANDROID_TRUE_FLAGS = ['clickable', 'long-clickable', 'scrollable', 'checked', 'selected', 'focused'] as const;

function fromAndroid(el: XmlNode): UiNode {
  const a = el.attrs;
  const flags: string[] = ANDROID_TRUE_FLAGS.filter((f) => a[f] === 'true');
  if (a.enabled === 'false') flags.push('disabled');
  const secure = a.password === 'true';
  if (secure) flags.push('password');
  return {
    className: a.class ?? el.tag,
    text: a.text ?? '',
    resourceId: a['resource-id'] ?? '',
    description: a['content-desc'] ?? '',
    bounds: androidBounds(a.bounds),
    flags,
    secure,
    pkg: a.package || undefined,
    children: el.children.filter((c) => c.tag === 'node').map(fromAndroid),
  };
}

function fromIos(n: DOMNode): UiNode {
  const flags: string[] = [];
  if (n.clickable) flags.push('clickable');
  if (n.enabled === false) flags.push('disabled');
  const secure = /SecureTextField/i.test(n.className ?? '');
  if (secure) flags.push('password');
  return {
    className: n.className ?? '',
    text: n.text ?? '',
    resourceId: n.resourceId ?? '',
    description: n.description ?? '',
    bounds: Array.isArray(n.bounds) && n.bounds.length === 4 ? n.bounds : null,
    flags,
    secure,
    children: Array.isArray(n.children) ? n.children.map(fromIos) : [],
  };
}

function isInformative(n: UiNode): boolean {
  return n.text !== '' || n.resourceId !== '' || n.description !== '' || n.flags.includes('clickable');
}

function nodeLine(n: UiNode, depth: number): string {
  const parts = [n.className || '?'];
  // A password field's text is masked whatever the platform showed.
  if (n.text) parts.push(`text="${n.secure ? MASKED_VALUE : clip(n.text)}"`);
  // iOS copies name into text when there is no label or value; do not print it twice.
  if (n.resourceId && n.resourceId !== n.text) parts.push(`id=${clip(n.resourceId)}`);
  if (n.description && n.description !== n.text) parts.push(`desc="${clip(n.description)}"`);
  if (n.bounds) parts.push(`bounds=[${n.bounds.join(',')}]`);
  parts.push(...n.flags);
  return `${'  '.repeat(Math.min(depth, 40))}${parts.join(' ')}`;
}

export interface DomOutline {
  deviceId: unknown;
  platform: 'android' | 'ios';
  view: 'outline';
  packages?: string[];
  totalNodes: number;
  matchingNodes: number;
  shownNodes: number;
  truncated: boolean;
  hint?: string;
  lines: string[];
}

/**
 * Flatten a hierarchy into one indented line per node. By default only nodes
 * that carry text, an id, a description or are clickable are kept (layout
 * containers are dropped and their children move up a level). `contains`
 * keeps only matching nodes, listed flat. Stops at `maxNodes` lines or the
 * character budget, whichever comes first.
 */
export function outlineUi(
  roots: UiNode[],
  opts: { deviceId: unknown; platform: 'android' | 'ios'; maxNodes?: unknown; includeLayout?: unknown; contains?: unknown },
): DomOutline {
  const maxNodes = Math.min(
    Math.max(1, Math.floor(Number(opts.maxNodes) || DOM_DEFAULT_MAX_NODES)),
    DOM_MAX_NODES,
  );
  const includeLayout = opts.includeLayout === true;
  const needle = typeof opts.contains === 'string' && opts.contains.trim() !== '' ? opts.contains.trim().toLowerCase() : null;

  let total = 0;
  let matching = 0;
  let chars = 0;
  let budgetHit = false;
  const lines: string[] = [];
  const packages = new Set<string>();

  const matches = (n: UiNode): boolean => {
    if (needle) {
      // A password field's text is never matched, so it cannot be probed a substring at a time.
      return [n.secure ? '' : n.text, n.resourceId, n.description, n.className].some((v) => v.toLowerCase().includes(needle));
    }
    return includeLayout || isInformative(n);
  };

  const walk = (n: UiNode, depth: number): void => {
    total++;
    if (n.pkg) packages.add(n.pkg);
    let childDepth = depth;
    if (matches(n)) {
      matching++;
      if (lines.length < maxNodes && !budgetHit) {
        const line = nodeLine(n, needle ? 0 : depth);
        // Count the line as it will be sent: quotes and backslashes are escaped in JSON.
        const cost = JSON.stringify(line).length + 1;
        if (chars + cost > DOM_OUTLINE_CHAR_BUDGET) {
          budgetHit = true;
        } else {
          lines.push(line);
          chars += cost;
        }
      }
      childDepth = depth + 1;
    }
    for (const c of n.children) walk(c, childDepth);
  };
  for (const r of roots) walk(r, 0);

  const truncated = lines.length < matching;
  const out: DomOutline = {
    deviceId: opts.deviceId,
    platform: opts.platform,
    view: 'outline',
    ...(packages.size > 0 ? { packages: [...packages] } : {}),
    totalNodes: total,
    matchingNodes: matching,
    shownNodes: lines.length,
    truncated,
    lines,
  };
  if (truncated) {
    out.hint = 'Cut short. Narrow it with `contains` (text, id, description or class), or raise maxNodes (up to 2000).';
  }
  return out;
}

const ANDROID_NODE_TAG = /<node\b(?:\s+[\w:.-]+\s*=\s*"[^"]*")*\s*\/?>/g;

/** Mask the text of every password node in a uiautomator dump. */
export function maskAndroidXml(xml: string): string {
  return xml.replace(ANDROID_NODE_TAG, (tag) =>
    /\spassword="true"/.test(tag) ? tag.replace(/(\stext=")[^"]+(")/, `$1${MASKED_VALUE}$2`) : tag,
  );
}

/** Mask the text of every secure text field in a WDA DOMNode tree. */
function maskIosDom(n: DOMNode): DOMNode {
  const secure = /SecureTextField/i.test(n.className ?? '');
  return {
    ...n,
    ...(secure && n.text ? { text: MASKED_VALUE } : {}),
    children: Array.isArray(n.children) ? n.children.map(maskIosDom) : [],
  };
}

/** The route's answer as is, password text masked. */
function maskRaw(d: { deviceId?: unknown; dom?: unknown; format?: unknown }): unknown {
  if (typeof d.dom === 'string') return { ...d, dom: maskAndroidXml(d.dom) };
  if (d.dom && typeof d.dom === 'object') return { ...d, dom: maskIosDom(d.dom as DOMNode) };
  return d;
}

function shapeDom(data: unknown, args: Record<string, unknown>): unknown {
  if (!data || typeof data !== 'object') return data;
  const d = data as { deviceId?: unknown; dom?: unknown; format?: unknown };
  if (args.view === 'raw') return maskRaw(d);
  const opts = { deviceId: d.deviceId, maxNodes: args.maxNodes, includeLayout: args.includeLayout, contains: args.contains };

  // iOS answers a parsed DOMNode (the route's default format); Android always answers the uiautomator XML string.
  if (d.dom && typeof d.dom === 'object') {
    return outlineUi([fromIos(d.dom as DOMNode)], { ...opts, platform: 'ios' });
  }
  if (typeof d.dom === 'string') {
    try {
      const doc = parseXml(d.dom);
      const hierarchy = doc.tag === 'hierarchy' ? doc : null;
      const nodes = (hierarchy ? hierarchy.children : [doc]).filter((c) => c.tag === 'node');
      if (nodes.length > 0) return outlineUi(nodes.map(fromAndroid), { ...opts, platform: 'android' });
    } catch {
      /* fall through to the raw dump */
    }
    return { deviceId: d.deviceId, view: 'raw', note: 'The hierarchy could not be parsed; this is the raw dump.', dom: maskAndroidXml(d.dom) };
  }
  return maskRaw(d);
}

// ---- iOS element search ----------------------------------------------------

const SELECTOR_SCHEMA = {
  type: 'object',
  description:
    'Which element(s) to find. Give at least one field; all given fields must match (AND). On iOS: text* match the ' +
    'label or value, resourceId/resourceIdMatches the accessibility identifier (name), className/classNameMatches ' +
    'the XCUIElementType (e.g. XCUIElementTypeButton), description* the label, clickable the accessible flag. ' +
    '*Matches fields are NSPredicate MATCHES regular expressions over the whole value. Use get_device_ui_hierarchy ' +
    'to see the values on screen.',
  properties: {
    text: { type: 'string', description: 'Exact text (label or value).' },
    textContains: { type: 'string', description: 'Text contains this substring.' },
    textStartsWith: { type: 'string', description: 'Text starts with this.' },
    textMatches: { type: 'string', description: 'Text matches this regular expression (whole value).' },
    resourceId: { type: 'string', description: 'Exact accessibility identifier.' },
    resourceIdMatches: { type: 'string', description: 'Accessibility identifier matches this regular expression.' },
    className: { type: 'string', description: 'Exact element type, e.g. XCUIElementTypeButton.' },
    classNameMatches: { type: 'string', description: 'Element type matches this regular expression.' },
    description: { type: 'string', description: 'Exact accessibility label.' },
    descriptionContains: { type: 'string', description: 'Accessibility label contains this substring.' },
    descriptionMatches: { type: 'string', description: 'Accessibility label matches this regular expression.' },
    clickable: { type: 'boolean', description: 'Only elements whose accessible flag is this value.' },
    enabled: { type: 'boolean', description: 'Only elements whose enabled flag is this value.' },
  },
  additionalProperties: false,
  minProperties: 1,
} as const;

/**
 * The Selector fields the iOS locator uses. `index` and `instance` exist on the
 * shared Selector type but buildPredicate ignores them, so they are not offered.
 */
export const SELECTOR_FIELDS = Object.keys(SELECTOR_SCHEMA.properties);

/** Copy only known selector fields, so a stray key cannot reach the locator. */
function selectorBody(args: Record<string, unknown>): { selector: Record<string, unknown> } {
  const raw = args.selector && typeof args.selector === 'object' && !Array.isArray(args.selector)
    ? (args.selector as Record<string, unknown>)
    : {};
  const selector: Record<string, unknown> = {};
  for (const k of SELECTOR_FIELDS) {
    const v = raw[k];
    if (v === undefined) continue;
    // Nothing checks inputSchema before a tool runs, so check types here: a string "false" for a boolean
    // would otherwise build `accessible == true`, and a non-string text throws inside the locator.
    const want = (SELECTOR_SCHEMA.properties as Record<string, { type: string }>)[k].type;
    if (typeof v !== want) throw new Error(`selector.${k} must be a ${want}`);
    selector[k] = v;
  }
  if (Object.keys(selector).length === 0) {
    throw new Error(`selector needs at least one of: ${SELECTOR_FIELDS.join(', ')}`);
  }
  return { selector };
}

export const FIND_ELEMENTS_DEFAULT_LIMIT = 50;
export const FIND_ELEMENTS_MAX_LIMIT = 200;

// ---- Crash reports and processes ------------------------------------------

export const CRASH_DEFAULT_LENGTH = 20_000;
export const CRASH_MAX_LENGTH = 50_000;
/** The window's size once JSON-escaped; under the 60k cut, so the result keeps its nextOffset. */
export const CRASH_JSON_BUDGET = 45_000;

/** The longest prefix of `text` whose JSON form fits `budget` characters. */
function fitJson(text: string, budget: number): string {
  let out = text;
  let size = JSON.stringify(out).length;
  while (size > budget && out.length > 0) {
    out = out.slice(0, Math.max(0, Math.floor((out.length * budget) / size) - 1));
    size = JSON.stringify(out).length;
  }
  return out;
}

function filterBy<T>(list: unknown, contains: unknown, fields: (item: T) => string[]): { items: T[]; total: number } {
  const all = Array.isArray(list) ? (list as T[]) : [];
  const needle = typeof contains === 'string' && contains.trim() !== '' ? contains.trim().toLowerCase() : null;
  const items = needle ? all.filter((i) => fields(i).some((v) => String(v ?? '').toLowerCase().includes(needle))) : all;
  return { items, total: all.length };
}

function clampInt(value: unknown, def: number, min: number, max: number): number {
  if (value === undefined || value === null || value === '') return def;
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return def;
  return Math.min(Math.max(n, min), max);
}

// ---- Specs -----------------------------------------------------------------

export const DEVICE_TOOLS: readonly RouteToolSpec[] = [
  {
    name: 'get_device_ui_hierarchy',
    description:
      'Read the UI element tree currently on a device screen, Android (uiautomator dump over ADB) or iOS ' +
      '(WebDriverAgent page source; WDA must be running, see get_wda_status). Default view "outline": one line per ' +
      'element, indented by nesting, as `Class text="..." id=... desc="..." bounds=[x1,y1,x2,y2] flags`. Bounds are ' +
      'screen pixels (Android) or points (iOS); tap the centre. Layout-only containers are skipped unless ' +
      'includeLayout is true; `contains` lists only matching elements, flat. Password field text is masked in every view. ' +
      'Android output also names the foreground package(s). view "raw" returns the route\'s unprocessed dump ' +
      '(very large; cut at 60k characters). An Android dump retries up to three times and can take over a minute; ' +
      'iOS reuses a dump under 3 seconds old.',
    method: 'GET',
    route: '/v1/device/dom/:id',
    requiredScope: 'core.devices:read',
    context: ['devices'],
    inputSchema: {
      type: 'object',
      properties: {
        id: DEVICE_ID,
        view: {
          type: 'string',
          enum: ['outline', 'raw'],
          description: 'outline (default): compact, trimmed element list. raw: the full dump as the route returns it.',
        },
        contains: {
          type: 'string',
          description: 'Only elements whose text, id, description or class contains this (case-insensitive). Outline view only.',
        },
        includeLayout: {
          type: 'boolean',
          description: 'Also list containers with no text, id or description that are not clickable. Default false.',
        },
        maxNodes: {
          type: 'integer',
          minimum: 1,
          maximum: DOM_MAX_NODES,
          description: `Most elements to list (default ${DOM_DEFAULT_MAX_NODES}, max ${DOM_MAX_NODES}). Output is also capped at about 40k characters.`,
        },
      },
      required: ['id'],
    },
    mutates: false,
    // Android: up to 3 attempts of a 15s dump plus a 10s read, with 1s pauses.
    timeoutMs: 90_000,
    shape: shapeDom,
  },
  {
    name: 'find_ios_element',
    description:
      'Find the first element on an iOS device screen matching a selector, through WebDriverAgent. Only reads the ' +
      'screen. Returns { elementId, bounds [x1,y1,x2,y2] in ' +
      'points, text, className, enabled, clickable }. iOS only (Android: use get_device_ui_hierarchy with contains). ' +
      'Fails with 404 "Element not found" when nothing matches, 400 for a selector WDA cannot use, 503 when ' +
      'WebDriverAgent is not running or not reachable (check get_wda_status), and 502 with WDA\'s message for ' +
      'other WDA errors.',
    method: 'POST',
    route: '/v1/device/find-element/:id',
    requiredScope: 'core.devices:read',
    context: ['devices'],
    inputSchema: {
      type: 'object',
      properties: { id: DEVICE_ID, selector: SELECTOR_SCHEMA },
      required: ['id', 'selector'],
    },
    bodyFrom: selectorBody,
    mutates: true,
    readOnly: true,
    // Policy: cancelling your own job / a read-only lookup does not ask (see the confirmation policy test).
    requiresConfirmation: false,
    timeoutMs: 45_000,
  },
  {
    name: 'find_ios_elements',
    description:
      'Find every element on an iOS device screen matching a selector, through WebDriverAgent. Only reads the ' +
      'screen. Returns { total, shown, elements: [{ elementId, ' +
      'bounds [x1,y1,x2,y2] in points, text, className }] }, capped at `limit`. Each match costs extra WDA calls, ' +
      'so a broad selector (e.g. every XCUIElementTypeOther) is slow; narrow it. iOS only. No match returns an empty ' +
      'list. Fails with 400 for a selector WDA cannot use, 503 when WebDriverAgent is not running or not reachable ' +
      '(check get_wda_status), and 502 with WDA\'s message for other WDA errors.',
    method: 'POST',
    route: '/v1/device/find-elements/:id',
    requiredScope: 'core.devices:read',
    context: ['devices'],
    inputSchema: {
      type: 'object',
      properties: {
        id: DEVICE_ID,
        selector: SELECTOR_SCHEMA,
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: FIND_ELEMENTS_MAX_LIMIT,
          description: `Most elements to return (default ${FIND_ELEMENTS_DEFAULT_LIMIT}, max ${FIND_ELEMENTS_MAX_LIMIT}).`,
        },
      },
      required: ['id', 'selector'],
    },
    bodyFrom: selectorBody,
    mutates: true,
    readOnly: true,
    // Policy: cancelling your own job / a read-only lookup does not ask (see the confirmation policy test).
    requiresConfirmation: false,
    timeoutMs: 90_000,
    shape: (data, args) => {
      const all = Array.isArray(data) ? data : [];
      const limit = clampInt(args.limit, FIND_ELEMENTS_DEFAULT_LIMIT, 1, FIND_ELEMENTS_MAX_LIMIT);
      return { total: all.length, shown: Math.min(all.length, limit), elements: all.slice(0, limit) };
    },
  },
  {
    name: 'get_wda_status',
    description:
      'Whether WebDriverAgent (the iOS UI automation server) is running and answering for an iOS device. Returns ' +
      '{ running, port? }. find_ios_element, find_ios_elements and get_device_ui_hierarchy on iOS need it running; ' +
      'it is launched from the device page. iOS only.',
    method: 'GET',
    route: '/v1/device/wda/status/:id',
    requiredScope: 'core.devices:read',
    context: ['devices'],
    inputSchema: { type: 'object', properties: { id: DEVICE_ID }, required: ['id'] },
    mutates: false,
  },
  {
    name: 'list_ios_crash_reports',
    description:
      'List crash reports stored on an iOS device, newest first by the date in the file name (names with no date ' +
      'come last). Returns { total, shown, crashes: [{ filename, path }] }; pass a path to get_ios_crash_report to ' +
      'read one. The filename usually starts with the process name. At most 50 are shown; total counts every ' +
      'match on the device, so narrow with `contains` (e.g. the app\'s process name) when total is larger. iOS only.',
    method: 'GET',
    route: '/v1/device/ios-crashes/:id',
    requiredScope: 'core.devices:read',
    context: ['devices'],
    inputSchema: {
      type: 'object',
      properties: {
        id: DEVICE_ID,
        contains: { type: 'string', description: 'Only reports whose filename or path contains this (case-insensitive).' },
      },
      required: ['id'],
    },
    // The route filters before it cuts the list, so a match past the first 50 is still found.
    query: ['contains'],
    mutates: false,
    timeoutMs: 45_000,
    shape: (data, _args, body) => {
      const items = Array.isArray(data) ? data : [];
      const meta = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
      return { total: typeof meta.total === 'number' ? meta.total : items.length, shown: items.length, crashes: items };
    },
  },
  {
    name: 'get_ios_crash_report',
    description:
      'Read one crash report off an iOS device. `path` is a `path` value from list_ios_crash_reports. Reports are ' +
      'often 50-200k characters, so this returns a window: { path, totalChars, offset, length, content, truncated, ' +
      'nextOffset }. Call again with offset=nextOffset for the rest. The crashed thread and exception type are ' +
      'usually in the first 20k. Copying the report off the phone can take up to a minute. iOS only.',
    method: 'GET',
    route: '/v1/device/ios-crash/:id',
    requiredScope: 'core.devices:read',
    context: ['devices'],
    inputSchema: {
      type: 'object',
      properties: {
        id: DEVICE_ID,
        path: {
          type: 'string',
          pattern: '^[^-]',
          description: 'The report\'s path on the device, exactly as list_ios_crash_reports returned it.',
        },
        offset: { type: 'integer', minimum: 0, description: 'First character to return (default 0).' },
        length: {
          type: 'integer',
          minimum: 1,
          maximum: CRASH_MAX_LENGTH,
          description: `Characters to return (default ${CRASH_DEFAULT_LENGTH}, max ${CRASH_MAX_LENGTH}).`,
        },
      },
      required: ['id', 'path'],
    },
    query: ['path'],
    // GET sends no body; bodyFrom is used only because it runs before the handler, so it can refuse a path
    // go-ios would read as a flag (inputSchema `pattern` is not enforced). The handler ignores the result.
    bodyFrom: (args) => {
      if (typeof args.path !== 'string' || args.path === '') throw new Error('path is required');
      if (args.path.startsWith('-')) throw new Error('path must not start with "-"');
      return {};
    },
    mutates: false,
    // go-ios `crash cp` has its own 60s limit.
    timeoutMs: 75_000,
    shape: (data, args) => {
      const content = data && typeof data === 'object' ? String((data as { content?: unknown }).content ?? '') : String(data ?? '');
      const offset = clampInt(args.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      const length = clampInt(args.length, CRASH_DEFAULT_LENGTH, 1, CRASH_MAX_LENGTH);
      const slice = fitJson(content.slice(offset, offset + length), CRASH_JSON_BUDGET);
      const end = offset + slice.length;
      return {
        path: args.path,
        totalChars: content.length,
        offset,
        length: slice.length,
        content: slice,
        truncated: end < content.length,
        nextOffset: end < content.length ? end : null,
      };
    },
  },
  {
    name: 'list_ios_processes',
    description:
      'List processes running on an iOS device, as { total, shown, processes: [{ pid, name }] } sorted by name. ' +
      'Use it to check an app is running, or to get its pid. Needs the developer disk image, which the server ' +
      'mounts on first use (can take a while). iOS only.',
    method: 'GET',
    route: '/v1/device/ios-processes/:id',
    requiredScope: 'core.devices:read',
    context: ['devices'],
    inputSchema: {
      type: 'object',
      properties: {
        id: DEVICE_ID,
        contains: { type: 'string', description: 'Only processes whose name contains this (case-insensitive).' },
      },
      required: ['id'],
    },
    mutates: false,
    timeoutMs: 60_000,
    shape: (data, args) => {
      const { items, total } = filterBy<{ pid?: number; name?: string }>(data, args.contains, (p) => [p.name ?? '']);
      const processes = [...items].sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')));
      return { total, shown: processes.length, processes };
    },
  },
  {
    name: 'get_ios_capture_status',
    description:
      'Setup state of always-on HTTPS capture for an iPhone (a WireGuard tunnel profile pushed to the phone; this is ' +
      'not a capture session, see start_capture). Returns { enabled, port, endpoint, currentEndpoint, ' +
      'endpointChanged, pushedAt, connectedAt, profileInstalled, wireguardAppInstalled, passthroughRunning, ' +
      'capturing, lastTrafficAt, certificateName, checkedAt }. profileInstalled and wireguardAppInstalled are null ' +
      'when the phone could not be asked; endpointChanged true means push again with enable_ios_capture. Answers ' +
      'from the phone are reused for a minute unless refresh is 1. iOS only.',
    method: 'GET',
    route: '/v1/device/ios-capture/:id',
    requiredScope: 'core.devices:read',
    context: ['devices', 'traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        id: DEVICE_ID,
        // The route checks `refresh === '1'`, so a boolean (sent as 'true') would do nothing.
        refresh: { type: 'integer', enum: [0, 1], description: '1 asks the phone now instead of reusing an answer under a minute old.' },
      },
      required: ['id'],
    },
    query: ['refresh'],
    mutates: false,
    timeoutMs: 45_000,
  },
  {
    name: 'enable_ios_capture',
    description:
      'Set up (or push again) always-on HTTPS capture for an iPhone: starts the pass-through tunnel on its own port ' +
      'and sends a configuration profile to the phone. The profile then waits in Settings for the user to tap ' +
      'Install, and the user must open the WireGuard app once (see open_ios_setup_app). Returns { port, endpoint, ' +
      'profileIdentifier }. Follow progress with get_ios_capture_status. iOS only.',
    method: 'POST',
    route: '/v1/device/ios-capture/:id/enable',
    requiredScope: 'core.traffic:manage',
    context: ['devices', 'traffic'],
    inputSchema: { type: 'object', properties: { id: DEVICE_ID }, required: ['id'] },
    mutates: true,
    timeoutMs: 90_000,
    onTimeout: 'Call get_ios_capture_status with refresh=1 to see whether the profile was sent (pushedAt).',
  },
  {
    name: 'disable_ios_capture',
    description:
      'Remove always-on HTTPS capture from an iPhone: takes the profile off the phone, then stops its tunnel. If the ' +
      'profile cannot be removed the tunnel stays up and this returns { disabled: false, profileRemoved: false, ' +
      'detail }, because stopping it would leave the phone with no internet; the user removes the profile in ' +
      'Settings > General > VPN & Device Management, then call again. force=true stops the tunnel regardless. iOS only.',
    method: 'POST',
    route: '/v1/device/ios-capture/:id/disable',
    requiredScope: 'core.traffic:manage',
    context: ['devices', 'traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        id: DEVICE_ID,
        force: {
          type: 'boolean',
          description: 'Stop the tunnel even if the profile stays on the phone (the phone then loses internet until it is removed).',
        },
      },
      required: ['id'],
    },
    body: ['force'],
    mutates: true,
    timeoutMs: 60_000,
    onTimeout: 'Call get_ios_capture_status with refresh=1 to see whether it is still enabled.',
  },
  {
    name: 'open_ios_setup_app',
    description:
      'Open Settings, the App Store or the WireGuard app on an iPhone, so the user lands on the next step of ' +
      'always-on capture setup (Settings to install the profile and trust the certificate, the App Store to get ' +
      'WireGuard, WireGuard to switch the tunnel on once). Returns { bundleId }. iOS only.',
    method: 'POST',
    route: '/v1/device/ios-capture/:id/open',
    requiredScope: 'core.devices:manage',
    context: ['devices', 'traffic'],
    inputSchema: {
      type: 'object',
      properties: {
        id: DEVICE_ID,
        app: { type: 'string', enum: Object.keys(SETUP_APPS), description: 'Which app to open.' },
      },
      required: ['id', 'app'],
    },
    body: ['app'],
    mutates: true,
  },
];
