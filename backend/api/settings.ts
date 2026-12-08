import { eq } from 'drizzle-orm';
import { registerEndpoint } from './api-service';
import { settings } from '../db/schema';
import type { AppDatabase } from '../db/index';
import { APK_RETENTION_FLOOR } from '../services/apk-retention';
import { validateModelPriceOverrides } from '../../shared/lib/ai-model-pricing';
import { IOS_SETTINGS, IOS_SETTING_KEYS, isIosSettingKey, iosSettingsInEffect } from '../services/ios/ios-settings';
import { MASKED_VALUE } from '../services/secret-masking';
import { maskHeaderObject } from '../services/route-tools/specs/header-masking';
import { headerPairs, originalHeaderValues, restoreHeaderValue, restoreUrl, sameOrigin } from '../services/masked-restore';
import { maskUrlString } from '../services/captured-sample-masking';

const ALLOWED_KEYS = new Set([
  'nordvpn_username', 'nordvpn_password',
  'anthropic_api_key', 'gemini_api_key', 'openrouter_api_key', 'codestral_api_key',
  'ai_provider', 'ollama_base_url', 'ollama_model', 'openrouter_model',
  'ai_chat_provider', 'ai_chat_model',
  'anthropic_oauth_access_token', 'anthropic_oauth_refresh_token', 'anthropic_oauth_expires_at',
  'document_store_url', 'document_store_headers',
  'frida_default_version',
  'analysis_excluded_paths',
  'analysis_ai_prompt',
  'analysis_ai_autorun',
  'diff_ai_prompt',
  'diff_ai_autorun',
  'cloud_provider', 'cloud_endpoint', 'cloud_region', 'cloud_bucket',
  'cloud_access_key', 'cloud_secret_key', 'cloud_local_cache_mb',
  'analysis_tier_research', 'analysis_tier_write',
  'google_play_email', 'google_play_aas_token',
  'notification_base_url',
  'disk_space_threshold',
  'mcp_enabled',
  'oauth_public_base_url',
  'apk_local_retention_count',
  'qq_fetch_default', // 'true' | 'false' — default enablement for QQ on newly-tracked apps
  'xiaomi_fetch_default', // 'true' | 'false' — default enablement for Xiaomi GetApps (availability-only)
  'ai_model_prices', // JSON price overrides for the AI usage cost estimate, see shared/lib/ai-model-pricing.ts
  ...IOS_SETTING_KEYS, // Settings → iOS, see backend/services/ios/ios-settings.ts
]);
const PASSWORD_KEYS = new Set([
  'nordvpn_password',
  'anthropic_api_key', 'gemini_api_key', 'openrouter_api_key', 'codestral_api_key',
  'cloud_secret_key', 'cloud_access_key',
  'anthropic_oauth_access_token', 'anthropic_oauth_refresh_token',
  'google_play_aas_token',
]);

/** Register additional settings keys from plugins */
export function registerPluginSettings(keys: Array<{ key: string; secret?: boolean }>): void {
  for (const { key, secret } of keys) {
    ALLOWED_KEYS.add(key);
    if (secret) PASSWORD_KEYS.add(key);
  }
}

/** A key named like a secret is masked even when nothing registered it as one. */
const SECRET_SETTING_NAME = /password|token|api_key|secret/i;

/** The document store's own auth: header values and URL credentials are masked like captured ones. */
const DOC_STORE_HEADERS = 'document_store_headers';
const DOC_STORE_URL = 'document_store_url';

/**
 * The settings form edits the user's own stored URL: masked parts go back for
 * any path on the same scheme, host, port and user (checked before restoring).
 */
const SETTINGS_URL_RESTORE = { sameMethod: true, samePathOnly: false } as const;

/**
 * A URL masked as a captured URL is (password, secret or token-shaped query
 * and fragment values, token-shaped path segments, and the segment after a
 * secret-named one such as a topic after `/token/`), with the user name kept
 * readable. Returned as it was when nothing in it is secret.
 */
function maskSettingUrl(value: string): string {
  const masked = maskUrlString(value, true);
  return masked !== null && masked.includes(MASKED_VALUE) ? masked : value;
}

/**
 * A setting's value as every reader sees it, REST and the agent tools alike:
 * secret keys (including plugin settings declared `secret: true`) become
 * MASKED_VALUE, the document store's header values are masked like captured
 * headers, and its URL loses its password and secret query values.
 */
export function maskSettingValue(key: string, value: string): string {
  if (PASSWORD_KEYS.has(key) || SECRET_SETTING_NAME.test(key)) return MASKED_VALUE;
  if (key === DOC_STORE_HEADERS) {
    try {
      const parsed = JSON.parse(value);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return MASKED_VALUE;
      return JSON.stringify(maskHeaderObject(parsed));
    } catch {
      return MASKED_VALUE;
    }
  }
  if (key === DOC_STORE_URL) return maskSettingUrl(value);
  return value;
}

const maskValue = maskSettingValue;

/** True when `key` may be written through the settings API (core keys and registered plugin keys). */
export function isWritableSettingKey(key: string): boolean {
  return ALLOWED_KEYS.has(key);
}

export type SettingWrite =
  | { ok: true; value: string; warning?: string; unchanged?: true }
  | { ok: false; status: number; error: string };

/**
 * Check and prepare a value for `key`, as stored. Masked values sent back are
 * put back from the stored value: a secret key sent as MASKED_VALUE keeps its
 * value, a document-store header or URL keeps each masked part, so a form that
 * saves what it was shown does not overwrite a credential with the mask.
 */
export function prepareSettingWrite(key: string, rawValue: unknown, stored: string | undefined): SettingWrite {
  if (!ALLOWED_KEYS.has(key)) return { ok: false, status: 400, error: `Unknown setting key: ${key}` };
  if (rawValue === undefined || typeof rawValue !== 'string') {
    return { ok: false, status: 400, error: 'value is required and must be a string' };
  }
  let value = rawValue;
  let warning: string | undefined;

  if ((PASSWORD_KEYS.has(key) || SECRET_SETTING_NAME.test(key)) && value === MASKED_VALUE) {
    if (stored === undefined) return { ok: false, status: 400, error: `${key} is not set; send the real value, not ${MASKED_VALUE}` };
    return { ok: true, value: stored, unchanged: true };
  }
  if (key === DOC_STORE_HEADERS && value.includes(MASKED_VALUE)) {
    let sent: unknown;
    try {
      sent = JSON.parse(value);
    } catch {
      return { ok: false, status: 400, error: `${key} must be a JSON object of header names to values` };
    }
    if (!sent || typeof sent !== 'object' || Array.isArray(sent)) {
      return { ok: false, status: 400, error: `${key} must be a JSON object of header names to values` };
    }
    const original = headerPairs(stored ?? '{}');
    const out: Record<string, string> = {};
    for (const [name, v] of Object.entries(sent as Record<string, unknown>)) {
      const restored = restoreHeaderValue(name, String(v), originalHeaderValues(original, name), SETTINGS_URL_RESTORE);
      if (restored.includes(MASKED_VALUE)) {
        return { ok: false, status: 400, error: `header ${name} still contains ${MASKED_VALUE}; send its real value` };
      }
      out[name] = restored;
    }
    value = JSON.stringify(out);
  }
  if (key === DOC_STORE_URL && value.includes(MASKED_VALUE)) {
    // Masked parts are put back only for the same server and user, so an edit cannot send the password elsewhere.
    const refused: SettingWrite = {
      ok: false, status: 400, error: `${key} still contains ${MASKED_VALUE}; send the full URL with its real credentials`,
    };
    if (stored === undefined) return refused;
    let sentUrl: URL;
    let storedUrl: URL;
    try {
      sentUrl = new URL(value);
      storedUrl = new URL(stored);
    } catch {
      return refused;
    }
    if (!sameOrigin(value, stored) || sentUrl.username !== storedUrl.username) return refused;
    const restored = restoreUrl(value, stored, SETTINGS_URL_RESTORE);
    if (restored.includes(MASKED_VALUE) || restored.includes(encodeURIComponent(MASKED_VALUE))) return refused;
    value = restored;
  }

  if (key === 'apk_local_retention_count') {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n) || n < APK_RETENTION_FLOOR) {
      value = String(APK_RETENTION_FLOOR);
      warning = `apk_local_retention_count clamped up to ${APK_RETENTION_FLOOR} — that is the hard minimum.`;
    }
  }
  if (isIosSettingKey(key)) {
    const checked = IOS_SETTINGS[key].check(value);
    if ('error' in checked) return { ok: false, status: 400, error: checked.error };
    value = checked.value;
  }
  if (key === 'ai_model_prices') {
    const problem = validateModelPriceOverrides(value);
    if (problem) return { ok: false, status: 400, error: problem };
  }
  return { ok: true, value, ...(warning ? { warning } : {}) };
}

export interface SettingWriteExtras {
  /**
   * With document_store_url only: the full header set (a JSON object as a
   * string) to store with the URL in the same write. `{}` removes the headers.
   */
  headers?: unknown;
}

/** A JSON object as text, parsed; null when the text is not one. */
function headerObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function storedSetting(db: AppDatabase, key: string): string | undefined {
  return db.select().from(settings).where(eq(settings.key, key)).all()[0]?.value;
}

function upsertSetting(db: AppDatabase, key: string, value: string, exists: boolean): void {
  if (exists) db.update(settings).set({ value }).where(eq(settings.key, key)).run();
  else db.insert(settings).values({ key, value }).run();
}

/**
 * Validate and store one setting; the same path for REST and the agent tools.
 *
 * The document store headers are sent to whatever document_store_url names.
 * A URL write that moves to another server (scheme, host or port changed, or
 * no readable URL stored before) is refused while headers are stored, unless
 * the same write supplies the headers for the new server in full: otherwise
 * the old server's credentials would be sent to the new one.
 */
export function writeSetting(db: AppDatabase, key: string, rawValue: unknown, extras: SettingWriteExtras = {}): SettingWrite {
  if (extras.headers !== undefined && key !== DOC_STORE_URL) {
    return { ok: false, status: 400, error: `headers can only be sent with ${DOC_STORE_URL}` };
  }
  const existing = storedSetting(db, key);
  const prepared = prepareSettingWrite(key, rawValue, existing);
  if (!prepared.ok) return prepared;
  if (key !== DOC_STORE_URL) {
    upsertSetting(db, key, prepared.value, existing !== undefined);
    return prepared;
  }

  const storedHeaders = storedSetting(db, DOC_STORE_HEADERS);
  const moved = existing === undefined || !sameOrigin(prepared.value, existing);
  let headers: string | undefined;
  if (extras.headers !== undefined) {
    if (typeof extras.headers !== 'string') {
      return { ok: false, status: 400, error: `headers must be a JSON object of header names to values, as a string` };
    }
    if (moved && extras.headers.includes(MASKED_VALUE)) {
      return {
        ok: false, status: 400,
        error: `${DOC_STORE_URL} points at a different server, so the stored ${DOC_STORE_HEADERS} cannot be kept: ` +
          `send every header value in full, none masked as ${MASKED_VALUE}`,
      };
    }
    const preparedHeaders = prepareSettingWrite(DOC_STORE_HEADERS, extras.headers, storedHeaders);
    if (!preparedHeaders.ok) return preparedHeaders;
    if (headerObject(preparedHeaders.value) === null) {
      return { ok: false, status: 400, error: `headers must be a JSON object of header names to values, as a string` };
    }
    headers = preparedHeaders.value;
  } else if (moved && storedHeaders !== undefined && headerPairs(storedHeaders).length > 0) {
    return {
      ok: false, status: 400,
      error: `${DOC_STORE_URL} points at a different server (scheme, host or port changed), and the stored ` +
        `${DOC_STORE_HEADERS} would be sent to it. Send the headers for the new server in the same request ` +
        `(headers: a JSON object with every value in full, or {} for none).`,
    };
  }

  db.transaction((tx) => {
    const t = tx as unknown as AppDatabase;
    upsertSetting(t, key, prepared.value, existing !== undefined);
    if (headers === undefined) return;
    if (Object.keys(headerObject(headers) ?? {}).length === 0) t.delete(settings).where(eq(settings.key, DOC_STORE_HEADERS)).run();
    else upsertSetting(t, DOC_STORE_HEADERS, headers, storedHeaders !== undefined);
  });
  return prepared;
}

interface SettingsDefaults {
  analysis_ai_prompt?: string;
  diff_ai_prompt?: string;
}

export function registerSettingsEndpoints(db: AppDatabase, defaults: SettingsDefaults = {}): void {
  // GET /v1/settings/list — list all settings (passwords masked)
  registerEndpoint('GET', '/v1/settings/list', (_req, res) => {
    const rows = db.select().from(settings).all();
    const data = rows.map((row) => ({
      key: row.key,
      value: maskValue(row.key, row.value),
    }));
    res.json({ success: true, data });
  }, { requires: ['core.settings:read'] });

  // GET /v1/ios/settings — each iOS setting's value in force and where it comes from (setting, env var or default)
  registerEndpoint('GET', '/v1/ios/settings', (_req, res) => {
    const stored: Record<string, string> = {};
    for (const row of db.select().from(settings).all()) if (isIosSettingKey(row.key)) stored[row.key] = row.value;
    res.json({ success: true, data: iosSettingsInEffect(stored, process.env) });
  }, { requires: ['core.settings:read'] });

  // GET /v1/settings/:key — get single setting (passwords masked)
  registerEndpoint('GET', '/v1/settings/:key', (req, res) => {
    const key = req.params.key;
    const row = db
      .select()
      .from(settings)
      .where(eq(settings.key, key))
      .all()[0];

    if (!row) {
      res.status(404).json({ success: false, error: 'Setting not found' });
      return;
    }

    res.json({
      success: true,
      data: { key: row.key, value: maskValue(row.key, row.value) },
    });
  }, { requires: ['core.settings:read'] });

  // PUT /v1/settings/:key — upsert a setting
  registerEndpoint('PUT', '/v1/settings/:key', (req, res) => {
    const key = req.params.key;

    if (!ALLOWED_KEYS.has(key)) {
      res.status(400).json({ success: false, error: `Unknown setting key: ${key}` });
      return;
    }

    const written = writeSetting(db, key, req.body?.value, { headers: req.body?.headers });
    if (!written.ok) {
      res.status(written.status).json({ success: false, error: written.error });
      return;
    }

    const response: any = {
      success: true,
      data: { key, value: maskValue(key, written.value) },
    };
    if (written.warning) {
      response.warning = written.warning;
    }

    res.json(response);
  }, { requires: ['core.settings:write'] });

  // DELETE /v1/settings/:key — delete a setting (revert to default)
  registerEndpoint('DELETE', '/v1/settings/:key', (req, res) => {
    const key = req.params.key;

    if (!ALLOWED_KEYS.has(key)) {
      res.status(400).json({ success: false, error: `Unknown setting key: ${key}` });
      return;
    }

    db.delete(settings).where(eq(settings.key, key)).run();
    res.json({ success: true });
  }, { requires: ['core.settings:write'] });

  // GET /v1/settings/defaults/:key — get the default value for a setting
  registerEndpoint('GET', '/v1/settings/defaults/:key', (req, res) => {
    const key = req.params.key;
    const defaultValue = (defaults as Record<string, string | undefined>)[key];

    if (defaultValue === undefined) {
      res.status(404).json({ success: false, error: `No default value for setting: ${key}` });
      return;
    }

    res.json({ success: true, data: { key, value: defaultValue } });
  }, { requires: ['core.settings:read'] });

}
