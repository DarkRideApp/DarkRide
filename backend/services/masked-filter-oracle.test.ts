import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as schema from '../db/schema';
import { AiToolRegistry, type ToolCaller } from './ai-tools';
import { registerAllTools } from './ai-tool-definitions';
import { createTestDb } from '../test-utils/create-test-db';
import { MASKED_VALUE } from './secret-masking';
import { clearEndpoints, getRegisteredEndpoints } from '../api/api-service';
import { registerSavedTrafficEndpoints } from '../api/saved-traffic';
import { SavedTrafficStore } from './saved-traffic-store';
import { runRouteTool, type RouteToolSpec } from './route-tools/dispatch';
import { TRAFFIC_TOOLS } from './route-tools/specs/traffic';
import { buildRequest, runHandler } from './in-process-route';
import { MASKED_SCAN_BUDGET } from './masked-url-filter';
import { INTERCEPT_TOOLS } from './route-tools/specs/intercept';
import { agentPathGlobRefusal } from './intercept-rule-policy';

/**
 * The traffic tools show URLs with secret values masked. Their filters must
 * not be able to tell a right guess at a masked value from a wrong one, or a
 * caller could read the value back one character at a time. Likewise an
 * agent-made intercept rule may not test live header values or body text.
 */

vi.mock('./frida-bridge', () => ({ callFridaBridge: vi.fn() }));
const mockSync = vi.fn();
vi.mock('./intercept-config-writer', () => ({ syncInterceptConfig: (...a: unknown[]) => mockSync(...a) }));
vi.mock('../websocket/index', () => ({ broadcastToAll: vi.fn() }));

// Obviously fake values.
const QUERY_SECRET = 'q9Fake7Token3Value5abcdX'; // 24 chars, under a secret-named parameter
const SHAPED_SECRET = 'fakeTokenShapedValue0123456789abcdef'; // token-shaped, under a plain name
const USER_SECRET = 'fakeuserpass42';
const JWT = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJmYWtlIn0.fakesig';
const SECRETS = [QUERY_SECRET, SHAPED_SECRET, USER_SECRET, JWT];

const URLS = [
  `https://api.example.com/v1/me?access_token=${QUERY_SECRET}&lang=en`,
  `https://api.example.com/v1/feed?cursor=${SHAPED_SECRET}&lang=en`,
  `https://bob:${USER_SECRET}@files.example.com/v1/list`,
  `https://api.example.com/v1/reset/${JWT}/confirm`,
];

/** Guesses at the first characters of each secret, right and wrong, as LIKE and regex filters. */
const PROBES: { right: string; wrong: string }[] = [
  { right: `access_token=${QUERY_SECRET.slice(0, 5)}`, wrong: 'access_token=zzzzz' },
  { right: `cursor=${SHAPED_SECRET.slice(0, 5)}`, wrong: 'cursor=zzzzz' },
  { right: `bob:${USER_SECRET.slice(0, 5)}`, wrong: 'bob:zzzzz' },
  { right: `reset/${JWT.slice(0, 5)}`, wrong: 'reset/zzzzz' },
];

function expectNoSecrets(out: unknown): void {
  const text = JSON.stringify(out) ?? '';
  for (const s of SECRETS) expect(text).not.toContain(s);
}

describe('agent traffic search tools match the masked URL', () => {
  let registry: AiToolRegistry;

  beforeEach(() => {
    const db = createTestDb();
    registry = new AiToolRegistry();
    registerAllTools(registry, db as any, {});
    db.insert(schema.automationSessions).values({
      id: 1, status: 'success', triggerType: 'manual', startedAt: new Date(),
    }).run();
    for (const url of URLS) {
      db.insert(schema.capturedTraffic).values({
        sessionId: 1, requestMethod: 'GET', requestUrl: url, responseStatus: 200, capturedAt: new Date(),
      }).run();
    }
  });

  const TOOLS: [string, (pattern: string) => Record<string, unknown>][] = [
    ['search_traffic urlPattern', (p) => ({ urlPattern: `%${p}%` })],
    ['search_traffic hostname', (p) => ({ hostname: `%${p}%` })],
    ['search_traffic path', (p) => ({ path: `%${p}%` })],
    ['query_session_traffic', (p) => ({ sessionId: 1, urlPattern: `%${p}%` })],
    ['search_api_traffic', (p) => ({ search: p })],
  ];

  for (const [label, args] of TOOLS) {
    const name = label.split(' ')[0];

    it(`${label}: a right prefix of a masked value gives the same answer as a wrong one`, async () => {
      for (const { right, wrong } of PROBES) {
        const r = await registry.executeTool(name, args(right));
        const w = await registry.executeTool(name, args(wrong));
        expect(r, `${label} ${right}`).toEqual(w);
        expect(r).toEqual([]);
      }
    });

    it(`${label}: still finds rows by what it shows, masked values included`, async () => {
      const byName = await registry.executeTool(name, args('access_token'));
      expect(byName).toHaveLength(1);
      expect(byName[0].requestUrl).toBe(`https://api.example.com/v1/me?access_token=${MASKED_VALUE}&lang=en`);
      const byMask = await registry.executeTool(name, args(`access_token=${MASKED_VALUE}&lang`));
      expect(byMask).toHaveLength(1);
      const all = await registry.executeTool(name, args('example.com'));
      expect(all).toHaveLength(4);
      expectNoSecrets(all);
    });
  }

  it('search_traffic: the URL filters combine with method, status and limit', async () => {
    expect(await registry.executeTool('search_traffic', { urlPattern: '%lang=en%', limit: 1 })).toHaveLength(1);
    expect(await registry.executeTool('search_traffic', { urlPattern: '%lang=en%', method: 'POST' })).toEqual([]);
    expect(await registry.executeTool('search_traffic', { urlPattern: '%lang=en%', statusCode: 200 })).toHaveLength(2);
    const both = await registry.executeTool('search_traffic', { hostname: '%api.example.com%', path: '%/v1/me%' });
    expect(both).toHaveLength(1);
  });
});

describe('saved traffic tools match the masked URL', () => {
  const READ: ToolCaller = { userId: 3, username: 'tester', via: 'oauth', effectiveScopes: new Set(['core.traffic:read']) };
  const tool = (name: string): RouteToolSpec => TRAFFIC_TOOLS.find((t) => t.name === name)!;

  beforeEach(() => {
    clearEndpoints();
    const db = createTestDb();
    registerSavedTrafficEndpoints(new SavedTrafficStore(db as any), db as any);
    for (const url of URLS) {
      db.insert(schema.savedTraffic).values({ url, method: 'GET', savedAt: new Date() }).run();
    }
  });

  async function answer(name: string, url: string): Promise<unknown> {
    try {
      return await runRouteTool(tool(name), { url }, READ);
    } catch (err) {
      return `error: ${(err as Error).message}`;
    }
  }

  for (const name of ['list_saved_traffic', 'get_latest_saved_traffic']) {
    it(`${name}: a right regex prefix of a masked value gives the same answer as a wrong one`, async () => {
      for (const { right, wrong } of PROBES) {
        const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const r = await answer(name, esc(right));
        const w = await answer(name, esc(wrong));
        expect(r, `${name} ${right}`).toEqual(w);
        expect(String(r)).toMatch(/404 No matching saved traffic/);
      }
    });

    it(`${name}: still finds entries by what it shows`, async () => {
      const out = (await runRouteTool(tool(name), { url: `access_token=\\*{8}&lang` }, READ)) as any;
      const entry = name === 'list_saved_traffic' ? out.items[0] : out;
      expect(entry.url).toBe(`https://api.example.com/v1/me?access_token=${MASKED_VALUE}&lang=en`);
      // The masked text itself works through the plain-substring fallback too.
      const plain = (await runRouteTool(tool(name), { url: `access_token=${MASKED_VALUE}` }, READ)) as any;
      expect(name === 'list_saved_traffic' ? plain.total : 1).toBe(1);
      expectNoSecrets(out);
    });
  }

  it('a caller cannot turn masked matching off through the tool input', async () => {
    const out = await answer('list_saved_traffic', `access_token=${QUERY_SECRET.slice(0, 5)}`);
    expect(String(out)).toMatch(/404/);
    const spec = { ...tool('list_saved_traffic'), query: ['url', 'match'] };
    await expect(runRouteTool(spec, { url: `access_token=${QUERY_SECRET.slice(0, 5)}`, match: 'raw' }, READ))
      .rejects.toThrow(/404/);
  });

  it('the REST route still matches the stored URL for the UI', async () => {
    const ep = getRegisteredEndpoints().find((e) => e.method === 'GET' && e.path === '/v1/traffic/saved')!;
    const req = buildRequest({
      method: 'GET', path: '/v1/traffic/saved', params: {},
      query: { url: `access_token=${QUERY_SECRET.slice(0, 5)}` },
      caller: { userId: 1, username: 'ui', via: 'session', effectiveScopes: new Set(['core.traffic:read']) },
    });
    const outcome = await runHandler(ep.handler as any, req, 5000, 'test');
    expect(outcome.kind === 'done' && outcome.status).toBe(200);
  });
});

describe('agent intercept-rule tools refuse value and body matchers', () => {
  let registry: AiToolRegistry;
  let db: ReturnType<typeof createTestDb>;

  beforeEach(() => {
    db = createTestDb();
    registry = new AiToolRegistry();
    registerAllTools(registry, db as any, {});
    mockSync.mockReset();
  });

  const base = { name: 'probe', matchHostname: 'api.example.com', phase: 'request', actions: [{ type: 'set_header', name: 'X-Probe', value: '1' }] };

  it('create_intercept_rule refuses a header value glob and saves nothing', async () => {
    await expect(registry.executeTool('create_intercept_rule', { ...base, matchHeader: 'Authorization: Bearer a*' }))
      .rejects.toThrow(/header name only/);
    await expect(registry.executeTool('create_intercept_rule', { ...base, matchHeader: 'X-Trace: 1' }))
      .rejects.toThrow(/header name only/);
    expect(db.select().from(schema.interceptRules).all()).toHaveLength(0);
    expect(mockSync).not.toHaveBeenCalled();
  });

  it('create_intercept_rule refuses a body matcher and saves nothing', async () => {
    await expect(registry.executeTool('create_intercept_rule', { ...base, matchBody: '"password":"a' }))
      .rejects.toThrow(/matchBody/);
    expect(db.select().from(schema.interceptRules).all()).toHaveLength(0);
    expect(mockSync).not.toHaveBeenCalled();
  });

  it('create_intercept_rule still takes a header name (presence check)', async () => {
    const rule = await registry.executeTool('create_intercept_rule', { ...base, matchHeader: 'Authorization' });
    expect(rule.matchHeader).toBe('Authorization');
    expect(mockSync).toHaveBeenCalledTimes(1);
  });

  it('update_intercept_rule refuses the same matchers and leaves the rule as it was', async () => {
    const rule = await registry.executeTool('create_intercept_rule', base);
    mockSync.mockReset();
    await expect(registry.executeTool('update_intercept_rule', { id: rule.id, matchHeader: 'Cookie: sid=a*' }))
      .rejects.toThrow(/header name only/);
    await expect(registry.executeTool('update_intercept_rule', { id: rule.id, matchBody: 'token=' }))
      .rejects.toThrow(/matchBody/);
    const stored = db.select().from(schema.interceptRules).all()[0];
    expect(stored.matchHeader).toBeNull();
    expect(stored.matchBody).toBeNull();
    expect(mockSync).not.toHaveBeenCalled();
    const cleared = await registry.executeTool('update_intercept_rule', { id: rule.id, matchBody: '', matchHeader: 'X-Trace' });
    expect(cleared.matchHeader).toBe('X-Trace');
  });
});

describe('agent path globs cannot test a guess inside a segment', () => {
  it('allows whole-segment wildcards and refuses partial ones, ? and [', () => {
    for (const ok of ['/v1/*/confirm', '/v1/orders/*', '/v1/items', '*', undefined, null, '']) {
      expect(agentPathGlobRefusal(ok, 'matchPath'), String(ok)).toBeNull();
    }
    for (const bad of ['/v1/reset/eyJh*', '/v1/reset/*Jh', '/v1/a*b/c', '/v1/re?et', '/v1/[a-z]', '/v1/me?access_token=ab*', '/v1/*?x=1', 42]) {
      expect(agentPathGlobRefusal(bad, 'matchPath'), String(bad)).not.toBeNull();
    }
  });

  let registry: AiToolRegistry;
  let db: ReturnType<typeof createTestDb>;
  beforeEach(() => {
    db = createTestDb();
    registry = new AiToolRegistry();
    registerAllTools(registry, db as any, {});
    mockSync.mockReset();
  });
  const base = { name: 'probe', matchHostname: 'api.example.com', phase: 'request', actions: [] };

  it('create and update refuse a prefix guess on a path or query token', async () => {
    for (const matchPath of ['/v1/reset/eyJhbG*', '/v1/me?access_token=q9F*']) {
      await expect(registry.executeTool('create_intercept_rule', { ...base, matchPath })).rejects.toThrow(/matchPath/);
    }
    expect(db.select().from(schema.interceptRules).all()).toHaveLength(0);
    const rule = await registry.executeTool('create_intercept_rule', { ...base, matchPath: '/v1/reset/*' });
    await expect(registry.executeTool('update_intercept_rule', { id: rule.id, matchPath: '/v1/reset/eyJ*' })).rejects.toThrow(/matchPath/);
    expect(db.select().from(schema.interceptRules).all()[0].matchPath).toBe('/v1/reset/*');
  });

  it('refuses matchers of the wrong type', async () => {
    await expect(registry.executeTool('create_intercept_rule', { ...base, matchBody: 482913 })).rejects.toThrow(/matchBody/);
    await expect(registry.executeTool('create_intercept_rule', { ...base, matchBody: { a: 1 } })).rejects.toThrow(/matchBody/);
    await expect(registry.executeTool('create_intercept_rule', { ...base, matchHeader: ['Authorization: x'] })).rejects.toThrow(/matchHeader/);
    await expect(registry.executeTool('create_intercept_rule', { ...base, matchPath: 7 })).rejects.toThrow(/matchPath/);
    await expect(registry.executeTool('create_intercept_rule', { ...base, matchHostname: 7 })).rejects.toThrow(/matchHostname/);
    expect(db.select().from(schema.interceptRules).all()).toHaveLength(0);
  });

  it('refuses to change or toggle a UI rule with a header-value or body matcher', async () => {
    const now = new Date();
    for (const m of [{ matchHeader: 'Authorization: Bearer x*' }, { matchBody: 'password' }]) {
      const id = Number(db.insert(schema.interceptRules).values({
        name: 'ui', matchHostname: 'api.example.com', phase: 'request', actions: '[]', enabled: false, priority: 0, createdAt: now, updatedAt: now, ...m,
      }).run().lastInsertRowid);
      await expect(registry.executeTool('update_intercept_rule', { id, actions: [{ type: 'set_header', name: 'X', value: '1' }] }))
        .rejects.toThrow(/only a signed-in user/);
      await expect(registry.executeTool('toggle_intercept_rule', { id })).rejects.toThrow(/only a signed-in user/);
      expect(db.select().from(schema.interceptRules).all().find((r) => r.id === id)!.enabled).toBe(false);
    }
    expect(mockSync).not.toHaveBeenCalled();
  });

  it('set_intercept_armed refuses a partial-segment path (the dispatcher builds the body before calling the route)', async () => {
    const spec = INTERCEPT_TOOLS.find((t) => t.name === 'set_intercept_armed')!;
    expect(() => spec.bodyFrom!({ enabled: true, rules: [{ path: '/v1/reset/eyJh*' }] })).toThrow(/rules\[0\]\.path/);
    expect(() => spec.bodyFrom!({ enabled: true, rules: [{ path: '/v1/x?y' }] })).toThrow(/rules\[0\]\.path/);
    expect(spec.bodyFrom!({ enabled: true, rules: [{ path: '/v1/reset/*' }], extra: 1 }))
      .toEqual({ enabled: true, rules: [{ path: '/v1/reset/*' }] });
  });
});

describe('masked URL scans stop on their budget', () => {
  let registry: AiToolRegistry;
  const saved = { ...MASKED_SCAN_BUDGET };
  beforeEach(() => {
    const db = createTestDb();
    registry = new AiToolRegistry();
    registerAllTools(registry, db as any, {});
    db.insert(schema.automationSessions).values({ id: 1, status: 'success', triggerType: 'manual', startedAt: new Date() }).run();
    for (let i = 1; i <= 2500; i++) {
      db.insert(schema.capturedTraffic).values({
        sessionId: 1, requestMethod: 'GET', requestUrl: `https://api.example.com/v1/items/${i}${i === 3 ? '?target=1' : ''}`,
        responseStatus: 200, capturedAt: new Date(),
      }).run();
    }
    MASKED_SCAN_BUDGET.maxRows = 1000;
  });
  afterEach(() => Object.assign(MASKED_SCAN_BUDGET, saved));

  for (const [name, args] of [
    ['search_traffic', { urlPattern: '%target%' }],
    ['query_session_traffic', { sessionId: 1, urlPattern: '%target%' }],
    ['search_api_traffic', { search: 'target' }],
  ] as const) {
    it(`${name} answers scanTruncated with a place to continue, and beforeId continues`, async () => {
      const first = await registry.executeTool(name, args);
      expect(first).toMatchObject({ items: [], scanTruncated: true, scannedThroughId: 1501 });
      const second = await registry.executeTool(name, { ...args, beforeId: first.scannedThroughId });
      expect(second).toMatchObject({ scanTruncated: true, scannedThroughId: 501 });
      const third = await registry.executeTool(name, { ...args, beforeId: second.scannedThroughId });
      expect(Array.isArray(third)).toBe(true);
      expect(third.map((r: any) => r.id)).toEqual([3]);
    });
  }

  it('list_saved_traffic says when its masked match stopped early', async () => {
    clearEndpoints();
    const db = createTestDb();
    registerSavedTrafficEndpoints(new SavedTrafficStore(db as any), db as any);
    for (let i = 1; i <= 1200; i++) db.insert(schema.savedTraffic).values({ url: `https://api.example.com/v1/s/${i}`, method: 'GET', savedAt: new Date(i * 1000) }).run();
    const READ: ToolCaller = { userId: 3, username: 't', via: 'oauth', effectiveScopes: new Set(['core.traffic:read']) };
    const out = (await runRouteTool(TRAFFIC_TOOLS.find((t) => t.name === 'list_saved_traffic')!, { url: 'v1/s/' }, READ)) as any;
    expect(out.scanTruncated).toBe(true);
    expect(out.total).toBe(1000);
  });
});
