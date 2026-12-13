import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';
import { createTestDb } from '../test-utils/create-test-db';
import type { AppDatabase } from '../db/index';
import { CRASH_LIST_LIMIT, IosDeviceManager, toSyslogEntry, pickWdaBundleId } from './ios-device-manager';
import type { GoIosClient, ManagedProcess, IosOsTraceEntry } from './ios/go-ios-client';
import type { IosTunnelSupervisor } from './ios/ios-tunnel-supervisor';
import type { WdaClient } from './ios/wda-client';
import { WdaError } from './ios/wda-client';
import { GoIosError } from './ios/go-ios-errors';
import { HidSetupError } from './ios/hid-client';

const broadcast = vi.hoisted(() => vi.fn());
vi.mock('../websocket/index', () => ({ broadcastToAll: broadcast }));

const UDID = '00008030-001A2B3C4D5E6F';

const LOCKDOWN_17 = {
  DeviceName: "Test iPhone", ProductType: 'iPhone15,2', ProductVersion: '17.5.1', BuildVersion: '21F90',
  SerialNumber: 'F2LXYZ', WiFiAddress: 'aa:bb:cc', BluetoothAddress: 'dd:ee:ff', PhoneNumber: '+1555', CPUArchitecture: 'arm64e',
  ModelNumber: 'MQ0G3', HardwareModel: 'D73AP',
};

function deferredProcess(): { proc: ManagedProcess; finish: (r?: { code: number | null; error?: GoIosError }) => void; kill: ReturnType<typeof vi.fn> } {
  let resolve!: (v: any) => void;
  const exited = new Promise<any>((r) => { resolve = r; });
  const kill = vi.fn(() => resolve({ code: null, signal: 'SIGTERM' }));
  return { proc: { pid: 99, exited, kill }, finish: (r = { code: 0 }) => resolve({ code: r.code, signal: null, error: (r as any).error }), kill };
}

function makeClient(overrides: Record<string, any> = {}) {
  return {
    listUdids: vi.fn().mockResolvedValue([]),
    lockdownValues: vi.fn().mockResolvedValue(LOCKDOWN_17),
    batteryValues: vi.fn().mockResolvedValue({ BatteryCurrentCapacity: 81, BatteryIsCharging: true }),
    developerModeEnabled: vi.fn().mockResolvedValue(true),
    mountDeveloperImage: vi.fn().mockResolvedValue(undefined),
    listMountedImages: vi.fn().mockResolvedValue(['ab12']),
    waitForRsdServices: vi.fn().mockResolvedValue(true),
    listApps: vi.fn().mockResolvedValue([]),
    launch: vi.fn().mockResolvedValue(123),
    kill: vi.fn().mockResolvedValue(true),
    screenshot: vi.fn().mockResolvedValue(Buffer.from('PNG')),
    processes: vi.fn().mockResolvedValue([]),
    listCrashReports: vi.fn().mockResolvedValue([]),
    readCrashReport: vi.fn().mockResolvedValue(''),
    pair: vi.fn().mockResolvedValue(undefined),
    reboot: vi.fn().mockResolvedValue(undefined),
    shutdown: vi.fn().mockResolvedValue(undefined),
    start: vi.fn(),
    streamOsTrace: vi.fn(),
    ...overrides,
  } as unknown as GoIosClient & Record<string, any>;
}

function makeTunnel(overrides: Record<string, any> = {}) {
  return {
    ensureRunning: vi.fn().mockResolvedValue(undefined),
    tunnelFor: vi.fn().mockResolvedValue({ udid: UDID, address: 'fd::1', rsdPort: 1, userspace: true, userspacePort: 2 }),
    listTunnels: vi.fn().mockResolvedValue([]),
    refresh: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    state: 'running',
    lastError: null,
    ...overrides,
  } as unknown as IosTunnelSupervisor & Record<string, any>;
}

function makeWda(overrides: Record<string, any> = {}) {
  return {
    baseUrl: 'http://127.0.0.1:9400',
    isReachable: vi.fn().mockResolvedValue(true),
    screenshot: vi.fn().mockResolvedValue('V0RB'),
    tap: vi.fn().mockResolvedValue(undefined),
    launchApp: vi.fn().mockResolvedValue(undefined),
    terminateApp: vi.fn().mockResolvedValue(undefined),
    lock: vi.fn().mockResolvedValue(undefined),
    activeApp: vi.fn().mockResolvedValue({ bundleId: 'com.apple.Preferences', name: 'Settings', pid: 5 }),
    ...overrides,
  } as unknown as WdaClient & Record<string, any>;
}

describe('IosDeviceManager', () => {
  let db: AppDatabase;
  let client: ReturnType<typeof makeClient>;
  let tunnel: ReturnType<typeof makeTunnel>;
  let wda: ReturnType<typeof makeWda>;
  let mgr: IosDeviceManager;

  const poll = () => (mgr as any).poll() as Promise<void>;

  beforeEach(() => {
    db = createTestDb();
    broadcast.mockClear();
    client = makeClient();
    tunnel = makeTunnel();
    wda = makeWda();
    mgr = new IosDeviceManager(db, { client, tunnel, imageDir: '/tmp/imgs', wdaClientFactory: () => wda });
  });

  afterEach(() => {
    mgr.stop();
  });

  const row = (id = UDID) => db.select().from(schema.devices).where(eq(schema.devices.id, id)).all()[0];

  describe('discovery', () => {
    it('adds a paired device to the database with its lockdown details', async () => {
      client.listUdids.mockResolvedValue([UDID]);
      await poll();

      expect(row()).toMatchObject({
        id: UDID, platform: 'ios', manufacturer: 'Apple', name: "Test iPhone", model: 'iPhone 14 Pro',
        iosVersion: '17.5.1', serialNumber: 'F2LXYZ', cpuAbi: 'arm64e',
      });
      expect(mgr.isOnline(UDID)).toBe(true);
      expect(broadcast).toHaveBeenCalledWith({ type: 'device-status', deviceId: UDID, status: 'online' });
    });

    it('starts the tunnel agent for iOS 17.4+ only', async () => {
      client.listUdids.mockResolvedValue([UDID]);
      await poll();
      expect(tunnel.ensureRunning).toHaveBeenCalledTimes(1);

      const older = makeTunnel();
      const m2 = new IosDeviceManager(createTestDb(), {
        client: makeClient({ listUdids: vi.fn().mockResolvedValue([UDID]), lockdownValues: vi.fn().mockResolvedValue({ ...LOCKDOWN_17, ProductVersion: '16.7.2' }) }),
        tunnel: older, imageDir: '/x',
      });
      await (m2 as any).poll();
      expect(older.ensureRunning).not.toHaveBeenCalled();
      m2.stop();
    });

    it('does not start the tunnel for iOS 17.0–17.3 (userspace tunnel unsupported there)', async () => {
      const t = makeTunnel();
      const m = new IosDeviceManager(createTestDb(), {
        client: makeClient({ listUdids: vi.fn().mockResolvedValue([UDID]), lockdownValues: vi.fn().mockResolvedValue({ ...LOCKDOWN_17, ProductVersion: '17.3' }) }),
        tunnel: t, imageDir: '/x',
      });
      await (m as any).poll();
      expect(t.ensureRunning).not.toHaveBeenCalled();
      m.stop();
    });

    it('records an unpaired device without details and retries only after a delay', async () => {
      client.listUdids.mockResolvedValue([UDID]);
      client.lockdownValues.mockRejectedValue(new GoIosError('could not retrieve PairRecord', 'NOT_PAIRED'));
      await poll();

      expect(row()).toMatchObject({ id: UDID, platform: 'ios', name: null });
      expect(mgr.isOnline(UDID)).toBe(true);
      expect(client.lockdownValues).toHaveBeenCalledTimes(1);

      await poll(); // immediately again: throttled
      expect(client.lockdownValues).toHaveBeenCalledTimes(1);

      (mgr as any).unpairedCheckedAt.set(UDID, Date.now() - 60_000);
      client.lockdownValues.mockResolvedValue(LOCKDOWN_17);
      await poll();
      expect(row().name).toBe("Test iPhone"); // picks up the pairing once the user taps Trust
    });

    it('stops re-reading lockdown once a device is paired', async () => {
      client.listUdids.mockResolvedValue([UDID]);
      await poll();
      await poll();
      await poll();
      expect(client.lockdownValues).toHaveBeenCalledTimes(1);
    });

    it('marks a vanished device offline, stops its WDA and syslog, and tells viewers', async () => {
      client.listUdids.mockResolvedValue([UDID]);
      await poll();
      const killWda = vi.spyOn(mgr as any, 'killWda');
      broadcast.mockClear();

      client.listUdids.mockResolvedValue([]);
      await poll();

      expect(mgr.isOnline(UDID)).toBe(false);
      expect(killWda).toHaveBeenCalledWith(UDID);
      expect(broadcast).toHaveBeenCalledWith({ type: 'device-status', deviceId: UDID, status: 'offline' });
    });

    it('reports iOS as unavailable with a remedy when the Apple USB stack is missing', async () => {
      client.listUdids.mockRejectedValue(new GoIosError('Could not connect to usbmuxd socket, is it running?', 'USBMUXD_UNAVAILABLE'));
      expect(mgr.isAvailable()).toBe(true); // optimistic until a poll says otherwise
      await poll();
      expect(mgr.isAvailable()).toBe(false);
      expect(mgr.unavailableReason()).toContain('Apple Devices');
      expect((mgr as any).pollBackoff).toBe(true);

      client.listUdids.mockResolvedValue([]);
      await poll();
      expect(mgr.isAvailable()).toBe(true);
      expect((mgr as any).pollBackoff).toBe(false);
    });

    it('lists known iOS devices with their online state', async () => {
      client.listUdids.mockResolvedValue([UDID]);
      await poll();
      client.listUdids.mockResolvedValue([]);
      await poll();
      expect(await mgr.getDevices()).toEqual([{ udid: UDID, name: "Test iPhone", isOnline: false }]);
    });
  });

  describe('device info and status', () => {
    it('combines lockdown and battery values and caches them briefly', async () => {
      const info = await mgr.getDeviceInfo(UDID);
      expect(info).toMatchObject({ device_name: "Test iPhone", model_name: 'iPhone 14 Pro', ios_version: '17.5.1', battery: { level: 81, charging: true } });
      await mgr.getDeviceInfo(UDID);
      expect(client.lockdownValues).toHaveBeenCalledTimes(1);
    });

    it('still returns device info when the battery read fails', async () => {
      client.batteryValues.mockRejectedValue(new Error('nope'));
      const info = await mgr.getDeviceInfo(UDID);
      expect(info.battery).toEqual({});
    });

    it('builds a DeviceStatus for an online device', async () => {
      client.listUdids.mockResolvedValue([UDID]);
      await poll();
      const status = await mgr.getDeviceStatus(UDID);
      expect(status).toMatchObject({ id: UDID, platform: 'ios', isOnline: true, isRooted: false, batteryLevel: 81, wifiAddress: 'aa:bb:cc', iosVersion: '17.5.1' });
    });

    it('returns null for an unknown or non-iOS device', async () => {
      expect(await mgr.getDeviceStatus('nope')).toBeNull();
    });

    it('pairs and refreshes the device', async () => {
      client.listUdids.mockResolvedValue([UDID]);
      client.lockdownValues.mockRejectedValueOnce(new GoIosError('x', 'NOT_PAIRED'));
      await poll();
      expect(row().name).toBeNull();
      expect(await mgr.pair(UDID)).toEqual({ success: true });
      expect(client.pair).toHaveBeenCalledWith(UDID);
      expect(row().name).toBe("Test iPhone");
    });

    it('reports whether a device is paired', async () => {
      expect(await mgr.checkPaired(UDID)).toEqual({ paired: true });
      client.lockdownValues.mockRejectedValue(new Error('x'));
      expect(await mgr.checkPaired(UDID)).toEqual({ paired: false });
    });
  });

  describe('developer services', () => {
    beforeEach(async () => {
      client.listUdids.mockResolvedValue([UDID]);
      await poll();
    });

    it('mounts the developer image once and retries when a command needs it', async () => {
      client.screenshot
        .mockRejectedValueOnce(new GoIosError("Could not start service with reason:'InvalidService'. Have you mounted the Developer Image?", 'DEV_IMAGE_REQUIRED'))
        .mockResolvedValueOnce(Buffer.from('PNGDATA'));

      const shot = await mgr.screenshotNative(UDID);

      expect(shot).toEqual({ image: Buffer.from('PNGDATA').toString('base64'), format: 'png' });
      expect(client.developerModeEnabled).toHaveBeenCalledWith(UDID);
      expect(client.mountDeveloperImage).toHaveBeenCalledWith(UDID, '/tmp/imgs', expect.any(AbortSignal));
      expect(tunnel.refresh).toHaveBeenCalledWith(UDID); // services only appear after the tunnel reconnects
    });

    it('does not mount twice for one failing command', async () => {
      client.screenshot.mockRejectedValue(new GoIosError('InvalidService', 'DEV_IMAGE_REQUIRED'));
      await expect(mgr.screenshotNative(UDID)).rejects.toThrow(/developer disk image/i);
      expect(client.mountDeveloperImage).toHaveBeenCalledTimes(1);
    });

    it('explains that Developer Mode is off instead of trying to mount', async () => {
      client.developerModeEnabled.mockResolvedValue(false);
      client.screenshot.mockRejectedValue(new GoIosError('InvalidService', 'DEV_IMAGE_REQUIRED'));
      await expect(mgr.screenshotNative(UDID)).rejects.toThrow(/Developer Mode/);
      expect(client.mountDeveloperImage).not.toHaveBeenCalled();
    });

    it('waits for the tunnel and retries when it is missing', async () => {
      client.screenshot
        .mockRejectedValueOnce(new GoIosError('missing tunnel address and RSD port', 'TUNNEL_REQUIRED'))
        .mockResolvedValueOnce(Buffer.from('OK'));
      await mgr.screenshotNative(UDID);
      expect(tunnel.ensureRunning).toHaveBeenCalled();
      expect(tunnel.tunnelFor).toHaveBeenCalledWith(UDID);
      expect(client.screenshot).toHaveBeenCalledTimes(2);
    });

    it('adds a hint to errors it cannot fix itself', async () => {
      client.screenshot.mockRejectedValue(new GoIosError('device is locked', 'DEVICE_LOCKED'));
      await expect(mgr.screenshotNative(UDID)).rejects.toThrow(/Unlock the device/);
    });

    it('passes non-go-ios errors through untouched', async () => {
      client.screenshot.mockRejectedValue(new TypeError('boom'));
      await expect(mgr.screenshotNative(UDID)).rejects.toThrow('boom');
    });

    it('prepareDevice brings up the tunnel and mounts the image, then reports readiness', async () => {
      const readiness = await mgr.prepareDevice(UDID);
      expect(client.mountDeveloperImage).toHaveBeenCalled();
      expect(readiness).toMatchObject({ udid: UDID, paired: true, iosVersion: '17.5.1', developerMode: true, developerImage: true });
      expect(readiness.tunnel).toMatchObject({ required: true, up: true });
    });

    // `image auto` can run for ten minutes; shutting down must not leave it running.
    it('stop() cancels a developer-image mount in progress', async () => {
      let signal: AbortSignal | undefined;
      client.mountDeveloperImage.mockImplementation((_u: string, _d: string, s?: AbortSignal) => {
        signal = s;
        return new Promise<void>(() => {});
      });
      void mgr.prepareDevice(UDID).catch(() => {});
      await new Promise((r) => setTimeout(r, 20));
      expect(signal?.aborted).toBe(false);
      mgr.stop();
      expect(signal?.aborted).toBe(true);
    });

    it('prepareDevice fails clearly when no tunnel can be established', async () => {
      tunnel.tunnelFor.mockResolvedValue(null);
      tunnel.lastError = 'agent exited';
      vi.useFakeTimers();
      const p = mgr.prepareDevice(UDID).catch((e) => e);
      await vi.advanceTimersByTimeAsync(12_000);
      const err = await p;
      vi.useRealTimers();
      expect(String(err.message)).toMatch(/no tunnel for this device/);
    });
  });

  describe('readiness', () => {
    it('reports an unpaired device without probing developer services', async () => {
      client.lockdownValues.mockRejectedValue(new Error('x'));
      const r = await mgr.getReadiness(UDID);
      expect(r).toMatchObject({ paired: false, developerMode: null, developerImage: null, iosVersion: null });
      expect(client.developerModeEnabled).not.toHaveBeenCalled();
    });

    it('treats an empty image list as "not mounted"', async () => {
      client.listMountedImages.mockResolvedValue([]);
      expect((await mgr.getReadiness(UDID)).developerImage).toBe(false);
    });

    it('says the tunnel is not required below iOS 17.4', async () => {
      client.lockdownValues.mockResolvedValue({ ...LOCKDOWN_17, ProductVersion: '16.0' });
      expect((await mgr.getReadiness(UDID)).tunnel).toMatchObject({ required: false, up: false });
    });
  });

  describe('apps', () => {
    const apps = [
      { CFBundleIdentifier: 'com.example.app', CFBundleDisplayName: 'Example', CFBundleName: 'ex', CFBundleShortVersionString: '2.1', CFBundleVersion: '45', DynamicDiskUsage: 1024, Path: '/private/var/containers/Bundle/Application/X/Example.app' },
      { CFBundleIdentifier: 'com.other', CFBundleName: 'Other' },
    ];

    it('maps installed apps to the shape the apps API returns', async () => {
      client.listApps.mockResolvedValue(apps);
      expect(await mgr.listApps(UDID)).toEqual([
        { packageName: 'com.example.app', name: 'Example', versionName: '2.1', versionCode: '45', sizeBytes: 1024 },
        { packageName: 'com.other', name: 'Other', versionName: '', versionCode: '', sizeBytes: 0 },
      ]);
      expect(client.listApps).toHaveBeenCalledWith(UDID, 'user');
    });

    it('returns app info in the automation AppInfo shape, caching the lookup', async () => {
      client.listApps.mockResolvedValue(apps);
      expect(await mgr.getAppInfo(UDID, 'com.example.app')).toEqual({
        packageName: 'com.example.app', name: 'Example', versionCode: 45, versionName: '2.1',
        apkPath: '/private/var/containers/Bundle/Application/X/Example.app',
      });
      await mgr.getAppInfo(UDID, 'com.other');
      expect(client.listApps).toHaveBeenCalledTimes(1);
      expect(client.listApps).toHaveBeenCalledWith(UDID, 'all');
    });

    it('throws for an app that is not installed', async () => {
      client.listApps.mockResolvedValue(apps);
      await expect(mgr.getAppInfo(UDID, 'com.missing')).rejects.toThrow(/not installed/);
    });

    it('launches an app through go-ios and invalidates the DOM cache', async () => {
      const spy = vi.spyOn(mgr, 'invalidateDomCache');
      await mgr.launchApp(UDID, 'com.example.app');
      expect(client.launch).toHaveBeenCalledWith(UDID, 'com.example.app');
      expect(spy).toHaveBeenCalledWith(UDID);
    });

    it('falls back to WebDriverAgent when go-ios cannot launch and WDA is running', async () => {
      client.launch.mockRejectedValue(new GoIosError('boom', 'UNKNOWN'));
      (mgr as any).wda.set(UDID, { port: 9400, client: wda, proc: deferredProcess().proc });
      await mgr.launchApp(UDID, 'com.example.app');
      expect(wda.launchApp).toHaveBeenCalledWith('com.example.app');
    });

    it('surfaces the go-ios error when there is no WDA to fall back on', async () => {
      client.launch.mockRejectedValue(new GoIosError('boom', 'UNKNOWN'));
      await expect(mgr.launchApp(UDID, 'com.example.app')).rejects.toThrow('boom');
    });

    it('treats stopping an app that is not running as success', async () => {
      client.kill.mockResolvedValue(false);
      await expect(mgr.killApp(UDID, 'com.example.app')).resolves.toBeUndefined();
    });
  });

  describe('screenshots', () => {
    beforeEach(() => { (mgr as any).wda.set(UDID, { port: 9400, client: wda, proc: deferredProcess().proc }); });

    it('prefers WebDriverAgent when it is running', async () => {
      expect(await mgr.screenshotWithFallback(UDID)).toEqual({ image: 'V0RB', format: 'png' });
      expect(client.screenshot).not.toHaveBeenCalled();
    });

    it('falls back to the native service when WDA stops answering', async () => {
      wda.screenshot.mockRejectedValue(new WdaError('gone', 'unreachable'));
      const shot = await mgr.screenshotWithFallback(UDID);
      expect(shot.image).toBe(Buffer.from('PNG').toString('base64'));
    });

    it('does not mask a non-WDA failure as a fallback', async () => {
      wda.screenshot.mockRejectedValue(new TypeError('programming error'));
      await expect(mgr.screenshotWithFallback(UDID)).rejects.toThrow('programming error');
    });

    it('uses the native service when WDA was never started', async () => {
      (mgr as any).wda.clear();
      const shot = await mgr.screenshotWithFallback(UDID);
      expect(client.screenshot).toHaveBeenCalled();
      expect(shot.format).toBe('png');
    });
  });

  describe('WebDriverAgent lifecycle', () => {
    beforeEach(async () => {
      client.listUdids.mockResolvedValue([UDID]);
      await poll();
    });

    it('runs the runner with the default bundle id and a port from the iOS range', async () => {
      const p = deferredProcess();
      client.start.mockResolvedValue(p.proc);

      const result = await mgr.launchWda(UDID);

      const args: string[] = client.start.mock.calls[0][0];
      expect(args.slice(0, 3)).toEqual(['ui', 'run', 'wda']);
      expect(args).toContain('--bundleid=com.deviceboxhq.goios.WebDriverAgentRunner.xctrunner');
      const port = Number(args.find((a) => a.startsWith('--host-port='))!.split('=')[1]);
      expect(port).toBeGreaterThanOrEqual(9400);
      expect(port).toBeLessThanOrEqual(9499);
      expect(client.start.mock.calls[0][1]).toEqual({ udid: UDID });
      expect(result).toEqual({ success: true, port });
      expect(await mgr.wdaStatus(UDID)).toEqual({ running: true, port });
    });

    // A free Apple ID cannot use the stock bundle id, so the runner carries
    // the user's own prefix. It is found on the device without a setting.
    it('finds an installed runner by bundle id when no setting names one', async () => {
      client.listApps.mockResolvedValue([
        { CFBundleIdentifier: 'com.example.app' },
        { CFBundleIdentifier: 'com.alex.WebDriverAgentRunner' },
        { CFBundleIdentifier: 'com.alex.WebDriverAgentRunner.xctrunner' },
      ]);
      client.start.mockResolvedValue(deferredProcess().proc);
      await mgr.launchWda(UDID);
      expect(client.start.mock.calls[0][0]).toContain('--bundleid=com.alex.WebDriverAgentRunner.xctrunner');
    });

    it('the setting wins over a runner found on the device', async () => {
      db.insert(schema.settings).values({ key: 'ios_wda_bundle_id', value: 'com.example.WDA.xctrunner' }).run();
      client.listApps.mockResolvedValue([{ CFBundleIdentifier: 'com.alex.WebDriverAgentRunner.xctrunner' }]);
      client.start.mockResolvedValue(deferredProcess().proc);
      await mgr.launchWda(UDID);
      expect(client.start.mock.calls[0][0]).toContain('--bundleid=com.example.WDA.xctrunner');
    });

    it('uses the bundle id from the ios_wda_bundle_id setting', async () => {
      db.insert(schema.settings).values({ key: 'ios_wda_bundle_id', value: 'com.example.WDA.xctrunner' }).run();
      client.start.mockResolvedValue(deferredProcess().proc);
      await mgr.launchWda(UDID);
      expect(client.start.mock.calls[0][0]).toContain('--bundleid=com.example.WDA.xctrunner');
    });

    it('reuses a runner that is already up', async () => {
      client.start.mockResolvedValue(deferredProcess().proc);
      await mgr.launchWda(UDID);
      const again = await mgr.launchWda(UDID);
      expect(again.already_running).toBe(true);
      expect(client.start).toHaveBeenCalledTimes(1);
    });

    it('collapses concurrent launches into one runner', async () => {
      client.start.mockResolvedValue(deferredProcess().proc);
      await Promise.all([mgr.launchWda(UDID), mgr.launchWda(UDID)]);
      expect(client.start).toHaveBeenCalledTimes(1);
    });

    it('fails with install guidance when the runner exits immediately', async () => {
      const p = deferredProcess();
      client.start.mockImplementation(async () => {
        setImmediate(() => p.finish({ code: 1, error: new GoIosError('not installed', 'NOT_FOUND', 1) }));
        return p.proc;
      });
      wda.isReachable.mockResolvedValue(false);

      const err = await mgr.launchWda(UDID).catch((e) => e);

      expect(err.message).toContain('com.deviceboxhq.goios.WebDriverAgentRunner.xctrunner');
      expect(err.message).toContain('not installed');
      expect(err.message).toContain('docs/ios.md');
      expect(await mgr.wdaStatus(UDID)).toEqual({ running: false });
    });

    it('mounts the developer image and retries when the runner needs it', async () => {
      const first = deferredProcess();
      const second = deferredProcess();
      client.start
        .mockImplementationOnce(async () => {
          setImmediate(() => first.finish({ code: 1, error: new GoIosError("InvalidService. Have you mounted the Developer Image?", 'DEV_IMAGE_REQUIRED', 1) }));
          return first.proc;
        })
        .mockResolvedValueOnce(second.proc);
      let reachable = false;
      wda.isReachable.mockImplementation(async () => reachable);
      client.mountDeveloperImage.mockImplementation(async () => { reachable = true; });

      const result = await mgr.launchWda(UDID);

      expect(result.success).toBe(true);
      expect(client.mountDeveloperImage).toHaveBeenCalledTimes(1);
      expect(client.start).toHaveBeenCalledTimes(2);
    });

    it('drops the runner when its process ends', async () => {
      const p = deferredProcess();
      client.start.mockResolvedValue(p.proc);
      await mgr.launchWda(UDID);
      p.finish();
      await new Promise((r) => setTimeout(r, 10));
      expect(await mgr.wdaStatus(UDID)).toEqual({ running: false });
    });

    it('stopWda kills the runner', async () => {
      const p = deferredProcess();
      client.start.mockResolvedValue(p.proc);
      await mgr.launchWda(UDID);
      expect(await mgr.stopWda(UDID)).toEqual({ success: true });
      expect(p.kill).toHaveBeenCalled();
      expect(await mgr.wdaStatus(UDID)).toEqual({ running: false });
    });

    // go-ios binds the port seconds after it is picked, so a free-port probe
    // alone hands the same port to two devices starting together, and the
    // second device then drives the first device's WebDriverAgent.
    it('gives two devices starting at the same time different ports', async () => {
      const UDID2 = '00008110-000A1B2C3D4E5F';
      client.listUdids.mockResolvedValue([UDID, UDID2]);
      await poll();
      // The window that matters: device A has picked its port and its probe
      // has closed, but go-ios has not bound it yet (WDA not answering), when
      // device B picks a port.
      let release!: () => void;
      const answering = new Promise<void>((r) => { release = r; });
      client.start.mockImplementation(async () => deferredProcess().proc);
      wda.isReachable.mockImplementation(async () => { await answering; return true; });

      const launchA = mgr.launchWda(UDID);
      await vi.waitFor(() => expect(client.start).toHaveBeenCalledTimes(1));
      const launchB = mgr.launchWda(UDID2);
      await vi.waitFor(() => expect(client.start).toHaveBeenCalledTimes(2));
      release();
      const [a, b] = await Promise.all([launchA, launchB]);

      expect(a.port).not.toBe(b.port);
      const hostPorts = client.start.mock.calls.map((c: any[]) => c[0].find((x: string) => x.startsWith('--host-port=')));
      expect(new Set(hostPorts).size).toBe(2);
    });

    it('frees the port of a runner that failed to start', async () => {
      const p = deferredProcess();
      client.start.mockImplementationOnce(async () => {
        setImmediate(() => p.finish({ code: 1, error: new GoIosError('not installed', 'NOT_FOUND', 1) }));
        return p.proc;
      });
      wda.isReachable.mockResolvedValueOnce(false);
      await mgr.launchWda(UDID).catch(() => {});
      const failedPort = client.start.mock.calls[0][0].find((x: string) => x.startsWith('--host-port='));

      client.start.mockResolvedValueOnce(deferredProcess().proc);
      wda.isReachable.mockResolvedValue(true);
      await mgr.launchWda(UDID);
      expect(client.start.mock.calls[1][0]).toContain(failedPort);
    });

    it('stops polling for readiness as soon as the runner exits', async () => {
      const p = deferredProcess();
      client.start.mockImplementation(async () => {
        setImmediate(() => p.finish({ code: 1, error: new GoIosError('not installed', 'NOT_FOUND', 1) }));
        return p.proc;
      });
      wda.isReachable.mockResolvedValue(false);
      await mgr.launchWda(UDID).catch(() => {});
      const calls = wda.isReachable.mock.calls.length;
      await new Promise((r) => setTimeout(r, 1200));
      expect(wda.isReachable.mock.calls.length).toBe(calls);
    });

    describe('a start still in flight', () => {
      // Runner process up, WDA not answering yet.
      function slowRunner() {
        const p = deferredProcess();
        client.start.mockResolvedValue(p.proc);
        let reachable = false;
        wda.isReachable.mockImplementation(async () => reachable);
        return { p, becomeReachable: () => { reachable = true; } };
      }

      it('is cancelled by stopWda: the runner is killed, not registered', async () => {
        const r = slowRunner();
        const launch = mgr.launchWda(UDID).catch((e) => e);
        await new Promise((res) => setTimeout(res, 50));
        await mgr.stopWda(UDID);
        r.becomeReachable();

        const err = await launch;
        expect(err.code).toBe('CANCELLED');
        expect(r.p.kill).toHaveBeenCalled();
        expect(await mgr.wdaStatus(UDID)).toEqual({ running: false });
      });

      it('is cancelled when the device goes offline', async () => {
        const r = slowRunner();
        const launch = mgr.launchWda(UDID).catch((e) => e);
        await new Promise((res) => setTimeout(res, 50));
        client.listUdids.mockResolvedValue([]);
        await poll();
        r.becomeReachable();

        expect((await launch).code).toBe('CANCELLED');
        expect(r.p.kill).toHaveBeenCalled();
      });

      it('is cancelled by stop()', async () => {
        const r = slowRunner();
        const launch = mgr.launchWda(UDID).catch((e) => e);
        await new Promise((res) => setTimeout(res, 50));
        mgr.stop();
        r.becomeReachable();

        expect((await launch).code).toBe('CANCELLED');
        expect(r.p.kill).toHaveBeenCalled();
      });

      // A script's first tap can arrive while the start the runner stopped
      // waiting for is still finishing; it waits for it instead of failing.
      it('UI calls wait for a start in progress instead of failing "not running"', async () => {
        const r = slowRunner();
        void mgr.launchWda(UDID, { waitMs: 50 }).catch(() => {});
        await new Promise((res) => setTimeout(res, 100));
        const tap = mgr.wdaTap(UDID, 1, 2);
        setTimeout(() => r.becomeReachable(), 100);
        await expect(tap).resolves.toEqual({ success: true });
        expect(wda.tap).toHaveBeenCalledWith(1, 2);
      });

      it('UI calls report why when the start they waited for fails', async () => {
        const p = deferredProcess();
        client.start.mockResolvedValue(p.proc);
        wda.isReachable.mockResolvedValue(false);
        void mgr.launchWda(UDID, { waitMs: 50 }).catch(() => {});
        await new Promise((res) => setTimeout(res, 100));
        const tap = mgr.wdaTap(UDID, 1, 2).catch((e) => e);
        p.finish({ code: 1, error: new GoIosError('not installed', 'NOT_FOUND', 1) });
        const err = await tap;
        expect(err).toBeInstanceOf(WdaError);
        expect(err.message).toMatch(/could not be started.*not installed/);
      });

      it('window size does not wait for a start in progress (the live view polls it)', async () => {
        slowRunner();
        void mgr.launchWda(UDID, { waitMs: 50 }).catch(() => {});
        await new Promise((res) => setTimeout(res, 100));
        await expect(mgr.wdaWindowSize(UDID)).rejects.toThrow(/not running/);
      });

      it('with waitMs, stops waiting but keeps starting, and a later call picks it up', async () => {
        const r = slowRunner();
        const err = await mgr.launchWda(UDID, { waitMs: 100 }).catch((e) => e);
        expect(err.code).toBe('TIMEOUT');
        expect(r.p.kill).not.toHaveBeenCalled();

        r.becomeReachable();
        const ok = await mgr.launchWda(UDID);
        expect(ok.success).toBe(true);
        expect(client.start).toHaveBeenCalledTimes(1);
      });
    });

    it('reports a runner that stopped answering as not running', async () => {
      client.start.mockResolvedValue(deferredProcess().proc);
      await mgr.launchWda(UDID);
      wda.isReachable.mockResolvedValue(false);
      expect((await mgr.wdaStatus(UDID)).running).toBe(false);
    });

    it('refuses WDA calls when no runner is started', async () => {
      await expect(mgr.wdaTap(UDID, 1, 2)).rejects.toThrow(/not running/);
      await expect(mgr.wdaDomParsed(UDID)).rejects.toThrow(/not running/);
    });

    it('delegates input to the runner and caches the parsed DOM', async () => {
      client.start.mockResolvedValue(deferredProcess().proc);
      await mgr.launchWda(UDID);
      const dom = { className: 'root', text: '', resourceId: '', description: '', bounds: [0, 0, 0, 0], clickable: false, enabled: true, children: [] };
      wda.domTree = vi.fn().mockResolvedValue(dom);
      wda.swipe = vi.fn().mockResolvedValue(undefined);

      await mgr.wdaTap(UDID, 5, 6);
      await mgr.wdaSwipe(UDID, 1, 2, 3, 4);
      expect(wda.tap).toHaveBeenCalledWith(5, 6);
      expect(wda.swipe).toHaveBeenCalledWith(1, 2, 3, 4, 0.3);

      expect(await mgr.wdaDomParsed(UDID)).toBe(dom);
      await mgr.wdaDomParsed(UDID);
      expect(wda.domTree).toHaveBeenCalledTimes(1);
      mgr.invalidateDomCache(UDID);
      await mgr.wdaDomParsed(UDID);
      expect(wda.domTree).toHaveBeenCalledTimes(2);
    });

    describe('touch backend selection', () => {
      const LOCKDOWN_27 = { ...LOCKDOWN_17, ProductVersion: '27.2.1' };
      /** A PNG header saying width x height, which is all the size probe reads. */
      const pngOf = (width: number, height: number) => {
        const b = Buffer.alloc(24);
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
        b.writeUInt32BE(13, 8);
        b.write('IHDR', 12, 'latin1');
        b.writeUInt32BE(width, 16);
        b.writeUInt32BE(height, 20);
        return b;
      };
      const makeSession = () => ({
        tap: vi.fn().mockResolvedValue(undefined),
        swipe: vi.fn().mockResolvedValue(undefined),
        press: vi.fn().mockResolvedValue(undefined),
        button: vi.fn().mockResolvedValue(undefined),
      });
      const makeHid = (result: ReturnType<typeof makeSession> | Error) => ({
        session: result instanceof Error ? vi.fn().mockRejectedValue(result) : vi.fn().mockResolvedValue(result),
        close: vi.fn(),
        closeAll: vi.fn(),
      });
      const setMode = (value: string) => db.insert(schema.settings).values({ key: 'ios_touch_backend', value }).run();
      const ensurePinned = vi.fn();
      const managerWith = (hid: ReturnType<typeof makeHid>) =>
        new IosDeviceManager(db, {
          client, tunnel, imageDir: '/tmp/imgs', wdaClientFactory: () => wda, hidClient: hid,
          pinnedImageDir: '/tmp/pinned', ensurePinnedImage: ensurePinned,
        });

      beforeEach(() => {
        client.start.mockResolvedValue(deferredProcess().proc);
        client.lockdownValues.mockResolvedValue(LOCKDOWN_27);
        client.mountDeveloperImageAt = vi.fn().mockResolvedValue('mounted');
        client.unmountDeveloperImage = vi.fn().mockResolvedValue(undefined);
        ensurePinned.mockReset().mockResolvedValue('/tmp/pinned/ddi-27B52/Restore');
        wda.windowSize = vi.fn().mockResolvedValue({ width: 375, height: 812 });
      });

      it('uses WebDriverAgent by default and never asks HID', async () => {
        const hid = makeHid(makeSession());
        const m = managerWith(hid);
        await m.launchWda(UDID);
        await m.wdaTap(UDID, 5, 6);
        expect(wda.tap).toHaveBeenCalledWith(5, 6);
        expect(hid.session).not.toHaveBeenCalled();
        m.stop();
      });

      it('auto drives an iOS 27 phone over HID with no WebDriverAgent, in screenshot pixels', async () => {
        await setMode('auto');
        client.screenshot.mockResolvedValue(pngOf(1125, 2436));
        const s = makeSession();
        const m = managerWith(makeHid(s));
        expect(await m.wdaWindowSize(UDID)).toEqual({ width: 1125, height: 2436 });
        expect(await m.hidTouchReady(UDID)).toBe(true);
        await m.wdaTap(UDID, 562.5, 609);
        await m.wdaLongPress(UDID, 0, 0, 2);
        await m.wdaSwipe(UDID, 562.5, 2435, 562.5, 1218, 0.3);
        await m.wdaPressButton(UDID, 'volumeUp');
        expect(s.tap).toHaveBeenCalledWith(0.5, 0.25);
        expect(s.press).toHaveBeenCalledWith(0, 0, 2000);
        expect(s.swipe.mock.calls[0][5]).toBe('bottom');
        expect(s.button).toHaveBeenCalledWith('volumeup');
        expect(wda.tap).not.toHaveBeenCalled();
        m.stop();
      });

      it('opens the app switcher over HID as a slow drag in from the bottom edge', async () => {
        await setMode('auto');
        const s = makeSession();
        const m = managerWith(makeHid(s));
        await m.appSwitcher(UDID, { width: 1125, height: 2436 });
        expect(s.swipe).toHaveBeenCalledTimes(1);
        const [fx, fy, tx, ty, ms, edge] = s.swipe.mock.calls[0];
        expect(fx).toBeCloseTo(0.5, 6);
        expect(tx).toBeCloseTo(0.5, 6);
        expect(fy).toBeCloseTo(0.995, 6);
        expect(ty).toBeCloseTo(0.5, 6);
        expect(ms).toBe(1000);
        expect(edge).toBe('bottom');
        m.stop();
      });

      it('opens the app switcher in the screen size it measures when the caller gives none', async () => {
        await setMode('auto');
        client.screenshot.mockResolvedValue(pngOf(1125, 2436));
        const s = makeSession();
        const m = managerWith(makeHid(s));
        await m.appSwitcher(UDID);
        expect(s.swipe.mock.calls[0][5]).toBe('bottom');
        expect(s.swipe.mock.calls[0][1]).toBeCloseTo(0.995, 6);
        m.stop();
      });

      it('auto with WebDriverAgent up keeps its points as the touch space', async () => {
        await setMode('auto');
        const s = makeSession();
        const m = managerWith(makeHid(s));
        await m.launchWda(UDID);
        expect(await m.wdaWindowSize(UDID)).toEqual({ width: 375, height: 812 });
        await m.wdaTap(UDID, 187.5, 203);
        expect(s.tap).toHaveBeenCalledWith(0.5, 0.25);
        expect(client.screenshot).not.toHaveBeenCalled();
        m.stop();
      });

      it('auto falls back to WebDriverAgent when HID cannot start', async () => {
        await setMode('auto');
        const m = managerWith(makeHid(new HidSetupError('no tunnel', 'NO_TUNNEL')));
        await m.launchWda(UDID);
        await m.wdaTap(UDID, 5, 6);
        expect(wda.tap).toHaveBeenCalledWith(5, 6);
        m.stop();
      });

      it('hid fails with the reason instead of falling back', async () => {
        await setMode('hid');
        const m = managerWith(makeHid(new HidSetupError('The touch-over-HID helper is not built', 'HELPER_MISSING')));
        await m.launchWda(UDID);
        await expect(m.wdaTap(UDID, 5, 6)).rejects.toThrow(/helper is not built/);
        expect(wda.tap).not.toHaveBeenCalled();
        m.stop();
      });

      it('never tries HID below iOS 27', async () => {
        await setMode('hid');
        client.lockdownValues.mockResolvedValue(LOCKDOWN_17);
        const hid = makeHid(makeSession());
        const m = managerWith(hid);
        await expect(m.wdaTap(UDID, 5, 6)).rejects.toThrow(/iOS 27 or later/);
        expect(hid.session).not.toHaveBeenCalled();
        m.stop();
      });

      it('without WebDriverAgent or HID the screen size is unknown, as before', async () => {
        await setMode('auto');
        const m = managerWith(makeHid(new HidSetupError('no tunnel', 'NO_TUNNEL')));
        await expect(m.wdaWindowSize(UDID)).rejects.toThrow(/not running/);
        expect(await m.hidTouchReady(UDID)).toBe(false);
        m.stop();
      });

      it('swaps in the pinned Xcode 27 image once when the digitizer service is missing', async () => {
        await setMode('hid');
        const s = makeSession();
        const hid = makeHid(s);
        hid.session
          .mockRejectedValueOnce(new HidSetupError('the device does not offer com.apple.coredevice.hid.indigo', 'SERVICE_MISSING'))
          .mockResolvedValueOnce(s);
        const m = managerWith(hid);
        await m.launchWda(UDID);
        await m.wdaTap(UDID, 187.5, 406);
        expect(client.unmountDeveloperImage).toHaveBeenCalledWith(UDID);
        expect(client.mountDeveloperImageAt).toHaveBeenCalledWith(UDID, '/tmp/pinned/ddi-27B52/Restore', expect.anything());
        expect(tunnel.refresh).toHaveBeenCalledWith(UDID);
        // The next command must not race the image's services registering.
        expect(client.waitForRsdServices).toHaveBeenCalledWith(UDID, ['com.apple.instruments.dtservicehub']);
        expect(s.tap).toHaveBeenCalledWith(0.5, 0.5);
        m.stop();
      });

      it('does not loop swapping images, and remembers a failure for a while', async () => {
        await setMode('hid');
        const hid = makeHid(new HidSetupError('the device does not offer com.apple.coredevice.hid.indigo', 'SERVICE_MISSING'));
        const m = managerWith(hid);
        await expect(m.wdaTap(UDID, 1, 1)).rejects.toThrow(/hid\.indigo/);
        expect(client.mountDeveloperImageAt).toHaveBeenCalledTimes(1);
        expect(hid.session).toHaveBeenCalledTimes(2);
        await expect(m.wdaTap(UDID, 1, 1)).rejects.toThrow(/hid\.indigo/);
        expect(hid.session).toHaveBeenCalledTimes(2);
        expect(client.mountDeveloperImageAt).toHaveBeenCalledTimes(1);
        m.stop();
      });

      it('tries the session again when an image got mounted in between, and says to restart when that fails', async () => {
        await setMode('hid');
        client.mountDeveloperImageAt.mockResolvedValue('already-mounted');
        const hid = makeHid(new HidSetupError('missing', 'SERVICE_MISSING'));
        const m = managerWith(hid);
        await expect(m.wdaTap(UDID, 1, 1)).rejects.toThrow(/restart the phone/);
        expect(hid.session).toHaveBeenCalledTimes(2);
        m.stop();
      });

      it('holds the image lock during a swap, so a command needing the image waits instead of remounting', async () => {
        await setMode('hid');
        const s = makeSession();
        const hid = makeHid(s);
        hid.session.mockRejectedValueOnce(new HidSetupError('missing', 'SERVICE_MISSING')).mockResolvedValue(s);
        let finishMount!: () => void;
        client.mountDeveloperImageAt.mockImplementationOnce(() => new Promise((r) => { finishMount = () => r('mounted'); }));
        // A screenshot that lands while nothing is mounted asks for the image.
        client.screenshot
          .mockRejectedValueOnce(new GoIosError('developer image not mounted', 'DEV_IMAGE_REQUIRED'))
          .mockResolvedValue(pngOf(10, 20));
        const m = managerWith(hid);
        await m.launchWda(UDID);
        const tap = m.wdaTap(UDID, 1, 1);
        await vi.waitFor(() => expect(client.mountDeveloperImageAt).toHaveBeenCalledTimes(1));
        const shot = m.screenshotNative(UDID);
        await new Promise((r) => setTimeout(r, 10));
        finishMount();
        await tap;
        await shot;
        // The screenshot's retry joined the swap instead of mounting go-ios's image.
        expect(client.mountDeveloperImage).not.toHaveBeenCalled();
        expect(client.mountDeveloperImageAt).toHaveBeenCalledTimes(1);
        m.stop();
      });

      it("normalizes by the caller's own screen space when it passes one", async () => {
        await setMode('auto');
        const s = makeSession();
        const m = managerWith(makeHid(s));
        await m.launchWda(UDID);
        await m.wdaWindowSize(UDID); // someone else got points (375x812)
        // The live view still works in the pixels it was given.
        await m.wdaTap(UDID, 562.5, 609, { width: 1125, height: 2436 });
        await m.wdaSwipe(UDID, 562.5, 2435, 562.5, 1218, 0.3, { width: 1125, height: 2436 });
        expect(s.tap).toHaveBeenCalledWith(0.5, 0.25);
        expect(s.swipe.mock.calls[0][5]).toBe('bottom');
        m.stop();
      });

      it("falls back to go-ios's image when the pinned one cannot be mounted", async () => {
        ensurePinned.mockRejectedValue(new GoIosError('Could not download: HTTP 404', 'DEV_IMAGE_REQUIRED'));
        const m = managerWith(makeHid(makeSession()));
        await m.prepareDevice(UDID);
        expect(client.mountDeveloperImage).toHaveBeenCalledWith(UDID, '/tmp/imgs', expect.anything());
        m.stop();
      });

      it('keeps typing on WebDriverAgent whatever the mode', async () => {
        await setMode('auto');
        wda.typeText = vi.fn().mockResolvedValue(undefined);
        const m = managerWith(makeHid(makeSession()));
        await m.launchWda(UDID);
        await m.wdaTypeText(UDID, 'hi');
        expect(wda.typeText).toHaveBeenCalledWith('hi');
        m.stop();
      });

      describe('wake, unlock and sleep over HID', () => {
        // An asleep iPhone's screenshot is all black; a lit one is not.
        const shot = async (lit: boolean) => {
          const sharp = (await import('sharp')).default;
          return sharp({ create: { width: 4, height: 8, channels: 3, background: lit ? { r: 200, g: 200, b: 200 } : { r: 0, g: 0, b: 0 } } }).png().toBuffer();
        };
        const managerFor = (hid: ReturnType<typeof makeHid>) =>
          new IosDeviceManager(db, {
            client, tunnel, imageDir: '/tmp/imgs', wdaClientFactory: () => wda, hidClient: hid,
            pinnedImageDir: '/tmp/pinned', ensurePinnedImage: ensurePinned, sleep: async () => {},
          });

        it('wakes an asleep phone with no passcode and swipes past the lock screen', async () => {
          await setMode('auto');
          client.screenshot.mockResolvedValueOnce(await shot(false)).mockResolvedValue(await shot(true));
          client.lockdownValues.mockResolvedValue({ ...LOCKDOWN_27, PasswordProtected: false });
          const s = makeSession();
          const m = managerFor(makeHid(s));
          expect((await m.wakeAndUnlock(UDID)).status).toBe('unlocked');
          expect(s.button).toHaveBeenCalledWith('lock');
          expect(s.swipe).toHaveBeenCalledWith(0.5, 0.995, 0.5, 0.45, 300, 'bottom');
          m.stop();
        });

        it('wakes a phone with a passcode but does not try to unlock it', async () => {
          await setMode('auto');
          client.screenshot.mockResolvedValueOnce(await shot(false)).mockResolvedValue(await shot(true));
          client.lockdownValues.mockResolvedValue({ ...LOCKDOWN_27, PasswordProtected: true });
          const s = makeSession();
          const m = managerFor(makeHid(s));
          expect((await m.wakeAndUnlock(UDID)).status).toBe('locked-passcode');
          expect(s.swipe).not.toHaveBeenCalled();
          m.stop();
        });

        // The swipe would send an app home if the phone was already in use.
        it('leaves a phone whose display is already on alone', async () => {
          await setMode('auto');
          client.screenshot.mockResolvedValue(await shot(true));
          const s = makeSession();
          const m = managerFor(makeHid(s));
          expect((await m.wakeAndUnlock(UDID)).status).toBe('awake');
          expect(s.button).not.toHaveBeenCalled();
          expect(s.swipe).not.toHaveBeenCalled();
          m.stop();
        });

        it('says so when the display stays off after the button', async () => {
          await setMode('auto');
          client.screenshot.mockResolvedValue(await shot(false));
          const m = managerFor(makeHid(makeSession()));
          await expect(m.wakeAndUnlock(UDID)).rejects.toThrow(/stayed off/);
          m.stop();
        });

        it('reports unsupported without HID (default mode, or below iOS 27)', async () => {
          const hid = makeHid(makeSession());
          const m = managerFor(hid);
          expect((await m.wakeAndUnlock(UDID)).status).toBe('unsupported');
          await setMode('auto');
          client.lockdownValues.mockResolvedValue(LOCKDOWN_17);
          expect((await m.wakeAndUnlock(UDID)).status).toBe('unsupported');
          expect(hid.session).not.toHaveBeenCalled();
          m.stop();
        });

        it('sleeps by pressing the side button only while the display is on', async () => {
          await setMode('auto');
          client.screenshot.mockResolvedValueOnce(await shot(true)).mockResolvedValueOnce(await shot(false));
          const s = makeSession();
          const m = managerFor(makeHid(s));
          await m.sleepDevice(UDID);
          await m.sleepDevice(UDID); // already off: pressing again would wake it
          expect(s.button).toHaveBeenCalledTimes(1);
          expect(wda.lock).not.toHaveBeenCalled();
          m.stop();
        });
      });

      it('closes the HID helpers on stop', () => {
        const hid = makeHid(makeSession());
        managerWith(hid).stop();
        expect(hid.closeAll).toHaveBeenCalled();
      });

      it('mounts the pinned image, not go-ios\'s pick, on a fresh iOS 27 phone', async () => {
        const m = managerWith(makeHid(makeSession()));
        await m.prepareDevice(UDID);
        expect(ensurePinned).toHaveBeenCalledWith('/tmp/pinned');
        expect(client.mountDeveloperImageAt).toHaveBeenCalledWith(UDID, '/tmp/pinned/ddi-27B52/Restore', expect.anything());
        expect(client.mountDeveloperImage).not.toHaveBeenCalled();
        m.stop();
      });
    });

    it('cannot install WebDriverAgent yet and says why', async () => {
      await expect(mgr.installWda(UDID)).rejects.toThrow(/signing identity/);
    });

    it('locks the screen through WDA for "sleep", and explains when WDA is missing', async () => {
      await expect(mgr.sleepDevice(UDID)).rejects.toThrow(/not running/);
      client.start.mockResolvedValue(deferredProcess().proc);
      await mgr.launchWda(UDID);
      expect(await mgr.sleepDevice(UDID)).toEqual({ status: 'sleeping' });
      expect(wda.lock).toHaveBeenCalled();
    });

    it('reads the foreground app from WDA', async () => {
      client.start.mockResolvedValue(deferredProcess().proc);
      await mgr.launchWda(UDID);
      expect(await mgr.wdaActiveAppId(UDID)).toBe('com.apple.Preferences');
    });
  });

  describe('crash logs and processes', () => {
    it('lists crash reports with their file names', async () => {
      client.listCrashReports.mockResolvedValue(['Maps-2026.ips', 'Retired/old.ips']);
      expect(await mgr.listCrashLogs(UDID)).toEqual({
        items: [
          { filename: 'Maps-2026.ips', path: 'Maps-2026.ips' },
          { filename: 'old.ips', path: 'Retired/old.ips' },
        ],
        total: 2,
      });
    });

    it('sorts newest first by the date in the name, undated names last, before the cap', async () => {
      // The device order puts the newest report last, past the 50 cap.
      const old = Array.from({ length: 60 }, (_, i) => `Old-2025-01-01-${String(100000 + i)}.ips`);
      client.listCrashReports.mockResolvedValue([
        'JetsamEvent.ips',
        ...old,
        'Retired/ExampleApp-2026-12-01-101010.000.ips',
        'ExampleApp-2026-11-30-090000.ips',
      ]);
      const { items, total } = await mgr.listCrashLogs(UDID);
      expect(total).toBe(63);
      expect(items).toHaveLength(CRASH_LIST_LIMIT);
      expect(items[0].path).toBe('Retired/ExampleApp-2026-12-01-101010.000.ips');
      expect(items[1].path).toBe('ExampleApp-2026-11-30-090000.ips');
      expect(items[2].path).toBe('Old-2025-01-01-100059.ips');
      expect(items.map((c) => c.path)).not.toContain('JetsamEvent.ips');
    });

    it('filters by contains before the cap, case-insensitive, and counts matches in total', async () => {
      client.listCrashReports.mockResolvedValue([
        ...Array.from({ length: 80 }, (_, i) => `Other-2026-01-01-${String(100000 + i)}.ips`),
        'ExampleApp-2025-06-01-101010.ips',
      ]);
      expect(await mgr.listCrashLogs(UDID, { contains: 'exampleapp' })).toEqual({
        items: [{ filename: 'ExampleApp-2025-06-01-101010.ips', path: 'ExampleApp-2025-06-01-101010.ips' }],
        total: 1,
      });
    });

    it('caps the crash list at 50 like the old bridge did', async () => {
      client.listCrashReports.mockResolvedValue(Array.from({ length: 80 }, (_, i) => `c${i}.ips`));
      const { items, total } = await mgr.listCrashLogs(UDID);
      expect(items).toHaveLength(50);
      expect(total).toBe(80);
    });

    it('reads a crash report', async () => {
      client.readCrashReport.mockResolvedValue('{"bug_type":"309"}');
      expect(await mgr.getCrashLog(UDID, 'a.ips')).toEqual({ content: '{"bug_type":"309"}' });
    });

    it('lists processes by app name when there is one', async () => {
      client.processes.mockResolvedValue([
        { IsApplication: true, Name: 'Maps', Pid: 9, RealAppName: 'Maps.app' },
        { IsApplication: false, Name: 'launchd', Pid: 1, RealAppName: '' },
      ]);
      expect(await mgr.listProcesses(UDID)).toEqual([{ pid: 9, name: 'Maps.app' }, { pid: 1, name: 'launchd' }]);
    });

    it('reboots and shuts down through go-ios', async () => {
      expect(await mgr.restartDevice(UDID)).toEqual({ status: 'rebooting' });
      expect(await mgr.shutdownDevice(UDID)).toEqual({ status: 'shutting_down' });
      expect(client.reboot).toHaveBeenCalledWith(UDID);
      expect(client.shutdown).toHaveBeenCalledWith(UDID);
    });

    it('reports tunnel status in the shape the old bridge used', async () => {
      tunnel.listTunnels.mockResolvedValue([{ udid: UDID, address: 'fd::1', rsdPort: 4242, userspace: true, userspacePort: 1 }]);
      expect(await mgr.tunnelStatus()).toEqual({ available: true, devices: { [UDID]: { host: 'fd::1', port: 4242 } } });
    });
  });

  describe('syslog', () => {
    const entry = (over: Partial<IosOsTraceEntry> = {}): IosOsTraceEntry => ({
      pid: 12, timestamp: '2026-11-30T10:00:00Z', level: 1, levelName: 'Info', threadId: 1, imageName: '/System/Lib/x.dylib',
      imageOffset: 0, filename: '/usr/libexec/backboardd', message: 'hello', label: { subsystem: 'com.apple.bb', category: 'touch' }, ...over,
    });

    function stream() {
      const p = deferredProcess();
      let emit!: (e: IosOsTraceEntry) => void;
      client.streamOsTrace.mockImplementation(async (_udid: string, o: { onEntry: (e: IosOsTraceEntry) => void }) => { emit = o.onEntry; return p.proc; });
      return { p, emit: (e: IosOsTraceEntry) => emit(e) };
    }

    it('maps go-ios entries to the syslog panel format', () => {
      expect(toSyslogEntry(entry())).toEqual({
        timestamp: '2026-11-30T10:00:00Z', pid: 12, process: 'backboardd', level: 'INFO', message: 'hello', subsystem: 'com.apple.bb', category: 'touch',
      });
      expect(toSyslogEntry(entry({ levelName: 'Default', label: undefined })).level).toBe('NOTICE');
      expect(toSyslogEntry(entry({ levelName: 'UserAction' })).level).toBe('USER_ACTION');
      expect(toSyslogEntry(entry({ levelName: 'Fault' })).level).toBe('FAULT');
      expect(toSyslogEntry(entry({ filename: '', imageName: '/a/b/Foo' })).process).toBe('Foo');
      expect(toSyslogEntry(entry({ label: undefined })).subsystem).toBe('');
    });

    it('buffers entries and serves them by absolute index', async () => {
      const s = stream();
      await mgr.startSyslog(UDID);
      s.emit(entry({ message: 'one' }));
      s.emit(entry({ message: 'two' }));

      let r = await mgr.pollSyslog(UDID, 0);
      expect(r.entries.map((e) => e.message)).toEqual(['one', 'two']);
      expect(r).toMatchObject({ running: true, nextIndex: 2 });

      s.emit(entry({ message: 'three' }));
      r = await mgr.pollSyslog(UDID, 2);
      expect(r.entries.map((e) => e.message)).toEqual(['three']);

      r = await mgr.pollSyslog(UDID, 3);
      expect(r).toEqual({ entries: [], running: true, nextIndex: 3 });
    });

    it('keeps only the newest 1000 entries and clamps an old index to what remains', async () => {
      const s = stream();
      await mgr.startSyslog(UDID);
      for (let i = 0; i < 1005; i++) s.emit(entry({ message: `m${i}` }));
      const r = await mgr.pollSyslog(UDID, 0);
      expect(r.entries).toHaveLength(1000);
      expect(r.entries[0].message).toBe('m5');
      expect(r.nextIndex).toBe(1005);
    });

    it('does not start a second stream while one is running', async () => {
      stream();
      await mgr.startSyslog(UDID);
      await mgr.startSyslog(UDID);
      expect(client.streamOsTrace).toHaveBeenCalledTimes(1);
    });

    it('stops the stream and forgets the buffer', async () => {
      const s = stream();
      await mgr.startSyslog(UDID);
      await mgr.stopSyslog(UDID);
      expect(s.p.kill).toHaveBeenCalled();
      expect(await mgr.pollSyslog(UDID, 0)).toEqual({ entries: [], running: false, nextIndex: 0 });
    });

    it('does not report a stream as running when it failed to start, and can start again', async () => {
      client.streamOsTrace.mockRejectedValueOnce(new GoIosError('go-ios binary unavailable', 'BINARY_MISSING'));
      await expect(mgr.startSyslog(UDID)).rejects.toThrow(/unavailable/);
      expect((await mgr.pollSyslog(UDID, 0)).running).toBe(false);

      stream();
      await mgr.startSyslog(UDID);
      expect(client.streamOsTrace).toHaveBeenCalledTimes(2);
      expect((await mgr.pollSyslog(UDID, 0)).running).toBe(true);
    });

    it('kills the process when the stream is stopped while it was starting', async () => {
      const p = deferredProcess();
      let release!: () => void;
      client.streamOsTrace.mockImplementation(() => new Promise((res) => { release = () => res(p.proc); }));
      const starting = mgr.startSyslog(UDID);
      await new Promise((r) => setImmediate(r));
      await mgr.stopSyslog(UDID);
      release();
      expect(await starting).toEqual({ status: 'stopped' });
      expect(p.kill).toHaveBeenCalled();
      expect((await mgr.pollSyslog(UDID, 0)).running).toBe(false);
    });

    it('puts a readable error in the log panel when the stream dies', async () => {
      const s = stream();
      await mgr.startSyslog(UDID);
      s.p.finish({ code: 1, error: new GoIosError('Device not found', 'DEVICE_NOT_FOUND', 1) });
      await new Promise((r) => setTimeout(r, 10));
      const r = await mgr.pollSyslog(UDID, 0);
      expect(r.running).toBe(false);
      expect(r.entries[0]).toMatchObject({ level: 'ERROR', process: 'go-ios' });
      expect(r.entries[0].message).toContain('Device not found');
      expect(r.entries[0].message).toContain('Plug it in');
    });
  });

  describe('fast screen stream (ios screenshot --stream)', () => {
    const part = (jpeg: Buffer) => Buffer.concat([
      Buffer.from(`--BoundaryString\r\nContent-type: image/jpg\r\nContent-Length: ${jpeg.length}\r\n\r\n`), jpeg, Buffer.from('\r\n\r\n'),
    ]);

    /** A controllable MJPEG HTTP body, served to the manager through fetchFn. */
    function fakeServer() {
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start(c) { ctrl = c; } });
      const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
        init?.signal?.addEventListener('abort', () => { try { ctrl.error(new Error('aborted')); } catch { /* closed */ } });
        return new Response(body, { status: 200 });
      });
      return { fetchFn, send: (b: Buffer) => ctrl.enqueue(new Uint8Array(b)), close: () => ctrl.close() };
    }

    function setup() {
      const server = fakeServer();
      const p = deferredProcess();
      client.start.mockResolvedValue(p.proc);
      client.screenshot.mockResolvedValue(Buffer.from('FIRSTPNG'));
      mgr.stop();
      mgr = new IosDeviceManager(db, { client, tunnel, imageDir: '/tmp/imgs', wdaClientFactory: () => wda, fetchFn: server.fetchFn as any });
      const frames: Array<[string, string]> = [];
      const ends: string[] = [];
      const start = () => mgr.startScreenStream(UDID, (img, fmt) => frames.push([img.toString(), fmt]), (r) => ends.push(r));
      return { server, p, frames, ends, start };
    }

    beforeEach(async () => {
      client.listUdids.mockResolvedValue([UDID]);
    });

    it('is off unless the setting or IOS_FAST_STREAM turns it on (it serves the screen on 0.0.0.0)', () => {
      const saved = process.env.IOS_FAST_STREAM;
      delete process.env.IOS_FAST_STREAM;
      try {
        expect(mgr.fastStreamEnabled()).toBe(false);
        process.env.IOS_FAST_STREAM = '1';
        expect(mgr.fastStreamEnabled()).toBe(true);
        db.insert(schema.settings).values({ key: 'ios_fast_stream', value: 'false' }).run();
        expect(mgr.fastStreamEnabled()).toBe(false); // the setting wins
        db.update(schema.settings).set({ value: 'true' }).where(eq(schema.settings.key, 'ios_fast_stream')).run();
        delete process.env.IOS_FAST_STREAM;
        expect(mgr.fastStreamEnabled()).toBe(true);
      } finally {
        if (saved === undefined) delete process.env.IOS_FAST_STREAM; else process.env.IOS_FAST_STREAM = saved;
      }
    });

    it('sends a native screenshot first, then every JPEG from one long-lived go-ios process', async () => {
      const t = setup();
      const handle = await t.start();
      const args: string[] = client.start.mock.calls[0][0];
      expect(args).toEqual(['screenshot', '--stream', `--port=${handle.port}`]);
      // go-ios 1.3.2 ignores --port for the stream and always serves on 3333.
      expect(handle.port).toBe(3333);

      t.server.send(Buffer.concat([part(Buffer.from('J1')), part(Buffer.from('J2'))]));
      await vi.waitFor(() => expect(t.frames).toHaveLength(3));
      expect(t.frames).toEqual([['FIRSTPNG', 'png'], ['J1', 'jpeg'], ['J2', 'jpeg']]);
      expect(client.start).toHaveBeenCalledTimes(1);
      handle.stop();
    });

    it('mounts the developer image first when the device needs it', async () => {
      const t = setup();
      client.screenshot
        .mockRejectedValueOnce(new GoIosError('InvalidService. Have you mounted the Developer Image?', 'DEV_IMAGE_REQUIRED', 1))
        .mockResolvedValue(Buffer.from('FIRSTPNG'));
      const handle = await t.start();
      expect(client.mountDeveloperImage).toHaveBeenCalledTimes(1);
      handle.stop();
    });

    it('stop() kills go-ios, ends quietly and frees the port', async () => {
      const t = setup();
      const handle = await t.start();
      handle.stop();
      expect(t.p.kill).toHaveBeenCalled();
      await new Promise((r) => setTimeout(r, 20));
      expect(t.ends).toEqual([]);
      const again = setup();
      const h2 = await again.start();
      expect(h2.port).toBe(handle.port);
      h2.stop();
    });

    it('reports the end when go-ios exits, and kills nothing twice', async () => {
      const t = setup();
      await t.start();
      t.p.finish({ code: 1, error: new GoIosError('screenshot failed', 'UNKNOWN', 1) });
      await vi.waitFor(() => expect(t.ends).toHaveLength(1));
      expect(t.ends[0]).toMatch(/go-ios exited: screenshot failed/);
    });

    // go-ios v1.3.2 stops its capture loop on a screenshot error but keeps the
    // HTTP server up, so the only sign is that frames stop.
    it('ends a stream that stops delivering frames', async () => {
      const t = setup();
      vi.useFakeTimers({ toFake: ['setInterval', 'Date'] });
      try {
        await t.start();
        await vi.advanceTimersByTimeAsync(11_500);
        expect(t.ends).toEqual(['no frame for 10s']);
        expect(t.p.kill).toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it('says what go-ios logged when it exits without an error code', async () => {
      const t = setup();
      client.start.mockImplementation(async (_a: string[], o: { onLog?: (l: any) => void }) => {
        o.onLog?.({ level: 'WARN', msg: 'go-ios agent is not running', attrs: {}, raw: '' });
        o.onLog?.({ level: 'ERROR', msg: 'screenshot failed, stopping screenshot loop', attrs: { error: 'InvalidService' }, raw: '' });
        return t.p.proc;
      });
      await t.start();
      t.p.finish({ code: 0 });
      await vi.waitFor(() => expect(t.ends).toHaveLength(1));
      expect(t.ends[0]).toBe('go-ios exited (code 0) (go-ios: screenshot failed, stopping screenshot loop: InvalidService)');
    });

    it('ends on a malformed stream', async () => {
      const t = setup();
      await t.start();
      t.server.send(Buffer.from('--x\r\nContent-type: image/jpg\r\n\r\n'));
      await vi.waitFor(() => expect(t.ends).toHaveLength(1));
      expect(t.ends[0]).toMatch(/Content-Length/);
    });

    it('is stopped by stop() and when the device goes offline', async () => {
      const t = setup();
      await poll();
      await t.start();
      client.listUdids.mockResolvedValue([]);
      await poll();
      expect(t.p.kill).toHaveBeenCalled();

      const t2 = setup();
      await t2.start();
      mgr.stop();
      expect(t2.p.kill).toHaveBeenCalled();
    });

    it('a second device gets a clear error while one stream holds port 3333', async () => {
      const t = setup();
      await poll();
      await t.start();
      await expect(mgr.startScreenStream('OTHER-UDID', () => {}, () => {})).rejects.toThrow(/Another iOS device is using the fast stream.*3333/);
      mgr.stop();
    });

    it('a second start for the same device replaces the first', async () => {
      const t = setup();
      await t.start();
      const p2 = deferredProcess();
      client.start.mockResolvedValue(p2.proc);
      await t.start();
      expect(t.p.kill).toHaveBeenCalled();
      expect(p2.kill).not.toHaveBeenCalled();
      mgr.stop();
    });
  });

  describe('busy tracking', () => {
    it('acquires, refuses a second claim, and releases', () => {
      expect(mgr.tryAcquireBusy(UDID, 'automation')).toBe(true);
      expect(mgr.tryAcquireBusy(UDID, 'capture')).toBe(false);
      expect(mgr.isBusy(UDID)).toBe(true);
      mgr.markIdle(UDID);
      expect(mgr.isBusy(UDID)).toBe(false);
    });
  });
});

describe('pickWdaBundleId', () => {
  it('prefers the .xctrunner host, accepts any prefix, and returns null when none is installed', () => {
    expect(pickWdaBundleId([{ CFBundleIdentifier: 'a.WebDriverAgentRunner' }, { CFBundleIdentifier: 'a.WebDriverAgentRunner.xctrunner' }]))
      .toBe('a.WebDriverAgentRunner.xctrunner');
    expect(pickWdaBundleId([{ CFBundleIdentifier: 'b.webdriveragentrunner' }])).toBe('b.webdriveragentrunner');
    expect(pickWdaBundleId([{ CFBundleIdentifier: 'com.example' }, {}])).toBeNull();
  });
});
