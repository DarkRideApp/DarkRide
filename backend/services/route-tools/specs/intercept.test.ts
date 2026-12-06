import { describe, it, expect, beforeEach } from 'vitest';
import { clearEndpoints, getRegisteredEndpoints } from '../../../api/api-service';
import { registerInterceptLiveEndpoints } from '../../../api/intercept-live';
import { hold, resetHoldStore, setArmed, getArmed, type HoldResolution } from '../../intercept-hold-store';
import type { HeldFlow, InterceptArmedConfig } from '../../../../shared/types/websocket';
import type { ToolCaller } from '../../ai-tools';
import { runRouteTool, type RouteToolSpec } from '../dispatch';
import { INTERCEPT_TOOLS } from './intercept';

function caller(scopes: string[]): ToolCaller {
  return { userId: 3, username: 'tester', via: 'oauth', effectiveScopes: new Set(scopes) };
}
const MANAGE = caller(['core.traffic:manage', 'core.traffic:read']);
const READ = caller(['core.traffic:read']);

function tool(name: string): RouteToolSpec {
  const t = INTERCEPT_TOOLS.find((s) => s.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

let broadcasts: any[];
let synced: InterceptArmedConfig[];

function flow(over: Partial<HeldFlow> = {}): HeldFlow {
  return {
    flowId: 'f1',
    phase: 'request',
    deviceId: 'emulator-5554',
    sessionId: 4,
    method: 'POST',
    url: 'https://api.example.com/v1/cart',
    headers: { Authorization: 'Bearer real-token', Cookie: 'sid=s3cret; lang=en', 'Content-Type': 'application/json', 'X-Trace': 't-1' },
    body: '{"items":[1,2,3]}',
    statusCode: null,
    createdAt: Date.now(),
    ...over,
  };
}

/** Hold a flow the way the addon's hold route does, and keep the promise of its verdict. */
function holdFlow(f: HeldFlow): Promise<HoldResolution> {
  setArmed({ enabled: true });
  return hold(f, { timeoutMs: 60_000 });
}

beforeEach(() => {
  clearEndpoints();
  resetHoldStore();
  broadcasts = [];
  synced = [];
  registerInterceptLiveEndpoints((m) => broadcasts.push(m), (c) => synced.push(c));
});

describe('route coverage', () => {
  it('does not wrap the addon long-poll route', () => {
    expect(getRegisteredEndpoints().some((e) => e.method === 'POST' && e.path === '/v1/intercept/hold')).toBe(true);
    expect(INTERCEPT_TOOLS.map((t) => t.route)).not.toContain('/v1/intercept/hold');
  });
});

describe('list_held_flows', () => {
  it('masks secret headers, caps bodies and says when the flow auto-forwards', async () => {
    void holdFlow(flow({ body: 'b'.repeat(500) }));
    const out = await runRouteTool(tool('list_held_flows'), { maxBodyChars: 50 }, READ) as any[];
    expect(out).toHaveLength(1);
    expect(out[0].flowId).toBe('f1');
    expect(out[0].headers).toEqual({
      Authorization: 'Bearer ********',
      Cookie: 'sid=********; lang=********',
      'Content-Type': 'application/json',
      'X-Trace': 't-1',
    });
    expect(out[0].body).toContain('[truncated: showing 50 of 500 characters]');
    expect(out[0].bodyTotalChars).toBe(500);
    expect(out[0].autoForwardInMs).toBeGreaterThan(270_000);
    expect(JSON.stringify(out)).not.toMatch(/real-token|s3cret/);
  });

  it('masks Set-Cookie on a held response', async () => {
    void holdFlow(flow({ phase: 'response', statusCode: 200, headers: { 'Set-Cookie': 'sid=new; Path=/' } }));
    const out = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    expect(out[0].headers['Set-Cookie']).toBe('sid=********; Path=/');
  });

  it('is empty when nothing is held', async () => {
    expect(await runRouteTool(tool('list_held_flows'), {}, READ)).toEqual([]);
  });
});

describe('resolve_held_flow', () => {
  it('drops a flow', async () => {
    const verdict = holdFlow(flow());
    expect(await runRouteTool(tool('resolve_held_flow'), { flowId: 'f1', action: 'drop', modified: { url: 'x' } }, MANAGE)).toEqual({ flowId: 'f1', action: 'drop', resolved: true });
    expect(await verdict).toEqual({ action: 'drop' });
  });

  it('forwards unchanged when no edits are given', async () => {
    const verdict = holdFlow(flow());
    await runRouteTool(tool('resolve_held_flow'), { flowId: 'f1', action: 'forward' }, MANAGE);
    expect(await verdict).toEqual({ action: 'forward' });
  });

  it('restores masked header values copied back from list_held_flows', async () => {
    const verdict = holdFlow(flow());
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1',
      action: 'forward',
      modified: { headers: { ...shown.headers, 'X-Trace': 't-2' }, body: '{"items":[]}' },
    }, MANAGE);
    expect(await verdict).toEqual({
      action: 'forward',
      modified: {
        headers: { Authorization: 'Bearer real-token', Cookie: 'sid=s3cret; lang=en', 'Content-Type': 'application/json', 'X-Trace': 't-2' },
        body: '{"items":[]}',
      },
    });
  });

  it('keeps a header value the agent really changed, even a secret one', async () => {
    const verdict = holdFlow(flow());
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { headers: { Authorization: 'Bearer other' } },
    }, MANAGE);
    expect((await verdict).modified!.headers).toEqual({ Authorization: 'Bearer other' });
  });

  it('keeps the other cookies when the agent edits one', async () => {
    const verdict = holdFlow(flow());
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { headers: { Cookie: 'sid=********; lang=fr' } },
    }, MANAGE);
    expect((await verdict).modified!.headers).toEqual({ Cookie: 'sid=s3cret; lang=fr' });
  });

  it('refuses a forward that would send the mask placeholder, and leaves the flow held', async () => {
    holdFlow(flow());
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { headers: { Authorization: 'Token ********' } },
    }, MANAGE)).rejects.toThrow(/masked placeholder/);
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', setHeaders: { 'X-Api-Key': '********' },
    }, MANAGE)).rejects.toThrow(/masked placeholder/);
    expect(await runRouteTool(tool('list_held_flows'), {}, READ)).toHaveLength(1);
  });

  it('applies setHeaders and removeHeaders to the real headers', async () => {
    const verdict = holdFlow(flow());
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', setHeaders: { 'x-trace': 't-9', 'X-New': 'n' }, removeHeaders: ['cookie'], modified: { method: 'PUT' },
    }, MANAGE);
    expect(await verdict).toEqual({
      action: 'forward',
      modified: {
        method: 'PUT',
        headers: { Authorization: 'Bearer real-token', 'Content-Type': 'application/json', 'x-trace': 't-9', 'X-New': 'n' },
      },
    });
  });

  it('edits a held response status code', async () => {
    const verdict = holdFlow(flow({ phase: 'response', statusCode: 200 }));
    await runRouteTool(tool('resolve_held_flow'), { flowId: 'f1', action: 'forward', modified: { statusCode: 503, body: null } }, MANAGE);
    expect(await verdict).toEqual({ action: 'forward', modified: { statusCode: 503, body: null } });
  });

  it('refuses a body that is the truncated display copy', async () => {
    const verdict = holdFlow(flow({ body: 'b'.repeat(500) }));
    const [shown] = await runRouteTool(tool('list_held_flows'), { maxBodyChars: 50 }, READ) as any[];
    await expect(runRouteTool(tool('resolve_held_flow'), { flowId: 'f1', action: 'forward', modified: { body: shown.body } }, MANAGE))
      .rejects.toThrow(/truncated display copy/);
    // Still held, untouched.
    const still = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    expect(still.map((f) => f.flowId)).toEqual(['f1']);
    await runRouteTool(tool('resolve_held_flow'), { flowId: 'f1', action: 'forward' }, MANAGE);
    expect(await verdict).toEqual({ action: 'forward' });
  });

  it('404s on a flow that is no longer held', async () => {
    await expect(runRouteTool(tool('resolve_held_flow'), { flowId: 'gone', action: 'forward' }, MANAGE))
      .rejects.toThrow(/404 Flow is not held/);
  });

  it('refuses an invalid action through the route', async () => {
    void holdFlow(flow());
    await expect(runRouteTool(tool('resolve_held_flow'), { flowId: 'f1', action: 'pause' }, MANAGE))
      .rejects.toThrow(/400 action must be 'forward' or 'drop'/);
  });

  it('refuses a read-only caller and leaves the flow held', async () => {
    void holdFlow(flow());
    await expect(runRouteTool(tool('resolve_held_flow'), { flowId: 'f1', action: 'drop' }, READ))
      .rejects.toThrow(/missing core\.traffic:manage/);
    expect((await runRouteTool(tool('list_held_flows'), {}, READ) as any[]).length).toBe(1);
  });
});

describe('get_intercept_armed / set_intercept_armed', () => {
  it('reads the default config', async () => {
    expect(await runRouteTool(tool('get_intercept_armed'), {}, READ)).toMatchObject({ enabled: false, phases: ['request', 'response'] });
  });

  it('arms with rules and phases, syncs the addon file and broadcasts', async () => {
    const out = await runRouteTool(tool('set_intercept_armed'), {
      enabled: true,
      rules: [{ hostname: '*.example.com', path: '/v1/*' }, {}],
      phases: ['request'],
      matchHostname: 'ignored.example.com',
    }, MANAGE) as any;
    expect(out).toMatchObject({ enabled: true, phases: ['request'], rules: [{ hostname: '*.example.com', path: '/v1/*', method: null }] });
    expect(out.matchHostname).toBeNull();
    expect(getArmed().enabled).toBe(true);
    expect(synced).toHaveLength(1);
    expect(broadcasts.at(-1)).toMatchObject({ type: 'intercept-armed-changed' });
  });

  it('disarms', async () => {
    setArmed({ enabled: true });
    await runRouteTool(tool('set_intercept_armed'), { enabled: false }, MANAGE);
    expect(getArmed().enabled).toBe(false);
  });

  it('disarming forwards a flow that was already held', async () => {
    setArmed({ enabled: true });
    const pending: Promise<HoldResolution> = hold(flow({ flowId: 'held-on-disarm' }));
    await runRouteTool(tool('set_intercept_armed'), { enabled: false }, MANAGE);
    await expect(pending).resolves.toEqual({ action: 'forward' });
  });

  it('refuses a read-only caller', async () => {
    await expect(runRouteTool(tool('set_intercept_armed'), { enabled: true }, READ)).rejects.toThrow(/missing core\.traffic:manage/);
    expect(getArmed().enabled).toBe(false);
  });
});
