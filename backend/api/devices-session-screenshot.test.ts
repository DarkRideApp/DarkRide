import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

// The endpoint writes the PNG under SCREENSHOT_PATH; keep the test off the disk.
const written = vi.hoisted(() => new Map<string, Buffer>());
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn((p: string, data: Buffer) => { written.set(String(p), Buffer.from(data)); }),
  };
});

import { clearEndpoints, getApiRouter } from './api-service';
import { registerDeviceEndpoints } from './devices';
import { createTestDb } from '../test-utils/create-test-db';
import * as schema from '../db/schema';

// POST /v1/device/screenshot/:id saves a screenshot into a capture session (the
// device viewer's camera button). It only asked DeviceManager whether the
// device was online, and DeviceManager never marks iOS devices online, so on
// an iPhone it always answered "Device is offline".
describe('POST /v1/device/screenshot/:id on iOS', () => {
  let db: ReturnType<typeof createTestDb>;
  let ios: Record<string, any>;
  let dm: Record<string, any>;
  let app: express.Express;

  beforeEach(() => {
    written.clear();
    db = createTestDb();
    db.insert(schema.devices).values({ id: 'IPHONE1', name: 'iPhone', platform: 'ios' }).run();
    ios = {
      isOnline: vi.fn(() => true),
      screenshotWithFallback: vi.fn(async () => ({ image: Buffer.from('PNGBYTES').toString('base64'), format: 'png' })),
    };
    dm = {
      getDeviceStatus: vi.fn(async () => ({ id: 'IPHONE1', platform: 'ios', isOnline: false })),
      takeScreenshot: vi.fn(),
    };
    clearEndpoints();
    registerDeviceEndpoints(dm as any, db as any, ios as any);
    app = express();
    app.use(express.json());
    app.use(getApiRouter());
  });

  it('takes the screenshot through the iOS manager and records it in the session', async () => {
    const res = await request(app).post('/v1/device/screenshot/IPHONE1').send({ sessionId: 7 });
    expect(res.status).toBe(200);
    expect(res.body.data.image).toBe(Buffer.from('PNGBYTES').toString('base64'));
    expect(dm.takeScreenshot).not.toHaveBeenCalled();
    expect([...written.values()][0].toString()).toBe('PNGBYTES');
    const rows = db.select().from(schema.screenshots).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionId: 7, filename: res.body.data.filename });
  });

  it('says offline when the iOS manager says so', async () => {
    ios.isOnline.mockReturnValue(false);
    const res = await request(app).post('/v1/device/screenshot/IPHONE1').send({ sessionId: 7 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Device is offline');
    expect(ios.screenshotWithFallback).not.toHaveBeenCalled();
  });

  it('passes on an actionable capture error and saves nothing', async () => {
    ios.screenshotWithFallback.mockRejectedValue(new Error('Enable Developer Mode on the device'));
    const res = await request(app).post('/v1/device/screenshot/IPHONE1').send({ sessionId: 7 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Enable Developer Mode on the device');
    expect(written.size).toBe(0);
    expect(db.select().from(schema.screenshots).all()).toHaveLength(0);
  });
});
