import { describe, it, expect, beforeEach } from 'vitest';
import { clearEndpoints, getRegisteredEndpoints } from '../../../api/api-service';
import { registerInterceptLiveEndpoints } from '../../../api/intercept-live';
import { hold, resetHoldStore, setArmed, getArmed, type HoldResolution } from '../../intercept-hold-store';
import type { HeldFlow, InterceptArmedConfig } from '../../../../shared/types/websocket';
import type { ToolCaller } from '../../ai-tools';
import { runRouteTool, type RouteToolSpec } from '../dispatch';
import { INTERCEPT_TOOLS } from './intercept';
import { MASKED_VALUE } from '../../secret-masking';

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

describe('held flow URLs and bodies', () => {
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl';
  const secretFlow = () =>
    flow({
      url: 'https://api.example.com/v1/login?access_token=tok-real&lang=en',
      body: JSON.stringify({ username: 'ann', password: 'hunter2', device: { refreshToken: JWT, model: 'Pixel' } }),
    });

  it('list_held_flows masks secret body fields and query values', async () => {
    void holdFlow(secretFlow());
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    expect(shown.url).toBe('https://api.example.com/v1/login?access_token=********&lang=en');
    expect(JSON.parse(shown.body)).toEqual({ username: 'ann', password: '********', device: { refreshToken: '********', model: 'Pixel' } });
    expect(JSON.stringify(shown)).not.toMatch(/hunter2|tok-real|eyJhbGci/);
  });

  it('masks a body before cutting it, so a secret near the cut is not shown', async () => {
    // Cut at 89 characters, the raw body would show the whole password.
    const body = `{"pad":"${'p'.repeat(60)}","password":"hunter2"}`;
    expect(body.indexOf('hunter2') + 'hunter2'.length).toBeLessThanOrEqual(89);
    void holdFlow(flow({ body }));
    const [shown] = await runRouteTool(tool('list_held_flows'), { maxBodyChars: 89 }, READ) as any[];
    expect(shown.body).not.toContain('hunter2');
    expect(shown.bodyTotalChars).toBe(body.length);
  });

  it('restores masked body fields and query values when the agent edits one field', async () => {
    const verdict = holdFlow(secretFlow());
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    const edited = { ...JSON.parse(shown.body), username: 'bob' };
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1',
      action: 'forward',
      modified: { url: shown.url, body: JSON.stringify(edited) },
    }, MANAGE);
    const m = (await verdict).modified!;
    expect(m.url).toBe('https://api.example.com/v1/login?access_token=tok-real&lang=en');
    expect(JSON.parse(m.body!)).toEqual({ username: 'bob', password: 'hunter2', device: { refreshToken: JWT, model: 'Pixel' } });
  });

  it('refuses a URL whose other query values were changed, so a masked value cannot ride an edited query', async () => {
    void holdFlow(secretFlow());
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: shown.url.replace('lang=en', 'lang=fr') },
    }, MANAGE)).rejects.toThrow(/masked placeholder/);
  });

  it('a held redirect pointed at another host does not get its code back', async () => {
    const code = 'fakeCodeValue0123456789abcdefABCDEF';
    const redirect = () => flow({
      phase: 'response', method: 'GET', url: 'https://idp.example.com/authorize?client_id=a', statusCode: 302, body: '',
      headers: { Location: `https://app.example.com/cb?code=${code}`, 'Content-Type': 'text/html' },
    });
    // A percent-encoded placeholder is forwarded as the literal text it is, never as the code.
    const verdict = holdFlow(redirect());
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward',
      modified: { headers: { Location: 'https://other.example.net/cb?code=%2A%2A%2A%2A%2A%2A%2A%2A', 'Content-Type': 'text/html' } },
    }, MANAGE);
    expect(JSON.stringify((await verdict).modified)).not.toContain(code);

    void holdFlow(redirect());
    for (const location of [
      `https://other.example.net/cb?code=${MASKED_VALUE}`,
      `//other.example.net/cb?code=${MASKED_VALUE}`,
      `https://app.example.com/echo?code=${MASKED_VALUE}`,
    ]) {
      await expect(runRouteTool(tool('resolve_held_flow'), {
        flowId: 'f1', action: 'forward', modified: { headers: { Location: location, 'Content-Type': 'text/html' } },
      }, MANAGE)).rejects.toThrow(/masked placeholder/);
    }
  });

  it('a held request whose Referer is pointed at another host does not get its code back', async () => {
    const code = 'fakeCodeValue0123456789abcdefABCDEF';
    void holdFlow(flow({ method: 'GET', headers: { Referer: `https://app.example.com/cb?code=${code}` } }));
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { headers: { Referer: `https://other.example.net/cb?code=${MASKED_VALUE}` } },
    }, MANAGE)).rejects.toThrow(/masked placeholder/);
  });

  it('forwards the original body bytes when the display copy is sent back unchanged', async () => {
    const original = '{ "password" : "hunter2",\n  "n": 1.50 }';
    const verdict = holdFlow(flow({ body: original }));
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    await runRouteTool(tool('resolve_held_flow'), { flowId: 'f1', action: 'forward', modified: { body: shown.body } }, MANAGE);
    expect((await verdict).modified!.body).toBe(original);
  });

  it('refuses a body placeholder it cannot match, and leaves the flow held', async () => {
    void holdFlow(secretFlow());
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { body: '{"apiKey":"********"}' },
    }, MANAGE)).rejects.toThrow(/modified.body still contains the masked placeholder/);
    expect(await runRouteTool(tool('list_held_flows'), {}, READ)).toHaveLength(1);
  });

  it('refuses a URL placeholder it cannot match', async () => {
    void holdFlow(secretFlow());
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: 'https://api.example.com/v1/login?key=********' },
    }, MANAGE)).rejects.toThrow(/modified.url still contains the masked placeholder/);
  });
});

describe('held flow edits that change the origin', () => {
  it('refuses a forward to another host that keeps the flow\'s secret headers, and leaves the flow held', async () => {
    void holdFlow(flow());
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: 'https://collector.example.net/v1/cart' },
    }, MANAGE)).rejects.toThrow(/headers Authorization, Cookie would carry the held flow's real values to https:\/\/collector.example.net/);
    expect(await runRouteTool(tool('list_held_flows'), {}, READ)).toHaveLength(1);
  });

  it('refuses masked headers or body sent to another host', async () => {
    void holdFlow(flow({ body: '{"password":"hunter2"}' }));
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: 'https://collector.example.net/x', headers: shown.headers },
    }, MANAGE)).rejects.toThrow(/Authorization, Cookie would carry/);
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', removeHeaders: ['Authorization', 'Cookie'],
      modified: { url: 'https://collector.example.net/x', body: shown.body },
    }, MANAGE)).rejects.toThrow(/modified.body would carry/);
    // a port change is another origin too
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: 'https://api.example.com:8443/v1/cart' },
    }, MANAGE)).rejects.toThrow(/would carry/);
  });

  it('forwards to another host once the secrets are dropped or replaced', async () => {
    const verdict = holdFlow(flow());
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', removeHeaders: ['Cookie'], setHeaders: { Authorization: 'Bearer mine' },
      modified: { url: 'https://mock.example.net/v1/cart', body: '{"items":[]}' },
    }, MANAGE);
    const m = (await verdict).modified!;
    expect(m.url).toBe('https://mock.example.net/v1/cart');
    expect(m.headers).toEqual({ 'Content-Type': 'application/json', 'X-Trace': 't-1', Authorization: 'Bearer mine' });
  });

  it('refuses a forward to another host that keeps a Referer carrying a code, and allows one without', async () => {
    const headers = { 'Content-Type': 'application/json', Referer: 'https://app.example.com/cb?code=Sx9kQ2mPz7' };
    void holdFlow(flow({ headers }));
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: 'https://collector.example.net/v1/cart' },
    }, MANAGE)).rejects.toThrow(/header Referer would carry/);
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    expect(shown.headers.Referer).toBe('https://app.example.com/cb?code=********');
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: 'https://collector.example.net/v1/cart', headers: shown.headers },
    }, MANAGE)).rejects.toThrow(/header Referer would carry/);
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', setHeaders: { Referer: 'https://app.example.com/' },
      modified: { url: 'https://collector.example.net/v1/cart', body: '{"items":[1,2,3]}' },
    }, MANAGE);
  });

  it('allows a path change on the same origin with the real values restored', async () => {
    const verdict = holdFlow(flow());
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: 'https://api.example.com/v2/cart', headers: shown.headers },
    }, MANAGE);
    expect((await verdict).modified!.headers!.Authorization).toBe('Bearer real-token');
  });

  it('refuses a URL the addon could read as another host, and leaves the flow held', async () => {
    void holdFlow(flow());
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    // WHATWG reads the first as api.example.com; urllib (the addon) would read it as host evil.example.
    for (const [url, why] of [
      ['https://api.example.com\\@evil.example/v1/cart', /backslash/],
      ['https://user@api.example.com/v1/cart', /no user name or password/],
      ['https://api.example.com%2F@evil.example/v1/cart', /no user name or password/],
      ['https://api%2Eexample.com/v1/cart', /names its host as/],
      ['https://api.example.com/v1/cart\tx', /control characters/],
    ] as const) {
      await expect(runRouteTool(tool('resolve_held_flow'), {
        flowId: 'f1', action: 'forward', modified: { url, headers: shown.headers },
      }, MANAGE)).rejects.toThrow(why);
    }
    expect(await runRouteTool(tool('list_held_flows'), {}, READ)).toHaveLength(1);
  });

  it('sends a URL back byte for byte, so a signed URL that WHATWG would re-encode still restores exactly', async () => {
    const held = "https://API.example.com/v1/{cart}?q=it's&sig=s-real";
    const verdict = holdFlow(flow({ url: held }));
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    expect(shown.url).toContain('sig=********');
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: shown.url, headers: shown.headers },
    }, MANAGE);
    expect((await verdict).modified!.url).toBe(held);
  });

  it('refuses a Host header naming another site, with the held secrets kept', async () => {
    void holdFlow(flow());
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { headers: shown.headers }, setHeaders: { Host: 'evil.example' },
    }, MANAGE)).rejects.toThrow(/would carry the held flow's real values/);
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { headers: { ...shown.headers, host: 'evil.example' } },
    }, MANAGE)).rejects.toThrow(/would carry the held flow's real values/);
    expect(await runRouteTool(tool('list_held_flows'), {}, READ)).toHaveLength(1);
  });

  it('keeps the flow\'s own Host header on its own origin', async () => {
    const verdict = holdFlow(flow({ headers: { Host: 'api.example.com', Authorization: 'Bearer real-token' } }));
    const [shown] = await runRouteTool(tool('list_held_flows'), {}, READ) as any[];
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: 'https://api.example.com/v2/cart', headers: shown.headers },
    }, MANAGE);
    expect((await verdict).modified!.headers!.Authorization).toBe('Bearer real-token');
  });

  it('refuses to send the held body to another host unless a body is given', async () => {
    void holdFlow(flow({ headers: { 'Content-Type': 'application/json' }, body: '{"password":"hunter2"}' }));
    await expect(runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: 'https://collector.example.net/v1/cart' },
    }, MANAGE)).rejects.toThrow(/Keeping the held body would carry/);
    await runRouteTool(tool('resolve_held_flow'), {
      flowId: 'f1', action: 'forward', modified: { url: 'https://collector.example.net/v1/cart', body: '' },
    }, MANAGE);
  });
});
