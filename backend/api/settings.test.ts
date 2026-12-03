import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';
import { eq } from 'drizzle-orm';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema';
import { clearEndpoints, getApiRouter } from './api-service';
import { registerSettingsEndpoints } from './settings';
import { createTestDb } from '../test-utils/create-test-db';

const { settings } = schema;

function createApp(db: BetterSQLite3Database<typeof schema>) {
  clearEndpoints();
  registerSettingsEndpoints(db as any);
  const app = express();
  app.use(express.json());
  app.use(getApiRouter());
  return app;
}

describe('Settings API Endpoints', () => {
  let db: BetterSQLite3Database<typeof schema>;
  let app: express.Express;

  beforeEach(() => {
    db = createTestDb();
    app = createApp(db);
  });

  describe('PUT /v1/settings/:key', () => {
    it('should upsert a setting', async () => {
      const res = await request(app)
        .put('/v1/settings/nordvpn_username')
        .send({ value: 'myuser' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.key).toBe('nordvpn_username');
      expect(res.body.data.value).toBe('myuser');
    });

    it('should update existing setting', async () => {
      db.insert(settings).values({ key: 'nordvpn_username', value: 'old' }).run();

      const res = await request(app)
        .put('/v1/settings/nordvpn_username')
        .send({ value: 'new' });

      expect(res.status).toBe(200);
      expect(res.body.data.value).toBe('new');

      // Verify in DB
      const row = db.select().from(settings).all()[0];
      expect(row.value).toBe('new');
    });

    it('should reject unknown key', async () => {
      const res = await request(app)
        .put('/v1/settings/unknown_key')
        .send({ value: 'foo' });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toContain('Unknown setting key');
    });

    it('should reject missing value', async () => {
      const res = await request(app)
        .put('/v1/settings/nordvpn_username')
        .send({});

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toContain('value is required');
    });

    it('should accept analysis_excluded_paths key', async () => {
      const value = JSON.stringify(['com.alibaba', 'com.amazonaws', 'org.apache']);
      const res = await request(app)
        .put('/v1/settings/analysis_excluded_paths')
        .send({ value });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.key).toBe('analysis_excluded_paths');
      expect(res.body.data.value).toBe(value);
    });

    it('should mask password value in response', async () => {
      const res = await request(app)
        .put('/v1/settings/nordvpn_password')
        .send({ value: 'supersecret' });

      expect(res.status).toBe(200);
      expect(res.body.data.value).toBe('********');

      // But stored in DB as plaintext
      const row = db.select().from(settings).all()[0];
      expect(row.value).toBe('supersecret');
    });

    it('accepts a well-formed ai_model_prices override', async () => {
      const value = JSON.stringify({ 'local-llm': { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 } });
      const res = await request(app).put('/v1/settings/ai_model_prices').send({ value });
      expect(res.status).toBe(200);
      expect(res.body.data.value).toBe(value);
      const row = db.select().from(settings).where(eq(settings.key, 'ai_model_prices')).all()[0];
      expect(row.value).toBe(value);
    });

    it('rejects a malformed ai_model_prices value and stores nothing', async () => {
      for (const value of ['{nope', '[]', '{"m":{"input":1}}', '{"m":{"input":-1,"output":1,"cacheRead":0,"cacheWrite":0}}']) {
        const res = await request(app).put('/v1/settings/ai_model_prices').send({ value });
        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.body.error).toMatch(/ai_model_prices/);
        expect(res.body.error).not.toMatch(/Unknown setting key/);
      }
      expect(db.select().from(settings).where(eq(settings.key, 'ai_model_prices')).all()).toHaveLength(0);
    });

    it('should clamp apk_local_retention_count below floor to 2 with a warning', async () => {
      const res = await request(app)
        .put('/v1/settings/apk_local_retention_count')
        .send({ value: '1' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.value).toBe('2');
      expect(res.body.warning).toMatch(/clamped.*2/i);

      // Verify stored in DB as clamped value
      const row = db.select().from(settings).where(eq(settings.key, 'apk_local_retention_count')).all()[0];
      expect(row.value).toBe('2');
    });

    it('should clamp apk_local_retention_count NaN to floor with a warning', async () => {
      const res = await request(app)
        .put('/v1/settings/apk_local_retention_count')
        .send({ value: 'abc' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.value).toBe('2');
      expect(res.body.warning).toMatch(/clamped/i);

      const row = db.select().from(settings).where(eq(settings.key, 'apk_local_retention_count')).all()[0];
      expect(row.value).toBe('2');
    });

    it('should clamp negative apk_local_retention_count to floor with a warning', async () => {
      const res = await request(app)
        .put('/v1/settings/apk_local_retention_count')
        .send({ value: '-5' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.value).toBe('2');
      expect(res.body.warning).toMatch(/clamped/i);
    });

    it('should accept apk_local_retention_count >= 2 unchanged', async () => {
      const res = await request(app)
        .put('/v1/settings/apk_local_retention_count')
        .send({ value: '5' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.value).toBe('5');
      expect(res.body.warning).toBeUndefined();

      const row = db.select().from(settings).where(eq(settings.key, 'apk_local_retention_count')).all()[0];
      expect(row.value).toBe('5');
    });

    it('should accept apk_local_retention_count = 2 as floor boundary', async () => {
      const res = await request(app)
        .put('/v1/settings/apk_local_retention_count')
        .send({ value: '2' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.value).toBe('2');
      expect(res.body.warning).toBeUndefined();
    });

    it('should accept large apk_local_retention_count without clamping', async () => {
      const res = await request(app)
        .put('/v1/settings/apk_local_retention_count')
        .send({ value: '100' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.value).toBe('100');
      expect(res.body.warning).toBeUndefined();
    });
  });

  // The docs named these settings, but the API refused every one of them.
  describe('iOS settings', () => {
    it('stores each iOS setting, normalized', async () => {
      for (const [key, sent, stored] of [
        ['ios_touch_backend', ' HID ', 'hid'],
        ['ios_fast_stream', 'TRUE', 'true'],
        ['ios_wda_bundle_id', 'com.example.WebDriverAgentRunner.xctrunner', 'com.example.WebDriverAgentRunner.xctrunner'],
        ['ios_capture_host', 'darkride.lan', 'darkride.lan'],
      ]) {
        const res = await request(app).put(`/v1/settings/${key}`).send({ value: sent });
        expect(res.status, key).toBe(200);
        expect(db.select().from(settings).where(eq(settings.key, key)).all()[0]?.value).toBe(stored);
      }
    });

    it('refuses a value the code would not understand, and stores nothing', async () => {
      for (const [key, bad] of [
        ['ios_touch_backend', 'xcuitest'],
        ['ios_fast_stream', 'maybe'],
        ['ios_wda_bundle_id', 'not a bundle id'],
        ['ios_capture_host', '192.168.1.10:51821'],
      ]) {
        const res = await request(app).put(`/v1/settings/${key}`).send({ value: bad });
        expect(res.status, key).toBe(400);
        expect(res.body.error).toMatch(new RegExp(key));
      }
      expect(db.select().from(settings).all()).toEqual([]);
    });

    it('can be cleared back to its default', async () => {
      await request(app).put('/v1/settings/ios_touch_backend').send({ value: 'auto' });
      expect((await request(app).delete('/v1/settings/ios_touch_backend')).status).toBe(200);
      expect(db.select().from(settings).all()).toEqual([]);
    });

    describe('GET /v1/ios/settings', () => {
      const saved = { ...process.env };
      afterEach(() => {
        for (const k of ['IOS_TOUCH_BACKEND', 'IOS_FAST_STREAM', 'IOS_WDA_BUNDLE_ID']) {
          if (saved[k] === undefined) delete process.env[k];
          else process.env[k] = saved[k];
        }
      });

      it('gives the value in force: the setting, else the env var, else the default', async () => {
        delete process.env.IOS_WDA_BUNDLE_ID;
        process.env.IOS_TOUCH_BACKEND = 'HID';
        process.env.IOS_FAST_STREAM = 'yes';
        db.insert(settings).values({ key: 'ios_fast_stream', value: 'false' }).run();
        const res = await request(app).get('/v1/ios/settings');
        expect(res.status).toBe(200);
        const byKey = Object.fromEntries(res.body.data.map((s: any) => [s.key, s]));
        expect(byKey.ios_touch_backend).toEqual({ key: 'ios_touch_backend', value: 'hid', source: 'env', env: 'IOS_TOUCH_BACKEND' });
        expect(byKey.ios_fast_stream).toEqual({ key: 'ios_fast_stream', value: 'false', source: 'setting', env: 'IOS_FAST_STREAM' });
        expect(byKey.ios_wda_bundle_id).toEqual({ key: 'ios_wda_bundle_id', value: '', source: 'default', env: 'IOS_WDA_BUNDLE_ID' });
        expect(byKey.ios_capture_host).toEqual({ key: 'ios_capture_host', value: '', source: 'default', env: null });
      });

      it('reads an env value the way the device manager does', async () => {
        process.env.IOS_TOUCH_BACKEND = 'nonsense';
        const res = await request(app).get('/v1/ios/settings');
        expect(res.body.data.find((s: any) => s.key === 'ios_touch_backend')).toMatchObject({ value: 'wda', source: 'env' });
      });
    });
  });

  describe('GET /v1/settings/list', () => {
    it('should return empty array when no settings', async () => {
      const res = await request(app).get('/v1/settings/list');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual([]);
    });

    it('should return all settings with passwords masked', async () => {
      db.insert(settings).values({ key: 'nordvpn_username', value: 'myuser' }).run();
      db.insert(settings).values({ key: 'nordvpn_password', value: 'secret' }).run();

      const res = await request(app).get('/v1/settings/list');

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);

      const userSetting = res.body.data.find((s: any) => s.key === 'nordvpn_username');
      const passSetting = res.body.data.find((s: any) => s.key === 'nordvpn_password');

      expect(userSetting.value).toBe('myuser');
      expect(passSetting.value).toBe('********');
    });
  });

  describe('GET /v1/settings/:key', () => {
    it('should return a setting by key', async () => {
      db.insert(settings).values({ key: 'nordvpn_username', value: 'testuser' }).run();

      const res = await request(app).get('/v1/settings/nordvpn_username');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.key).toBe('nordvpn_username');
      expect(res.body.data.value).toBe('testuser');
    });

    it('should return 404 for missing key', async () => {
      const res = await request(app).get('/v1/settings/nordvpn_username');

      expect(res.status).toBe(404);
      expect(res.body.success).toBe(false);
    });

    it('should mask password value', async () => {
      db.insert(settings).values({ key: 'nordvpn_password', value: 'topsecret' }).run();

      const res = await request(app).get('/v1/settings/nordvpn_password');

      expect(res.status).toBe(200);
      expect(res.body.data.value).toBe('********');
    });
  });

});
