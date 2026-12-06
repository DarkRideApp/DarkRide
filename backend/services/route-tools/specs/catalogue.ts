import type { RouteToolSpec } from '../dispatch';
import { MASKED_VALUE } from '../../secret-masking';

/**
 * API catalogue write tools: let an agent that has worked out an app's API
 * record it (groups, hostname patterns, endpoint membership, inferred response
 * specs). Reads that already exist as tools (list_api_groups, get_api_group
 * with its patterns, list_api_endpoints, get_api_endpoint) are not repeated.
 */

// ── infer-spec output: mask captured example values, bound the tree ─────────

/** A field name that looks like it holds a secret. Everything under it is masked too. */
const SECRET_KEY =
  /cred|secret|token|passw|passphrase|pwd|auth|cert|jw[kt]|bearer|cookie|session|signature|api[-_]?key|private[-_]?key|signing[-_]?key|^(keys?|sig|otp|pin|nonce)$/i;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A value that looks like a credential whatever its field is called. UUIDs are left readable. */
export function looksLikeToken(value: string): boolean {
  if (/^eyJ[\w-]+\.[\w-]+\./.test(value)) return true; // JWT
  if (/^(bearer|basic)\s+\S/i.test(value)) return true;
  if (UUID.test(value)) return false;
  return value.length >= 32 && /^[A-Za-z0-9_\-+/=.]+$/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value);
}

export const SPEC_MAX_DEPTH = 8;
export const SPEC_MAX_PROPERTIES = 100;

interface SpecField {
  type?: unknown;
  required?: unknown;
  examples?: unknown[];
  min?: number;
  max?: number;
  properties?: Record<string, SpecField>;
  items?: SpecField;
}

/** Copy an inferred spec field with secret examples masked and the tree cut to a fixed size. */
export function sanitiseSpecField(field: SpecField, depth = 0, secret = false): Record<string, unknown> {
  const out: Record<string, unknown> = { type: field.type, required: field.required };
  if (Array.isArray(field.examples)) {
    out.examples = field.examples.map((e) =>
      secret || (typeof e === 'string' && looksLikeToken(e)) ? MASKED_VALUE : e,
    );
  }
  if (field.min !== undefined) out.min = secret ? MASKED_VALUE : field.min;
  if (field.max !== undefined) out.max = secret ? MASKED_VALUE : field.max;
  const hasChildren = (field.properties && Object.keys(field.properties).length > 0) || field.items;
  if (hasChildren && depth >= SPEC_MAX_DEPTH) {
    out.truncated = `nested deeper than ${SPEC_MAX_DEPTH} levels; not shown`;
    return out;
  }
  if (field.properties) {
    const keys = Object.keys(field.properties);
    const props: Record<string, unknown> = {};
    for (const key of keys.slice(0, SPEC_MAX_PROPERTIES)) {
      props[key] = sanitiseSpecField(field.properties[key], depth + 1, secret || SECRET_KEY.test(key));
    }
    out.properties = props;
    if (keys.length > SPEC_MAX_PROPERTIES) out.omittedProperties = keys.length - SPEC_MAX_PROPERTIES;
  }
  if (field.items) out.items = sanitiseSpecField(field.items, depth + 1, secret);
  return out;
}

// ── input checks the routes do not make ─────────────────────────────────────

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const v = args[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new Error(`${name} must be a string`);
  return v;
}

function requiredName(args: Record<string, unknown>): string {
  const name = args.name;
  if (typeof name !== 'string' || name.trim() === '') throw new Error('name is required and must not be blank');
  return name.trim();
}

const GROUP_ID_FROM = 'API group id, from list_api_groups (field `id`) or create_api_group.';
const ENDPOINT_ID_FROM =
  'API endpoint id, from list_api_endpoints (field `id`). This is the catalogue endpoint id, not a captured request id.';

const PATTERN_RULES =
  'Patterns are matched against the endpoint HOSTNAME only, never the path. `exact` matches the whole hostname; ' +
  '`wildcard` turns `*` into "anything" and is anchored (so `*.example.com` matches `api.example.com` but NOT the ' +
  'bare `example.com`; add that separately); `regex` is a JavaScript regex and is NOT anchored unless you add ^ and $.';

export const CATALOGUE_TOOLS: readonly RouteToolSpec[] = [
  {
    name: 'create_api_group',
    description:
      'Create a group in the API catalogue, to collect the endpoints of one app or backend service. Names must be ' +
      'unique (a clash fails with 409). Returns { id, name, description, notes }; pass the id to add_api_group_pattern, ' +
      'assign_hostname_to_api_group or set_api_endpoint_group. Check list_api_groups first so you do not create a duplicate.',
    method: 'POST',
    route: '/v1/api-catalogue/groups',
    requiredScope: 'core.traffic:manage',
    context: ['api-catalogue'],
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Group name, unique across the catalogue, e.g. "Example App API".' },
        description: { type: 'string', description: 'Optional one-line summary of what this API is.' },
        notes: {
          type: 'string',
          description: 'Optional free-form notes (Markdown): auth scheme, base URLs, quirks, what each endpoint does.',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
    bodyFrom: (args) => ({
      name: requiredName(args),
      description: optionalString(args, 'description'),
      notes: optionalString(args, 'notes'),
    }),
    mutates: true,
  },
  {
    name: 'update_api_group',
    description:
      'Rename an API catalogue group or change its description or notes. Only the fields you pass change. `notes` is ' +
      'REPLACED, not appended: read the current notes with get_api_group first and send the full new text. A name that ' +
      'is already taken fails with 409. Pass at least one field. Returns { updated: true, id }.',
    method: 'PUT',
    route: '/v1/api-catalogue/groups/:id',
    requiredScope: 'core.traffic:manage',
    context: ['api-catalogue'],
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: GROUP_ID_FROM },
        name: { type: 'string', description: 'New unique name.' },
        description: { type: 'string', description: 'New one-line summary. An empty string clears it.' },
        notes: { type: 'string', description: 'New notes (Markdown); replaces the stored notes entirely.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    bodyFrom: (args) => {
      const body: Record<string, string> = {};
      if (args.name !== undefined) body.name = requiredName(args);
      const description = optionalString(args, 'description');
      if (description !== undefined) body.description = description;
      const notes = optionalString(args, 'notes');
      if (notes !== undefined) body.notes = notes;
      if (Object.keys(body).length === 0) throw new Error('pass at least one of name, description or notes');
      return body;
    },
    mutates: true,
    shape: (_data, args) => ({ updated: true, id: args.id }),
  },
  {
    name: 'add_api_group_pattern',
    description:
      'Add a hostname pattern to an API group, so endpoints on matching hosts join that group. ' +
      PATTERN_RULES +
      ' A new pattern only applies to endpoints first captured from now on; call apply_api_group_patterns afterwards ' +
      'to sweep existing ungrouped endpoints into the group. A duplicate pattern fails with 409. ' +
      'Returns { id, groupId, pattern, patternType }; the id is the patternId for remove_api_group_pattern.',
    method: 'POST',
    route: '/v1/api-catalogue/groups/:id/patterns',
    requiredScope: 'core.traffic:manage',
    context: ['api-catalogue'],
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: GROUP_ID_FROM },
        pattern: { type: 'string', description: 'Hostname pattern, e.g. "api.example.com" or "*.example.com".' },
        patternType: {
          type: 'string',
          enum: ['exact', 'wildcard', 'regex'],
          description: 'How to read the pattern. Default exact.',
        },
      },
      required: ['id', 'pattern'],
      additionalProperties: false,
    },
    body: ['pattern', 'patternType'],
    mutates: true,
  },
  {
    name: 'remove_api_group_pattern',
    description:
      'Remove one hostname pattern from an API group. Endpoints already in the group stay there; only future ' +
      'auto-grouping stops. Take both ids from get_api_group: `id` is the group, `patternId` is the `id` of an entry ' +
      'in its `patterns` list. A pattern that is not in group `id` is not removed (404). ' +
      'Returns { removed: true, patternId }.',
    method: 'DELETE',
    route: '/v1/api-catalogue/groups/:id/patterns/:patternId',
    requiredScope: 'core.traffic:manage',
    context: ['api-catalogue'],
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: GROUP_ID_FROM },
        patternId: { type: 'number', description: 'Pattern id, from the `patterns` list returned by get_api_group.' },
      },
      required: ['id', 'patternId'],
      additionalProperties: false,
    },
    mutates: true,
    shape: (_data, args) => ({ removed: true, patternId: args.patternId }),
  },
  {
    name: 'apply_api_group_patterns',
    description:
      "Put every currently UNGROUPED catalogue endpoint whose hostname matches one of the group's patterns into the " +
      'group. Endpoints already in any group are left alone (use set_api_endpoint_group or ' +
      'assign_hostname_to_api_group to move those). Run it after add_api_group_pattern. Returns { assigned }: how many ' +
      'endpoints moved (0 when the group has no patterns).',
    method: 'POST',
    route: '/v1/api-catalogue/groups/:id/apply-patterns',
    requiredScope: 'core.traffic:manage',
    context: ['api-catalogue'],
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number', description: GROUP_ID_FROM } },
      required: ['id'],
      additionalProperties: false,
    },
    mutates: true,
    shape: (data) => ({ assigned: (data as { count?: number })?.count ?? 0 }),
  },
  {
    name: 'assign_hostname_to_api_group',
    description:
      'Move EVERY catalogue endpoint on one exact hostname into a group, including endpoints that are already in ' +
      'another group. This is a one-off move, not a rule: it does not add a pattern, so endpoints captured later on ' +
      'that host are not grouped (use add_api_group_pattern for that). Hostnames come from list_api_hostnames. ' +
      'Returns { assigned }: how many endpoints moved (0 when no endpoint has that exact hostname).',
    method: 'POST',
    route: '/v1/api-catalogue/groups/:id/assign-hostname',
    requiredScope: 'core.traffic:manage',
    context: ['api-catalogue'],
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: GROUP_ID_FROM },
        hostname: { type: 'string', description: 'Exact hostname, e.g. "api.example.com". No scheme, port or path.' },
      },
      required: ['id', 'hostname'],
      additionalProperties: false,
    },
    body: ['hostname'],
    mutates: true,
    shape: (data) => ({ assigned: (data as { count?: number })?.count ?? 0 }),
  },
  {
    name: 'set_api_endpoint_group',
    description:
      'Put one catalogue endpoint into a group, or take it out of its group with groupId null. This is the only field ' +
      'of an endpoint that can be changed: endpoints have no editable notes or description (record those on the ' +
      'group with update_api_group). groupId is required so an endpoint is never ungrouped by accident. ' +
      'Returns { endpointId, groupId }.',
    method: 'PATCH',
    route: '/v1/api-catalogue/endpoints/:id',
    requiredScope: 'core.traffic:manage',
    context: ['api-catalogue'],
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: ENDPOINT_ID_FROM },
        groupId: {
          type: ['number', 'null'],
          description: 'Target group id (from list_api_groups), or null to remove the endpoint from its group.',
        },
      },
      required: ['id', 'groupId'],
      additionalProperties: false,
    },
    bodyFrom: (args) => {
      const g = args.groupId;
      if (g === null) return { groupId: null };
      if (typeof g !== 'number' || !Number.isInteger(g)) {
        throw new Error('groupId is required: an integer group id, or null to remove the endpoint from its group');
      }
      return { groupId: g };
    },
    mutates: true,
    shape: (_data, args) => ({ endpointId: args.id, groupId: args.groupId }),
  },
  {
    name: 'infer_api_endpoint_spec',
    description:
      'Infer a response schema for a catalogue endpoint from up to 100 captured JSON responses and store it as the ' +
      "endpoint's responseSpec (overwriting any previous one; it is set to null when no JSON response was captured). " +
      'Caveat: the server pools every captured response with the same method and HOSTNAME, not just this path, so on a ' +
      'host with many endpoints the schema mixes their fields; treat it as a hint. Returns { endpointId, responseCount, ' +
      'spec }, where spec is a tree of { type, required, examples, min, max, properties, items }. Example values that ' +
      `look like secrets are shown as ${MASKED_VALUE}; the tree is cut at ${SPEC_MAX_DEPTH} levels and ` +
      `${SPEC_MAX_PROPERTIES} properties per object.`,
    method: 'POST',
    route: '/v1/api-catalogue/endpoints/:id/infer-spec',
    requiredScope: 'core.traffic:manage',
    context: ['api-catalogue'],
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number', description: ENDPOINT_ID_FROM } },
      required: ['id'],
      additionalProperties: false,
    },
    mutates: true,
    timeoutMs: 60_000,
    onTimeout: 'Call get_api_endpoint with the same id later and read its responseSpec.',
    shape: (data, args) => {
      const d = (data ?? {}) as { spec?: SpecField | null; responseCount?: number };
      return {
        endpointId: args.id,
        responseCount: d.responseCount ?? 0,
        spec: d.spec ? sanitiseSpecField(d.spec) : null,
        ...(d.spec ? {} : { note: 'No JSON response bodies were found; the stored spec was cleared.' }),
      };
    },
  },
  {
    name: 'list_api_hostnames',
    description:
      'List the distinct hostnames seen in the API catalogue, sorted A to Z. Use it to pick hostnames for ' +
      'assign_hostname_to_api_group or to design patterns for add_api_group_pattern. Filter with `contains`. ' +
      'Returns { total, returned, hostnames }; total counts every match before the limit.',
    method: 'GET',
    route: '/v1/api-catalogue/hostnames',
    requiredScope: 'core.traffic:read',
    context: ['api-catalogue'],
    inputSchema: {
      type: 'object',
      properties: {
        contains: { type: 'string', description: 'Case-insensitive substring to keep, e.g. "example".' },
        limit: { type: 'number', description: 'Most hostnames to return. Default 200, max 1000.' },
      },
      additionalProperties: false,
    },
    mutates: false,
    shape: (data, args) => {
      const all = Array.isArray(data) ? (data as string[]) : [];
      const needle = typeof args.contains === 'string' ? args.contains.toLowerCase() : '';
      const matches = needle ? all.filter((h) => h.toLowerCase().includes(needle)) : all;
      const raw = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 200;
      const limit = Math.min(Math.max(raw, 1), 1000);
      const hostnames = matches.slice(0, limit);
      return { total: matches.length, returned: hostnames.length, hostnames };
    },
  },
  {
    name: 'list_api_endpoint_sessions',
    description:
      'List the automation sessions in which a catalogue endpoint was seen, newest first, at most 50. Each entry is ' +
      '{ id, name, status, startedAt, completedAt, deviceId }; startedAt and completedAt are Unix times in SECONDS. ' +
      'Pass a session id to query_session_traffic to see the actual requests.',
    method: 'GET',
    route: '/v1/api-catalogue/endpoints/:id/sessions',
    requiredScope: 'core.traffic:read',
    context: ['api-catalogue'],
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'number', description: ENDPOINT_ID_FROM } },
      required: ['id'],
      additionalProperties: false,
    },
    mutates: false,
  },
];
