import { MASKED_VALUE, maskCustomFields } from './secret-masking';
import { maskCapturedUrl, maskJsonValue, maskSampleBody, maskSampleHeaders } from './captured-sample-masking';

/**
 * Execution logs are stored with each automation session and returned to
 * anyone with `core.automations:read`, so they must never hold a secret. Every
 * entry is masked as it is written (see `redactingLog`), and the whole log once
 * more when it is saved.
 *
 * Masking makes a copy: the script keeps the real value it asked for.
 */

/** Text typed into a field may be a password; the log keeps only its length. */
const TEXT_ENTRY_METHODS = new Set(['setText']);

/** Long enough to keep a useful response excerpt in the log, short enough to bound it. */
const LOGGED_BODY_MAX = 4000;

/** Console lines are kept whole up to this length. */
const CONSOLE_MAX = 100_000;

type Entry = { method?: string; params?: unknown; result?: unknown };

function maskHttpParams(params: unknown): unknown {
  if (!params || typeof params !== 'object') return params;
  const p = { ...(params as Record<string, unknown>) };
  if (typeof p.url === 'string') p.url = maskCapturedUrl(p.url);
  if (p.headers !== undefined) p.headers = maskSampleHeaders(p.headers);
  if (p.body !== undefined && p.body !== null) p.body = maskSampleBody(p.body, LOGGED_BODY_MAX);
  return maskJsonValue(p);
}

function maskHttpResult(result: unknown): unknown {
  if (!result || typeof result !== 'object') return maskJsonValue(result);
  const r = { ...(result as Record<string, unknown>) };
  if (r.headers !== undefined) r.headers = maskSampleHeaders(r.headers);
  if (r.body !== undefined && r.body !== null) r.body = maskSampleBody(r.body, LOGGED_BODY_MAX);
  return maskJsonValue(r);
}

function maskCredentialResult(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result;
  const r = result as { username?: unknown; customFields?: Record<string, unknown> | null };
  return {
    username: r.username,
    password: MASKED_VALUE,
    customFields: maskCustomFields(r.customFields ?? null),
  };
}

/** A copy of one execution-log entry with every secret masked. Safe to apply twice. */
export function redactLogEntry<T extends Entry>(entry: T): T {
  if (!entry || typeof entry !== 'object') return entry;
  const method = typeof entry.method === 'string' ? entry.method : '';
  const out: Entry & Record<string, unknown> = { ...entry };

  if (method.startsWith('console.') && entry.params && typeof (entry.params as any).message === 'string') {
    // Free text: mask `name=value` / `"name": "value"` pairs and token-shaped runs inside it.
    out.params = { ...(entry.params as object), message: maskSampleBody((entry.params as any).message, CONSOLE_MAX) };
    return out as T;
  }
  if (method === 'getCredentials') {
    out.result = maskCredentialResult(entry.result);
  } else if (method === 'httpGet' || method === 'httpPost' || method.startsWith('http.')) {
    out.params = maskHttpParams(entry.params);
    if (entry.result !== undefined) out.result = maskHttpResult(entry.result);
    return out as T;
  } else if (entry.result !== undefined) {
    // getDoc / putDoc documents, getText values and anything else a call returns.
    out.result = maskJsonValue(entry.result);
  }

  if (entry.params && typeof entry.params === 'object') {
    const params = { ...(entry.params as Record<string, unknown>) };
    if (TEXT_ENTRY_METHODS.has(method) && typeof params.text === 'string' && params.text !== MASKED_VALUE) {
      params.text = MASKED_VALUE;
      params.textLength = (entry.params as { text: string }).text.length;
    }
    out.params = maskJsonValue(params);
  }
  return out as T;
}

/** A copy of a whole execution log with every entry masked. */
export function redactExecutionLog<T extends Entry>(entries: readonly T[]): T[] {
  return entries.map((e) => redactLogEntry(e));
}

/**
 * An array for an execution log: everything pushed onto it is masked first,
 * whichever service writes the entry (device calls, script `http.*`, the
 * document store, console lines).
 */
export function redactingLog<T extends Entry>(): T[] {
  const log: T[] = [];
  Object.defineProperty(log, 'push', {
    value: (...items: T[]) => Array.prototype.push.apply(log, items.map((e) => redactLogEntry(e))),
    enumerable: false,
  });
  return log;
}

/** Stored logs up to this size are masked and returned whole. */
const STORED_LOG_MAX = 5_000_000;

/**
 * A session's stored `logs` column, masked for reading. Logs written before
 * masking existed still hold raw values, so every reader goes through this.
 * A JSON log is masked entry by entry; other text (a compile error) as free text.
 */
export function maskStoredLogs(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return JSON.stringify(redactExecutionLog(parsed));
  } catch { /* not JSON */ }
  return maskSampleBody(raw, STORED_LOG_MAX);
}

/** A session row with its `logs` masked. */
export function withMaskedLogs<T extends { logs?: string | null }>(row: T): T {
  return row && 'logs' in row ? { ...row, logs: maskStoredLogs(row.logs) } : row;
}
