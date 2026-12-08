import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as schema from '../db/schema';
import { MASKED_VALUE } from './secret-masking';
import { maskCapturedUrl, maskSampleBody } from './captured-sample-masking';
import { maskHeaderObject } from './route-tools/specs/header-masking';
import { restoreBody, restoreUrl, restoreHeaderValue } from './masked-restore';
import { AiToolRegistry, type ToolCaller } from './ai-tools';
import { registerAllTools } from './ai-tool-definitions';
import { createTestDb } from '../test-utils/create-test-db';
import { clearEndpoints, getRegisteredEndpoints } from '../api/api-service';
import { registerSavedTrafficEndpoints } from '../api/saved-traffic';
import { registerTrafficEndpoints } from '../api/traffic';
import { registerSettingsEndpoints, registerPluginSettings } from '../api/settings';
import { SavedTrafficStore } from './saved-traffic-store';
import { runRouteTool, type RouteToolSpec } from './route-tools/dispatch';
import { TRAFFIC_TOOLS } from './route-tools/specs/traffic';
import { buildRequest, runHandler } from './in-process-route';

/**
 * Secrets the maskers used to miss: URL headers in saved traffic, URL
 * fragments, matrix parameters and path tokens, token-shaped values under
 * unlisted header names, secrets nested inside body strings, binary
 * WebSocket frames, and settings the agent tools read or wrote differently
 * from the Settings API. Every value here is an obvious fake.
 */

vi.mock('./frida-bridge', () => ({ callFridaBridge: vi.fn() }));
vi.mock('./intercept-config-writer', () => ({ syncInterceptConfig: vi.fn() }));
vi.mock('../websocket/index', () => ({ broadcastToAll: vi.fn(), broadcast: vi.fn() }));

const TOKEN = 'fakeTok3nValue0123456789abcdefABCDEF'; // token-shaped: 36 chars, letters and digits
const JWT = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJmYWtlIn0.fakesig';
const SHORT = 'fake-secret-99';
const UUID = '123e4567-e89b-12d3-a456-426614174000';

function clear(out: unknown, ...secrets: string[]): void {
  const text = typeof out === 'string' ? out : JSON.stringify(out);
  for (const s of secrets) expect(text).not.toContain(s);
}

const READ: ToolCaller = { userId: 3, username: 'tester', via: 'oauth', effectiveScopes: new Set(['core.traffic:read']) };
const tool = (name: string): RouteToolSpec => TRAFFIC_TOOLS.find((t) => t.name === name)!;

describe('saved traffic masks URL headers', () => {
  beforeEach(() => {
    clearEndpoints();
    const db = createTestDb();
    registerSavedTrafficEndpoints(new SavedTrafficStore(db as any), db as any);
    db.insert(schema.savedTraffic).values({
      url: 'https://app.example.com/login',
      method: 'GET',
      requestHeaders: JSON.stringify({ Referer: `https://app.example.com/home?access_token=${SHORT}`, Accept: '*/*' }),
      responseStatus: 302,
      responseHeaders: JSON.stringify({
        Location: `https://app.example.com/cb?code=${SHORT}&state=xyz`,
        'Content-Location': `https://app.example.com/x?token=${SHORT}`,
      }),
      savedAt: new Date(),
    }).run();
  });

  for (const name of ['list_saved_traffic', 'get_latest_saved_traffic']) {
    it(name, async () => {
      const out = (await runRouteTool(tool(name), { url: 'login' }, READ)) as any;
      const entry = name === 'list_saved_traffic' ? out.items[0] : out;
      clear(entry, SHORT);
      expect(entry.responseHeaders.Location).toBe(`https://app.example.com/cb?code=${MASKED_VALUE}&state=xyz`);
      expect(entry.requestHeaders.Accept).toBe('*/*');
    });
  }
});

describe('URLs: fragments, matrix parameters and path tokens', () => {
  it('masks fragment parameters (implicit-flow callbacks)', () => {
    const out = maskCapturedUrl(`https://app.example.com/cb#access_token=${SHORT}&expires_in=3600&state=s1`);
    expect(out).toBe(`https://app.example.com/cb#access_token=${MASKED_VALUE}&expires_in=3600&state=s1`);
    expect(maskCapturedUrl('https://docs.example.com/guide#section-2')).toBe('https://docs.example.com/guide#section-2');
    clear(maskCapturedUrl(`myapp://callback#id_token=${SHORT}`), SHORT);
  });

  it('masks ;jsessionid= and secret matrix parameters', () => {
    expect(maskCapturedUrl(`https://shop.example.com/cart;jsessionid=ABC123XYZ?x=1`))
      .toBe(`https://shop.example.com/cart;jsessionid=${MASKED_VALUE}?x=1`);
  });

  it('masks token-shaped path segments and keeps ordinary ones', () => {
    expect(maskCapturedUrl(`https://api.example.com/v1/reset/${TOKEN}/confirm`))
      .toBe(`https://api.example.com/v1/reset/${MASKED_VALUE}/confirm`);
    const plain = `https://api.example.com/v1/users/${UUID}/orders/12345/items?page=2`;
    expect(maskCapturedUrl(plain)).toBe(plain);
  });

  it('restores a masked URL sent back as shown, and an edited one by position', () => {
    const original = `https://api.example.com/v1/reset/${TOKEN}/confirm;jsessionid=ABC123XYZ?lang=en#access_token=${SHORT}`;
    const shown = maskCapturedUrl(original) as string;
    expect(restoreUrl(shown, original, { sameMethod: true })).toBe(original);
    const edited = shown.replace('lang=en', 'lang=fr');
    expect(restoreUrl(edited, original, { sameMethod: true })).toBe(original.replace('lang=en', 'lang=fr'));
  });
});

describe('catalogue path patterns', () => {
  let registry: AiToolRegistry;
  beforeEach(() => {
    const db = createTestDb();
    registry = new AiToolRegistry();
    registerAllTools(registry, db as any, {});
    const now = new Date();
    for (const pathPattern of [`/v1/reset/${TOKEN}`, '/v1/users/{id}']) {
      db.insert(schema.apiEndpoints).values({ method: 'GET', hostname: 'api.example.com', pathPattern, firstSeen: now, lastSeen: now }).run();
    }
  });

  it('list_api_endpoints and get_api_endpoint mask token segments', async () => {
    const list = await registry.executeTool('list_api_endpoints', {});
    clear(list, TOKEN);
    expect(list.map((e: any) => e.pathPattern).sort()).toEqual([`/v1/reset/${MASKED_VALUE}`, '/v1/users/{id}']);
    const one = await registry.executeTool('get_api_endpoint', { endpointId: list.find((e: any) => e.pathPattern.includes('reset')).id });
    expect(one.pathPattern).toBe(`/v1/reset/${MASKED_VALUE}`);
  });

  it('list_api_endpoints search matches the masked path, so a prefix guess finds nothing', async () => {
    expect(await registry.executeTool('list_api_endpoints', { search: `reset/${TOKEN.slice(0, 6)}` })).toEqual([]);
    expect(await registry.executeTool('list_api_endpoints', { search: 'reset/zzzzzz' })).toEqual([]);
    expect(await registry.executeTool('list_api_endpoints', { search: `reset/${MASKED_VALUE}` })).toHaveLength(1);
    expect(await registry.executeTool('list_api_endpoints', { search: 'users' })).toHaveLength(1);
  });
});

describe('headers: token-shaped values under any name', () => {
  it('masks listed credential headers and token-shaped values, keeps ordinary ones', () => {
    const out = maskHeaderObject({
      'Ocp-Apim-Subscription-Key': 'abcd1234',
      'X-App-Key': 'k-123',
      'X-Amzn-Oidc-Data': JWT,
      DPoP: JWT,
      'X-Custom-Credential-Ish': TOKEN,
      'X-Debug': `forwarded Bearer ${SHORT}`,
      'X-Request-Id': UUID,
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      'User-Agent': 'ExampleApp/1.0 (Android 14)',
      'Content-Type': 'application/json',
    }) as Record<string, string>;
    clear(out, JWT, TOKEN, SHORT, 'abcd1234', 'k-123');
    expect(out['X-Request-Id']).toBe(UUID);
    expect(out.traceparent).toBe('00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01');
    expect(out['User-Agent']).toBe('ExampleApp/1.0 (Android 14)');
    expect(out['Content-Type']).toBe('application/json');
  });

  it('a header shown masked is put back when sent back as shown', () => {
    expect(restoreHeaderValue('X-Custom', MASKED_VALUE, [TOKEN])).toBe(TOKEN);
  });
});

describe('bodies: secrets nested inside strings', () => {
  const cases: [string, string, string][] = [
    ['JSON in a JSON string', JSON.stringify({ data: JSON.stringify({ access_token: SHORT, user: 'ann' }) }), SHORT],
    ['JWT in nested JSON', JSON.stringify({ data: JSON.stringify({ x: JWT }) }), JWT],
    ['URL with a code in a value', JSON.stringify({ next: `https://app.example.com/cb?code=${SHORT}&state=1` }), SHORT],
    ['presigned URL', JSON.stringify({ url: `https://bucket.example.com/f.bin?X-Amz-Security-Token=${SHORT}&X-Amz-Signature=deadbeef42` }), SHORT],
    ['GraphQL inline argument', JSON.stringify({ query: `mutation { login(username: "ann", password: "${SHORT}") { id } }` }), SHORT],
    ['Bearer mid-string', JSON.stringify({ note: `sent Authorization: Bearer ${SHORT} upstream` }), SHORT],
    ['double-encoded JSON body', JSON.stringify(JSON.stringify({ password: SHORT })), SHORT],
    ['cut JSON with a number secret', `{"otp": 123456, "name": "ann", "x": "${'a'.repeat(10)}`, '123456'],
    ['cut JSON with an object under a secret name', `{"auth": {"user": "ann", "pass": "${SHORT}"}, "page": 1, "x": "`, SHORT],
    ['JSONP', `cb({"session": "${SHORT}", "n": 1})`, SHORT],
  ];
  for (const [label, body, secret] of cases) {
    it(label, () => clear(maskSampleBody(body), secret));
  }

  it('a URL with a code inside a form or query value', () => {
    const inner = encodeURIComponent(`https://app.example.com/cb?code=${SHORT}`);
    clear(maskSampleBody(`redirect_uri=${inner}&x=1`), SHORT);
    clear(maskCapturedUrl(`https://login.example.com/authorize?redirect_uri=${inner}&client_id=app`), SHORT);
    const plain = `redirect_uri=${encodeURIComponent('https://app.example.com/cb')}&x=1`;
    expect(maskSampleBody(plain)).toBe(plain);
  });

  it('multipart/form-data parts under secret names', () => {
    const body = [
      '--XyZ', 'Content-Disposition: form-data; name="username"', '', 'ann',
      '--XyZ', 'Content-Disposition: form-data; name="password"', '', SHORT,
      '--XyZ--', '',
    ].join('\r\n');
    const out = maskSampleBody(body)!;
    clear(out, SHORT);
    expect(out).toContain('name="username"\r\n\r\nann');
  });

  it('keeps ordinary nested values readable', () => {
    const body = JSON.stringify({ meta: JSON.stringify({ page: 2, id: UUID }), link: 'https://example.com/a?page=2', text: 'hello world' });
    expect(maskSampleBody(body)).toBe(body);
  });

  it('a body shown with a nested placeholder is restored, whole or edited elsewhere', () => {
    const original = JSON.stringify({ next: `https://app.example.com/cb?code=${SHORT}`, page: 1 });
    const shown = maskSampleBody(original)!;
    expect(restoreBody(shown, original)).toBe(original);
    const edited = shown.replace('"page":1', '"page":2');
    expect(restoreBody(edited, original)).toBe(original.replace('"page":1', '"page":2'));
  });
});

describe('binary WebSocket frames', () => {
  let trafficId: number;
  beforeEach(() => {
    clearEndpoints();
    const db = createTestDb();
    registerTrafficEndpoints(db as any);
    trafficId = Number(db.insert(schema.capturedTraffic).values({
      requestMethod: 'GET', requestUrl: 'wss://ws.example.com/socket', responseStatus: 101, type: 'websocket', capturedAt: new Date(),
    }).run().lastInsertRowid);
    const frame = (payload: Buffer) => ({
      trafficId, direction: 'send', opcode: 'binary', isBinary: true, payload: payload.toString('base64'), payloadSize: payload.length, timestamp: new Date(),
    });
    db.insert(schema.websocketMessages).values(frame(Buffer.from(`{"token":"${SHORT}","op":"auth"}`))).run();
    db.insert(schema.websocketMessages).values(frame(Buffer.concat([Buffer.from([0, 1, 0xff]), Buffer.from(`{"token":"${SHORT}"}`)]))).run();
  });

  it('decodes and masks a text frame sent as binary; gives only the size of real binary', async () => {
    const out = (await runRouteTool(tool('get_websocket_messages'), { trafficId }, READ)) as any;
    clear(out, SHORT, Buffer.from(SHORT).toString('base64').slice(0, 12));
    expect(out.items[0].payloadEncoding).toBe('text');
    expect(JSON.parse(out.items[0].payload)).toEqual({ token: MASKED_VALUE, op: 'auth' });
    expect(out.items[1].payload).toBeNull();
    expect(out.items[1].payloadOmitted).toMatch(/binary payload omitted: \d+ bytes/);
  });
});

describe('settings: one masking and one write path for REST and the tools', () => {
  let registry: AiToolRegistry;
  let db: ReturnType<typeof createTestDb>;
  const ADMIN: ToolCaller = { userId: 1, username: 'ui', via: 'session', effectiveScopes: new Set(['core.settings:read', 'core.settings:write']) };

  async function rest(method: string, path: string, key: string, body?: unknown) {
    const ep = getRegisteredEndpoints().find((e) => e.method === method && e.path === path)!;
    const req = buildRequest({ method, path: path.replace(':key', key), params: { key }, query: {}, body, caller: ADMIN });
    const outcome = await runHandler(ep.handler as any, req, 5000, 'test');
    return outcome.kind === 'done' ? (outcome as any) : outcome;
  }

  beforeEach(() => {
    clearEndpoints();
    db = createTestDb();
    registry = new AiToolRegistry();
    registerAllTools(registry, db as any, {});
    registerSettingsEndpoints(db as any);
    registerPluginSettings([{ key: 'example_plugin.api_secret_value', secret: true }]);
    const put = (key: string, value: string) => db.insert(schema.settings).values({ key, value }).run();
    put('cloud_access_key', SHORT);
    put('document_store_headers', JSON.stringify({ Authorization: `Basic ${SHORT}`, 'X-Tenant': 'acme' }));
    put('document_store_url', `https://sync:${SHORT}@docs.example.com/db?apikey=${SHORT}x`);
    put('example_plugin.api_secret_value', SHORT);
    put('mcp_enabled', 'true');
  });

  it('get_setting masks every secret REST masks, and REST masks the document store', async () => {
    for (const key of ['cloud_access_key', 'document_store_headers', 'document_store_url', 'example_plugin.api_secret_value']) {
      const tool = await registry.executeTool('get_setting', { key });
      clear(tool, SHORT);
      const viaRest = await rest('GET', '/v1/settings/:key', key);
      clear(viaRest, SHORT);
      expect(tool.value).toBe(viaRest.data.data.value);
    }
    expect(JSON.parse((await registry.executeTool('get_setting', { key: 'document_store_headers' })).value))
      .toEqual({ Authorization: `Basic ${MASKED_VALUE}`, 'X-Tenant': 'acme' });
    expect((await registry.executeTool('get_setting', { key: 'mcp_enabled' })).value).toBe('true');
  });

  it('update_setting refuses keys the Settings API does not accept', async () => {
    await expect(registry.executeTool('update_setting', { key: 'adb_proxy.bind_host', value: '127.0.0.1' })).rejects.toThrow(/Unknown setting key/);
    expect(db.select().from(schema.settings).all().find((r) => r.key === 'adb_proxy.bind_host')).toBeUndefined();
    await expect(registry.executeTool('update_setting', { key: 'mcp_enabled', value: 'false' })).resolves.toMatchObject({ updated: true });
  });

  it('a masked document store value saved back keeps the stored credentials (REST and tool)', async () => {
    const shownHeaders = (await rest('GET', '/v1/settings/:key', 'document_store_headers')).data.data.value;
    const edited = JSON.stringify({ ...JSON.parse(shownHeaders), 'X-Tenant': 'beta' });
    expect((await rest('PUT', '/v1/settings/:key', 'document_store_headers', { value: edited })).status).toBe(200);
    const stored = JSON.parse(db.select().from(schema.settings).all().find((r) => r.key === 'document_store_headers')!.value);
    expect(stored).toEqual({ Authorization: `Basic ${SHORT}`, 'X-Tenant': 'beta' });

    const shownUrl = (await registry.executeTool('get_setting', { key: 'document_store_url' })).value;
    await registry.executeTool('update_setting', { key: 'document_store_url', value: shownUrl });
    expect(db.select().from(schema.settings).all().find((r) => r.key === 'document_store_url')!.value)
      .toBe(`https://sync:${SHORT}@docs.example.com/db?apikey=${SHORT}x`);
    await expect(registry.executeTool('update_setting', { key: 'document_store_url', value: shownUrl.replace('docs.example.com', 'evil.example.net') }))
      .rejects.toThrow(/still contains/);
    // An edit to the path keeps the masked password for the same server and user.
    await registry.executeTool('update_setting', { key: 'document_store_url', value: shownUrl.replace('/db?', '/db2?') });
    expect(db.select().from(schema.settings).all().find((r) => r.key === 'document_store_url')!.value)
      .toBe(`https://sync:${SHORT}@docs.example.com/db2?apikey=${SHORT}x`);

    await registry.executeTool('update_setting', { key: 'cloud_access_key', value: MASKED_VALUE });
    expect(db.select().from(schema.settings).all().find((r) => r.key === 'cloud_access_key')!.value).toBe(SHORT);
  });
});
