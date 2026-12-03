import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as schema from '../db/schema';
import { AutomationRunner } from './automation-runner';
import { AutomationCompiler } from './automation-compiler';
import { PythonBridgeManager } from './python-bridge';
import type { AppDatabase } from '../db/index';
import { createTestDb } from '../test-utils/create-test-db';
import { recordAuthor } from './automation-authors';

vi.mock('../websocket/index', () => ({ broadcastToAll: vi.fn() }));

const IOS = '00008030-IOS';
const ANDROID = 'ANDROID-SERIAL';

describe('AutomationRunner with an iOS device', () => {
  let db: AppDatabase;
  let bridgeManager: PythonBridgeManager;
  let getBridge: ReturnType<typeof vi.spyOn>;
  let compiler: AutomationCompiler;
  let androidDm: Record<string, any>;
  let iosDm: Record<string, any>;

  beforeEach(() => {
    db = createTestDb();
    compiler = new AutomationCompiler();
    bridgeManager = new PythonBridgeManager(db);
    getBridge = vi.spyOn(bridgeManager, 'getBridge').mockResolvedValue({
      deviceId: ANDROID, port: 9100, process: {} as any, isRunning: () => true,
      resetIdleTimer: vi.fn(), disableIdleTimeout: vi.fn(), enableIdleTimeout: vi.fn(), stop: vi.fn(),
    });

    db.insert(schema.devices).values({ id: IOS, name: 'iPhone', platform: 'ios' }).run();
    db.insert(schema.devices).values({ id: ANDROID, name: 'Pixel', platform: 'android' }).run();

    androidDm = {
      tryAcquireBusy: vi.fn().mockReturnValue(true),
      markIdle: vi.fn(),
      refreshBusy: vi.fn(),
      executeShellCommand: vi.fn().mockResolvedValue(''),
      unlockDevice: vi.fn().mockResolvedValue(undefined),
      injectMitmproxyCaCert: vi.fn().mockResolvedValue(undefined),
      activateWireGuardTunnel: vi.fn().mockResolvedValue(undefined),
      deactivateWireGuardTunnel: vi.fn().mockResolvedValue(undefined),
      testTunnelConnectivity: vi.fn().mockResolvedValue({ success: true }),
    };
    iosDm = {
      tryAcquireBusy: vi.fn().mockReturnValue(true),
      markIdle: vi.fn(),
      launchWda: vi.fn().mockResolvedValue({ success: true, port: 9400 }),
      launchApp: vi.fn().mockResolvedValue(undefined),
      wdaTap: vi.fn().mockResolvedValue({ success: true }),
      invalidateDomCache: vi.fn(),
      getAppInfo: vi.fn().mockResolvedValue({ versionName: '1.0', versionCode: 1 }),
      screenshotWithFallback: vi.fn().mockResolvedValue({ image: 'UE5H', format: 'png' }),
      wakeAndUnlock: vi.fn().mockResolvedValue({ status: 'unlocked', detail: '' }),
      sleepDevice: vi.fn().mockResolvedValue({ status: 'sleeping' }),
    };
  });

  afterEach(() => { vi.restoreAllMocks(); });

  function create(code: string, opts: { requiresHttpsCapture?: boolean; isRule?: boolean } = {}) {
    const now = new Date();
    db.insert(schema.automations).values({
      name: 'iOS automation', code, passcode: 'p', isRule: opts.isRule ?? false, isCaptureRule: false, priority: 0,
      timeoutMs: 30_000, requiresHttpsCapture: opts.requiresHttpsCapture ?? false, enabled: true, createdAt: now, updatedAt: now,
    }).run();
    return db.select().from(schema.automations).all().pop()!;
  }

  function makeRunner(extra: { mitm?: any } = {}) {
    const r = new AutomationRunner(db, bridgeManager, compiler, extra.mitm, androidDm as any);
    r.setIosDeviceManager(iosDm as any);
    return r;
  }

  const SCRIPT = `export default async function(d: any) { await d.startApp('com.example'); await d.tapAt(1, 2); }`;

  it('runs the script against the iOS manager, never the Android bridge', async () => {
    const auto = create(SCRIPT);
    const result = await makeRunner().runAutomation(auto.id, IOS, 'manual');

    expect(result).toMatchObject({ success: true });
    expect(iosDm.launchApp).toHaveBeenCalledWith(IOS, 'com.example');
    expect(iosDm.wdaTap).toHaveBeenCalledWith(IOS, 1, 2);
    expect(getBridge).not.toHaveBeenCalled();
    expect(androidDm.executeShellCommand).not.toHaveBeenCalled();
  });

  it('takes and releases the busy lock on the iOS manager, not the Android one', async () => {
    const auto = create(SCRIPT);
    await makeRunner().runAutomation(auto.id, IOS, 'manual');

    expect(iosDm.tryAcquireBusy).toHaveBeenCalledWith(IOS, 'automation');
    expect(iosDm.markIdle).toHaveBeenCalledWith(IOS);
    expect(androidDm.tryAcquireBusy).not.toHaveBeenCalled();
    expect(androidDm.markIdle).not.toHaveBeenCalled();
    expect(iosDm.tryAcquireBusy.mock.invocationCallOrder[0]).toBeLessThan(iosDm.markIdle.mock.invocationCallOrder[0]);
  });

  it('releases the iOS lock even when the script fails', async () => {
    const auto = create(`export default async function(d: any) { throw new Error('boom'); }`);
    const result = await makeRunner().runAutomation(auto.id, IOS, 'manual');
    expect(result.success).toBe(false);
    expect(iosDm.markIdle).toHaveBeenCalledWith(IOS);
  });

  it('rejects a run when the iOS device is already busy', async () => {
    iosDm.tryAcquireBusy.mockReturnValue(false);
    const auto = create(SCRIPT);
    await expect(makeRunner().runAutomation(auto.id, IOS, 'manual')).rejects.toThrow(`Device ${IOS} is busy`);
    expect(iosDm.markIdle).not.toHaveBeenCalled();
    expect(androidDm.tryAcquireBusy).not.toHaveBeenCalled();
  });

  it('starts WebDriverAgent before the script runs', async () => {
    const order: string[] = [];
    iosDm.launchWda.mockImplementation(async () => { order.push('wda'); return { success: true }; });
    iosDm.launchApp.mockImplementation(async () => { order.push('script'); });
    const auto = create(`export default async function(d: any) { await d.startApp('com.example'); }`);

    await makeRunner().runAutomation(auto.id, IOS, 'manual');

    // Bounded: setup runs before the run's timeout and cancel are armed.
    expect(iosDm.launchWda).toHaveBeenCalledWith(IOS, { waitMs: 30_000 });
    expect(order).toEqual(['wda', 'script']);
  });

  it('carries on when WebDriverAgent cannot start (scripts that only launch apps still work)', async () => {
    iosDm.launchWda.mockRejectedValue(new Error('WebDriverAgent is not installed'));
    const auto = create(`export default async function(d: any) { await d.startApp('com.example'); }`);
    const result = await makeRunner().runAutomation(auto.id, IOS, 'manual');
    expect(result.success).toBe(true);
    expect(iosDm.launchApp).toHaveBeenCalled();
  });

  it('does not run adb housekeeping after a scheduled iOS run', async () => {
    const auto = create(`export default async function(d: any) { }`);
    await makeRunner().runAutomation(auto.id, IOS, 'schedule');
    expect(androidDm.executeShellCommand).not.toHaveBeenCalled();
    expect(androidDm.deactivateWireGuardTunnel).not.toHaveBeenCalled();
  });

  it('starts the capture proxy for requiresHttpsCapture without touching adb or WireGuard', async () => {
    let capturing = false;
    const mitm = {
      isCapturing: vi.fn(() => capturing),
      startCapture: vi.fn(async () => { capturing = true; return { port: 51820 }; }),
      stopCapture: vi.fn(async () => { capturing = false; }),
    };
    const auto = create(`export default async function(d: any) { }`, { requiresHttpsCapture: true });

    const result = await makeRunner({ mitm }).runAutomation(auto.id, IOS, 'manual');

    expect(result.success).toBe(true);
    expect(mitm.startCapture).toHaveBeenCalledWith(IOS, expect.objectContaining({ deviceId: IOS }));
    expect(androidDm.injectMitmproxyCaCert).not.toHaveBeenCalled();
    expect(androidDm.activateWireGuardTunnel).not.toHaveBeenCalled();
    expect(androidDm.deactivateWireGuardTunnel).not.toHaveBeenCalled();
    expect(mitm.stopCapture).toHaveBeenCalledWith(IOS); // the run's own capture is still torn down
  });

  it('waits for an always-on iPhone tunnel to reconnect before running the script', async () => {
    let capturing = false;
    const order: string[] = [];
    const mitm = {
      isCapturing: vi.fn(() => capturing),
      startCapture: vi.fn(async () => { capturing = true; order.push('capture'); return undefined; }),
      stopCapture: vi.fn(async () => { capturing = false; }),
      passthroughPort: vi.fn(() => 51821),
      awaitTunnel: vi.fn(async () => { order.push('reconnected'); return true; }),
    };
    iosDm.launchApp.mockImplementation(async () => { order.push('script'); });
    const auto = create(`export default async function(d: any) { await d.startApp('com.example'); }`, { requiresHttpsCapture: true });

    const result = await makeRunner({ mitm }).runAutomation(auto.id, IOS, 'manual');

    expect(result.success).toBe(true);
    expect(mitm.awaitTunnel).toHaveBeenCalledWith(IOS);
    expect(order).toEqual(['capture', 'reconnected', 'script']);
  });

  it('device.setProxy on an always-on iPhone waits for the reconnect before the script carries on', async () => {
    let capturing = false;
    const order: string[] = [];
    const mitm = {
      isCapturing: vi.fn(() => capturing),
      startCapture: vi.fn(async () => { capturing = true; order.push('capture'); return undefined; }),
      restartCapture: vi.fn(async () => { order.push('restart'); return undefined; }),
      stopCapture: vi.fn(async () => { capturing = false; }),
      passthroughPort: vi.fn(() => 51821),
      awaitTunnel: vi.fn(async () => { order.push('reconnected'); return true; }),
    };
    iosDm.launchApp.mockImplementation(async () => { order.push('script'); });
    const auto = create(`export default async function(d: any) { await d.setProxy('normal'); await d.startApp('com.example'); }`);
    // setProxy is gated on the proxies scope; give the script's author admin access.
    const now = new Date();
    db.insert(schema.users).values({ username: 'admin2', providerId: 'core.local', scopes: ['core.admin:*'], enabled: true, createdAt: now, updatedAt: now }).run();
    const user = db.select().from(schema.users).all().pop()!;
    recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set(['core.admin:*']) });

    const result = await makeRunner({ mitm }).runAutomation(auto.id, IOS, 'manual');

    expect(result.success).toBe(true);
    expect(order).toEqual(['capture', 'reconnected', 'script']);
  });

  it('device.setProxy starts the capture proxy on iOS without adb', async () => {
    let capturing = false;
    const mitm = {
      isCapturing: vi.fn(() => capturing),
      startCapture: vi.fn(async () => { capturing = true; return { port: 51820 }; }),
      restartCapture: vi.fn(),
      stopCapture: vi.fn(async () => { capturing = false; }),
    };
    const auto = create(`export default async function(d: any) { await d.setProxy('normal'); }`);
    // setProxy is gated on the proxies scope; give the script's author admin access.
    const now = new Date();
    db.insert(schema.users).values({ username: 'admin1', providerId: 'core.local', scopes: ['core.admin:*'], enabled: true, createdAt: now, updatedAt: now }).run();
    const user = db.select().from(schema.users).all().pop()!;
    recordAuthor(db, auto.id, { userId: user.id, effectiveScopes: new Set(['core.admin:*']) });

    const result = await makeRunner({ mitm }).runAutomation(auto.id, IOS, 'manual');

    expect(result.success).toBe(true);
    expect(mitm.startCapture).toHaveBeenCalled();
    expect(androidDm.injectMitmproxyCaCert).not.toHaveBeenCalled();
    expect(androidDm.activateWireGuardTunnel).not.toHaveBeenCalled();
    expect(mitm.stopCapture).toHaveBeenCalledWith(IOS);
  });

  describe('rule automations', () => {
    it('resolve selectors from the DOM on iOS even though the runner skips ATX-free mode for rules', async () => {
      iosDm.wdaDomParsed = vi.fn().mockResolvedValue({
        className: 'root', text: '', resourceId: '', description: '', bounds: [0, 0, 100, 100], clickable: false, enabled: true,
        children: [{ className: 'Button', text: 'OK', resourceId: '', description: '', bounds: [10, 10, 30, 30], clickable: true, enabled: true, children: [] }],
      });
      const auto = create(`export default async function(d: any) { await d.click({ text: 'OK' }); }`, { isRule: true });

      const result = await makeRunner().runAutomation(auto.id, IOS, 'manual');

      expect(result.success).toBe(true);
      expect(iosDm.wdaTap).toHaveBeenCalledWith(IOS, 20, 20);
    });
  });

  describe('wake and screen-off around runs', () => {
    it('wakes and unlocks the iPhone before the script', async () => {
      const auto = create(`export default async function(d: any) { }`);
      await makeRunner().runAutomation(auto.id, IOS, 'manual');
      expect(iosDm.wakeAndUnlock).toHaveBeenCalledWith(IOS);
    });

    it('carries on when the phone cannot be woken', async () => {
      iosDm.wakeAndUnlock.mockRejectedValue(new Error('the display stayed off'));
      const auto = create(`export default async function(d: any) { }`);
      const result = await makeRunner().runAutomation(auto.id, IOS, 'manual');
      expect(result.success).toBe(true);
    });

    it('turns the iPhone screen off after a scheduled run, not after a manual one', async () => {
      const auto = create(`export default async function(d: any) { }`);
      await makeRunner().runAutomation(auto.id, IOS, 'manual');
      expect(iosDm.sleepDevice).not.toHaveBeenCalled();
      await makeRunner().runAutomation(auto.id, IOS, 'schedule');
      expect(iosDm.sleepDevice).toHaveBeenCalledWith(IOS);
      expect(androidDm.executeShellCommand).not.toHaveBeenCalledWith(IOS, 'input keyevent KEYCODE_SLEEP');
    });
  });

  describe('Android devices are unaffected when an iOS manager is wired', () => {
    it('still uses the Android manager and bridge', async () => {
      const auto = create(`export default async function(d: any) { }`);
      await makeRunner().runAutomation(auto.id, ANDROID, 'manual');

      expect(androidDm.tryAcquireBusy).toHaveBeenCalledWith(ANDROID, 'automation');
      expect(androidDm.markIdle).toHaveBeenCalledWith(ANDROID);
      expect(iosDm.tryAcquireBusy).not.toHaveBeenCalled();
      expect(iosDm.launchWda).not.toHaveBeenCalled();
      expect(getBridge).toHaveBeenCalledWith(ANDROID);
    });

    it('still turns the screen off after a scheduled Android run', async () => {
      const auto = create(`export default async function(d: any) { }`);
      await makeRunner().runAutomation(auto.id, ANDROID, 'schedule');
      expect(androidDm.executeShellCommand).toHaveBeenCalledWith(ANDROID, 'input keyevent KEYCODE_SLEEP');
    });
  });
});
