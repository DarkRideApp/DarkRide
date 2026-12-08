import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as net from 'net';
import * as tls from 'tls';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { clearEndpoints } from '../../../api/api-service';
import { registerProxiedRequestEndpoints } from '../../../api/proxied-requests';
import { createTestDb } from '../../../test-utils/create-test-db';
import type { ToolCaller } from '../../ai-tools';
import { ProxiedRequestService } from '../../proxied-request-service';
import { runRouteTool, type RouteToolSpec } from '../dispatch';
import { REPLAY_TOOLS } from './replay';
import * as schema from '../../../db/schema';

/**
 * Where a replayed request's put-back values can go, through the real route
 * and the real ProxiedRequestService (the other replay tests stub the service).
 * A loopback "proxy" records the bytes it is sent; nothing leaves 127.0.0.1.
 */

const SECRET = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJyZWFsIn0.cmVhbC1zaWduYXR1cmU';

function caller(via: string, scopes = ['core.traffic:manage', 'core.traffic:read']): ToolCaller {
  return { userId: 3, username: 'tester', via, effectiveScopes: new Set(scopes) };
}
const MCP = caller('oauth');
const UI = caller('session');

function tool(name: string): RouteToolSpec {
  const t = REPLAY_TOOLS.find((s) => s.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

let proxy: net.Server;
let proxyPort: number;
let seen: string[];

beforeAll(async () => {
  proxy = net.createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      if (!buf.includes('\r\n\r\n')) return;
      seen.push(buf);
      // Refuse every CONNECT and answer every plain request, so a test ends either way.
      if (buf.startsWith('CONNECT ')) socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      else socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\n\r\nok');
      buf = '';
    });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', () => resolve()));
  proxyPort = (proxy.address() as net.AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
});

let db: ReturnType<typeof createTestDb>;
let service: ProxiedRequestService;

function capture(url: string): number {
  return db.insert(schema.capturedTraffic).values({
    requestMethod: 'GET',
    requestUrl: url,
    requestHeaders: JSON.stringify({ Authorization: `Bearer ${SECRET}`, Accept: 'application/json' }),
    capturedAt: new Date(),
  }).returning({ id: schema.capturedTraffic.id }).get().id;
}

function replay(url: string, id: number, extra: Record<string, unknown> = {}) {
  return {
    url,
    method: 'GET',
    headers: { Authorization: 'Bearer ********', Accept: 'application/json', ...(extra.headers as object) },
    proxy: { type: 'inline', url: `http://127.0.0.1:${proxyPort}` },
    fromTrafficId: id,
    timeout: 5000,
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'headers')),
  };
}

beforeEach(() => {
  seen = [];
  clearEndpoints();
  db = createTestDb();
  // Documentation-range targets need no DNS; the proxy is the only thing on loopback.
  service = new ProxiedRequestService(db as any, { connectLookup: null });
  registerProxiedRequestEndpoints(db as any, service);
});

afterEach(() => service.stop());

describe('replay egress through a caller-named proxy', () => {
  it('tunnels an https target with CONNECT, so an http:// proxy never reads the put-back Authorization', async () => {
    const id = capture('https://203.0.113.10/v1/me');
    await runRouteTool(tool('send_proxied_request'), replay('https://203.0.113.10/v1/me', id), UI).catch(() => {});
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0].startsWith('CONNECT 203.0.113.10:443 ')).toBe(true);
    expect(seen.join('')).not.toContain(SECRET);
  });

  it('refuses to send put-back values for an http target through an inline proxy', async () => {
    const id = capture('http://203.0.113.10/v1/me');
    await expect(runRouteTool(tool('send_proxied_request'), replay('http://203.0.113.10/v1/me', id), UI))
      .rejects.toThrow(/not sent to an inline proxy over plain http/);
    expect(seen).toEqual([]);
  });

  it('still sends an http target through an inline proxy when nothing is put back', async () => {
    const out = await runRouteTool(tool('send_proxied_request'), {
      url: 'http://203.0.113.10/v1/status', method: 'GET', headers: { Accept: 'text/plain' },
      proxy: { type: 'inline', url: `http://127.0.0.1:${proxyPort}` }, timeout: 5000,
    }, UI) as any;
    expect(out.status).toBe(200);
    expect(seen[0].startsWith('GET http://203.0.113.10/v1/status ')).toBe(true);
  });

  it('refuses an inline proxy on a private address for a token caller, before connecting', async () => {
    await expect(runRouteTool(tool('send_proxied_request'), {
      url: 'https://203.0.113.10/v1/status', method: 'GET',
      proxy: { type: 'inline', url: `http://127.0.0.1:${proxyPort}` }, timeout: 5000,
    }, MCP)).rejects.toThrow(/proxy.url is on a private\/internal network address/);
    expect(seen).toEqual([]);
  });

  it('ignores a guarded flag the caller sends: a signed-in UI user may use a LAN proxy', async () => {
    const out = await runRouteTool(tool('send_proxied_request'), {
      url: 'http://203.0.113.10/v1/status', method: 'GET',
      proxy: { type: 'inline', url: `http://127.0.0.1:${proxyPort}`, guarded: false }, timeout: 5000,
    }, UI) as any;
    expect(out.status).toBe(200);
  });
});

describe('replay egress through a Host header', () => {
  it('refuses put-back values under a Host header naming another site', async () => {
    const id = capture('https://203.0.113.10/v1/me');
    await expect(runRouteTool(tool('send_proxied_request'), {
      ...replay('https://203.0.113.10/v1/me', id, { headers: { Host: 'evil.example' } }),
      proxy: { type: 'direct' },
    }, MCP)).rejects.toThrow(/Host header \(evil\.example\) names a different host/);
  });

  it('accepts the URL\'s own host in the Host header', async () => {
    const id = capture('http://203.0.113.10/v1/me');
    // Refused later for the plain-http inline proxy, which shows the Host check passed.
    await expect(runRouteTool(tool('send_proxied_request'),
      replay('http://203.0.113.10/v1/me', id, { headers: { Host: '203.0.113.10' } }), UI))
      .rejects.toThrow(/not sent to an inline proxy over plain http/);
  });
});

describe('replay egress through a proxy that answers the tunnel itself', () => {
  // The proxy accepts the CONNECT, then plays the target with its own certificate.
  // TLS verification must refuse it before a single put-back byte is written.
  let mitm: net.Server;
  let mitmPort: number;
  let decrypted: string;
  let dir: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egress-tls-'));
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=203.0.113.10',
      '-addext', 'subjectAltName=IP:203.0.113.10',
      '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
    ], { stdio: 'ignore' });
    const context = { key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) };
    mitm = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const secure = new tls.TLSSocket(socket, { isServer: true, ...context });
        secure.on('data', (d) => { decrypted += d.toString('latin1'); });
        secure.on('error', () => {});
      });
      socket.on('error', () => {});
    });
    await new Promise<void>((resolve) => mitm.listen(0, '127.0.0.1', () => resolve()));
    mitmPort = (mitm.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => mitm.close(() => resolve()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('fails certificate verification and never sends the put-back Authorization', async () => {
    decrypted = '';
    const id = capture('https://203.0.113.10/v1/me');
    await expect(runRouteTool(tool('send_proxied_request'), {
      ...replay('https://203.0.113.10/v1/me', id),
      proxy: { type: 'inline', url: `http://127.0.0.1:${mitmPort}` },
    }, UI)).rejects.toThrow(/self[- ]signed|certificate/i);
    expect(decrypted).not.toContain(SECRET);
    expect(decrypted).toBe('');
  });
});
