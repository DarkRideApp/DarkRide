import { and, eq, gte, inArray, isNotNull, lt, not, notInArray, or, sql, type SQL } from 'drizzle-orm';
import { capturedTraffic } from '../db/schema';
import {
  CATEGORISED_CONTENT_TYPES,
  CONTENT_FILTER_CATEGORY,
  CONTENT_FILTER_KEYS,
  METHOD_FILTER_KEYS,
  SIZE_FILTER_KEYS,
  LARGE_RESPONSE_BYTES,
  type SizeFilter,
} from '../../shared/lib/traffic-classify';

/**
 * Deep filters for GET /v1/traffic/list, translated to SQL over the stored
 * classification columns (migration 0099). The semantics mirror
 * shared/lib/traffic-classify.ts, which the frontend applies to live rows;
 * backend/api/traffic-deep-filters.test.ts checks the two agree row for row.
 */
export interface DeepTrafficFilters {
  methodInclude: string[];
  methodExclude: string[];
  statusCodes: number[];
  statusGroups: string[];
  contentTypes: string[];
  size: SizeFilter;
  /** Caller regex (RE2, case-insensitive; a substring when it is not one) on the full URL. Not in SQL. */
  urlFilter: string;
}

const STATUS_GROUP_KEYS = new Set(['1xx', '2xx', '3xx', '4xx', '5xx']);
const METHOD_KEYS: ReadonlySet<string> = new Set(METHOD_FILTER_KEYS);

function csv(value: unknown, allowed?: ReadonlySet<string>): string[] {
  if (typeof value !== 'string' || value.length === 0) return [];
  const parts = value.split(',').map(v => v.trim()).filter(v => v && (!allowed || allowed.has(v)));
  return Array.from(new Set(parts));
}

/** Parse the query string. Unknown keys are dropped so they never match "nothing". */
export function parseDeepFilters(query: Record<string, unknown>): DeepTrafficFilters {
  const size = typeof query.size === 'string' && SIZE_FILTER_KEYS.has(query.size) ? query.size as SizeFilter : '';
  return {
    methodInclude: csv(query.methodInclude, METHOD_KEYS),
    methodExclude: csv(query.methodExclude, METHOD_KEYS),
    statusCodes: csv(query.statusCodes)
      .map(Number)
      .filter(n => Number.isInteger(n) && n >= 0 && n <= 999),
    statusGroups: csv(query.statusGroups, STATUS_GROUP_KEYS),
    contentTypes: csv(query.contentTypes, CONTENT_FILTER_KEYS),
    size,
    urlFilter: typeof query.urlFilter === 'string' ? query.urlFilter : '',
  };
}

const t = capturedTraffic;
const notGraphql = sql`coalesce(${t.isGraphql}, 0) = 0`;
const notProtobuf = sql`coalesce(${t.isProtobuf}, 0) = 0`;

/**
 * SQL for one method pill. Mirrors matchesMethodFilter() for stored rows
 * (never pending). Every branch is NULL-safe so NOT(...) for an exclude keeps
 * rows whose flags are still NULL (pre-backfill) instead of dropping them.
 */
function methodCondition(key: string): SQL {
  switch (key) {
    case 'GET': return and(eq(t.requestMethod, 'GET'), notGraphql, notProtobuf)!;
    case 'POST': return and(eq(t.requestMethod, 'POST'), notGraphql, notProtobuf)!;
    case 'PUT': return and(eq(t.requestMethod, 'PUT'), notProtobuf)!;
    case 'DELETE': return and(eq(t.requestMethod, 'DELETE'), notProtobuf)!;
    case 'GQL': return sql`coalesce(${t.isGraphql}, 0) = 1`;
    case 'PROTO': return sql`coalesce(${t.isProtobuf}, 0) = 1`;
    // NULL status counts as "not 0", matching the client's `!== 0`.
    case 'CONNECT': return and(eq(t.requestMethod, 'CONNECT'), sql`${t.responseStatus} IS NOT 0`)!;
    case 'OPTIONS': return eq(t.requestMethod, 'OPTIONS');
    case 'WS': return sql`${t.type} IS 'websocket'`;
    case 'DNS': return eq(t.requestMethod, 'DNS');
    case 'TLS_FAIL': return and(eq(t.requestMethod, 'CONNECT'), sql`${t.responseStatus} IS 0`)!;
    default: throw new Error(`unknown method filter ${key}`);
  }
}

/**
 * SQL conditions for every deep filter except urlFilter. urlFilter is a caller
 * regex: the list route matches it in JavaScript under a time budget (see
 * GET /v1/traffic/list), never inside a synchronous SQLite function, where a
 * slow pattern would hold the event loop for the whole count and page query.
 */
export function deepFilterConditions(f: DeepTrafficFilters): SQL[] {
  const conditions: SQL[] = [];

  if (f.methodInclude.length > 0) conditions.push(or(...f.methodInclude.map(methodCondition))!);
  for (const key of f.methodExclude) conditions.push(not(methodCondition(key)));

  // Exact codes take priority over the group pills, as on the client.
  if (f.statusCodes.length > 0) {
    conditions.push(inArray(t.responseStatus, f.statusCodes));
  } else if (f.statusGroups.length > 0) {
    conditions.push(or(...f.statusGroups.map(g => {
      const century = parseInt(g, 10);
      return and(gte(t.responseStatus, century * 100), lt(t.responseStatus, (century + 1) * 100))!;
    }))!);
  }

  if (f.contentTypes.length > 0) {
    const categories = f.contentTypes.filter(k => k !== 'other').map(k => CONTENT_FILTER_CATEGORY[k]);
    const parts: SQL[] = [];
    if (categories.length > 0) parts.push(inArray(t.responseCategory, categories));
    if (f.contentTypes.includes('other')) {
      parts.push(and(isNotNull(t.responseCategory), notInArray(t.responseCategory, [...CATEGORISED_CONTENT_TYPES]))!);
    }
    conditions.push(parts.length === 1 ? parts[0] : or(...parts)!);
  }

  if (f.size === 'gt100kb') conditions.push(sql`${t.responseSizeBytes} > ${LARGE_RESPONSE_BYTES}`);
  else if (f.size === 'hasBody') conditions.push(sql`${t.responseSizeBytes} > 0`);
  else if (f.size === 'empty') conditions.push(eq(t.responseSizeBytes, 0));

  return conditions;
}

/**
 * SQL for "the request's path is exactly `path`", the same pathname the
 * /v1/traffic/tree navigator groups by. The path starts at the first `/` after
 * `scheme://host`, and a query string after it is ignored. A URL with nothing
 * after the host has the path `/`.
 */
export function pathExactCondition(path: string): SQL {
  const rest = sql`substr(${t.requestUrl}, instr(${t.requestUrl}, '://') + 3)`;
  const pathAndQuery = sql`(CASE WHEN instr(${rest}, '/') = 0 THEN '/' ELSE substr(${rest}, instr(${rest}, '/')) END)`;
  const withQuery = `${path}?`;
  return sql`(${pathAndQuery} = ${path} OR substr(${pathAndQuery}, 1, length(${withQuery})) = ${withQuery})`;
}
