import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import http from 'http';
import net from 'net';
import type { AddressInfo, LookupFunction } from 'net';
import * as schema from '../db/schema';
import { createTestDb } from '../test-utils/create-test-db';
import type { ExecutionLogEntry } from '../../shared/types/automation';

// A scripted DNS for the guard (`isPrivateHost` and `guardedLookup` resolve through the `dns` module).
// Each name answers the next entry of its list; the last entry repeats. Unknown names do not resolve.
// Nothing here ever connects anywhere but 127.0.0.1: direct connections either go through the guard,
// which refuses before connecting, or through `loopbackLookup`, which always answers 127.0.0.1.
type Answer = Array<{ address: string; family: number }>;
const dnsAnswers = new Map<string, Answer[]>();
vi.mock('dns', async (orig) => ({
  ...(await orig<typeof import('dns')>()),
  lookup: (host: string, opts: unknown, cb?: (e: Error | null, a?: unknown) => void) => {
    const callback = (typeof opts === 'function' ? opts : cb) as (e: Error | null, a?: unknown) => void;
    const seq = dnsAnswers.get(host);
    if (!seq) return callback(Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' }));
    callback(null, seq.length > 1 ? seq.shift() : seq[0]);
  },
}));

const { HttpAPIImpl } = await import('./http-api');
const { DeviceAPIImpl } = await import('./device-api');
const { PRIVATE_ADDRESS_ERROR } = await import('../utils/private-host');

/** The redirect cap `guardedFetch` applies (MAX_REDIRECTS there). Spelled out so this file runs against older code too. */
const MAX_REDIRECTS = 10;

const PUBLIC_A = { address: '198.51.100.7', family: 4 };
const LOOPBACK = { address: '127.0.0.1', family: 4 };

/** Stands in for public DNS: answers 127.0.0.1 for every name, with no private-address check, so "public" names reach the test server. */
const loopbackLookup: LookupFunction = (_host, opts, cb) => {
  if (typeof opts === 'object' && opts?.all) return (cb as any)(null, [LOOPBACK]);
  cb(null, LOOPBACK.address, 4);
};

let server: http.Server;
let port: number;
const seen: Array<{ method: string; url: string; host: string; headers: http.IncomingHttpHeaders; body: string }> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, host: req.headers.host ?? '', headers: req.headers, body });
      const go = (status: number, location: string) => { res.writeHead(status, { location }); res.end(); };
      switch (req.url) {
        case '/to-internal-name': return go(302, `http://internal.test:${port}/secret`);
        case '/to-literal': return go(302, `http://127.0.0.1:${port}/secret`);
        case '/to-public': return go(302, `http://public.test:${port}/ok`);
        case '/to-other-origin': return go(307, `http://other.test:${port}/echo`);
        case '/same-origin-307': return go(307, '/echo');
        case '/see-other': return go(303, '/echo');
        case '/loop': return go(302, '/loop');
        case '/echo':
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ method: req.method, headers: req.headers, body }));
        case '/secret':
          return res.end('internal-only');
        default:
          return res.end('public ok');
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

beforeEach(() => {
  seen.length = 0;
  dnsAnswers.clear();
  dnsAnswers.set('public.test', [[PUBLIC_A]]);
  dnsAnswers.set('other.test', [[PUBLIC_A]]);
  dnsAnswers.set('internal.test', [[LOOPBACK]]);
  dnsAnswers.set('localhost', [[LOOPBACK]]);
});

const secretReached = () => seen.some((s) => s.url === '/secret');

describe('http.* refuses private and internal addresses', () => {
  let log: ExecutionLogEntry[];
  let db: any;
  beforeEach(() => { log = []; db = createTestDb(); });

  it('refuses a loopback IP literal without connecting', async () => {
    const api = new HttpAPIImpl(log, db);
    await expect(api.get(`http://127.0.0.1:${port}/secret`)).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    expect(secretReached()).toBe(false);
    expect(log.at(-1)).toMatchObject({ method: 'http.get', error: PRIVATE_ADDRESS_ERROR });
  });

  it('refuses a public-looking name that resolves to a private address', async () => {
    dnsAnswers.set('intranet.example', [[LOOPBACK]]);
    const api = new HttpAPIImpl(log, db);
    await expect(api.post(`http://intranet.example:${port}/secret`, { a: 1 })).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    expect(secretReached()).toBe(false);
  });

  it('refuses at connect time when the name rebinds to a private address after the early check', async () => {
    // First answer (the early check) is public, the second (the connect) is loopback.
    dnsAnswers.set('rebind.example', [[PUBLIC_A], [LOOPBACK]]);
    const api = new HttpAPIImpl(log, db);
    await expect(api.get(`http://rebind.example:${port}/secret`)).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    expect(secretReached()).toBe(false);
  });

  it('reaches an ordinary public target', async () => {
    const api = new HttpAPIImpl(log, db, { connectLookup: loopbackLookup });
    const res = await api.get(`http://public.test:${port}/ok`);
    expect(res).toMatchObject({ status: 200, body: 'public ok' });
  });

  it('follows a redirect between public origins', async () => {
    const api = new HttpAPIImpl(log, db, { connectLookup: loopbackLookup });
    const res = await api.get(`http://other.test:${port}/to-public`);
    expect(res).toMatchObject({ status: 200, body: 'public ok' });
  });

  it('refuses a redirect from a public origin to a name that resolves privately', async () => {
    const api = new HttpAPIImpl(log, db, { connectLookup: loopbackLookup });
    await expect(api.get(`http://public.test:${port}/to-internal-name`)).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    expect(seen.map((s) => s.url)).toEqual(['/to-internal-name']);
  });

  it('refuses a redirect from a public origin to a private IP literal', async () => {
    const api = new HttpAPIImpl(log, db, { connectLookup: loopbackLookup });
    await expect(api.get(`http://public.test:${port}/to-literal`)).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    expect(secretReached()).toBe(false);
  });

  it(`stops after ${MAX_REDIRECTS} redirects`, async () => {
    const api = new HttpAPIImpl(log, db, { connectLookup: loopbackLookup });
    await expect(api.get(`http://public.test:${port}/loop`)).rejects.toThrow(/Too many redirects/);
    expect(seen).toHaveLength(MAX_REDIRECTS + 1);
  });

  it('keeps method, body and credentials on a same-origin 307', async () => {
    const api = new HttpAPIImpl(log, db, { connectLookup: loopbackLookup });
    const res = await api.post(`http://public.test:${port}/same-origin-307`, { a: 1 }, { headers: { Authorization: 'Bearer fake-token' } });
    const echo = JSON.parse(res.body);
    expect(echo).toMatchObject({ method: 'POST', body: '{"a":1}' });
    expect(echo.headers.authorization).toBe('Bearer fake-token');
  });

  it('drops credentials on a cross-origin hop and turns a 303 into a GET', async () => {
    const api = new HttpAPIImpl(log, db, { connectLookup: loopbackLookup });
    const cross = JSON.parse((await api.post(`http://public.test:${port}/to-other-origin`, { a: 1 }, {
      headers: { Authorization: 'Bearer fake-token', Cookie: 'sid=fake', 'X-Plain': 'kept' },
    })).body);
    expect(cross.method).toBe('POST');
    expect(cross.headers.authorization).toBeUndefined();
    expect(cross.headers.cookie).toBeUndefined();
    expect(cross.headers['x-plain']).toBe('kept');

    const seeOther = JSON.parse((await api.post(`http://public.test:${port}/see-other`, { a: 1 })).body);
    expect(seeOther).toMatchObject({ method: 'GET', body: '' });
    expect(seeOther.headers['content-type']).toBeUndefined();
  });
});

describe('http.* through a configured proxy', () => {
  // A forward proxy on loopback. Whatever host a CONNECT names, it tunnels to the test server, so nothing leaves 127.0.0.1.
  let proxy: http.Server;
  let proxyPort: number;
  const tunnels: string[] = [];

  beforeAll(async () => {
    proxy = http.createServer((_req, res) => { res.writeHead(501); res.end(); });
    proxy.on('connect', (req, client) => {
      tunnels.push(req.url!);
      const upstream = net.connect(port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    proxyPort = (proxy.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => proxy.close(() => r()));
  });

  beforeEach(() => { tunnels.length = 0; });

  async function proxiedApi() {
    const db = createTestDb();
    db.insert(schema.proxies).values({ url: `http://127.0.0.1:${proxyPort}`, enabled: true, createdAt: new Date() }).run();
    const api = new HttpAPIImpl([], db);
    await api.setProxy('normal');
    return api;
  }

  it('sends a public target through the proxy', async () => {
    const api = await proxiedApi();
    const res = await api.get(`http://public.test:${port}/ok`);
    expect(res).toMatchObject({ status: 200, body: 'public ok' });
    expect(tunnels).toEqual([`public.test:${port}`]);
    await api.dispose();
  });

  it('refuses a private target by name or IP literal before it reaches the proxy', async () => {
    const api = await proxiedApi();
    await expect(api.get(`http://127.0.0.1:${port}/secret`)).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    await expect(api.get(`http://internal.test:${port}/secret`)).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    expect(tunnels).toEqual([]);
    await api.dispose();
  });

  it('refuses a redirect to a private target through the proxy', async () => {
    const api = await proxiedApi();
    await expect(api.get(`http://public.test:${port}/to-internal-name`)).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    expect(tunnels).toEqual([`public.test:${port}`]);
    expect(secretReached()).toBe(false);
    await api.dispose();
  });
});

describe('device.httpGet / device.httpPost refuse private and internal addresses', () => {
  let db: any;
  beforeEach(() => { db = createTestDb(); });

  const device = (guard?: object) => new DeviceAPIImpl('', 0, 1, db, '/nonexistent-screenshots', undefined, 'android', null, guard);

  it('refuses a loopback IP literal', async () => {
    await expect(device().httpGet(`http://127.0.0.1:${port}/secret`)).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    await expect(device().httpPost(`http://127.0.0.1:${port}/secret`, { a: 1 })).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    expect(secretReached()).toBe(false);
  });

  it('refuses a public-looking name that resolves privately, and a rebinding one', async () => {
    dnsAnswers.set('intranet.example', [[LOOPBACK]]);
    dnsAnswers.set('rebind.example', [[PUBLIC_A], [LOOPBACK]]);
    await expect(device().httpGet(`http://intranet.example:${port}/secret`)).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    await expect(device().httpPost(`http://rebind.example:${port}/secret`, {})).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    expect(secretReached()).toBe(false);
  });

  it('refuses a redirect from a public origin to a private one', async () => {
    const api = device({ connectLookup: loopbackLookup });
    await expect(api.httpGet(`http://public.test:${port}/to-internal-name`)).rejects.toThrow(PRIVATE_ADDRESS_ERROR);
    expect(secretReached()).toBe(false);
  });

  it('reaches an ordinary public target', async () => {
    const api = device({ connectLookup: loopbackLookup });
    expect(await api.httpGet(`http://public.test:${port}/ok`)).toMatchObject({ status: 200, body: 'public ok' });
    const echo = JSON.parse((await api.httpPost(`http://public.test:${port}/echo`, { a: 1 })).body);
    expect(echo).toMatchObject({ method: 'POST', body: '{"a":1}' });
  });
});
