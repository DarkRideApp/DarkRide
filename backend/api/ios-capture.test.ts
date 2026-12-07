import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { clearEndpoints, getApiRouter } from './api-service';
import { registerIosCaptureEndpoints } from './ios-capture';
import { createTestDb } from '../test-utils/create-test-db';
import * as schema from '../db/schema';

describe('iOS always-on capture API', () => {
  let tunnel: any;
  let launchApp: ReturnType<typeof vi.fn>;
  let app: express.Express;

  beforeEach(() => {
    const db = createTestDb();
    db.insert(schema.devices).values({ id: 'IPHONE1', name: 'iPhone', platform: 'ios' }).run();
    db.insert(schema.devices).values({ id: 'PIXEL1', name: 'Pixel', platform: 'android' }).run();
    tunnel = {
      status: vi.fn().mockResolvedValue({ enabled: true, port: 51821 }),
      enable: vi.fn().mockResolvedValue({ port: 51821, endpoint: '192.168.1.10:51821', profileIdentifier: 'app.darkride.capture.x' }),
      disable: vi.fn().mockResolvedValue({ profileRemoved: true }),
      profileFor: vi.fn().mockReturnValue('<plist/>'),
    };
    launchApp = vi.fn().mockResolvedValue(undefined);
    clearEndpoints();
    registerIosCaptureEndpoints({ db, tunnel, launchApp });
    app = express();
    app.use(express.json());
    app.use(getApiRouter());
  });

  it('reports status, sets up and removes', async () => {
    expect((await request(app).get('/v1/device/ios-capture/IPHONE1')).body.data).toEqual({ enabled: true, port: 51821 });
    const en = await request(app).post('/v1/device/ios-capture/IPHONE1/enable');
    expect(en.body.data.endpoint).toBe('192.168.1.10:51821');
    expect(tunnel.enable).toHaveBeenCalledWith('IPHONE1');
    expect((await request(app).post('/v1/device/ios-capture/IPHONE1/disable')).body.data).toEqual({ profileRemoved: true });
    expect(tunnel.disable).toHaveBeenCalledWith('IPHONE1', { force: false });
  });

  it('passes refresh and force through', async () => {
    await request(app).get('/v1/device/ios-capture/IPHONE1?refresh=1');
    expect(tunnel.status).toHaveBeenCalledWith('IPHONE1', { refresh: true });
    await request(app).get('/v1/device/ios-capture/IPHONE1');
    expect(tunnel.status).toHaveBeenLastCalledWith('IPHONE1', { refresh: false });
    await request(app).post('/v1/device/ios-capture/IPHONE1/disable').send({ force: true });
    expect(tunnel.disable).toHaveBeenCalledWith('IPHONE1', { force: true });
  });

  it.each([['1', true], ['true', true], ['TRUE', true], ['yes', true], ['0', false], ['false', false], ['', false]])(
    'reads refresh=%s as %s',
    async (value, expected) => {
      await request(app).get(`/v1/device/ios-capture/IPHONE1?refresh=${value}`);
      expect(tunnel.status).toHaveBeenLastCalledWith('IPHONE1', { refresh: expected });
    },
  );

  it('serves the profile as a .mobileconfig download that is never cached', async () => {
    const res = await request(app).get('/v1/device/ios-capture/IPHONE1/profile');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/x-apple-aspen-config/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="app\.darkride\.capture\.[0-9a-f]{12}\.mobileconfig"/);
    expect(res.headers['cache-control']).toBe('no-store');
    tunnel.profileFor.mockImplementation(() => { throw new Error('Always-on capture is not set up for this device'); });
    expect((await request(app).get('/v1/device/ios-capture/IPHONE1/profile')).status).toBe(404);
  });

  it('opens only the setup apps on the phone', async () => {
    const ok = await request(app).post('/v1/device/ios-capture/IPHONE1/open').send({ app: 'settings' });
    expect(ok.body.data.bundleId).toBe('com.apple.Preferences');
    expect(launchApp).toHaveBeenCalledWith('IPHONE1', 'com.apple.Preferences');
    const bad = await request(app).post('/v1/device/ios-capture/IPHONE1/open').send({ app: 'com.evil' });
    expect(bad.status).toBe(400);
    expect(launchApp).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['get', '/v1/device/ios-capture/PIXEL1'],
    ['post', '/v1/device/ios-capture/PIXEL1/enable'],
    ['get', '/v1/device/ios-capture/PIXEL1/profile'],
    ['post', '/v1/device/ios-capture/NOPE/disable'],
  ])('refuses a device that is not an iPhone: %s %s', async (method, url) => {
    const res = await (request(app) as any)[method](url);
    expect(res.status).toBe(400);
    expect(tunnel.status).not.toHaveBeenCalled();
    expect(tunnel.enable).not.toHaveBeenCalled();
    expect(tunnel.profileFor).not.toHaveBeenCalled();
    expect(tunnel.disable).not.toHaveBeenCalled();
  });

  it('turns a failed push into a 500 with the reason', async () => {
    tunnel.enable.mockRejectedValue(new Error('The mitmproxy certificate does not exist yet'));
    const res = await request(app).post('/v1/device/ios-capture/IPHONE1/enable');
    expect(res.status).toBe(500);
    expect(res.body.error).toMatch(/certificate does not exist/);
  });
});
