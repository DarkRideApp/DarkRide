import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';

const execFileCalls = vi.hoisted(() => ({
  calls: [] as string[][],
  result: { stdout: 'Success', stderr: '' } as { stdout: string; stderr: string },
}));

vi.mock('child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('child_process')>();
  const execFile = (_cmd: string, args: string[], _opts: unknown, cb: (err: unknown, out: unknown) => void) => {
    execFileCalls.calls.push(args);
    cb(null, execFileCalls.result);
  };
  return { ...original, default: { ...original, execFile }, execFile };
});

vi.mock('../../device-manager', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../device-manager')>();
  return { ...original, adbShell: vi.fn(), adbCommand: vi.fn(), adbPull: vi.fn(), suShell: vi.fn() };
});

vi.mock('../../../logs', () => ({
  createLoggers: () => ({ log: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));

vi.mock('../../../websocket/index', () => ({ broadcastToAll: vi.fn() }));

// The routes stat and create APK files; keep them off the real disk.
vi.mock('fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('fs')>();
  const statSync = vi.fn(() => ({ size: 4096, isDirectory: () => false }));
  const existsSync = vi.fn(() => true);
  const mkdirSync = vi.fn();
  return { ...original, default: { ...original, statSync, existsSync, mkdirSync }, statSync, existsSync, mkdirSync };
});

import * as schema from '../../../db/schema';
import { clearEndpoints } from '../../../api/api-service';
import { registerAppEndpoints } from '../../../api/apps';
import { registerApkDiffEndpoints } from '../../../api/diff';
import { registerAnalysisEndpoints } from '../../../api/analysis';
import { createTestDb } from '../../../test-utils/create-test-db';
import { ApkAnalyzerService } from '../../apk-analyzer';
import { ApkDiffEngine } from '../../apk-diff-engine';
import { adbShell, adbPull } from '../../device-manager';
import type { ToolCaller } from '../../ai-tools';
import { runRouteTool, type RouteToolSpec } from '../dispatch';
import { APK_TOOLS } from './apk';

const { trackedApps, apkVersions, analysisJobs, apkDiffReports } = schema;

function tool(name: string): RouteToolSpec {
  const t = APK_TOOLS.find((s) => s.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}

function caller(scopes: string[]): ToolCaller {
  return { userId: 3, username: 'tester', via: 'oauth', effectiveScopes: new Set(scopes) };
}

const MANAGE = caller(['core.apk:read', 'core.apk:manage']);
const READ = caller(['core.apk:read']);
const ADMIN = caller(['core.admin:*']);

let db: ReturnType<typeof createTestDb>;
let analyzer: ApkAnalyzerService;
let diffEngine: ApkDiffEngine;
let deviceManager: { isOnline: ReturnType<typeof vi.fn> };

function seedApp(packageName = 'com.example.app'): number {
  db.insert(trackedApps).values({ packageName, appName: 'Example', createdAt: new Date() }).run();
  return db.select().from(trackedApps).where(eq(trackedApps.packageName, packageName)).all()[0].id;
}

function seedVersion(trackedAppId: number, versionCode: number): number {
  db.insert(apkVersions).values({
    trackedAppId,
    versionCode,
    versionName: `${versionCode}.0`,
    filename: `${versionCode}_${versionCode}.0.apk`,
    downloadedAt: new Date(),
  }).run();
  return db.select().from(apkVersions).all().find((v) => v.versionCode === versionCode && v.trackedAppId === trackedAppId)!.id;
}

beforeEach(() => {
  clearEndpoints();
  vi.mocked(adbShell).mockReset();
  vi.mocked(adbPull).mockReset();
  execFileCalls.calls = [];
  execFileCalls.result = { stdout: 'Success', stderr: '' };
  db = createTestDb();
  analyzer = new ApkAnalyzerService(db as any);
  diffEngine = new ApkDiffEngine(db as any);
  deviceManager = { isOnline: vi.fn(() => true) };
  registerAppEndpoints(deviceManager as any, db as any, undefined, analyzer);
  registerAnalysisEndpoints(db as any, analyzer);
  registerApkDiffEndpoints(db as any, diffEngine);
});

describe('APK_TOOLS specs', () => {
  it('has the expected tools', () => {
    expect(APK_TOOLS.map((t) => t.name).sort()).toEqual([
      'cancel_apk_analysis_job',
      'get_apk_analysis_status',
      'get_apk_diff_report',
      'install_apk_version',
      'list_recent_analysis_jobs',
      'pull_apk_from_device',
      'start_apk_ai_review',
      'start_apk_diff',
    ]);
  });

  it('gives the long-running mutations a real timeout and a way to check', () => {
    for (const name of ['install_apk_version', 'pull_apk_from_device']) {
      const t = tool(name);
      expect(t.timeoutMs).toBeGreaterThanOrEqual(120_000);
      expect(t.onTimeout).toMatch(/get_app_versions|package-version|list_device_apps/);
    }
  });

  it('says where the diff reportId comes from', () => {
    expect(tool('get_apk_diff_report').description).toMatch(/reportId/);
    expect(tool('get_apk_diff_report').description).toMatch(/get_diff_overview/);
    expect(tool('start_apk_diff').description).toMatch(/get_apk_diff_report/);
  });

  it('says the AI review uses the configured AI provider', () => {
    expect(tool('start_apk_ai_review').description).toMatch(/AI provider configured/);
  });
});

describe('install_apk_version', () => {
  it('fails fast on an offline device, before any adb call', async () => {
    const versionId = seedVersion(seedApp(), 100);
    deviceManager.isOnline.mockReturnValue(false);
    await expect(
      runRouteTool(tool('install_apk_version'), { deviceId: 'emulator-5554', versionId }, MANAGE),
    ).rejects.toThrow('install_apk_version: 400 Device is not online');
    expect(execFileCalls.calls).toHaveLength(0);
  });

  it('installs the stored APK on the device with adb install -r', async () => {
    const versionId = seedVersion(seedApp(), 100);
    const out = await runRouteTool(tool('install_apk_version'), { deviceId: 'emulator-5554', versionId }, MANAGE);
    expect(out).toEqual({ packageName: 'com.example.app', versionCode: 100 });
    expect(execFileCalls.calls).toHaveLength(1);
    const args = execFileCalls.calls[0];
    expect(args.slice(0, 4)).toEqual(['-s', 'emulator-5554', 'install', '-r']);
    expect(args[4]).toMatch(/com\.example\.app[\\/]100_100\.0\.apk$/);
  });

  it('reports the adb failure reason', async () => {
    const versionId = seedVersion(seedApp(), 100);
    execFileCalls.result = { stdout: 'Failure [INSTALL_FAILED_VERSION_DOWNGRADE]', stderr: '' };
    await expect(
      runRouteTool(tool('install_apk_version'), { deviceId: 'emulator-5554', versionId }, MANAGE),
    ).rejects.toThrow('install_apk_version: 500 Install failed: INSTALL_FAILED_VERSION_DOWNGRADE');
  });

  it('404s an unknown version', async () => {
    await expect(
      runRouteTool(tool('install_apk_version'), { deviceId: 'emulator-5554', versionId: 999 }, MANAGE),
    ).rejects.toThrow(/404 APK version not found/);
    expect(execFileCalls.calls).toHaveLength(0);
  });

  it('rejects a versionId that is not a positive integer before the route runs', async () => {
    await expect(
      runRouteTool(tool('install_apk_version'), { deviceId: 'emulator-5554', versionId: 'abc' }, MANAGE),
    ).rejects.toThrow(/versionId must be a positive integer/);
    expect(execFileCalls.calls).toHaveLength(0);
  });

  it('refuses a read-only caller and never runs adb', async () => {
    const versionId = seedVersion(seedApp(), 100);
    await expect(
      runRouteTool(tool('install_apk_version'), { deviceId: 'emulator-5554', versionId }, READ),
    ).rejects.toThrow(/missing core\.apk:manage/);
    expect(execFileCalls.calls).toHaveLength(0);
  });
});

describe('pull_apk_from_device', () => {
  function fakeDevice() {
    vi.mocked(adbShell).mockImplementation(async (_d: string, cmd: string) => {
      if (cmd.startsWith('pm path')) return 'package:/data/app/com.example.app-1/base.apk';
      if (cmd.startsWith('dumpsys package')) return 'Packages:\n  versionCode=210\n  versionName=2.1.0';
      return '';
    });
    vi.mocked(adbPull).mockResolvedValue(undefined as any);
  }

  it('stores the version, tracks the app, queues analysis and returns the versionId', async () => {
    fakeDevice();
    const out = (await runRouteTool(
      tool('pull_apk_from_device'),
      { deviceId: 'emulator-5554', packageName: 'com.example.app' },
      MANAGE,
    )) as Record<string, unknown>;

    const version = db.select().from(apkVersions).all()[0];
    expect(out).toMatchObject({
      versionId: version.id,
      trackedAppId: version.trackedAppId,
      versionCode: 210,
      versionName: '2.1.0',
      fileSize: 4096,
      source: 'device',
    });
    expect(Object.keys(out)).not.toContain('filename');
    expect(db.select().from(trackedApps).all().map((a) => a.packageName)).toEqual(['com.example.app']);
    expect(vi.mocked(adbShell)).toHaveBeenCalledWith('emulator-5554', 'pm path com.example.app', 5000);
    expect(vi.mocked(adbPull)).toHaveBeenCalledWith(
      'emulator-5554',
      '/data/app/com.example.app-1/base.apk',
      expect.stringMatching(/210_2\.1\.0\.apk$/),
    );

    // The auto-queued analysis job is what get_apk_analysis_status then sees.
    await vi.waitFor(() => expect(db.select().from(analysisJobs).all()).toHaveLength(1));
    const status = (await runRouteTool(tool('get_apk_analysis_status'), { versionId: version.id }, READ)) as any;
    expect(status).toMatchObject({ apkVersionId: version.id, status: 'pending', aiRunning: false });
  });

  it('refuses a package name that is not reverse-DNS, before any shell command', async () => {
    fakeDevice();
    await expect(
      runRouteTool(tool('pull_apk_from_device'), { deviceId: 'emulator-5554', packageName: 'x; reboot' }, MANAGE),
    ).rejects.toThrow(/packageName must be a reverse-DNS package name/);
    expect(vi.mocked(adbShell)).not.toHaveBeenCalled();
  });

  it('says so when the device is offline', async () => {
    deviceManager.isOnline.mockReturnValue(false);
    await expect(
      runRouteTool(tool('pull_apk_from_device'), { deviceId: 'emulator-5554', packageName: 'com.example.app' }, MANAGE),
    ).rejects.toThrow('pull_apk_from_device: 400 Device is not online');
  });
});

describe('analysis status, jobs and cancel', () => {
  it('get_apk_analysis_status says when a version was never analysed', async () => {
    const versionId = seedVersion(seedApp(), 1);
    expect(await runRouteTool(tool('get_apk_analysis_status'), { versionId }, READ)).toMatchObject({ job: null });
  });

  it('cancel_apk_analysis_job cancels a pending job, then refuses a second cancel', async () => {
    const versionId = seedVersion(seedApp(), 1);
    const jobId = await analyzer.enqueue(versionId);

    expect(await runRouteTool(tool('cancel_apk_analysis_job'), { jobId }, MANAGE)).toEqual({ cancelled: true, jobId });
    const row = db.select().from(analysisJobs).where(eq(analysisJobs.id, jobId)).all()[0];
    expect(row.status).toBe('failed');
    expect(row.error).toBe('Cancelled by user');

    await expect(runRouteTool(tool('cancel_apk_analysis_job'), { jobId }, MANAGE)).rejects.toThrow(/409 Job is not cancellable/);
  });

  it('cancel_apk_analysis_job is refused to a read-only caller', async () => {
    const jobId = await analyzer.enqueue(seedVersion(seedApp(), 1));
    await expect(runRouteTool(tool('cancel_apk_analysis_job'), { jobId }, READ)).rejects.toThrow(/missing core\.apk:manage/);
    expect(db.select().from(analysisJobs).all()[0].status).toBe('pending');
  });

  it('list_recent_analysis_jobs filters by status, caps the count and cuts long errors', async () => {
    const appId = seedApp();
    const now = new Date();
    for (let i = 1; i <= 6; i++) {
      const vId = seedVersion(appId, i);
      db.insert(analysisJobs).values({
        apkVersionId: vId,
        status: i % 2 === 0 ? 'failed' : 'completed',
        error: i % 2 === 0 ? 'E'.repeat(2000) : null,
        createdAt: now,
      }).run();
    }

    const out = (await runRouteTool(tool('list_recent_analysis_jobs'), { status: 'failed', limit: 2 }, READ)) as any;
    expect(out.total).toBe(3);
    expect(out.jobs).toHaveLength(2);
    expect(out.jobs.every((j: any) => j.status === 'failed')).toBe(true);
    expect(out.jobs[0]).toMatchObject({ packageName: 'com.example.app', versionCode: 6 });
    expect(out.jobs[0].error.length).toBeLessThan(600);
    expect(out.jobs[0].error).toMatch(/truncated: 2000 characters/);

    const all = (await runRouteTool(tool('list_recent_analysis_jobs'), {}, READ)) as any;
    expect(all.total).toBe(6);
    expect(all.jobs).toHaveLength(6);
  });
});

describe('start_apk_ai_review', () => {
  it('starts a review as the caller when the token may start AI runs', async () => {
    const versionId = seedVersion(seedApp(), 5);
    const spy = vi.spyOn(analyzer, 'triggerAiAgentManual').mockReturnValue({ started: true });
    const out = await runRouteTool(tool('start_apk_ai_review'), { versionId }, caller(['core.apk:manage', 'core.admin:*']));
    expect(out).toEqual({ started: true, versionId });
    expect(spy).toHaveBeenCalledWith(versionId, 3);
  });

  it('is refused by the route to a token without core.admin:*', async () => {
    const spy = vi.spyOn(analyzer, 'triggerAiAgentManual');
    await expect(runRouteTool(tool('start_apk_ai_review'), { versionId: 5 }, MANAGE)).rejects.toThrow(
      'start_apk_ai_review: 403 Insufficient scope',
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it('reports why nothing started when no AI agent is configured', async () => {
    await expect(runRouteTool(tool('start_apk_ai_review'), { versionId: 5 }, ADMIN)).rejects.toThrow(
      /409 AI agent not configured/,
    );
  });
});

describe('diff report tools', () => {
  it('get_apk_diff_report returns reportId: null when there is no report', async () => {
    const versionId = seedVersion(seedApp(), 2);
    expect(await runRouteTool(tool('get_apk_diff_report'), { versionId }, READ)).toMatchObject({ reportId: null, report: null });
  });

  it('get_apk_diff_report returns the reportId and a cut-down summary', async () => {
    const appId = seedApp();
    const oldId = seedVersion(appId, 1);
    const newId = seedVersion(appId, 2);
    const activities = Array.from({ length: 60 }, (_, i) => `com.example.app.Activity${i}`);
    const diff = {
      newVersionName: '2.0', oldVersionName: '1.0', newFileSize: 2, oldFileSize: 1,
      minSdk: { old: 24, new: 26 }, targetSdk: { old: 33, new: 34 },
      permissions: { added: ['android.permission.CAMERA'], removed: [] },
      activities: { added: activities, removed: [] },
      services: { added: [], removed: [] }, receivers: { added: [], removed: [] },
      providers: { added: [], removed: [] }, libraries: { added: [], removed: [] },
      frameworkChanges: null,
      findings: { newCount: 1, resolvedCount: 0, persistentCount: 3, bySeverity: [] },
      files: { added: 1, removed: 0, modified: 2, totalNew: 10, totalOld: 9, hasContentHash: true },
      fileListPath: null,
    };
    db.insert(apkDiffReports).values({
      apkVersionId: newId, compareVersionId: oldId, status: 'completed',
      diffJson: JSON.stringify(diff), aiSummary: 'S'.repeat(9000), createdAt: new Date(), completedAt: new Date(),
    }).run();
    const reportId = db.select().from(apkDiffReports).all()[0].id;

    const out = (await runRouteTool(tool('get_apk_diff_report'), { versionId: newId }, READ)) as any;
    expect(out).toMatchObject({ reportId, newVersionId: newId, oldVersionId: oldId, status: 'completed' });
    expect(out.summary.permissions).toMatchObject({ addedCount: 1, added: ['android.permission.CAMERA'] });
    expect(out.summary.activities.addedCount).toBe(60);
    expect(out.summary.activities.added).toHaveLength(50);
    expect(out.summary.activities.listsTruncated).toBe(true);
    expect(out.summary.findings.newCount).toBe(1);
    expect(out.aiSummary).toMatch(/truncated: 9000 characters/);
    expect(out.aiSummary.length).toBeLessThan(8100);
  });

  it('start_apk_diff explains when there is no earlier analysed version', async () => {
    const versionId = seedVersion(seedApp(), 2);
    const out = await runRouteTool(tool('start_apk_diff'), { versionId }, MANAGE);
    expect(out).toMatchObject({ started: false, reason: 'No previous version with completed analysis found' });
    expect(db.select().from(apkDiffReports).all()).toHaveLength(0);
  });

  it('start_apk_diff starts the diff for that version and points at get_apk_diff_report', async () => {
    const spy = vi.spyOn(diffEngine, 'triggerDiffManual').mockReturnValue({ started: true });
    const out = await runRouteTool(tool('start_apk_diff'), { versionId: 7 }, MANAGE);
    expect(spy).toHaveBeenCalledWith(7, { allowAiSummary: false });
    expect(out).toMatchObject({ started: true });
    expect((out as any).aiSummarySkipped).toMatch(/may not start an AI run/);
    expect((out as any).next).toMatch(/get_apk_diff_report/);
  });

  it('start_apk_diff returns the reportId of the run it started', async () => {
    vi.spyOn(diffEngine, 'triggerDiffManual').mockReturnValue({ started: true, reportId: 41, compareVersionId: 6 });
    const out = (await runRouteTool(tool('start_apk_diff'), { versionId: 7 }, MANAGE)) as any;
    expect(out).toMatchObject({ started: true, reportId: 41, compareVersionId: 6 });
  });

  it('start_apk_diff names the run already going when it does not start one', async () => {
    vi.spyOn(diffEngine, 'triggerDiffManual').mockReturnValue({
      started: false, reason: 'Diff already running for this version', reportId: 41, compareVersionId: 6,
    });
    const out = (await runRouteTool(tool('start_apk_diff'), { versionId: 7 }, MANAGE)) as any;
    expect(out).toMatchObject({ started: false, reportId: 41 });
    expect(out.next).toMatch(/already running/);
  });

  it('start_apk_diff lets an admin caller run the AI summary', async () => {
    const spy = vi.spyOn(diffEngine, 'triggerDiffManual').mockReturnValue({ started: true });
    const out = await runRouteTool(tool('start_apk_diff'), { versionId: 7 }, caller(['core.apk:manage', 'core.admin:*']));
    expect(spy).toHaveBeenCalledWith(7, { allowAiSummary: true });
    expect((out as any).aiSummarySkipped).toBeUndefined();
  });

  it('start_apk_diff is refused to a read-only caller', async () => {
    const spy = vi.spyOn(diffEngine, 'triggerDiffManual');
    await expect(runRouteTool(tool('start_apk_diff'), { versionId: 7 }, READ)).rejects.toThrow(/missing core\.apk:manage/);
    expect(spy).not.toHaveBeenCalled();
  });
});
