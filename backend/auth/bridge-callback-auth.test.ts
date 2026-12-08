/**
 * The capture addon's callback routes over real sockets, behind the real
 * initAuth. A loopback source address, real or forged, is not enough: the
 * request must also carry the per-process bridge secret.
 *
 * Only loopback addresses are used. 127.0.0.2 is loopback to the kernel but
 * not to the middleware, so it stands in for a remote client.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import http from 'http';
import type { AddressInfo } from 'net';
import { createTestDb } from '../test-utils/create-test-db';
import { initAuth } from './init';

const BRIDGE_PATHS = [
  '/v1/traffic/ingest',
  '/v1/traffic/intercept',
  '/v1/traffic/request-started',
  '/v1/traffic/ws-start',
  '/v1/traffic/ws-message',
  '/v1/traffic/ws-end',
  '/v1/intercept/hold',
];

type Reply = { status: number; body: string };

function startApp(trustProxy: number | undefined): Promise<{ server: http.Server; port: number }> {
  const app = express();
  if (trustProxy !== undefined) app.set('trust proxy', trustProxy);
  app.use(express.json());
  initAuth(app, createTestDb() as any);
  for (const p of BRIDGE_PATHS) app.post(p, (req, res) => res.json({ reached: true, authUser: req.authUser ?? null }));
  const server = app.listen(0, '127.0.0.1');
  return new Promise((resolve) => server.once('listening', () =>
    resolve({ server, port: (server.address() as AddressInfo).port })));
}

function post(port: number, path: string, opts: { from?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  const body = JSON.stringify({ request: { method: 'GET', url: 'https://forged.example/', headers: {} } });
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path, localAddress: opts.from ?? '127.0.0.1',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...opts.headers },
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: d }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe.each([
  ['TRUST_PROXY unset', undefined],
  ['TRUST_PROXY=1', 1],
])('capture-addon callback routes (%s)', (_label, trustProxy) => {
  let server: http.Server;
  let port: number;
  beforeAll(async () => ({ server, port } = await startApp(trustProxy)));
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it.each(BRIDGE_PATHS)('%s: loopback without the token is refused', async (path) => {
    const r = await post(port, path);
    expect(r.status).toBe(401);
    expect(r.body).not.toContain('reached');
  });

  it.each(BRIDGE_PATHS)('%s: a remote client forging X-Forwarded-For: 127.0.0.1 is refused', async (path) => {
    const r = await post(port, path, { from: '127.0.0.2', headers: { 'x-forwarded-for': '127.0.0.1' } });
    expect(r.status).toBe(401);
  });

  it.each(BRIDGE_PATHS)('%s: loopback with a wrong token is refused', async (path) => {
    const r = await post(port, path, { headers: { 'x-darkride-bridge-token': '0'.repeat(64) } });
    expect(r.status).toBe(401);
  });

  it.each(BRIDGE_PATHS)('%s: loopback with the right token is accepted', async (path) => {
    const { getBridgeToken } = await import('./bridge-token');
    const r = await post(port, path, { headers: { 'x-darkride-bridge-token': getBridgeToken() } });
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ reached: true, authUser: null });
  });

  it.each(BRIDGE_PATHS)('%s: the right token from a non-loopback socket is refused, even with XFF', async (path) => {
    const { getBridgeToken } = await import('./bridge-token');
    const r = await post(port, path, {
      from: '127.0.0.2',
      headers: { 'x-darkride-bridge-token': getBridgeToken(), 'x-forwarded-for': '127.0.0.1' },
    });
    expect(r.status).toBe(401);
  });
});
