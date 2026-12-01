/**
 * How stored secret values (credential passwords and custom fields, proxy
 * passwords) are shown to a caller. REST routes and MCP tools use the same
 * functions, so a value is masked the same way wherever it is read.
 *
 * REST routes return raw values only to a caller whose effective scopes cover
 * the matching `:secrets` scope (`core.credentials:secrets`,
 * `core.proxies:secrets`); everyone else, and a request with no identity, gets
 * masked values. MCP tools always mask.
 */
import { scopeMatches } from '../auth/scope-matcher';

export const MASKED_VALUE = '********';

export const CREDENTIALS_SECRETS_SCOPE = 'core.credentials:secrets';
export const PROXIES_SECRETS_SCOPE = 'core.proxies:secrets';

/** May this caller see raw values guarded by `scope`? No identity means no. */
export function mayReadSecrets(
  caller: { effectiveScopes?: Set<string> } | undefined,
  scope: string,
): boolean {
  return !!caller?.effectiveScopes && scopeMatches(caller.effectiveScopes, scope);
}

/** Mask a password string as '********'. */
export function maskPassword(_password: string | null | undefined): string {
  return MASKED_VALUE;
}

/**
 * Mask the password in a proxy URL (`scheme://user:pass@host` becomes
 * `scheme://user:****@host`). A URL without a password is returned as stored.
 */
export function maskProxyUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (!parsed.password) return url;
    parsed.password = '****';
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * A proxy URL from an update, with a masked password (`user:****@`) replaced by
 * the stored URL's password. The masked form of the stored URL sent back
 * unchanged gives the stored URL exactly; a changed host or port with the
 * masked password keeps the stored password. Anything else is returned as sent.
 */
export function restoreMaskedProxyUrl(incoming: string, stored: string): string {
  const storedMasked = maskProxyUrl(stored);
  if (storedMasked === stored) return incoming;
  if (incoming === storedMasked) return stored;
  try {
    const next = new URL(incoming);
    const prev = new URL(stored);
    if (next.password !== '****') return incoming;
    next.password = prev.password;
    return next.toString();
  } catch {
    return incoming;
  }
}

/** Parse the stored `customFields` JSON. Anything unreadable is null. */
export function parseCustomFields(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') return raw as Record<string, unknown>;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Custom fields with their names kept and every value masked. */
export function maskCustomFields(fields: Record<string, unknown> | null): Record<string, string> | null {
  if (!fields) return null;
  const out: Record<string, string> = {};
  for (const key of Object.keys(fields)) out[key] = MASKED_VALUE;
  return out;
}

/** A credential row as a caller sees it: `customFields` parsed, secrets masked unless `reveal`. */
export function formatCredential<T extends { password: string | null; customFields: unknown }>(
  row: T,
  reveal: boolean,
): Omit<T, 'password' | 'customFields'> & { password: string | null; customFields: Record<string, unknown> | null } {
  const customFields = parseCustomFields(row.customFields);
  return {
    ...row,
    password: reveal ? row.password : maskPassword(row.password),
    customFields: reveal ? customFields : maskCustomFields(customFields),
  };
}

/** A proxy row as a caller sees it: password and any password in the URL masked unless `reveal`. */
export function formatProxy<T extends { url: string; password: string | null }>(row: T, reveal: boolean): T {
  if (reveal) return row;
  return {
    ...row,
    url: maskProxyUrl(row.url),
    password: row.password ? maskPassword(row.password) : null,
  };
}

/**
 * Custom fields from an update, with every value that is exactly the mask
 * replaced by the stored value under the same name. A client that read masked
 * values and sends them back unchanged therefore keeps what was stored.
 */
export function restoreMaskedCustomFields(
  incoming: Record<string, unknown>,
  stored: Record<string, unknown> | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(incoming)) {
    out[key] = value === MASKED_VALUE && stored && Object.hasOwn(stored, key) ? stored[key] : value;
  }
  return out;
}
