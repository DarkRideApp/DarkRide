import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema';
import { clearEndpoints, getApiRouter } from './api-service';
import { registerAppEndpoints, clearAppListCache } from './apps';

const { trackedApps, apkVersions, analysisJobs } = schema;

// Mock device-manager's adbShell, adbCommand, and adbPull
vi.mock('../services/device-manager', async (importOriginal) => {
  const original = await importOriginal<typeof import('../services/device-manager')>();
  return {
    ...original,
    adbShell: vi.fn(),
    adbCommand: vi.fn(),
    adbPull: vi.fn(),
    suShell: vi.fn(),
  };
});

vi.mock('../logs', () => ({
  createLoggers: () => ({ log: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));

// Mock fs for pull-apk tests (keep real mkdtempSync/writeFileSync/unlinkSync/rmdirSync for batch script)
vi.mock('fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('fs')>();
  const mockStatSync = vi.fn(() => ({ size: 12345, isDirectory: () => false }));
  const mockCreateReadStream = vi.fn(() => {
    const { Readable } = require('stream');
    const s = new Readable();
    s.push('APK_DATA');
    s.push(null);
    return s;
  });
  return {
    ...original,
    default: {
      ...original,
      mkdirSync: vi.fn(),
      statSync: mockStatSync,
      existsSync: vi.fn(() => true),
      createReadStream: mockCreateReadStream,
    },
    mkdirSync: vi.fn(),
    statSync: mockStatSync,
    existsSync: vi.fn(() => true),
    createReadStream: mockCreateReadStream,
  };
});

import { adbShell, adbCommand, adbPull, suShell } from '../services/device-manager';
import { createTestDb } from '../test-utils/create-test-db';
import { parseInstallerPackageName, runPrivileged } from './apps';

const mockedAdbShell = vi.mocked(adbShell);
const mockedAdbCommand = vi.mocked(adbCommand);
const mockedAdbPull = vi.mocked(adbPull);
const mockedSuShell = vi.mocked(suShell);

function createApp(db: BetterSQLite3Database<typeof schema>) {
  clearEndpoints();
  const mockDeviceManager = {
    isOnline: vi.fn(() => true),
    isBusy: vi.fn(() => false),
    getAllDeviceStatuses: vi.fn(async () => []),
  } as any;
  const mockApkTracker = {
    checkForUpdates: vi.fn(async () => {}),
  } as any;
  const mockAnalyzer = {
    enqueue: vi.fn().mockResolvedValue(1),
    getJobStatusForVersion: vi.fn().mockReturnValue(null),
    getJobStatus: vi.fn().mockReturnValue(null),
    isAiAgentRunning: vi.fn().mockReturnValue(false),
  };
  registerAppEndpoints(mockDeviceManager, db as any, mockApkTracker, mockAnalyzer as any);
  const app = express();
  app.use(express.json());
  app.use(getApiRouter());
  return { app, mockDeviceManager, mockApkTracker, mockAnalyzer };
}

describe('Apps API', () => {
  let db: BetterSQLite3Database<typeof schema>;
  let app: express.Express;
  let mockDeviceManager: any;
  let mockApkTracker: any;
  let mockAnalyzer: any;

  beforeEach(() => {
    vi.clearAllMocks();
    // Clear app list cache so tests don't bleed into each other
    clearAppListCache('DEV001');
    clearAppListCache('DEV002');
    clearAppListCache('DEV003');
    db = createTestDb();
    const setup = createApp(db);
    app = setup.app;
    mockDeviceManager = setup.mockDeviceManager;
    mockApkTracker = setup.mockApkTracker;
    mockAnalyzer = setup.mockAnalyzer;
  });

  describe('POST /v1/apps/track', () => {
    it('should create a tracked app', async () => {
      const res = await request(app)
        .post('/v1/apps/track')
        .send({ packageName: 'com.example.app', appName: 'Example App' });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.packageName).toBe('com.example.app');
      expect(res.body.data.appName).toBe('Example App');
    });

    it('should return existing tracked app on duplicate', async () => {
      await request(app)
        .post('/v1/apps/track')
        .send({ packageName: 'com.example.app' });

      const res = await request(app)
        .post('/v1/apps/track')
        .send({ packageName: 'com.example.app' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it('should require packageName', async () => {
      const res = await request(app)
        .post('/v1/apps/track')
        .send({});

      expect(res.status).toBe(400);
    });
  });

  describe('DELETE /v1/apps/track/:id', () => {
    it('should delete a tracked app and its versions', async () => {
      // Create tracked app
      const createRes = await request(app)
        .post('/v1/apps/track')
        .send({ packageName: 'com.example.app' });

      const id = createRes.body.data.id;

      // Add a version manually
      db.insert(apkVersions).values({
        trackedAppId: id,
        versionCode: 100,
        versionName: '1.0.0',
        filename: '100_1.0.0.apk',
        fileSize: 1000,
        downloadedAt: new Date(),
      }).run();

      const delRes = await request(app).delete(`/v1/apps/track/${id}`);

      expect(delRes.status).toBe(200);
      expect(delRes.body.success).toBe(true);

      // Verify versions are also deleted
      const versions = db.select().from(apkVersions).all();
      expect(versions).toHaveLength(0);
    });

    it('should return 404 for unknown id', async () => {
      const res = await request(app).delete('/v1/apps/track/999');
      expect(res.status).toBe(404);
    });
  });

  describe('GET /v1/apps/tracked', () => {
    it('should list tracked apps with version info', async () => {
      // Create tracked app
      await request(app)
        .post('/v1/apps/track')
        .send({ packageName: 'com.example.app', appName: 'Example' });

      const tracked = db.select().from(trackedApps).all();
      const appId = tracked[0].id;

      // Add versions
      db.insert(apkVersions).values({
        trackedAppId: appId,
        versionCode: 100,
        versionName: '1.0.0',
        filename: '100_1.0.0.apk',
        fileSize: 1000,
        downloadedAt: new Date(),
      }).run();
      db.insert(apkVersions).values({
        trackedAppId: appId,
        versionCode: 101,
        versionName: '1.0.1',
        filename: '101_1.0.1.apk',
        fileSize: 2000,
        downloadedAt: new Date(),
      }).run();

      const res = await request(app).get('/v1/apps/tracked');

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].packageName).toBe('com.example.app');
      expect(res.body.data[0].versionCount).toBe(2);
      expect(res.body.data[0].latestVersion.versionCode).toBe(101);
    });

    it('should return empty list when no apps tracked', async () => {
      const res = await request(app).get('/v1/apps/tracked');
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(0);
    });
  });

  describe('GET /v1/apps/versions/:trackedAppId', () => {
    it('should list versions sorted by versionCode desc', async () => {
      await request(app)
        .post('/v1/apps/track')
        .send({ packageName: 'com.example.app' });

      const tracked = db.select().from(trackedApps).all();
      const appId = tracked[0].id;

      db.insert(apkVersions).values({
        trackedAppId: appId,
        versionCode: 100,
        versionName: '1.0.0',
        filename: '100_1.0.0.apk',
        downloadedAt: new Date(),
      }).run();
      db.insert(apkVersions).values({
        trackedAppId: appId,
        versionCode: 200,
        versionName: '2.0.0',
        filename: '200_2.0.0.apk',
        downloadedAt: new Date(),
      }).run();

      const res = await request(app).get(`/v1/apps/versions/${appId}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
      expect(res.body.data[0].versionCode).toBe(200); // highest first
      expect(res.body.data[1].versionCode).toBe(100);
    });

    it('should return 404 for unknown trackedAppId', async () => {
      const res = await request(app).get('/v1/apps/versions/999');
      expect(res.status).toBe(404);
    });

    it('includes availability state on each version row', async () => {
      await request(app)
        .post('/v1/apps/track')
        .send({ packageName: 'com.example.app' });

      const tracked = db.select().from(trackedApps).all();
      const appId = tracked[0].id;

      db.insert(apkVersions).values({
        trackedAppId: appId,
        versionCode: 100,
        versionName: '1.0.0',
        filename: '100_1.0.0.apk',
        downloadedAt: new Date(),
      }).run();

      const res = await request(app).get(`/v1/apps/versions/${appId}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      // No cloud_files rows, but the module-level fs mock in this file makes
      // existsSync return true unconditionally — so the filesystem fallback
      // in computeVersionAvailability sees all artefacts as locally present.
      // This guards the contract "availability field is present with a
      // valid state value", which was the original intent of this test.
      expect(res.body.data[0].availability).toBe('local');
    });

    it('embeds each version\'s latest analysis (status/stage/error/aiRunning)', async () => {
      await request(app).post('/v1/apps/track').send({ packageName: 'com.example.app' });
      const appId = db.select().from(trackedApps).all()[0].id;
      db.insert(apkVersions).values({ trackedAppId: appId, versionCode: 10, versionName: '1.0', filename: '10.apk', downloadedAt: new Date() }).run();
      db.insert(apkVersions).values({ trackedAppId: appId, versionCode: 20, versionName: '2.0', filename: '20.apk', downloadedAt: new Date() }).run();
      const versions = db.select().from(apkVersions).all();
      const v10 = versions.find(v => v.versionCode === 10)!;
      const v20 = versions.find(v => v.versionCode === 20)!;
      // v10 has two jobs (newest wins); v20 has none → analysis null.
      db.insert(analysisJobs).values({ apkVersionId: v10.id, status: 'failed', stage: null, error: 'old', createdAt: new Date(1000) }).run();
      db.insert(analysisJobs).values({ apkVersionId: v10.id, status: 'completed', stage: 'done', createdAt: new Date(2000) }).run();

      const res = await request(app).get(`/v1/apps/versions/${appId}`);
      expect(res.status).toBe(200);
      const got10 = res.body.data.find((v: any) => v.versionCode === 10);
      const got20 = res.body.data.find((v: any) => v.versionCode === 20);
      expect(got10.analysis).toEqual({ status: 'completed', stage: 'done', error: null, aiRunning: false });
      expect(got20.analysis).toBeNull();
    });
  });

  describe('GET /v1/apps/download/:versionId', () => {
    it('should stream APK file', async () => {
      // Setup tracked app + version
      await request(app)
        .post('/v1/apps/track')
        .send({ packageName: 'com.example.app' });

      const tracked = db.select().from(trackedApps).all();
      db.insert(apkVersions).values({
        trackedAppId: tracked[0].id,
        versionCode: 100,
        versionName: '1.0.0',
        filename: '100_1.0.0.apk',
        downloadedAt: new Date(),
      }).run();

      const versions = db.select().from(apkVersions).all();
      const res = await request(app).get(`/v1/apps/download/${versions[0].id}`);

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('android.package-archive');
    });

    it('should return 404 for unknown versionId', async () => {
      const res = await request(app).get('/v1/apps/download/999');
      expect(res.status).toBe(404);
    });
  });

  describe('GET /v1/device/apps/:deviceId', () => {
    it('should list installed apps with tracked status', async () => {
      // Mock the batch script execution
      mockedAdbShell.mockImplementation(async (deviceId: string, cmd: string) => {
        if (cmd.startsWith('sh /data/local/tmp/darkride_list_apps.sh')) {
          return 'APP\tcom.example.app\t100\t1.0.0\tExample App\nAPP\tcom.other.app\t50\t2.0.0\t';
        }
        return '';
      });
      mockedAdbCommand.mockResolvedValue('');

      // Track one app
      await request(app)
        .post('/v1/apps/track')
        .send({ packageName: 'com.example.app', appName: 'Example' });

      const res = await request(app).get('/v1/device/apps/DEV001');

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);

      const example = res.body.data.find((a: any) => a.packageName === 'com.example.app');
      expect(example.isTracked).toBe(true);
      expect(example.versionCode).toBe(100);
      expect(example.appName).toBe('Example App');

      const other = res.body.data.find((a: any) => a.packageName === 'com.other.app');
      expect(other.isTracked).toBe(false);
      expect(other.versionCode).toBe(50);
    });

    it('should handle apps with no metadata', async () => {
      mockedAdbShell.mockImplementation(async (deviceId: string, cmd: string) => {
        if (cmd.startsWith('sh /data/local/tmp/darkride_list_apps.sh')) {
          return 'APP\tcom.bare.app\t\t\t';
        }
        return '';
      });
      mockedAdbCommand.mockResolvedValue('');

      const res = await request(app).get('/v1/device/apps/DEV001');

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].packageName).toBe('com.bare.app');
      expect(res.body.data[0].versionCode).toBeNull();
      expect(res.body.data[0].appName).toBeNull();
    });

    it('should return error if device offline', async () => {
      mockDeviceManager.isOnline.mockReturnValue(false);
      const res = await request(app).get('/v1/device/apps/DEV001');
      expect(res.status).toBe(400);
    });

    it('should return cached data on second request without force', async () => {
      clearAppListCache('DEV001');
      mockedAdbShell.mockImplementation(async (_deviceId: string, cmd: string) => {
        if (cmd.startsWith('sh /data/local/tmp/darkride_list_apps.sh')) {
          return 'APP\tcom.example.app\t100\t1.0.0\tExample App';
        }
        return '';
      });
      mockedAdbCommand.mockResolvedValue('');

      // First request — hits device
      await request(app).get('/v1/device/apps/DEV001');
      const callCountAfterFirst = mockedAdbCommand.mock.calls.length;

      // Second request — should use cache (no new adb calls)
      const res = await request(app).get('/v1/device/apps/DEV001');
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(mockedAdbCommand.mock.calls.length).toBe(callCountAfterFirst);
    });

    it('should bypass cache when force=true', async () => {
      clearAppListCache('DEV002');
      mockedAdbShell.mockImplementation(async (_deviceId: string, cmd: string) => {
        if (cmd.startsWith('sh /data/local/tmp/darkride_list_apps.sh')) {
          return 'APP\tcom.example.app\t100\t1.0.0\tExample App';
        }
        return '';
      });
      mockedAdbCommand.mockResolvedValue('');

      // First request — fills cache
      await request(app).get('/v1/device/apps/DEV002');
      const callCountAfterFirst = mockedAdbCommand.mock.calls.length;

      // Force request — should hit device again
      const res = await request(app).get('/v1/device/apps/DEV002?force=true');
      expect(res.status).toBe(200);
      expect(mockedAdbCommand.mock.calls.length).toBeGreaterThan(callCountAfterFirst);
    });

    it('clearAppListCache should remove cache entry for device', async () => {
      clearAppListCache('DEV003');
      mockedAdbShell.mockImplementation(async (_deviceId: string, cmd: string) => {
        if (cmd.startsWith('sh /data/local/tmp/darkride_list_apps.sh')) {
          return 'APP\tcom.example.app\t100\t1.0.0\tExample App';
        }
        return '';
      });
      mockedAdbCommand.mockResolvedValue('');

      // Fill cache
      await request(app).get('/v1/device/apps/DEV003');
      const callCountAfterFirst = mockedAdbCommand.mock.calls.length;

      // Clear cache
      clearAppListCache('DEV003');

      // Next request should hit device again
      await request(app).get('/v1/device/apps/DEV003');
      expect(mockedAdbCommand.mock.calls.length).toBeGreaterThan(callCountAfterFirst);
    });
  });

  describe('GET /v1/device/app-icon/:deviceId/:packageName', () => {
    it('should return null icon when device offline', async () => {
      mockDeviceManager.isOnline.mockReturnValue(false);
      const res = await request(app).get('/v1/device/app-icon/DEV001/com.example.app');
      expect(res.status).toBe(200);
      expect(res.body.data.icon).toBeNull();
    });
  });

  describe('POST /v1/device/pull-apk/:deviceId', () => {
    it('should require packageName', async () => {
      const res = await request(app)
        .post('/v1/device/pull-apk/DEV001')
        .send({});
      expect(res.status).toBe(400);
    });

    it.each([
      'com.example.app; rm -rf /sdcard',
      'com.example.app && id',
      '$(id)',
      'com.example.app`id`',
      'com.example.app\nid',
    ])('refuses a package name that is not a plain package (%s) before any adb call', async (packageName) => {
      mockedAdbShell.mockClear();
      const res = await request(app)
        .post('/v1/device/pull-apk/DEV001')
        .send({ packageName });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('Invalid package name');
      expect(mockedAdbShell).not.toHaveBeenCalled();
    });

    it('should return error if device offline', async () => {
      mockDeviceManager.isOnline.mockReturnValue(false);
      const res = await request(app)
        .post('/v1/device/pull-apk/DEV001')
        .send({ packageName: 'com.example.app' });
      expect(res.status).toBe(400);
    });

    it('should pull APK and create version record', async () => {
      mockedAdbShell.mockImplementation(async (deviceId: string, cmd: string) => {
        if (cmd.startsWith('pm path')) {
          return 'package:/data/app/com.example-abc/base.apk';
        }
        if (cmd.startsWith('dumpsys package')) {
          return 'Packages:\n  versionCode=100\n  versionName=1.0.0';
        }
        if (cmd.includes('aapt')) {
          return "application-label:'Example App'";
        }
        return '';
      });
      mockedAdbPull.mockResolvedValue(undefined);

      const res = await request(app)
        .post('/v1/device/pull-apk/DEV001')
        .send({ packageName: 'com.example.app' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.versionCode).toBe(100);

      // Should have created tracked app entry
      const tracked = db.select().from(trackedApps).all();
      expect(tracked).toHaveLength(1);
      expect(tracked[0].packageName).toBe('com.example.app');
    });

    it('should return existing version if already pulled', async () => {
      mockedAdbShell.mockImplementation(async (deviceId: string, cmd: string) => {
        if (cmd.startsWith('pm path')) return 'package:/data/app/base.apk';
        if (cmd.startsWith('dumpsys package')) return 'Packages:\n  versionCode=100\n  versionName=1.0.0';
        if (cmd.includes('aapt')) return '';
        return '';
      });
      mockedAdbPull.mockResolvedValue(undefined);

      // First pull
      await request(app)
        .post('/v1/device/pull-apk/DEV001')
        .send({ packageName: 'com.example.app' });

      // Second pull of same version
      const res = await request(app)
        .post('/v1/device/pull-apk/DEV001')
        .send({ packageName: 'com.example.app' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      // Should still only have one version record
      const versions = db.select().from(apkVersions).all();
      expect(versions).toHaveLength(1);
    });
  });

  describe('POST /v1/apps/trigger-scan', () => {
    it('should trigger APK scan and return immediately', async () => {
      const res = await request(app).post('/v1/apps/trigger-scan');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.message).toBe('APK scan started');
      expect(mockApkTracker.checkForUpdates).toHaveBeenCalledOnce();
    });
  });

  describe('POST /v1/apps/analyze/:versionId', () => {
    it('should enqueue analysis job', async () => {
      db.insert(trackedApps).values({ packageName: 'com.test', createdAt: new Date() }).run();
      db.insert(apkVersions).values({
        trackedAppId: 1, versionCode: 1, versionName: '1.0', filename: '1_1.0.apk',
        fileSize: 100, downloadedAt: new Date(),
      }).run();

      const res = await request(app).post('/v1/apps/analyze/1');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.jobId).toBe(1);
      expect(mockAnalyzer.enqueue).toHaveBeenCalledWith(1);
    });

    it('should return 404 for nonexistent version', async () => {
      const res = await request(app).post('/v1/apps/analyze/999');
      expect(res.status).toBe(404);
    });

    it('should return 400 for invalid id', async () => {
      const res = await request(app).post('/v1/apps/analyze/abc');
      expect(res.status).toBe(400);
    });
  });

  describe('GET /v1/apps/analysis-status/:versionId', () => {
    it('should return null when no job exists', async () => {
      const res = await request(app).get('/v1/apps/analysis-status/1');
      expect(res.status).toBe(200);
      expect(res.body.data).toBeNull();
    });

    it('should return job status', async () => {
      mockAnalyzer.getJobStatusForVersion.mockReturnValueOnce({
        id: 1, apkVersionId: 1, status: 'completed', error: null,
        createdAt: new Date(), startedAt: new Date(), completedAt: new Date(),
      });
      const res = await request(app).get('/v1/apps/analysis-status/1');
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('completed');
      expect(res.body.data.aiRunning).toBe(false);
    });

    it('should include aiRunning=true while AI review is in flight', async () => {
      mockAnalyzer.getJobStatusForVersion.mockReturnValueOnce({
        id: 1, apkVersionId: 1, status: 'completed', error: null,
        createdAt: new Date(), startedAt: new Date(), completedAt: new Date(),
      });
      mockAnalyzer.isAiAgentRunning.mockReturnValueOnce(true);
      const res = await request(app).get('/v1/apps/analysis-status/1');
      expect(res.status).toBe(200);
      expect(res.body.data.aiRunning).toBe(true);
    });
  });

  describe('GET /v1/device/package-version/:deviceId/:packageName', () => {
    it('should return installed version info', async () => {
      mockedAdbShell.mockResolvedValueOnce(
        'Packages:\n  versionCode=200\n  versionName=2.0.0',
      );
      const res = await request(app).get(
        '/v1/device/package-version/device1/com.example.app',
      );
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        installed: true,
        versionCode: 200,
        versionName: '2.0.0',
      });
    });

    it('should return not installed when device is offline', async () => {
      mockDeviceManager.isOnline.mockReturnValueOnce(false);
      const res = await request(app).get(
        '/v1/device/package-version/device1/com.example.app',
      );
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        installed: false,
        versionCode: null,
        versionName: null,
      });
    });

    it('should return not installed when package not found', async () => {
      mockedAdbShell.mockResolvedValueOnce('');
      const res = await request(app).get(
        '/v1/device/package-version/device1/com.nonexistent',
      );
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        installed: false,
        versionCode: null,
        versionName: null,
      });
    });
  });

  describe('GET /v1/apps/analysis-jobs/recent', () => {
    it('joins only the versions and apps its jobs reference', async () => {
      const at = new Date();
      for (let id = 1; id <= 30; id++) {
        db.insert(trackedApps).values({ id, packageName: `com.app${id}`, appName: `App ${id}`, createdAt: at }).run();
        db.insert(apkVersions).values({
          id, trackedAppId: id, versionCode: id, versionName: `${id}.0`, filename: `${id}.apk`, fileSize: 1, downloadedAt: at,
        }).run();
      }
      db.insert(analysisJobs).values({ id: 1, apkVersionId: 17, status: 'pending', createdAt: at }).run();
      const res = await request(app).get('/v1/apps/analysis-jobs/recent');
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0]).toMatchObject({ apkVersionId: 17, trackedAppId: 17, packageName: 'com.app17', versionCode: 17 });
    });

    it('should return empty array when no jobs exist', async () => {
      const res = await request(app).get('/v1/apps/analysis-jobs/recent');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual([]);
    });

    it('should return jobs with app/version info ordered by id desc', async () => {
      const now = Math.floor(Date.now() / 1000);
      // Create tracked app
      db.insert(trackedApps).values({
        id: 1, packageName: 'com.test.app', appName: 'Test App', createdAt: new Date(now * 1000),
      }).run();
      // Create version
      db.insert(apkVersions).values({
        id: 1, trackedAppId: 1, versionCode: 100, versionName: '1.0.0',
        filename: '100.apk', fileSize: 5000, downloadedAt: new Date(now * 1000),
      }).run();
      // Create two jobs
      db.insert(analysisJobs).values({
        id: 1, apkVersionId: 1, status: 'completed', stage: 'done',
        createdAt: new Date((now - 60) * 1000), startedAt: new Date((now - 50) * 1000),
        completedAt: new Date((now - 10) * 1000),
      }).run();
      db.insert(analysisJobs).values({
        id: 2, apkVersionId: 1, status: 'pending',
        createdAt: new Date(now * 1000),
      }).run();

      const res = await request(app).get('/v1/apps/analysis-jobs/recent');
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(2);
      // Ordered by id desc — id 2 first
      expect(res.body.data[0].id).toBe(2);
      expect(res.body.data[0].status).toBe('pending');
      expect(res.body.data[0].trackedAppId).toBe(1);
      expect(res.body.data[0].packageName).toBe('com.test.app');
      expect(res.body.data[0].appName).toBe('Test App');
      expect(res.body.data[0].versionCode).toBe(100);
      expect(res.body.data[0].versionName).toBe('1.0.0');
      expect(res.body.data[1].id).toBe(1);
      expect(res.body.data[1].status).toBe('completed');
    });

    it('should include failed jobs with error field', async () => {
      const now = Math.floor(Date.now() / 1000);
      db.insert(trackedApps).values({
        id: 1, packageName: 'com.fail.app', appName: null, createdAt: new Date(now * 1000),
      }).run();
      db.insert(apkVersions).values({
        id: 1, trackedAppId: 1, versionCode: 50, versionName: '0.5',
        filename: '50.apk', downloadedAt: new Date(now * 1000),
      }).run();
      db.insert(analysisJobs).values({
        id: 1, apkVersionId: 1, status: 'failed', error: 'Decompile error',
        createdAt: new Date(now * 1000),
      }).run();

      const res = await request(app).get('/v1/apps/analysis-jobs/recent');
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].status).toBe('failed');
      expect(res.body.data[0].error).toBe('Decompile error');
      expect(res.body.data[0].packageName).toBe('com.fail.app');
      expect(res.body.data[0].appName).toBeNull();
    });
  });

  describe('install-source endpoints', () => {
    // A trimmed-down dumpsys blob carrying the installerPackageName line.
    const dumpsysWith = (installer: string) =>
      `Packages:\n  Package [com.example.app] (abc):\n    versionCode=100\n    installerPackageName=${installer}\n    dataDir=/data/user/0/com.example.app`;

    describe('GET /v1/device/apps/:deviceId/install-source/:packageName', () => {
      it('returns the parsed installer package', async () => {
        mockedAdbShell.mockResolvedValueOnce(dumpsysWith('com.android.vending'));
        const res = await request(app).get(
          '/v1/device/apps/DEV001/install-source/com.example.app',
        );
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.data).toEqual({
          packageName: 'com.example.app',
          installerPackageName: 'com.android.vending',
        });
        // dumpsys read must NOT use root.
        expect(mockedSuShell).not.toHaveBeenCalled();
      });

      it('returns null installer when unset', async () => {
        mockedAdbShell.mockResolvedValueOnce(dumpsysWith('null'));
        const res = await request(app).get(
          '/v1/device/apps/DEV001/install-source/com.example.app',
        );
        expect(res.status).toBe(200);
        expect(res.body.data.installerPackageName).toBeNull();
      });

      it('rejects an invalid package name with 400', async () => {
        const res = await request(app).get(
          '/v1/device/apps/DEV001/install-source/123bad',
        );
        expect(res.status).toBe(400);
      });

      it('returns 400 when device offline', async () => {
        mockDeviceManager.isOnline.mockReturnValue(false);
        const res = await request(app).get(
          '/v1/device/apps/DEV001/install-source/com.example.app',
        );
        expect(res.status).toBe(400);
      });
    });

    describe('PUT /v1/device/apps/:deviceId/install-source/:packageName', () => {
      it('sets the installer via su when the shell is not root, and returns the re-read value', async () => {
        // Non-root adb shell → route through su.
        mockedAdbShell.mockImplementation(async (_dev: string, cmd: string) => {
          if (cmd === 'id -u') return '2000';
          if (cmd.startsWith('dumpsys package')) return dumpsysWith('com.amazon.venezia');
          return '';
        });
        // pm set-installer prints nothing on success.
        mockedSuShell.mockResolvedValueOnce('');

        const res = await request(app)
          .put('/v1/device/apps/DEV001/install-source/com.example.app')
          .send({ installer: 'com.amazon.venezia' });

        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.data).toEqual({
          packageName: 'com.example.app',
          installerPackageName: 'com.amazon.venezia',
        });
        expect(mockedSuShell).toHaveBeenCalledWith(
          'DEV001',
          'pm set-installer com.example.app com.amazon.venezia',
        );
      });

      it('sets the installer via direct exec (no su) when adbd is already root (id -u=0)', async () => {
        mockedAdbShell.mockImplementation(async (_dev: string, cmd: string) => {
          if (cmd === 'id -u') return '0';
          if (cmd.startsWith('pm set-installer')) return '';
          if (cmd.startsWith('dumpsys package')) return dumpsysWith('com.android.vending');
          return '';
        });

        const res = await request(app)
          .put('/v1/device/apps/DEV001/install-source/com.example.app')
          .send({ installer: 'com.android.vending' });

        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.data.installerPackageName).toBe('com.android.vending');
        // Root adbd must NOT invoke su, and the set must run via the plain shell.
        expect(mockedSuShell).not.toHaveBeenCalled();
        expect(mockedAdbShell).toHaveBeenCalledWith(
          'DEV001',
          'pm set-installer com.example.app com.android.vending',
        );
      });

      it('rejects an invalid installer with 400', async () => {
        const res = await request(app)
          .put('/v1/device/apps/DEV001/install-source/com.example.app')
          .send({ installer: 'not a package' });
        expect(res.status).toBe(400);
        expect(mockedSuShell).not.toHaveBeenCalled();
      });

      it('rejects a blank/omitted installer with 400', async () => {
        const res = await request(app)
          .put('/v1/device/apps/DEV001/install-source/com.example.app')
          .send({});
        expect(res.status).toBe(400);
        expect(mockedSuShell).not.toHaveBeenCalled();
      });

      it('rejects an invalid package name with 400', async () => {
        const res = await request(app)
          .put('/v1/device/apps/DEV001/install-source/123bad')
          .send({ installer: 'com.android.vending' });
        expect(res.status).toBe(400);
      });

      it('returns 500 with the device output when set fails', async () => {
        mockedAdbShell.mockImplementation(async (_dev: string, cmd: string) => {
          if (cmd === 'id -u') return '2000';
          return '';
        });
        mockedSuShell.mockResolvedValueOnce('Failure [INSTALL_FAILED]');
        const res = await request(app)
          .put('/v1/device/apps/DEV001/install-source/com.example.app')
          .send({ installer: 'com.android.vending' });
        expect(res.status).toBe(500);
        expect(res.body.error).toContain('Failure');
      });

      it('returns a clear root-required error (403) when su is missing and adbd is not root', async () => {
        // Non-root shell, and the su attempt throws the classic "not found".
        mockedAdbShell.mockImplementation(async (_dev: string, cmd: string) => {
          if (cmd === 'id -u') return '2000';
          return '';
        });
        mockedSuShell.mockRejectedValueOnce(
          new Error('Command failed: adb -s DEV001 shell su -c \'pm set-installer ...\'\nsu: inaccessible or not found'),
        );
        const res = await request(app)
          .put('/v1/device/apps/DEV001/install-source/com.example.app')
          .send({ installer: 'com.android.vending' });
        expect(res.status).toBe(403);
        expect(res.body.success).toBe(false);
        // Actionable message, NOT a raw device dump.
        expect(res.body.error).toMatch(/requires root/i);
        expect(res.body.error).not.toMatch(/inaccessible or not found/i);
      });

      it('returns the root-required error (403) when su output reports it is missing', async () => {
        mockedAdbShell.mockImplementation(async (_dev: string, cmd: string) => {
          if (cmd === 'id -u') return '2000';
          return '';
        });
        // Some shells print the failure to stdout rather than throwing.
        mockedSuShell.mockResolvedValueOnce('/system/bin/sh: su: not found');
        const res = await request(app)
          .put('/v1/device/apps/DEV001/install-source/com.example.app')
          .send({ installer: 'com.android.vending' });
        expect(res.status).toBe(403);
        expect(res.body.error).toMatch(/requires root/i);
      });

      it('returns 500 (not the root-required message) for an unrelated shell error', async () => {
        mockedAdbShell.mockImplementation(async (_dev: string, cmd: string) => {
          if (cmd === 'id -u') return '2000';
          return '';
        });
        mockedSuShell.mockRejectedValueOnce(new Error('adb: device offline'));
        const res = await request(app)
          .put('/v1/device/apps/DEV001/install-source/com.example.app')
          .send({ installer: 'com.android.vending' });
        expect(res.status).toBe(500);
        expect(res.body.error).toContain('device offline');
      });
    });
  });

});

describe('runPrivileged', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('runs the command directly via the plain shell when adbd is root (id -u=0)', async () => {
    mockedAdbShell.mockImplementation(async (_dev: string, cmd: string) => {
      if (cmd === 'id -u') return '0';
      return 'DIRECT_OK';
    });
    const out = await runPrivileged('DEV001', 'pm set-installer a.b c.d');
    expect(out).toBe('DIRECT_OK');
    expect(mockedAdbShell).toHaveBeenCalledWith('DEV001', 'pm set-installer a.b c.d');
    expect(mockedSuShell).not.toHaveBeenCalled();
  });

  it('routes through suShell (su -c) when the shell uid is non-zero', async () => {
    mockedAdbShell.mockImplementation(async (_dev: string, cmd: string) => {
      if (cmd === 'id -u') return '2000';
      return '';
    });
    mockedSuShell.mockResolvedValueOnce('SU_OK');
    const out = await runPrivileged('DEV001', 'pm set-installer a.b c.d');
    expect(out).toBe('SU_OK');
    expect(mockedSuShell).toHaveBeenCalledWith('DEV001', 'pm set-installer a.b c.d');
  });
});

describe('parseInstallerPackageName', () => {
  it('parses a normal installer value', () => {
    expect(parseInstallerPackageName('installerPackageName=com.android.vending')).toBe('com.android.vending');
  });

  it('tolerates surrounding dumpsys text and whitespace', () => {
    const blob = 'Packages:\n  Package [x]:\n    installerPackageName=org.fdroid.fdroid  \n    other=1';
    expect(parseInstallerPackageName(blob)).toBe('org.fdroid.fdroid');
  });

  it('returns null for installerPackageName=null', () => {
    expect(parseInstallerPackageName('    installerPackageName=null')).toBeNull();
  });

  it('returns null when the line is absent', () => {
    expect(parseInstallerPackageName('Packages:\n  versionCode=1\n  versionName=1.0')).toBeNull();
  });

  it('returns null for an empty value', () => {
    expect(parseInstallerPackageName('installerPackageName=')).toBeNull();
  });
});

describe('GET /v1/apps/tracked latestAnalysis enrichment', () => {
  it('includes the latest job for the latest version, null when none', async () => {
    const db = createTestDb();
    const { app } = createApp(db);

    db.insert(trackedApps).values({ packageName: 'com.fixture.one', appName: 'One', createdAt: new Date() }).run();
    const tracked = db.select().from(trackedApps).all()[0];
    db.insert(apkVersions).values({
      trackedAppId: tracked.id, versionCode: 1, versionName: '1.0', filename: '1_1.0.apk',
      fileSize: 100, deviceId: null, source: 'device', downloadedAt: new Date(),
    }).run();
    db.insert(apkVersions).values({
      trackedAppId: tracked.id, versionCode: 2, versionName: '2.0', filename: '2_2.0.apk',
      fileSize: 100, deviceId: null, source: 'device', downloadedAt: new Date(),
    }).run();
    const versions = db.select().from(apkVersions).all();
    const latest = versions.find(v => v.versionCode === 2)!;
    const older = versions.find(v => v.versionCode === 1)!;
    db.insert(analysisJobs).values({ apkVersionId: older.id, status: 'completed', stage: 'done', createdAt: new Date(1000) }).run();
    db.insert(analysisJobs).values({ apkVersionId: latest.id, status: 'failed', stage: null, error: 'boom', createdAt: new Date(2000) }).run();
    db.insert(analysisJobs).values({ apkVersionId: latest.id, status: 'running', stage: 'decompiling', createdAt: new Date(3000) }).run();

    const res = await request(app).get('/v1/apps/tracked');
    expect(res.status).toBe(200);
    const item = res.body.data.find((a: any) => a.packageName === 'com.fixture.one');
    expect(item.latestVersion.versionCode).toBe(2);
    expect(item.latestAnalysis).toEqual({ status: 'running', stage: 'decompiling', error: null });
  });

  it('does not leak an older version job even when it is the newest job overall', async () => {
    const db = createTestDb();
    const { app } = createApp(db);
    db.insert(trackedApps).values({ packageName: 'com.fixture.iso', appName: 'Iso', createdAt: new Date() }).run();
    const tracked = db.select().from(trackedApps).all()[0];
    db.insert(apkVersions).values({
      trackedAppId: tracked.id, versionCode: 10, versionName: '1.0', filename: '10.apk',
      fileSize: 1, deviceId: null, source: 'device', downloadedAt: new Date(),
    }).run();
    db.insert(apkVersions).values({
      trackedAppId: tracked.id, versionCode: 20, versionName: '2.0', filename: '20.apk',
      fileSize: 1, deviceId: null, source: 'device', downloadedAt: new Date(),
    }).run();
    const versions = db.select().from(apkVersions).all();
    const latest = versions.find(v => v.versionCode === 20)!;
    const older = versions.find(v => v.versionCode === 10)!;
    // Latest version's only job is inserted FIRST (lower id); the older version's
    // job is inserted LAST (highest id overall). The latest version must still
    // report its own job, not the globally-newest one.
    db.insert(analysisJobs).values({ apkVersionId: latest.id, status: 'completed', stage: 'done', createdAt: new Date(1000) }).run();
    db.insert(analysisJobs).values({ apkVersionId: older.id, status: 'failed', stage: null, error: 'old boom', createdAt: new Date(2000) }).run();

    const res = await request(app).get('/v1/apps/tracked');
    const item = res.body.data.find((a: any) => a.packageName === 'com.fixture.iso');
    expect(item.latestVersion.versionCode).toBe(20);
    expect(item.latestAnalysis).toEqual({ status: 'completed', stage: 'done', error: null });
  });

  it('returns latestAnalysis null when latest version has no jobs', async () => {
    const db = createTestDb();
    const { app } = createApp(db);
    db.insert(trackedApps).values({ packageName: 'com.fixture.two', appName: null, createdAt: new Date() }).run();
    const tracked = db.select().from(trackedApps).all()[0];
    db.insert(apkVersions).values({
      trackedAppId: tracked.id, versionCode: 5, versionName: '5.0', filename: '5_5.0.apk',
      fileSize: 1, deviceId: null, source: 'upload', downloadedAt: new Date(),
    }).run();
    const res = await request(app).get('/v1/apps/tracked');
    const item = res.body.data.find((a: any) => a.packageName === 'com.fixture.two');
    expect(item.latestAnalysis).toBeNull();
  });
});
