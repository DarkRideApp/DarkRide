import { getRegisteredEndpoints } from '../../api/api-service';
import { endpointAccessAllowed } from '../../api/endpoint-scope-policy';
import { scopeMatches } from '../../auth/scope-matcher';
import type { AiToolRegistry, ToolCaller } from '../ai-tools';
import { buildRequest, normaliseQuery, runHandler, shapeBody } from '../in-process-route';

/**
 * Route-backed MCP tools.
 *
 * Each tool is a thin, typed wrapper over ONE registered REST route: a fixed
 * method and a fixed registered pattern. The tool never takes a path from the
 * model, so it cannot reach any other route. It runs the route's own handler
 * in process as the MCP caller (their scopes, checked against the route's
 * `requires` exactly as the HTTP layer checks them), so tool and UI can never
 * disagree about what an action does or who may do it.
 *
 * Tools are `mcpOnly`: the in-app agent, automations and POST /v1/tools/:name
 * carry no caller identity, so they never see these tools.
 *
 * `route-tools.drift.test.ts` checks every spec against the source of the
 * route it wraps (method, pattern, scope, path params).
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RouteToolSpec {
  name: string;
  description: string;
  method: HttpMethod;
  /** The registered pattern, exactly as passed to registerEndpoint, e.g. `/v1/apps/install/:deviceId`. */
  route: string;
  /** Scope the tool is listed under. Must be one of the route's `requires`. */
  requiredScope: string;
  context: string[];
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  /** Input names copied into the query string (when present). */
  query?: string[];
  /** Input names copied into the JSON body (when present). Ignored when `bodyFrom` is set. */
  body?: string[];
  /** Build the body yourself, for nested shapes. */
  bodyFrom?: (args: Record<string, unknown>) => unknown;
  /** Fixed query values the route needs, e.g. `{ async: 'true' }`. */
  fixedQuery?: Record<string, string>;
  /** Query values computed from the input (e.g. a clamped limit). Applied after `query`, before `fixedQuery`. */
  queryFrom?: (args: Record<string, unknown>) => Record<string, string>;
  /** True when the route changes state or acts on the outside world. */
  mutates: boolean;
  /** Ask the user before running. Defaults to `mutates`. */
  requiresConfirmation?: boolean;
  /** Only reads, though the route is not a GET (e.g. a search sent as POST). Sets MCP `readOnlyHint`. */
  readOnly?: boolean;
  /** Reaches hosts outside DarkRide (e.g. sends a request to the internet). Sets MCP `openWorldHint`. */
  openWorld?: boolean;
  /** How long to wait for the handler. Default 30s. */
  timeoutMs?: number;
  /** Shown after a timeout: how to find out whether the action finished. */
  onTimeout?: string;
  /** Longest result returned, in characters. Default 60,000. */
  maxChars?: number;
  /**
   * Trim or mask the route's `data` (or whole body) before it is returned.
   * `body` is the whole response, for fields a route sends beside `data` (e.g. `total`).
   */
  shape?: (data: unknown, args: Record<string, unknown>, body?: unknown) => unknown;
}

export const ROUTE_TOOL_DEFAULT_TIMEOUT_MS = 30_000;
export const ROUTE_TOOL_DEFAULT_MAX_CHARS = 60_000;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Names of the `:params` in a registered pattern, in order. */
export function routeParams(route: string): string[] {
  return [...route.matchAll(/:([a-zA-Z_][a-zA-Z0-9_]*)/g)].map((m) => m[1]);
}

/**
 * A path param must be one plain segment. Called in process, a handler loses
 * Express's guarantee of that, so anything that could change which resource a
 * handler touches (separators, dot segments, control characters) is refused.
 */
export function validatePathParam(name: string, value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
    return String(value);
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${name} is required and must be a non-empty string or number`);
  }
  if (value.length > 256) throw new Error(`${name} is longer than 256 characters`);
  if (value === '.' || value === '..') throw new Error(`${name} must not be a dot segment`);
  if (/[/\\?#%]/.test(value) || CONTROL_CHARS.test(value)) {
    throw new Error(`${name} must not contain /, \\, ?, #, % or control characters`);
  }
  return value;
}

function pick(args: Record<string, unknown>, names: string[] | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const n of names ?? []) if (args[n] !== undefined) out[n] = args[n];
  return out;
}

function errorText(data: unknown): string {
  if (data && typeof data === 'object') {
    const d = data as Record<string, unknown>;
    if (typeof d.error === 'string') return d.error;
    if (typeof d.message === 'string') return d.message;
  }
  if (typeof data === 'string' && data.length > 0) return data.slice(0, 500);
  return 'request failed';
}

/** Routes answer `{ success: true, data }`; hand back `data`. Anything else is returned whole. */
function unwrap(data: unknown): unknown {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const d = data as Record<string, unknown>;
    if (d.success === true && 'data' in d) return d.data;
  }
  return data;
}

/** Run one route-backed tool as `caller`. Throws on any refusal or non-2xx answer. */
export async function runRouteTool(
  spec: RouteToolSpec,
  rawArgs: unknown,
  caller: ToolCaller | undefined,
): Promise<unknown> {
  if (!caller) {
    throw new Error(`${spec.name} needs an authenticated caller; it is only available over MCP`);
  }
  const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;

  const params: Record<string, string> = {};
  let path = spec.route;
  for (const name of routeParams(spec.route)) {
    const value = validatePathParam(name, args[name]);
    params[name] = value;
    path = path.replace(`:${name}`, encodeURIComponent(value));
  }

  const query = { ...normaliseQuery(pick(args, spec.query)), ...(spec.queryFrom?.(args) ?? {}), ...(spec.fixedQuery ?? {}) };

  const endpoint = getRegisteredEndpoints().find((e) => e.method === spec.method && e.path === spec.route);
  if (!endpoint) {
    throw new Error(`${spec.name}: ${spec.method} ${spec.route} is not registered on this host`);
  }
  const requires = endpoint.opts?.requires;
  if (!endpointAccessAllowed(spec.method, spec.route, requires, caller)) {
    throw new Error(`${spec.name}: insufficient scope`);
  }
  const missing = (requires ?? []).filter((s) => !scopeMatches(caller.effectiveScopes, s));
  if (missing.length > 0) {
    throw new Error(`${spec.name}: insufficient scope, missing ${missing.join(', ')}`);
  }

  // Built only after the scope checks: some bodyFrom functions read server state.
  const body = spec.bodyFrom ? spec.bodyFrom(args) : pick(args, spec.body);

  const timeoutMs = spec.timeoutMs ?? ROUTE_TOOL_DEFAULT_TIMEOUT_MS;
  const req = buildRequest({ method: spec.method, path, query, params, body, caller });
  const outcome = await runHandler(endpoint.handler, req, timeoutMs, spec.name);

  if (outcome.kind === 'timeout') {
    const secs = Math.round(timeoutMs / 1000);
    if (spec.mutates && !spec.readOnly) {
      throw new Error(
        `${spec.name} did not answer within ${secs}s. The action is still running on the server and may yet ` +
          `finish: do NOT call ${spec.name} again to retry.${spec.onTimeout ? ` ${spec.onTimeout}` : ''}`,
      );
    }
    throw new Error(`${spec.name} did not answer within ${secs}s; it only reads, so it is safe to try again.`);
  }
  if (outcome.kind === 'threw') throw new Error(`${spec.name}: ${outcome.insufficientScope ? 403 : 500} ${outcome.message}`);
  if (outcome.status >= 400) throw new Error(`${spec.name}: ${outcome.status} ${errorText(outcome.data)}`);

  let data = unwrap(outcome.data);
  if (spec.shape) data = spec.shape(data, args, outcome.data);
  const shaped = shapeBody(data, spec.maxChars ?? ROUTE_TOOL_DEFAULT_MAX_CHARS);
  return shaped.truncated ? { data: shaped.body, truncated: true, totalChars: shaped.totalChars } : shaped.body;
}

export function registerRouteTools(registry: AiToolRegistry, specs: readonly RouteToolSpec[]): void {
  for (const spec of specs) {
    registry.register({
      name: spec.name,
      description: `MCP only. ${spec.description}`,
      inputSchema: spec.inputSchema,
      context: spec.context,
      requiredScope: spec.requiredScope,
      requiresConfirmation: spec.requiresConfirmation ?? spec.mutates,
      allowUnattended: false,
      mcpOnly: true,
      annotations: {
        readOnlyHint: spec.readOnly ?? !spec.mutates,
        destructiveHint: !(spec.readOnly ?? !spec.mutates) && (spec.requiresConfirmation ?? spec.mutates),
        openWorldHint: spec.openWorld ?? false,
      },
      async execute(params, ctx) {
        return runRouteTool(spec, params, ctx?.caller);
      },
    });
  }
}
