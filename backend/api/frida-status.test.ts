import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { clearEndpoints, getApiRouter } from './api-service';
import { registerFridaEndpoints } from './frida';
import { createTestDb } from '../test-utils/create-test-db';

vi.mock('../logs', () => ({ createLoggers: () => ({ log: vi.fn(), error: vi.fn(), warn: vi.fn() }) }));

function appWith(getBridge: (id: string) => Promise<{ port: number }>, online?: (id: string) => boolean) {
  clearEndpoints();
  const deviceManager = online ? ({ isOnline: online } as any) : undefined;
  registerFridaEndpoints(createTestDb() as any, null as any, { getBridge } as any, deviceManager);
  const app = express();
  app.use(express.json());
  app.use(getApiRouter());
  return app;
}

/** The bridge's JSON-RPC answer to frida_list_apps. */
function rpcAnswers(body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => body })));
}

describe('GET /v1/frida/status/:deviceId', () => {
  beforeEach(() => vi.unstubAllGlobals());
  afterEach(() => vi.unstubAllGlobals());

  it('is running with the app count when Frida answers', async () => {
    rpcAnswers({ result: [{ name: 'a' }, { name: 'b' }] });
    const res = await request(appWith(async () => ({ port: 1 }))).get('/v1/frida/status/pixel');
    expect(res.body.data).toEqual({ status: 'running', appCount: 2 });
  });

  it('is stopped, with the reason, when the bridge is up but Frida errors', async () => {
    rpcAnswers({ error: { message: 'unable to connect to remote frida-server' } });
    const res = await request(appWith(async () => ({ port: 1 }))).get('/v1/frida/status/pixel');
    expect(res.body.data).toEqual({ status: 'stopped', error: 'unable to connect to remote frida-server' });
  });

  it('is unavailable, not stopped, when the device bridge cannot start; Frida is never asked', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const res = await request(
      appWith(async () => { throw new Error('Bridge for pixel crashed recently, retrying in 4s'); }),
    ).get('/v1/frida/status/pixel');
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('unavailable');
    expect(res.body.data.error).toContain('crashed recently');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is unavailable for an offline device, without starting its bridge', async () => {
    const getBridge = vi.fn(async () => ({ port: 1 }));
    const res = await request(appWith(getBridge, () => false)).get('/v1/frida/status/gone');
    expect(res.body.data).toEqual({ status: 'unavailable', error: 'Device is not online' });
    expect(getBridge).not.toHaveBeenCalled();
  });

  it('is unavailable, not stopped, when the bridge process does not answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    const res = await request(appWith(async () => ({ port: 1 }), () => true)).get('/v1/frida/status/pixel');
    expect(res.body.data).toEqual({ status: 'unavailable', error: 'fetch failed' });
  });

  it('asks Frida when the device is online', async () => {
    rpcAnswers({ result: [] });
    const res = await request(appWith(async () => ({ port: 1 }), () => true)).get('/v1/frida/status/pixel');
    expect(res.body.data).toEqual({ status: 'running', appCount: 0 });
  });

  it('cuts a long error short', async () => {
    rpcAnswers({ error: { message: 'x'.repeat(5000) } });
    const res = await request(appWith(async () => ({ port: 1 }))).get('/v1/frida/status/pixel');
    expect(res.body.data.error.length).toBeLessThanOrEqual(303);
  });
});
