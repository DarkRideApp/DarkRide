import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '../../../db/schema';
import { clearEndpoints } from '../../../api/api-service';
import { registerSavedTrafficEndpoints } from '../../../api/saved-traffic';
import { registerCaptureEndpoints } from '../../../api/capture';
import { registerFridaEndpoints } from '../../../api/frida';
import { registerTrafficEndpoints, resetFilterRules } from '../../../api/traffic';
import { SavedTrafficStore } from '../../saved-traffic-store';
import { createTestDb } from '../../../test-utils/create-test-db';
import { MASKED_VALUE } from '../../secret-masking';
import { searchLimits } from '../../search-budget';
import type { ToolCaller } from '../../ai-tools';
import { runRouteTool, type RouteToolSpec } from '../dispatch';
import {
  TRAFFIC_TOOLS,
  UNREADABLE_HEADERS,
  maskHeaders,
  SAVED_LIST_MAX_LIMIT,
  SAVED_LATEST_BODY_CHARS,
  WS_MAX_LIMIT,
} from './traffic';

vi.mock('../../../websocket/index', () => ({ broadcastToAll: vi.fn() }));

const { capturedTraffic, savedTraffic, websocketMessages } = schema;

function tool(name: string): RouteToolSpec {
  const t = TRAFFIC_TOOLS.find((s) => s.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

function caller(scopes: string[]): ToolCaller {
  return { userId: 3, username: 'tester', via: 'oauth', effectiveScopes: new Set(scopes) };
}

const READ = caller(['core.traffic:read']);
const MANAGE = caller(['core.traffic:read', 'core.traffic:manage']);
const FRIDA_READ = caller(['core.frida:read']);

// Obviously fake secrets: none of these may appear in any tool result.
const FAKE_BEARER = 'fake-bearer-token-abc123';
const FAKE_COOKIE = 'fake-cookie-value-xyz789';
const FAKE_SET_COOKIE = 'fake-set-cookie-value-qrs456';
const FAKE_API_KEY = 'fake-api-key-def000';
const SECRETS = [FAKE_BEARER, FAKE_COOKIE, FAKE_SET_COOKIE, FAKE_API_KEY];

const REQUEST_HEADERS = JSON.stringify({
  Authorization: `Bearer ${FAKE_BEARER}`,
  cookie: `sid=${FAKE_COOKIE}; theme=dark`,
  'X-Api-Key': FAKE_API_KEY,
  'User-Agent': 'ExampleApp/1.0',
  Accept: 'application/json',
});
const RESPONSE_HEADERS = JSON.stringify({
  'Content-Type': 'application/json',
  'Set-Cookie': [`session=${FAKE_SET_COOKIE}; Path=/; HttpOnly`, 'pref=1'],
});

function expectNoSecrets(out: unknown): void {
  const text = JSON.stringify(out);
  for (const s of SECRETS) expect(text).not.toContain(s);
}

type Db = ReturnType<typeof createTestDb>;

function seedCaptured(db: Db, over: Partial<typeof capturedTraffic.$inferInsert> = {}): number {
  const r = db.insert(capturedTraffic).values({
    requestMethod: 'GET',
    requestUrl: 'https://api.example.com/v1/items?page=1',
    requestHeaders: REQUEST_HEADERS,
    requestBody: null,
    responseStatus: 200,
    responseHeaders: RESPONSE_HEADERS,
    responseBody: '{"items":[1,2,3]}',
    capturedAt: new Date(),
    ...over,
  }).run();
  return Number(r.lastInsertRowid);
}

function seedSaved(db: Db, over: Partial<typeof savedTraffic.$inferInsert> = {}): number {
  const r = db.insert(savedTraffic).values({
    url: 'https://api.example.com/v1/items',
    method: 'GET',
    requestHeaders: REQUEST_HEADERS,
    requestBody: null,
    responseStatus: 200,
    responseHeaders: RESPONSE_HEADERS,
    responseBody: '{"items":[1,2,3]}',
    savedAt: new Date(),
    ...over,
  }).run();
  return Number(r.lastInsertRowid);
}

describe('traffic route tools: saved traffic', () => {
  let db: Db;

  beforeEach(() => {
    clearEndpoints();
    db = createTestDb();
    registerSavedTrafficEndpoints(new SavedTrafficStore(db as any), db as any);
  });

  describe('save_traffic', () => {
    it('saves the captured entry named by trafficId', async () => {
      const id = seedCaptured(db);
      const out = await runRouteTool(tool('save_traffic'), { trafficId: id }, MANAGE);
      expect(out).toEqual({ saved: true });
      const rows = db.select().from(savedTraffic).all();
      expect(rows).toHaveLength(1);
      expect(rows[0].url).toBe('https://api.example.com/v1/items?page=1');
      expect(rows[0].method).toBe('GET');
      expect(rows[0].responseBody).toBe('{"items":[1,2,3]}');
    });

    it('replaces an earlier save of the same method and URL', async () => {
      const a = seedCaptured(db, { responseBody: 'first' });
      const b = seedCaptured(db, { responseBody: 'second' });
      await runRouteTool(tool('save_traffic'), { trafficId: a }, MANAGE);
      await runRouteTool(tool('save_traffic'), { trafficId: b }, MANAGE);
      const rows = db.select().from(savedTraffic).all();
      expect(rows).toHaveLength(1);
      expect(rows[0].responseBody).toBe('second');
    });

    it('fails with 404 for an unknown captured id', async () => {
      await expect(runRouteTool(tool('save_traffic'), { trafficId: 999 }, MANAGE)).rejects.toThrow(/404 Captured traffic not found/);
    });

    it('refuses a read-only caller and saves nothing', async () => {
      const id = seedCaptured(db);
      await expect(runRouteTool(tool('save_traffic'), { trafficId: id }, READ)).rejects.toThrow(/insufficient scope/);
      expect(db.select().from(savedTraffic).all()).toHaveLength(0);
    });
  });

  describe('list_saved_traffic', () => {
    it('masks credential headers in requests and responses, keeping names and plain values', async () => {
      seedSaved(db);
      const out = (await runRouteTool(tool('list_saved_traffic'), {}, READ)) as any;
      expectNoSecrets(out);
      expect(out.total).toBe(1);
      const item = out.items[0];
      expect(item.requestHeaders.Authorization).toBe(`Bearer ${MASKED_VALUE}`);
      expect(item.requestHeaders.cookie).toBe(`sid=${MASKED_VALUE}; theme=${MASKED_VALUE}`);
      expect(item.requestHeaders['X-Api-Key']).toBe(MASKED_VALUE);
      expect(item.requestHeaders['User-Agent']).toBe('ExampleApp/1.0');
      expect(item.responseHeaders['Set-Cookie']).toEqual([`session=${MASKED_VALUE}; Path=/; HttpOnly`, `pref=${MASKED_VALUE}`]);
      expect(item.responseHeaders['Content-Type']).toBe('application/json');
    });

    it('passes the url filter to the route and applies limit, newest first', async () => {
      for (let i = 0; i < 5; i++) {
        seedSaved(db, { url: `https://api.example.com/v1/items/${i}`, savedAt: new Date(1_700_000_000_000 + i * 1000) });
      }
      seedSaved(db, { url: 'https://cdn.example.com/logo.png' });
      const out = (await runRouteTool(tool('list_saved_traffic'), { url: 'api.example.com', limit: 2 }, READ)) as any;
      expect(out.total).toBe(5);
      expect(out.returned).toBe(2);
      expect(out.nextOffset).toBe(2);
      expect(out.items.map((i: any) => i.url)).toEqual([
        'https://api.example.com/v1/items/4',
        'https://api.example.com/v1/items/3',
      ]);
    });

    it('pages with offset and ends with nextOffset null', async () => {
      for (let i = 0; i < 5; i++) {
        seedSaved(db, { url: `https://api.example.com/v1/items/${i}`, savedAt: new Date(1_700_000_000_000 + i * 1000) });
      }
      const second = (await runRouteTool(tool('list_saved_traffic'), { limit: 2, offset: 2 }, READ)) as any;
      expect(second.items.map((i: any) => i.url)).toEqual([
        'https://api.example.com/v1/items/2',
        'https://api.example.com/v1/items/1',
      ]);
      expect(second.nextOffset).toBe(4);
      const last = (await runRouteTool(tool('list_saved_traffic'), { limit: 2, offset: 4 }, READ)) as any;
      expect(last.returned).toBe(1);
      expect(last.nextOffset).toBeNull();
    });

    it('filters by deviceId', async () => {
      seedSaved(db, { deviceId: 'pixel-a' });
      seedSaved(db, { deviceId: 'pixel-b' });
      const out = (await runRouteTool(tool('list_saved_traffic'), { deviceId: 'pixel-b' }, READ)) as any;
      expect(out.total).toBe(1);
      expect(out.items[0].deviceId).toBe('pixel-b');
    });

    it('caps body previews and says how much was cut', async () => {
      seedSaved(db, { responseBody: 'x'.repeat(5000) });
      const out = (await runRouteTool(tool('list_saved_traffic'), { bodyChars: 100 }, READ)) as any;
      expect(out.items[0].responseBody).toMatch(/^x{100}\n\[truncated: showing 100 of 5000 characters\]$/);
    });

    it('stays a structured page at the max limit with large bodies and headers', async () => {
      const bigHeaders = JSON.stringify({ 'X-Trace': 'y'.repeat(20_000), Authorization: `Bearer ${FAKE_BEARER}` });
      for (let i = 0; i < SAVED_LIST_MAX_LIMIT + 10; i++) {
        seedSaved(db, {
          url: `https://api.example.com/v1/big/${i}`,
          requestHeaders: bigHeaders,
          requestBody: 'r'.repeat(50_000),
          responseBody: 's'.repeat(50_000),
        });
      }
      const out = (await runRouteTool(tool('list_saved_traffic'), { limit: 1000, bodyChars: 1_000_000 }, READ)) as any;
      expect(out.truncated).toBeUndefined();
      expect(Array.isArray(out.items)).toBe(true);
      expect(out.items.length).toBeGreaterThan(0);
      expect(out.items.length).toBeLessThanOrEqual(SAVED_LIST_MAX_LIMIT);
      expect(out.total).toBe(SAVED_LIST_MAX_LIMIT + 10);
      expect(out.nextOffset).toBe(out.returned);
      expect(JSON.stringify(out).length).toBeLessThan(60_000);
      expectNoSecrets(out);
    });

    it('omits headers it cannot parse rather than returning them raw', async () => {
      seedSaved(db, { requestHeaders: `Authorization: Bearer ${FAKE_BEARER}` });
      const out = (await runRouteTool(tool('list_saved_traffic'), {}, READ)) as any;
      expect(out.items[0].requestHeaders).toBe(UNREADABLE_HEADERS);
      expectNoSecrets(out);
    });

    it('reports a url filter with no match as a 404', async () => {
      seedSaved(db);
      await expect(runRouteTool(tool('list_saved_traffic'), { url: 'nothing-matches-this' }, READ)).rejects.toThrow(
        /404 No matching saved traffic/,
      );
    });
  });

  describe('get_latest_saved_traffic', () => {
    it('returns the newest match with masked headers and a capped body', async () => {
      seedSaved(db, { url: 'https://api.example.com/v1/login', savedAt: new Date(1_700_000_000_000), responseBody: 'old' });
      seedSaved(db, {
        url: 'https://api.example.com/v1/login?retry=1',
        savedAt: new Date(1_700_000_100_000),
        responseBody: 'z'.repeat(SAVED_LATEST_BODY_CHARS + 500),
      });
      const out = (await runRouteTool(tool('get_latest_saved_traffic'), { url: '/v1/login' }, READ)) as any;
      expectNoSecrets(out);
      expect(out.url).toBe('https://api.example.com/v1/login?retry=1');
      expect(out.requestHeaders.Authorization).toBe(`Bearer ${MASKED_VALUE}`);
      expect(out.responseBody).toContain(`[truncated: showing ${SAVED_LATEST_BODY_CHARS} of ${SAVED_LATEST_BODY_CHARS + 500} characters]`);
    });

    it('masks secret query values and secret body fields', async () => {
      seedSaved(db, {
        url: 'https://api.example.com/v1/login?access_token=qs-secret&page=1',
        requestBody: JSON.stringify({ username: 'ann', password: 'hunter2' }),
        responseBody: '{"refreshToken":"rt-secret","user":{"id":1},"pad":"' + 'x'.repeat(SAVED_LATEST_BODY_CHARS),
      });
      for (const [name, args] of [['get_latest_saved_traffic', { url: '/v1/login' }], ['list_saved_traffic', {}]] as const) {
        const out = (await runRouteTool(tool(name), args, READ)) as any;
        const text = JSON.stringify(out);
        for (const secret of ['qs-secret', 'hunter2', 'rt-secret']) expect(text).not.toContain(secret);
        const entry = name === 'list_saved_traffic' ? out.items[0] : out;
        expect(entry.url).toBe(`https://api.example.com/v1/login?access_token=${MASKED_VALUE}&page=1`);
      }
    });

    it('fails with 404 when nothing matches', async () => {
      await expect(runRouteTool(tool('get_latest_saved_traffic'), { url: 'example.org' }, READ)).rejects.toThrow(/404/);
    });
  });

  describe('when a URL search runs out of time', () => {
    const saved = { ...searchLimits };
    afterEach(() => Object.assign(searchLimits, saved));

    // Slow on long runs of x and matches none of them: the budget runs out with no match.
    const SLOW = '[xy]{50}[^xy]$';
    function seedSlow(n: number): void {
      for (let i = 0; i < n; i++) seedSaved(db, { url: `https://api.example.com/${'x'.repeat(3000)}?n=${i}`, savedAt: new Date(1_700_000_000_000 + i) });
    }

    it('list_saved_traffic passes truncated, totalIsLowerBound and the reason through, not a 404', async () => {
      searchLimits.timeBudgetMs = 50;
      seedSlow(300);
      const out = (await runRouteTool(tool('list_saved_traffic'), { url: SLOW }, READ)) as any;
      expect(out.items).toEqual([]);
      expect(out.truncated).toBe(true);
      expect(out.totalIsLowerBound).toBe(true);
      expect(out.truncatedReason).toMatch(/stopped after 50 ms/);
    }, 60_000);

    it('get_latest_saved_traffic returns entry: null flagged truncated, not a 404', async () => {
      searchLimits.timeBudgetMs = 50;
      seedSlow(300);
      const out = (await runRouteTool(tool('get_latest_saved_traffic'), { url: SLOW }, READ)) as any;
      expect(out.entry).toBeNull();
      expect(out.truncated).toBe(true);
      expect(out.truncatedReason).toMatch(/stopped after 50 ms/);
    }, 60_000);

    it('both pass clippedInputs through', async () => {
      seedSaved(db, { url: `https://api.example.com/${'a'.repeat(5000)}END` });
      seedSaved(db, { url: 'https://api.example.com/short/END' });
      const list = (await runRouteTool(tool('list_saved_traffic'), { url: 'END$' }, READ)) as any;
      expect(list.items).toHaveLength(1);
      expect(list.clippedInputs).toBe(1);
      expect(list.truncated).toBeUndefined();
      const latest = (await runRouteTool(tool('get_latest_saved_traffic'), { url: 'END$' }, READ)) as any;
      expect(latest.url).toBe('https://api.example.com/short/END');
    });

    it('a real no-match is still a 404', async () => {
      seedSlow(3);
      await expect(runRouteTool(tool('list_saved_traffic'), { url: 'nothing-like-this' }, READ)).rejects.toThrow(/404/);
      await expect(runRouteTool(tool('get_latest_saved_traffic'), { url: 'nothing-like-this' }, READ)).rejects.toThrow(/404/);
    });
  });


  describe('delete_saved_traffic', () => {
    it('deletes the saved entry by its saved id', async () => {
      const keep = seedSaved(db, { url: 'https://api.example.com/keep' });
      const drop = seedSaved(db, { url: 'https://api.example.com/drop' });
      const out = await runRouteTool(tool('delete_saved_traffic'), { id: drop }, MANAGE);
      expect(out).toEqual({ success: true });
      expect(db.select().from(savedTraffic).all().map((r) => r.id)).toEqual([keep]);
    });

    it('fails with 404 for an unknown id', async () => {
      await expect(runRouteTool(tool('delete_saved_traffic'), { id: 4242 }, MANAGE)).rejects.toThrow(/404 Not found/);
    });

    it('refuses a read-only caller', async () => {
      const id = seedSaved(db);
      await expect(runRouteTool(tool('delete_saved_traffic'), { id }, READ)).rejects.toThrow(/insufficient scope/);
      expect(db.select().from(savedTraffic).where(eq(savedTraffic.id, id)).all()).toHaveLength(1);
    });
  });
});

describe('traffic route tools: get_capture_status', () => {
  beforeEach(() => clearEndpoints());

  it('asks the capture manager about the named device', async () => {
    const manager = {
      isCapturing: vi.fn().mockReturnValue(true),
      getSessionId: vi.fn().mockReturnValue(17),
      getSubsystems: vi.fn().mockReturnValue({ mitmproxy: 'ok', certInjection: 'ok', wireguard: 'skipped', connectivity: 'warning' }),
    };
    registerCaptureEndpoints(manager as any);
    const out = await runRouteTool(tool('get_capture_status'), { deviceId: 'emulator-5554' }, READ);
    expect(manager.isCapturing).toHaveBeenCalledWith('emulator-5554');
    expect(manager.getSessionId).toHaveBeenCalledWith('emulator-5554');
    expect(out).toEqual({
      capturing: true,
      sessionId: 17,
      subsystems: { mitmproxy: 'ok', certInjection: 'ok', wireguard: 'skipped', connectivity: 'warning' },
    });
  });

  it('reports a device that is not capturing', async () => {
    const manager = {
      isCapturing: vi.fn().mockReturnValue(false),
      getSessionId: vi.fn().mockReturnValue(undefined),
      getSubsystems: vi.fn().mockReturnValue(undefined),
    };
    registerCaptureEndpoints(manager as any);
    const out = await runRouteTool(tool('get_capture_status'), { deviceId: 'DEV001' }, READ);
    expect(out).toEqual({ capturing: false, sessionId: null, subsystems: null });
  });

  it('refuses a caller without traffic read', async () => {
    registerCaptureEndpoints({} as any);
    await expect(runRouteTool(tool('get_capture_status'), { deviceId: 'DEV001' }, FRIDA_READ)).rejects.toThrow(/insufficient scope/);
  });
});

describe('traffic route tools: get_frida_status', () => {
  let db: Db;

  beforeEach(() => {
    clearEndpoints();
    db = createTestDb();
  });

  afterEach(() => vi.unstubAllGlobals());

  it('reports running with the app count when Frida answers for that device', async () => {
    const bridgeManager = { getBridge: vi.fn().mockResolvedValue({ port: 45999 }) };
    const fetchMock = vi.fn().mockResolvedValue({
      json: async () => ({ result: [{ identifier: 'com.example.app' }, { identifier: 'com.example.other' }] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    registerFridaEndpoints(db as any, null as any, bridgeManager as any);

    const out = await runRouteTool(tool('get_frida_status'), { deviceId: 'emulator-5554' }, FRIDA_READ);

    expect(out).toEqual({ status: 'running', appCount: 2 });
    expect(bridgeManager.getBridge).toHaveBeenCalledWith('emulator-5554');
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.method).toBe('frida_list_apps');
  });

  it('reports unavailable, with the reason, when the bridge cannot be reached', async () => {
    const bridgeManager = { getBridge: vi.fn().mockRejectedValue(new Error('device offline')) };
    registerFridaEndpoints(db as any, null as any, bridgeManager as any);
    const out = await runRouteTool(tool('get_frida_status'), { deviceId: 'DEV001' }, FRIDA_READ);
    expect(out).toEqual({ status: 'unavailable', error: 'device offline' });
    expect(bridgeManager.getBridge).toHaveBeenCalledWith('DEV001');
  });

  it('refuses a caller without frida read', async () => {
    registerFridaEndpoints(db as any, null as any, {} as any);
    await expect(runRouteTool(tool('get_frida_status'), { deviceId: 'DEV001' }, READ)).rejects.toThrow(/insufficient scope/);
  });
});

describe('traffic route tools: get_websocket_messages', () => {
  let db: Db;
  let wsId: number;

  function seedFrames(count: number, over: (i: number) => Partial<typeof websocketMessages.$inferInsert> = () => ({})): void {
    for (let i = 0; i < count; i++) {
      db.insert(websocketMessages).values({
        trafficId: wsId,
        direction: i % 2 === 0 ? 'send' : 'receive',
        opcode: 'text',
        payload: `{"seq":${i}}`,
        payloadSize: 10,
        timestamp: new Date(1_700_000_000_000 + i * 1000),
        ...over(i),
      }).run();
    }
  }

  beforeEach(() => {
    clearEndpoints();
    resetFilterRules();
    db = createTestDb();
    registerTrafficEndpoints(db as any);
    wsId = seedCaptured(db, { requestUrl: 'wss://ws.example.com/socket', responseStatus: 101, type: 'websocket' } as any);
  });

  it('masks secret fields and tokens in frame payloads', async () => {
    seedFrames(2, (i) => ({
      payload: i === 0 ? '{"type":"auth","token":"ws-secret","seq":0}' : 'Bearer abcdef123456 {"seq":1}',
    }));
    const out = (await runRouteTool(tool('get_websocket_messages'), { trafficId: wsId }, READ)) as any;
    const text = JSON.stringify(out);
    expect(text).not.toContain('ws-secret');
    expect(text).not.toContain('abcdef123456');
    expect(JSON.parse(out.items[0].payload)).toEqual({ type: 'auth', token: MASKED_VALUE, seq: 0 });
  });

  it('returns the default page with paging info', async () => {
    seedFrames(120);
    const out = (await runRouteTool(tool('get_websocket_messages'), { trafficId: wsId }, READ)) as any;
    expect(out.total).toBe(120);
    expect(out.returned).toBe(50);
    expect(out.offset).toBe(0);
    expect(out.nextOffset).toBe(50);
    expect(out.items[0].payload).toBe('{"seq":0}');
    expect(out.items[49].payload).toBe('{"seq":49}');
  });

  it('passes offset and direction to the route', async () => {
    seedFrames(20);
    const out = (await runRouteTool(
      tool('get_websocket_messages'),
      { trafficId: wsId, direction: 'receive', offset: 5, limit: 3 },
      READ,
    )) as any;
    expect(out.total).toBe(10);
    expect(out.offset).toBe(5);
    expect(out.items.map((f: any) => f.payload)).toEqual(['{"seq":11}', '{"seq":13}', '{"seq":15}']);
    expect(out.items.every((f: any) => f.direction === 'receive')).toBe(true);
    expect(out.nextOffset).toBe(8);
  });

  it('clamps an oversized or negative limit and ends paging on the last page', async () => {
    seedFrames(WS_MAX_LIMIT + 30);
    const big = (await runRouteTool(tool('get_websocket_messages'), { trafficId: wsId, limit: 100_000 }, READ)) as any;
    expect(big.returned).toBe(WS_MAX_LIMIT);
    expect(big.nextOffset).toBe(WS_MAX_LIMIT);
    const neg = (await runRouteTool(tool('get_websocket_messages'), { trafficId: wsId, limit: -1 }, READ)) as any;
    expect(neg.returned).toBe(1);
    const last = (await runRouteTool(tool('get_websocket_messages'), { trafficId: wsId, offset: WS_MAX_LIMIT }, READ)) as any;
    expect(last.returned).toBe(30);
    expect(last.nextOffset).toBeNull();
  });

  it('caps each payload and stops the page before the result cut', async () => {
    seedFrames(WS_MAX_LIMIT, () => ({ payload: 'p'.repeat(100_000), payloadSize: 100_000 }));
    const out = (await runRouteTool(
      tool('get_websocket_messages'),
      { trafficId: wsId, limit: WS_MAX_LIMIT, payloadChars: 1_000_000 },
      READ,
    )) as any;
    expect(out.truncated).toBeUndefined();
    expect(out.items[0].payload).toContain('[truncated: showing 4000 of 100000 characters]');
    expect(out.stoppedForSize).toBe(true);
    expect(out.returned).toBeLessThan(WS_MAX_LIMIT);
    expect(out.nextOffset).toBe(out.returned);
    expect(JSON.stringify(out).length).toBeLessThan(60_000);
  });

  it('returns an empty page for an id with no frames', async () => {
    const out = (await runRouteTool(tool('get_websocket_messages'), { trafficId: 98765 }, READ)) as any;
    expect(out).toEqual({ items: [], total: 0, offset: 0, returned: 0, nextOffset: null });
  });

  it('refuses a caller without traffic read', async () => {
    await expect(runRouteTool(tool('get_websocket_messages'), { trafficId: wsId }, FRIDA_READ)).rejects.toThrow(
      /insufficient scope/,
    );
  });
});

describe('maskHeaders', () => {
  it('masks [name, value] pairs case-insensitively and keeps auth schemes', () => {
    const out = maskHeaders(
      JSON.stringify([
        ['authorization', `Basic ${FAKE_BEARER}`],
        ['PROXY-AUTHORIZATION', FAKE_BEARER],
        ['x-session-id', FAKE_COOKIE],
        ['accept', 'text/html'],
      ]),
    );
    expect(out).toEqual([
      ['authorization', `Basic ${MASKED_VALUE}`],
      ['PROXY-AUTHORIZATION', MASKED_VALUE],
      ['x-session-id', MASKED_VALUE],
      ['accept', 'text/html'],
    ]);
  });

  it('returns null for empty headers and a placeholder for anything that is not a header map', () => {
    expect(maskHeaders(null)).toBeNull();
    expect(maskHeaders('')).toBeNull();
    expect(maskHeaders('"just a string"')).toBe(UNREADABLE_HEADERS);
    expect(maskHeaders('[1,2]')).toBe(UNREADABLE_HEADERS);
  });

  it('cuts long plain values', () => {
    const out = maskHeaders(JSON.stringify({ 'X-Trace': 'a'.repeat(50) }), 10) as Record<string, string>;
    expect(out['X-Trace']).toBe(`${'a'.repeat(10)}[+40 chars]`);
  });
});
