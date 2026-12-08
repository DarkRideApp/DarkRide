import { describe, it, expect, beforeEach } from 'vitest';
import { clearEndpoints } from '../../../api/api-service';
import { registerProxiedRequestEndpoints } from '../../../api/proxied-requests';
import { createTestDb } from '../../../test-utils/create-test-db';
import type { ToolCaller } from '../../ai-tools';
import type { ProxiedRequestService } from '../../proxied-request-service';
import type { ProxiedHttpRequest, ProxiedHttpResponse, ProxiedJob } from '../../../../shared/types/api';
import { runRouteTool, type RouteToolSpec } from '../dispatch';
import { REPLAY_TOOLS, isSecretHeader, maskHeaderValue, maskUrlCredentials } from './replay';
import * as schema from '../../../db/schema';

function caller(scopes: string[]): ToolCaller {
  return { userId: 3, username: 'tester', via: 'oauth', effectiveScopes: new Set(scopes) };
}
const MANAGE = caller(['core.traffic:manage', 'core.traffic:read']);
const READ = caller(['core.traffic:read']);

function tool(name: string): RouteToolSpec {
  const t = REPLAY_TOOLS.find((s) => s.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

// Documentation-range IP literal: no DNS lookup, and not a private address.
const TARGET = 'http://203.0.113.10/v1/orders?id=7';

/** Records what the route hands the service; answers like the real one without any network. */
class FakeService {
  calls: Array<{ req: ProxiedHttpRequest; async: boolean }> = [];
  jobs = new Map<string, ProxiedJob>();
  history: any[] = [];
  response: ProxiedHttpResponse = {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'set-cookie': 'sid=abc123; Path=/; HttpOnly, theme=dark; Expires=Wed, 21 Oct 2026 07:28:00 GMT',
      'x-request-id': 'r-1',
    },
    body: '{"ok":true}',
    bodyBase64: null,
    url: TARGET,
    timingMs: 12,
    proxyUsed: 'http://user:hunter2@proxy.example.com:8080',
  };
  submitRequest(req: ProxiedHttpRequest, isAsync?: boolean): Promise<ProxiedHttpResponse> | ProxiedJob {
    this.calls.push({ req, async: !!isAsync });
    if (isAsync) {
      const job: ProxiedJob = { id: `job_1_${this.calls.length}`, status: 'pending', createdAt: 'now', completedAt: null, result: null, error: null };
      this.jobs.set(job.id, job);
      return job;
    }
    return Promise.resolve(this.response);
  }
  // The route's memory limits, as the real service exposes them.
  syncBatchBodyBudgetBytes = 128 * 1024 * 1024;
  syncBatchMaxConcurrency = 5;
  queueRoomError(_requests: unknown[]): string | null { return null; }
  getJob(id: string) { return this.jobs.get(id) ?? null; }
  getStatus() { return { queueLength: 2, activeCount: 1, maxConcurrency: 5 }; }
  getHistory(limit?: number) { return limit ? this.history.slice(0, limit) : this.history; }
}

let svc: FakeService;
let db: ReturnType<typeof createTestDb>;

beforeEach(() => {
  clearEndpoints();
  svc = new FakeService();
  db = createTestDb();
  registerProxiedRequestEndpoints(db as any, svc as unknown as ProxiedRequestService);
});

describe('send_proxied_request', () => {
  it('builds the request from inputs, cleaning captured headers and the proxy union', async () => {
    await runRouteTool(tool('send_proxied_request'), {
      url: TARGET,
      method: 'post',
      headers: JSON.stringify({ ':authority': 'x', 'Content-Length': '999', Authorization: 'Bearer real', Accept: 'application/json' }),
      body: '{"a":1}',
      proxy: { type: 'proxyId', proxyId: '4', country: 'us', url: 'ignored' },
      tlsProfile: 'okhttp',
      timeout: 5000,
    }, MANAGE);

    expect(svc.calls).toHaveLength(1);
    expect(svc.calls[0].async).toBe(false);
    expect(svc.calls[0].req).toEqual({
      url: TARGET,
      method: 'POST',
      headers: { Authorization: 'Bearer real', Accept: 'application/json' },
      body: '{"a":1}',
      timeout: 5000,
      followRedirects: undefined,
      maxRedirects: undefined,
      proxy: { type: 'proxyId', proxyId: 4 },
      tlsProfile: 'okhttp',
    });
  });

  it('masks Set-Cookie values and proxy credentials in the response, keeping cookie names', async () => {
    const out = await runRouteTool(tool('send_proxied_request'), { url: TARGET, proxy: { type: 'inline', url: 'http://user:hunter2@proxy.example.com:8080' } }, MANAGE) as any;
    // An MCP caller's inline proxy is marked guarded by the route: its address must be public.
    expect(svc.calls[0].req.proxy).toEqual({ type: 'inline', url: 'http://user:hunter2@proxy.example.com:8080', guarded: true });
    expect(out.status).toBe(200);
    expect(out.body).toBe('{"ok":true}');
    expect(out.headers['x-request-id']).toBe('r-1');
    expect(out.headers['set-cookie']).toBe('sid=********; Path=/; HttpOnly, theme=********; Expires=Wed, 21 Oct 2026 07:28:00 GMT');
    expect(JSON.stringify(out)).not.toContain('hunter2');
    expect(JSON.stringify(out)).not.toContain('abc123');
    expect(out.proxyUsed).toBe('http://****:****@proxy.example.com:8080/');
  });

  it('caps the response body and reports the full length', async () => {
    svc.response = { ...svc.response, body: 'x'.repeat(5000) };
    const out = await runRouteTool(tool('send_proxied_request'), { url: TARGET, proxy: { type: 'direct' }, maxBodyChars: 100 }, MANAGE) as any;
    expect(out.body.startsWith('x'.repeat(100))).toBe(true);
    expect(out.body).toContain('[truncated: showing 100 of 5000 characters]');
    expect(out.bodyTotalChars).toBe(5000);
  });

  it('async=true queues a job and returns it at once', async () => {
    const out = await runRouteTool(tool('send_proxied_request'), { url: TARGET, proxy: { type: 'captureSession', deviceId: 'emulator-5554' }, async: true }, MANAGE) as any;
    expect(svc.calls[0].async).toBe(true);
    expect(svc.calls[0].req.proxy).toEqual({ type: 'captureSession', deviceId: 'emulator-5554' });
    expect(out).toMatchObject({ id: 'job_1_1', status: 'pending', result: null });
  });

  it('surfaces the route validation error', async () => {
    await expect(runRouteTool(tool('send_proxied_request'), { url: TARGET, proxy: { type: 'nordvpn' } }, MANAGE))
      .rejects.toThrow(/400 proxy.country is required/);
    expect(svc.calls).toHaveLength(0);
  });

  it('keeps the route SSRF refusal', async () => {
    await expect(runRouteTool(tool('send_proxied_request'), { url: 'http://127.0.0.1/admin', proxy: { type: 'direct' } }, MANAGE))
      .rejects.toThrow(/private\/internal/);
    expect(svc.calls).toHaveLength(0);
  });

  it('refuses a read-only caller before anything is sent', async () => {
    await expect(runRouteTool(tool('send_proxied_request'), { url: TARGET, proxy: { type: 'direct' } }, READ))
      .rejects.toThrow(/missing core\.traffic:manage/);
    expect(svc.calls).toHaveLength(0);
  });
});

describe('send_proxied_request_batch', () => {
  it('defaults to async and returns one job per request', async () => {
    const out = await runRouteTool(tool('send_proxied_request_batch'), {
      requests: [
        { url: TARGET, proxy: { type: 'direct' } },
        { url: TARGET, headers: { 'Transfer-Encoding': 'chunked', 'X-A': '1' }, proxy: { type: 'nordvpn', country: 'us' } },
      ],
    }, MANAGE) as any;
    expect(svc.calls.map((c) => c.async)).toEqual([true, true]);
    expect(svc.calls[1].req.headers).toEqual({ 'X-A': '1' });
    expect(out).toEqual({ jobs: [{ index: 0, jobId: 'job_1_1' }, { index: 1, jobId: 'job_1_2' }] });
  });

  it('async=false waits and masks every result', async () => {
    const out = await runRouteTool(tool('send_proxied_request_batch'), {
      requests: [{ url: TARGET, proxy: { type: 'direct' } }],
      async: false,
      concurrency: 2,
    }, MANAGE) as any;
    expect(svc.calls[0].async).toBe(false);
    expect(out.results[0].index).toBe(0);
    expect(out.results[0].result.headers['set-cookie']).not.toContain('abc123');
    expect(out.results[0].result.proxyUsed).not.toContain('hunter2');
  });

  it('names the bad item index', async () => {
    await expect(runRouteTool(tool('send_proxied_request_batch'), {
      requests: [{ url: TARGET, proxy: { type: 'direct' } }, { url: 'not a url', proxy: { type: 'direct' } }],
    }, MANAGE)).rejects.toThrow(/index 1: url is not a valid URL/);
    expect(svc.calls).toHaveLength(0);
  });
});

describe('get_proxied_request_job', () => {
  it('returns a finished job with its result masked', async () => {
    svc.jobs.set('job_9_9', { id: 'job_9_9', status: 'completed', createdAt: 'a', completedAt: 'b', result: svc.response, error: null });
    const out = await runRouteTool(tool('get_proxied_request_job'), { id: 'job_9_9' }, READ) as any;
    expect(out.status).toBe('completed');
    expect(out.result.status).toBe(200);
    expect(out.result.proxyUsed).not.toContain('hunter2');
    expect(out.result.headers['set-cookie']).toContain('sid=********');
  });

  it('turns an unknown job into a 404', async () => {
    await expect(runRouteTool(tool('get_proxied_request_job'), { id: 'job_0_0' }, READ)).rejects.toThrow(/404 Job not found/);
  });
});

describe('list_proxied_request_history', () => {
  beforeEach(() => {
    svc.history = Array.from({ length: 30 }, (_, i) => ({
      id: `req_${i}`,
      url: TARGET,
      method: 'GET',
      headers: { Authorization: 'Bearer secret-token', Cookie: 'a=1; b=2', 'X-Session-Id': 's-9', Accept: '*/*' },
      body: 'q'.repeat(3000),
      proxyType: 'inline',
      proxyLabel: 'socks5://alice:pw@proxy.example.com:1080',
      status: 'completed',
      responseStatus: 200,
      responseHeaders: { 'set-cookie': 'sid=zzz' },
      responseBody: 'ok',
      responseBodyBase64: null,
      timingMs: 5,
      error: null,
      createdAt: 'a',
      completedAt: 'b',
    }));
  });

  it('masks headers and proxy labels, caps bodies, defaults to 20 entries', async () => {
    const out = await runRouteTool(tool('list_proxied_request_history'), {}, READ) as any[];
    expect(out).toHaveLength(20);
    const e = out[0];
    expect(e.headers).toEqual({ Authorization: 'Bearer ********', Cookie: 'a=********; b=********', 'X-Session-Id': '********', Accept: '*/*' });
    expect(e.responseHeaders['set-cookie']).toBe('sid=********');
    expect(e.proxyLabel).toBe('socks5://****:****@proxy.example.com:1080');
    expect(e.bodyTotalChars).toBe(3000);
    expect(e.body.length).toBeLessThan(1100);
    expect(JSON.stringify(out)).not.toMatch(/secret-token|alice|:pw@/);
  });

  it('passes limit to the route', async () => {
    const out = await runRouteTool(tool('list_proxied_request_history'), { limit: 3, maxBodyChars: 10 }, READ) as any[];
    expect(out).toHaveLength(3);
    expect(out[0].bodyTotalChars).toBe(3000);
  });
});

describe('request body given as JSON', () => {
  it('sends an object or array body as JSON text', async () => {
    await runRouteTool(tool('send_proxied_request'), { url: TARGET, method: 'post', body: { a: 1, b: [2] }, proxy: { type: 'direct' }, async: true }, MANAGE);
    expect(svc.calls[0].req.body).toBe('{"a":1,"b":[2]}');
  });
});

describe('list_proxied_request_history with a cut binary body', () => {
  it('reports the full recorded size, not the size of the kept prefix', async () => {
    svc.history = [{
      id: 'req_bin', url: TARGET, method: 'GET', headers: null, body: null, proxyType: 'direct', proxyLabel: 'Direct',
      status: 'completed', responseStatus: 200, responseHeaders: {}, responseBody: null,
      responseBodyBase64: 'AAAA', responseBodyTruncated: true, responseBodyBytes: 5_000_000,
      timingMs: 1, error: null, createdAt: 'a', completedAt: 'b',
    }];
    const [e] = await runRouteTool(tool('list_proxied_request_history'), {}, READ) as any[];
    expect(e.responseBodyBinaryBytes).toBe(5_000_000);
    expect(e.responseBodyTruncated).toBe(true);
    expect(e).not.toHaveProperty('responseBodyBase64');
  });
});

describe('get_proxied_request_queue_status', () => {
  it('returns the queue counters', async () => {
    expect(await runRouteTool(tool('get_proxied_request_queue_status'), {}, READ)).toEqual({ queueLength: 2, activeCount: 1, maxConcurrency: 5 });
  });

  it('refuses a caller without traffic read', async () => {
    await expect(runRouteTool(tool('get_proxied_request_queue_status'), {}, caller(['core.devices:read']))).rejects.toThrow(/insufficient scope/);
  });
});

describe('header and URL masking helpers', () => {
  it.each([
    ['Authorization', true], ['x-api-key', true], ['X-Auth-Token', true], ['x-firebase-appcheck', true],
    ['x-request-signature', true], ['Cookie', true], ['WWW-Authenticate', false], ['Accept', false], ['content-type', false],
  ])('%s secret=%s', (name, secret) => expect(isSecretHeader(name)).toBe(secret));

  it('masks a scheme-less Authorization whole', () => {
    expect(maskHeaderValue('authorization', 'rawtoken')).toBe('********');
  });

  it('leaves non-URLs alone and strips URL user and password', () => {
    expect(maskUrlCredentials('direct')).toBe('direct');
    expect(maskUrlCredentials('capture session (nordvpn:us)')).toBe('capture session (nordvpn:us)');
    expect(maskUrlCredentials('http://proxy.example.com:8080')).toBe('http://proxy.example.com:8080');
    expect(maskUrlCredentials('http://tok@proxy.example.com:8080')).toBe('http://****@proxy.example.com:8080/');
  });
});

describe('response, URL and history bodies are masked', () => {
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl';

  it('masks secret fields in the response body and secret query values in the final url', async () => {
    svc.response = {
      ...svc.response,
      body: JSON.stringify({ access_token: 'at-real', refresh_token: JWT, user: { name: 'ann' } }),
      url: 'http://203.0.113.10/cb?code=c0de&state=ok',
    };
    const out = await runRouteTool(tool('send_proxied_request'), { url: TARGET, proxy: { type: 'direct' } }, MANAGE) as any;
    expect(JSON.parse(out.body)).toEqual({ access_token: '********', refresh_token: '********', user: { name: 'ann' } });
    expect(out.url).toBe('http://203.0.113.10/cb?code=********&state=ok');
    expect(JSON.stringify(out)).not.toMatch(/at-real|eyJhbGci|c0de/);
  });

  it('masks an OAuth code in a redirect Location header of the response', async () => {
    svc.response = { ...svc.response, headers: { Location: 'app://cb?code=c0de&state=ok', 'Content-Type': 'text/html' } };
    const out = await runRouteTool(tool('send_proxied_request'), { url: TARGET, proxy: { type: 'direct' } }, MANAGE) as any;
    expect(out.headers.Location).toBe('app://cb?code=********&state=ok');
    expect(out.headers['Content-Type']).toBe('text/html');
  });

  it('masks a token-like query value in the final url', async () => {
    svc.response = { ...svc.response, url: `http://203.0.113.10/cb?t=${JWT}&page=2` };
    const out = await runRouteTool(tool('send_proxied_request'), { url: TARGET, proxy: { type: 'direct' } }, MANAGE) as any;
    expect(out.url).toBe('http://203.0.113.10/cb?t=********&page=2');
  });

  it('masks bodies in batch results and job results', async () => {
    svc.response = { ...svc.response, body: '{"password":"hunter2"}' };
    const batch = await runRouteTool(tool('send_proxied_request_batch'), {
      requests: [{ url: TARGET, proxy: { type: 'direct' } }], async: false,
    }, MANAGE) as any;
    expect(batch.results[0].result.body).toBe('{"password":"********"}');
    svc.jobs.set('job_2_2', { id: 'job_2_2', status: 'completed', createdAt: 'a', completedAt: 'b', result: svc.response, error: null });
    const job = await runRouteTool(tool('get_proxied_request_job'), { id: 'job_2_2' }, READ) as any;
    expect(job.result.body).toBe('{"password":"********"}');
  });

  it('masks the request body, response body and url in history', async () => {
    svc.history = [{
      id: 'req_1', url: `http://203.0.113.10/v1?api_key=k-real`, method: 'POST', headers: {},
      body: 'username=ann&password=hunter2', proxyType: 'direct', proxyLabel: 'direct', status: 'completed',
      responseStatus: 200, responseHeaders: {}, responseBody: `{"token":"${JWT}"}`, responseBodyBase64: null,
      timingMs: 1, error: null, createdAt: 'a', completedAt: 'b',
    }];
    const [e] = await runRouteTool(tool('list_proxied_request_history'), {}, READ) as any[];
    expect(e.url).toBe('http://203.0.113.10/v1?api_key=********');
    expect(e.body).toBe('username=ann&password=********');
    expect(e.responseBody).toBe('{"token":"********"}');
  });
});

describe('replaying a masked capture', () => {
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl';
  let trafficId: number;

  beforeEach(() => {
    const row = db.insert(schema.capturedTraffic).values({
      requestMethod: 'POST',
      requestUrl: 'http://203.0.113.10/v1/orders?id=7&sig=s-real',
      requestHeaders: JSON.stringify({ Authorization: `Bearer ${JWT}`, Cookie: 'sid=c-real; lang=en', Accept: 'application/json' }),
      requestBody: JSON.stringify({ item: 1, password: 'hunter2' }),
      capturedAt: new Date(),
    }).returning({ id: schema.capturedTraffic.id }).get();
    trafficId = row.id;
  });

  const masked = {
    url: 'http://203.0.113.10/v1/orders?id=7&sig=********',
    method: 'POST',
    headers: { Authorization: 'Bearer ********', Cookie: 'sid=********; lang=********', Accept: 'application/json' },
    body: '{"item":2,"password":"********"}',
    proxy: { type: 'direct' },
  };

  it('refuses placeholders without fromTrafficId, before anything is sent', async () => {
    await expect(runRouteTool(tool('send_proxied_request'), masked, MANAGE)).rejects.toThrow(/masked placeholder .*fromTrafficId/);
    expect(svc.calls).toHaveLength(0);
  });

  it('puts the captured values back with fromTrafficId, keeping the edits', async () => {
    await runRouteTool(tool('send_proxied_request'), { ...masked, fromTrafficId: trafficId }, MANAGE);
    expect(svc.calls).toHaveLength(1);
    const req = svc.calls[0].req;
    expect(req.url).toBe('http://203.0.113.10/v1/orders?id=7&sig=s-real');
    expect(req.headers).toEqual({ Authorization: `Bearer ${JWT}`, Cookie: 'sid=c-real; lang=en', Accept: 'application/json' });
    expect(JSON.parse(req.body!)).toEqual({ item: 2, password: 'hunter2' });
    expect(req).not.toHaveProperty('fromTrafficId');
  });

  it('refuses a placeholder the capture has nothing for', async () => {
    await expect(runRouteTool(tool('send_proxied_request'), {
      ...masked, headers: { ...masked.headers, 'X-Api-Key': '********' }, fromTrafficId: trafficId,
    }, MANAGE)).rejects.toThrow(/400 header X-Api-Key still contains the masked placeholder/);
    expect(svc.calls).toHaveLength(0);
  });

  it('refuses to put captured values back into a request for another origin, before anything is sent', async () => {
    for (const url of ['http://198.51.100.7/v1/orders?id=7&sig=********', 'https://203.0.113.10/v1/orders', 'http://203.0.113.10:8080/v1/orders']) {
      await expect(runRouteTool(tool('send_proxied_request'), { ...masked, url, fromTrafficId: trafficId }, MANAGE))
        .rejects.toThrow(/400 .*only sent to the origin they came from/);
    }
    expect(svc.calls).toHaveLength(0);
  });

  it('sends to another origin when nothing is masked, since nothing is restored', async () => {
    await runRouteTool(tool('send_proxied_request'), {
      url: 'http://198.51.100.7/v1/ping', headers: { Accept: 'application/json' }, proxy: { type: 'direct' }, fromTrafficId: trafficId,
    }, MANAGE);
    expect(svc.calls[0].req.url).toBe('http://198.51.100.7/v1/ping');
  });

  it('restores from a saved request with fromSavedTrafficId', async () => {
    const saved = db.insert(schema.savedTraffic).values({
      url: 'http://203.0.113.10/v1/me', method: 'GET',
      requestHeaders: JSON.stringify({ 'X-Api-Key': 'k-saved' }), savedAt: new Date(),
    }).returning({ id: schema.savedTraffic.id }).get();
    await runRouteTool(tool('send_proxied_request'), {
      url: 'http://203.0.113.10/v1/me', headers: { 'X-Api-Key': '********' }, proxy: { type: 'direct' }, fromSavedTrafficId: saved.id,
    }, MANAGE);
    expect(svc.calls[0].req.headers).toEqual({ 'X-Api-Key': 'k-saved' });
    await expect(runRouteTool(tool('send_proxied_request'), {
      ...masked, fromTrafficId: trafficId, fromSavedTrafficId: saved.id,
    }, MANAGE)).rejects.toThrow(/not both/);
  });

  it('404s on an unknown capture id', async () => {
    await expect(runRouteTool(tool('send_proxied_request'), { ...masked, fromTrafficId: 999_999 }, MANAGE))
      .rejects.toThrow(/404 captured request 999999 not found/);
  });

  it('restores each batch item from its own capture and names a bad index', async () => {
    await runRouteTool(tool('send_proxied_request_batch'), {
      requests: [{ ...masked, fromTrafficId: trafficId }, { url: TARGET, proxy: { type: 'direct' } }],
    }, MANAGE);
    expect(svc.calls[0].req.headers!.Authorization).toBe(`Bearer ${JWT}`);
    await expect(runRouteTool(tool('send_proxied_request_batch'), {
      requests: [{ url: TARGET, proxy: { type: 'direct' } }, { ...masked, fromTrafficId: 999_999 }],
    }, MANAGE)).rejects.toThrow(/index 1: captured request 999999 not found/);
  });
});

describe('binary bodies', () => {
  // Protobuf-like bytes carrying a token: the bytes are never handed over, only their size.
  const bytes = Buffer.concat([Buffer.from([0x0a, 0x24]), Buffer.from('tok-binary-secret-0123456789abcdef!!'), Buffer.from([0x10, 0x01])]);
  const b64 = bytes.toString('base64');

  it('send_proxied_request gives a binary body as bodyBinaryBytes only', async () => {
    svc.response = { ...svc.response, body: null, bodyBase64: b64 };
    const out = await runRouteTool(tool('send_proxied_request'), { url: TARGET, proxy: { type: 'direct' } }, MANAGE) as any;
    expect(out).not.toHaveProperty('bodyBase64');
    expect(out.bodyBinaryBytes).toBe(bytes.length);
    expect(JSON.stringify(out)).not.toContain(b64.slice(4, 20));
  });

  it('leaves bodyBinaryBytes out for a text body', async () => {
    const out = await runRouteTool(tool('send_proxied_request'), { url: TARGET, proxy: { type: 'direct' } }, MANAGE) as any;
    expect(out).not.toHaveProperty('bodyBinaryBytes');
    expect(out).not.toHaveProperty('bodyBase64');
  });

  it('batch results and job results give only the size', async () => {
    svc.response = { ...svc.response, body: null, bodyBase64: b64 };
    const batch = await runRouteTool(tool('send_proxied_request_batch'), {
      requests: [{ url: TARGET, proxy: { type: 'direct' } }], async: false,
    }, MANAGE) as any;
    expect(batch.results[0].result).not.toHaveProperty('bodyBase64');
    expect(batch.results[0].result.bodyBinaryBytes).toBe(bytes.length);
    svc.jobs.set('job_3_3', { id: 'job_3_3', status: 'completed', createdAt: 'a', completedAt: 'b', result: svc.response, error: null });
    const job = await runRouteTool(tool('get_proxied_request_job'), { id: 'job_3_3' }, READ) as any;
    expect(job.result).not.toHaveProperty('bodyBase64');
    expect(job.result.bodyBinaryBytes).toBe(bytes.length);
  });

  it('history gives the response body size only', async () => {
    svc.history = [{
      id: 'req_b', url: TARGET, method: 'GET', headers: {}, body: null, proxyType: 'direct', proxyLabel: 'direct',
      status: 'completed', responseStatus: 200, responseHeaders: {}, responseBody: null, responseBodyBase64: b64,
      timingMs: 1, error: null, createdAt: 'a', completedAt: 'b',
    }];
    const [e] = await runRouteTool(tool('list_proxied_request_history'), {}, READ) as any[];
    expect(e).not.toHaveProperty('responseBodyBase64');
    expect(e.responseBodyBinaryBytes).toBe(bytes.length);
    expect(JSON.stringify(e)).not.toContain(b64.slice(4, 20));
  });
});
