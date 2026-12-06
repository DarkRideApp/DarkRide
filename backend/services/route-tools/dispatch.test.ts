import { describe, it, expect, beforeEach } from 'vitest';
import { clearEndpoints, registerEndpoint } from '../../api/api-service';
import { AiToolRegistry, type ToolCaller } from '../ai-tools';
import { InsufficientScopeError, currentCaller, runWithCaller } from '../../auth/request-caller';
import { registerRouteTools, routeParams, runRouteTool, validatePathParam, type RouteToolSpec } from './dispatch';

function caller(scopes: string[], extra: Partial<ToolCaller> = {}): ToolCaller {
  return { userId: 3, username: 'tester', via: 'oauth', effectiveScopes: new Set(scopes), ...extra };
}

function spec(over: Partial<RouteToolSpec> = {}): RouteToolSpec {
  return {
    name: 'do_thing',
    description: 'Does a thing to a widget for the test suite, nothing more.',
    method: 'POST',
    route: '/v1/widgets/:widgetId/poke',
    requiredScope: 'core.widgets:manage',
    context: ['widgets'],
    inputSchema: {
      type: 'object',
      properties: { widgetId: { type: 'number' }, force: { type: 'boolean' }, note: { type: 'string' } },
      required: ['widgetId'],
    },
    query: ['force'],
    body: ['note'],
    mutates: true,
    ...over,
  };
}

const OK = caller(['core.widgets:manage']);

beforeEach(() => clearEndpoints());

describe('routeParams', () => {
  it('lists params in order', () => {
    expect(routeParams('/v1/a/:x/b/:yZ_1')).toEqual(['x', 'yZ_1']);
    expect(routeParams('/v1/a')).toEqual([]);
  });
});

describe('validatePathParam', () => {
  it.each([['12', '12'], [12, '12'], ['emulator-5554', 'emulator-5554'], ['com.example.app', 'com.example.app']])(
    'accepts %s',
    (v, out) => expect(validatePathParam('p', v)).toBe(out),
  );
  it.each([
    ['empty', ''],
    ['slash', 'a/b'],
    ['backslash', 'a\\b'],
    ['dot dot', '..'],
    ['dot', '.'],
    ['percent escape', '%2e%2e'],
    ['query', 'a?b'],
    ['fragment', 'a#b'],
    ['control char', 'a\u0000'],
    ['undefined', undefined],
    ['object', { a: 1 }],
    ['NaN', Number.NaN],
    ['too long', 'x'.repeat(300)],
  ])('rejects %s', (_l, v) => {
    expect(() => validatePathParam('p', v)).toThrow();
  });
});

describe('runRouteTool', () => {
  it('refuses without a caller', async () => {
    await expect(runRouteTool(spec(), { widgetId: 1 }, undefined)).rejects.toThrow(/only available over MCP/);
  });

  it('runs the handler with params, query, body and the caller as authUser', async () => {
    let seen: any;
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (req, res) => {
      seen = { params: req.params, query: req.query, body: req.body, user: (req as any).authUser, method: req.method, path: req.path };
      res.json({ success: true, data: { poked: req.params.widgetId } });
    }, { requires: ['core.widgets:manage'] });

    const out = await runRouteTool(spec(), { widgetId: 7, force: true, note: 'hi', ignored: 'x' }, OK);

    expect(out).toEqual({ poked: '7' });
    expect(seen.params).toEqual({ widgetId: '7' });
    expect(seen.query).toEqual({ force: 'true' });
    expect(seen.body).toEqual({ note: 'hi' });
    expect(seen.method).toBe('POST');
    expect(seen.path).toBe('/v1/widgets/7/poke');
    expect(seen.user.userId).toBe(3);
    expect(seen.user.effectiveScopes.has('core.widgets:manage')).toBe(true);
  });

  it('adds fixed query values and uses bodyFrom', async () => {
    let seen: any;
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (req, res) => {
      seen = { query: req.query, body: req.body };
      res.json({ ok: 1 });
    }, { requires: ['core.widgets:manage'] });
    await runRouteTool(
      spec({ fixedQuery: { async: 'true' }, bodyFrom: (a) => ({ nested: { note: a.note } }) }),
      { widgetId: 1, note: 'n' },
      OK,
    );
    expect(seen.query).toEqual({ async: 'true' });
    expect(seen.body).toEqual({ nested: { note: 'n' } });
  });

  it('returns a body that is not the success envelope as is', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (_req, res) => res.json({ ok: 1 }), { requires: ['core.widgets:manage'] });
    expect(await runRouteTool(spec(), { widgetId: 1 }, OK)).toEqual({ ok: 1 });
  });

  it('rejects a bad path param before the handler runs', async () => {
    let ran = false;
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (_req, res) => { ran = true; res.json({}); }, { requires: ['core.widgets:manage'] });
    await expect(runRouteTool(spec(), { widgetId: '../1' }, OK)).rejects.toThrow(/widgetId/);
    expect(ran).toBe(false);
  });

  it('refuses a caller without the route scope, naming what is missing', async () => {
    let ran = false;
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (_req, res) => { ran = true; res.json({}); }, { requires: ['core.widgets:manage'] });
    await expect(runRouteTool(spec(), { widgetId: 1 }, caller(['core.widgets:read']))).rejects.toThrow(/missing core\.widgets:manage/);
    expect(ran).toBe(false);
  });

  it('checks every scope the route requires, not only the listed one', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (_req, res) => res.json({}), { requires: ['core.widgets:manage', 'core.extra:x'] });
    await expect(runRouteTool(spec(), { widgetId: 1 }, OK)).rejects.toThrow(/core\.extra:x/);
  });

  it('refuses an unscoped route to an OAuth token without admin', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (_req, res) => res.json({}));
    await expect(runRouteTool(spec(), { widgetId: 1 }, OK)).rejects.toThrow(/insufficient scope/);
  });

  it('fails clearly when the route is not registered', async () => {
    await expect(runRouteTool(spec(), { widgetId: 1 }, OK)).rejects.toThrow(/not registered/);
  });

  it('only runs the exact method and pattern, never a different route', async () => {
    let ran = '';
    registerEndpoint('GET', '/v1/widgets/:widgetId/poke', (_req, res) => { ran = 'get'; res.json({}); }, { requires: ['core.widgets:manage'] });
    registerEndpoint('POST', '/v1/widgets/:id/poke', (_req, res) => { ran = 'other'; res.json({}); }, { requires: ['core.widgets:manage'] });
    await expect(runRouteTool(spec(), { widgetId: 1 }, OK)).rejects.toThrow(/not registered/);
    expect(ran).toBe('');
  });

  it('turns a 4xx answer into an error carrying the route message', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (_req, res) => res.status(404).json({ success: false, error: 'Widget not found' }), { requires: ['core.widgets:manage'] });
    await expect(runRouteTool(spec(), { widgetId: 1 }, OK)).rejects.toThrow('do_thing: 404 Widget not found');
  });

  it('turns a thrown handler into a 500 error', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', () => { throw new Error('boom'); }, { requires: ['core.widgets:manage'] });
    await expect(runRouteTool(spec(), { widgetId: 1 }, OK)).rejects.toThrow('do_thing: 500 boom');
  });

  it('runs the handler with the caller recorded for the async chain', async () => {
    let seen: any;
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', async (_req, res) => {
      await Promise.resolve();
      seen = currentCaller();
      res.json({});
    }, { requires: ['core.widgets:manage'] });
    await runWithCaller(undefined, () => runRouteTool(spec(), { widgetId: 1 }, OK));
    expect(seen?.userId).toBe(3);
  });

  it('maps a handler InsufficientScopeError to 403, as the HTTP wrapper does', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', () => { throw new InsufficientScopeError(); }, { requires: ['core.widgets:manage'] });
    await expect(runRouteTool(spec(), { widgetId: 1 }, OK)).rejects.toThrow(/do_thing: 403/);
  });

  it('does not build the body for a caller the route refuses', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (_req, res) => res.json({}), { requires: ['core.widgets:manage'] });
    let built = false;
    await expect(
      runRouteTool(spec({ bodyFrom: () => { built = true; return {}; } }), { widgetId: 1 }, caller(['core.widgets:read'])),
    ).rejects.toThrow(/insufficient scope/);
    expect(built).toBe(false);
  });

  it('fails loudly on a handler that streams a file', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (_req, res) => { (res as any).sendFile('/etc/hosts'); }, { requires: ['core.widgets:manage'] });
    await expect(runRouteTool(spec(), { widgetId: 1 }, OK)).rejects.toThrow(/sendFile\(\) is not supported by do_thing/);
  });

  it('says do NOT retry when a state-changing call times out', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', () => new Promise<void>(() => {}), { requires: ['core.widgets:manage'] });
    await expect(runRouteTool(spec({ timeoutMs: 20, onTimeout: 'Check get_widget.' }), { widgetId: 1 }, OK))
      .rejects.toThrow(/still running.*do NOT call do_thing again.*Check get_widget\./);
  });

  it('says retry is safe when a read times out', async () => {
    registerEndpoint('GET', '/v1/widgets/:widgetId/poke', () => new Promise<void>(() => {}), { requires: ['core.widgets:read'] });
    await expect(
      runRouteTool(spec({ method: 'GET', mutates: false, requiredScope: 'core.widgets:read', timeoutMs: 20 }), { widgetId: 1 }, caller(['core.widgets:read'])),
    ).rejects.toThrow(/safe to try again/);
  });

  it('says retry is safe when a read-only POST times out', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', () => new Promise<void>(() => {}), { requires: ['core.widgets:manage'] });
    await expect(runRouteTool(spec({ readOnly: true, timeoutMs: 20 }), { widgetId: 1 }, OK)).rejects.toThrow(/safe to try again/);
  });

  it('applies shape, then cuts an oversize result', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (_req, res) => res.json({ success: true, data: { secret: 's', text: 'y'.repeat(500) } }), { requires: ['core.widgets:manage'] });
    const out = await runRouteTool(
      spec({ maxChars: 100, shape: (d: any) => ({ text: d.text }) }),
      { widgetId: 1 },
      OK,
    ) as any;
    expect(out.truncated).toBe(true);
    expect(out.totalChars).toBeGreaterThan(500);
    expect(out.data).not.toContain('secret');
  });
});

describe('registerRouteTools', () => {
  it('registers MCP-only, attended-only tools under the spec scope', async () => {
    registerEndpoint('POST', '/v1/widgets/:widgetId/poke', (_req, res) => res.json({ success: true, data: 1 }), { requires: ['core.widgets:manage'] });
    const registry = new AiToolRegistry();
    registerRouteTools(registry, [spec()]);

    expect(registry.requiresConfirmation('do_thing')).toBe(true);
    expect(registry.getToolDefinitionsForContextsForUser(['widgets']).map((t) => t.name)).not.toContain('do_thing');
    const mcp = registry.getToolDefinitionsForContextsForUser(['widgets'], OK.effectiveScopes, undefined, false, true);
    expect(mcp.map((t) => t.name)).toContain('do_thing');
    expect(mcp.find((t) => t.name === 'do_thing')!.description).toMatch(/^MCP only\./);
    // Without the scope, MCP does not list it either.
    expect(registry.getToolDefinitionsForContextsForUser(['widgets'], new Set(), undefined, false, true).map((t) => t.name)).not.toContain('do_thing');

    await expect(registry.executeTool('do_thing', { widgetId: 1 })).rejects.toThrow(/only available over MCP/);
    await expect(registry.executeTool('do_thing', { widgetId: 1 }, OK.effectiveScopes, true, OK)).rejects.toThrow(/unattended/);
    expect(await registry.executeTool('do_thing', { widgetId: 1 }, OK.effectiveScopes, undefined, OK, false)).toBe(1);
  });
});
