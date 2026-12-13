import { createServer } from 'net';
import path from 'path';
import { eq } from 'drizzle-orm';
import { devices, settings } from '../db/schema';
import type { AppDatabase } from '../db/index';
import { createLoggers } from '../logs';
import { getDataRoot } from '../config/paths';
import { broadcastToAll } from '../websocket/index';
import type { AppInfo, DOMNode, Selector } from '../../shared/types/automation';
import type { BusyReason, DeviceStatus } from './device-manager';
import { GoIosClient, DEFAULT_AGENT_HOST, DEFAULT_AGENT_PORT, type IosOsTraceEntry, type IosProfileInfo, type ManagedProcess } from './ios/go-ios-client';
import { resolveGoIosBinary } from './ios/go-ios-binary';
import { MjpegReader } from './ios/mjpeg-reader';
import { writeAppleRootCaDir } from './ios/apple-root-ca';
import { GoIosError, describeLog, remedyFor } from './ios/go-ios-errors';
import { IosTunnelSupervisor } from './ios/ios-tunnel-supervisor';
import { WdaClient, WdaError } from './ios/wda-client';
import { HidClient, HidUnavailableError, type HidSessions } from './ios/hid-client';
import { HidTouch, type ScreenSpace } from './ios/hid-touch';
import { appSwitcherGesture } from './ios/app-switcher';
import { resolveHidHelper } from './ios/hid-helper-binary';
import { ensurePinnedImage, usesPinnedImage, PINNED_IMAGE_MIN_IOS, INSTRUMENTS_SERVICE } from './ios/developer-image';
import { parseTouchMode, type TouchBackend, type TouchMode } from './ios/touch-backend';
import { modelNameForProductType } from './ios/product-names';
import { isDisplayAsleep } from './ios/screen-state';
import type { HidSession } from './ios/hid-client';

const { log, error } = createLoggers('ios-device-manager');

const IOS_POLL_INTERVAL = 5000;
const IOS_POLL_BACKOFF_INTERVAL = 60_000; // 60s when the Apple USB stack / go-ios is unavailable
const IOS_DOM_CACHE_TTL_MS = 3000; // WDA /source can take 1-10s
const DEVICE_INFO_TTL_MS = 10_000;
const APP_LIST_TTL_MS = 30_000;
const UNPAIRED_RETRY_MS = 10_000;
const SYSLOG_BUFFER_SIZE = 1000;
const WDA_PORT_START = 9400;
const WDA_PORT_END = 9499;
const WDA_START_TIMEOUT_MS = 60_000;
/**
 * The bundle id `ios ui install wda` gives the WebDriverAgent it installs
 * (go-ios v1.3.2, cmd_device_ui_install.go). Used when no setting names one
 * and no runner is found among the installed apps.
 */
const DEFAULT_WDA_BUNDLE_ID = 'com.deviceboxhq.goios.WebDriverAgentRunner.xctrunner';
/** How long the display takes to come on (or the lock screen to go) after a button press or swipe. */
const WAKE_SETTLE_MS = 1000;
const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** How long a failed HID start is remembered, so every tap does not respawn the helper. */
const HID_RETRY_MS = 30_000;

/**
 * Pick the WebDriverAgent runner from the installed apps. A free Apple ID
 * cannot use the stock bundle id, so builds carry the user's own prefix
 * (com.alex.WebDriverAgentRunner.xctrunner); matching the suffix finds them
 * without a setting. Prefers the `.xctrunner` host app, which is what
 * `ios ui run wda` launches.
 */
export function pickWdaBundleId(apps: Array<Record<string, unknown>>): string | null {
  const ids = apps.map((a) => String(a.CFBundleIdentifier ?? '')).filter((id) => /WebDriverAgentRunner/i.test(id));
  return ids.find((id) => /\.xctrunner$/i.test(id)) ?? ids[0] ?? null;
}

export interface IosDeviceInfo {
  udid: string;
  device_name: string | null;
  product_type: string | null;
  model_name: string | null;
  model_number: string | null;
  hardware_model: string | null;
  ios_version: string | null;
  build_version: string | null;
  serial_number: string | null;
  wifi_address: string | null;
  wifi_ssid: string | null;
  bluetooth_address: string | null;
  phone_number: string | null;
  cpu_architecture: string | null;
  battery: { level: number | null; charging: boolean } | Record<string, never>;
  storage: Record<string, never>;
  paired: boolean;
}

export interface SyslogEntry {
  timestamp: string;
  pid: number;
  process: string;
  level: string;
  message: string;
  subsystem: string;
  category: string;
}

export interface IosReadiness {
  udid: string;
  paired: boolean;
  iosVersion: string | null;
  developerMode: boolean | null;
  developerImage: boolean | null;
  tunnel: { required: boolean; supported: boolean; up: boolean; agent: string };
  wda: { running: boolean; bundleId: string; port?: number };
}

export interface IosDeviceManagerDeps {
  client?: GoIosClient;
  tunnel?: IosTunnelSupervisor;
  /** Where downloaded developer disk images are cached. */
  imageDir?: string;
  wdaClientFactory?: (baseUrl: string) => WdaClient;
  /** Touch over HID, used when `ios_touch_backend` is `hid` or `auto`. */
  hidClient?: HidSessions;
  /** Where the pinned Xcode 27 developer image is kept, apart from imageDir (see developer-image.ts). */
  pinnedImageDir?: string;
  /** Downloads the pinned developer image (tests). */
  ensurePinnedImage?: (dir: string) => Promise<string>;
  /** Waits between a wake and the next step (tests). */
  sleep?: (ms: number) => Promise<void>;
  /** Reads the screen stream's HTTP body (tests). */
  fetchFn?: typeof fetch;
}

/** A running `ios screenshot --stream` for one device. */
export interface ScreenStreamHandle {
  port: number;
  stop(): void;
}

interface ScreenStream extends ScreenStreamHandle {
  udid: string;
}

interface WdaRuntime {
  port: number;
  client: WdaClient;
  proc: ManagedProcess;
}

interface SyslogStream {
  proc: ManagedProcess | null;
  buffer: SyslogEntry[];
  total: number;
  running: boolean;
}

const LEVEL_NAMES: Record<string, string> = {
  Default: 'NOTICE',
  Info: 'INFO',
  Debug: 'DEBUG',
  UserAction: 'USER_ACTION',
  Error: 'ERROR',
  Fault: 'FAULT',
};

export function toSyslogEntry(e: IosOsTraceEntry): SyslogEntry {
  const proc = (e.filename || e.imageName || '').split('/').filter(Boolean).pop() ?? '';
  return {
    timestamp: e.timestamp ?? '',
    pid: e.pid ?? 0,
    process: proc,
    level: LEVEL_NAMES[e.levelName] ?? (e.levelName || '').toUpperCase(),
    message: e.message ?? '',
    subsystem: e.label?.subsystem ?? '',
    category: e.label?.category ?? '',
  };
}

function parseVersion(version: string | null | undefined): { major: number; minor: number } | null {
  const m = /^(\d+)(?:\.(\d+))?/.exec(version ?? '');
  return m ? { major: Number(m[1]), minor: Number(m[2] ?? 0) } : null;
}

/** go-ios's userspace tunnel (and with it screenshots, launch, ps…) needs iOS 17.4 or later. */
function needsTunnel(version: string | null | undefined): boolean {
  const v = parseVersion(version);
  return !!v && (v.major > 17 || (v.major === 17 && v.minor >= 4));
}

function isFreePort(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => server.close(() => resolve(true)));
    server.listen(port, host);
  });
}

/**
 * The port `ios screenshot --stream` listens on. go-ios v1.3.2 ignores
 * `--port` for this command (docopt parses --port as a list because `ios
 * forward` repeats it, and the lookup's error is dropped), so it always uses
 * its default, 3333. Seen on a real iPhone, 2026-12-01. One fast stream can
 * therefore run at a time. Once the pinned go-ios honours --port, set
 * GO_IOS_STREAM_HONOURS_PORT and the range below is used instead.
 */
const GO_IOS_STREAM_DEFAULT_PORT = 3333;
const GO_IOS_STREAM_HONOURS_PORT = false;
/** Used when go-ios honours --port: clear of the bridge (9100s), stream (9200–9399) and WDA (9400s) ranges. */
const SCREEN_STREAM_PORT_START = 9500;
const SCREEN_STREAM_PORT_END = 9599;
/** How long the stream server gets to start answering. */
const SCREEN_STREAM_CONNECT_MS = 10_000;
/** No frame for this long and the stream counts as dead (go-ios stops capturing on an error but keeps serving). */
const SCREEN_STREAM_STALL_MS = 10_000;

/** The `ios_fast_stream` setting / IOS_FAST_STREAM env var, read as a boolean. */
function truthy(v: string | null | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((v ?? '').trim());
}

/** Most crash reports one listing returns. */
export const CRASH_LIST_LIMIT = 50;

/** `Name-2026-12-01-101010.ips` (also with a `.000` millisecond part) -> a sortable `20261201101010`. */
function crashReportStamp(filename: string): string | null {
  const m = filename.match(/(\d{4})-(\d{2})-(\d{2})-(\d{6})/);
  return m ? `${m[1]}${m[2]}${m[3]}${m[4]}` : null;
}

/**
 * Crash reports newest first by the date in the file name. Names without a
 * date (e.g. a bare `JetsamEvent.ips`) go after every dated one, by name.
 */
export function sortCrashReportsNewestFirst<T extends { filename: string; path: string }>(reports: T[]): T[] {
  return [...reports].sort((a, b) => {
    const sa = crashReportStamp(a.filename);
    const sb = crashReportStamp(b.filename);
    if (sa && sb && sa !== sb) return sa < sb ? 1 : -1;
    if (sa && !sb) return -1;
    if (!sa && sb) return 1;
    return a.path.localeCompare(b.path);
  });
}

export class IosDeviceManager {
  private onlineDevices = new Set<string>();
  private busyDevices = new Map<string, { at: number; reason: BusyReason }>();
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollBackoff = false;
  private reachable: boolean | null = null;
  private lastPollError = '';
  private stopped = false;

  private readonly client: GoIosClient;
  private readonly tunnel: IosTunnelSupervisor;
  private readonly imageDir: string;
  private readonly wdaClientFactory: (baseUrl: string) => WdaClient;
  private readonly hid: HidSessions;
  private readonly pinnedImageDir: string;
  private readonly ensurePinned: (dir: string) => Promise<string>;
  private readonly sleep: (ms: number) => Promise<void>;
  /** The screen size last handed to a caller, per device: what its touch coordinates are measured in. */
  private touchSpace = new Map<string, ScreenSpace>();
  /** Screenshot pixel size per device, the touch space when WebDriverAgent is not up. */
  private nativeSize = new Map<string, ScreenSpace>();
  /** Why HID last failed per device, and when, so a broken device is not retried on every tap. */
  private hidFailed = new Map<string, { at: number; err: HidUnavailableError }>();
  /** Devices whose developer image was already swapped for the pinned one this run. */
  private hidImageSwapped = new Set<string>();
  /** The last reason logged for HID being unavailable, per device, so it is logged once, not per tick. */
  private hidReasonLogged = new Map<string, string>();

  private infoCache = new Map<string, { info: IosDeviceInfo; at: number }>();
  private pairedState = new Map<string, boolean>();
  private unpairedCheckedAt = new Map<string, number>();
  private appCache = new Map<string, { apps: Array<Record<string, unknown>>; at: number }>();
  private imageMounting = new Map<string, Promise<void>>();
  private wda = new Map<string, WdaRuntime>();
  private wdaStarting = new Map<string, Promise<WdaRuntime>>();
  /**
   * WDA ports handed out, from allocation until the runner ends. Held from the
   * moment a port is picked: go-ios binds it seconds later, so a free-port
   * probe alone would give two devices starting together the same port.
   */
  private wdaPorts = new Set<number>();
  /** Bumped whenever a device's WDA is stopped; a start in flight that sees a new value gives up. */
  private wdaEpoch = new Map<string, number>();
  /** Aborted by stop(), cancelling long go-ios commands (developer-image mounts). */
  private lifetime = new AbortController();
  private screenStreams = new Map<string, ScreenStream>();
  private screenStreamPorts = new Set<number>();
  private readonly fetchFn: typeof fetch;
  private syslogStreams = new Map<string, SyslogStream>();
  private tunnelUnsupportedLogged = new Set<string>();

  // DOM cache per device: { dom, fetchedAt }
  private domCache = new Map<string, { dom: DOMNode; fetchedAt: number }>();

  constructor(private db: AppDatabase, deps: IosDeviceManagerDeps = {}) {
    this.fetchFn = deps.fetchFn ?? fetch;
    this.client = deps.client ?? new GoIosClient({
      binary: () => resolveGoIosBinary(),
      appleCertDir: writeAppleRootCaDir(path.join(getDataRoot(), 'go-ios', 'trust')),
      agentHost: process.env.GO_IOS_AGENT_HOST || DEFAULT_AGENT_HOST,
      agentPort: Number(process.env.GO_IOS_AGENT_PORT) || DEFAULT_AGENT_PORT,
    });
    const iosDir = path.join(getDataRoot(), 'ios');
    this.tunnel = deps.tunnel ?? new IosTunnelSupervisor(this.client, { dir: path.join(iosDir, 'tunnel') });
    this.imageDir = deps.imageDir ?? path.join(iosDir, 'devimages');
    this.wdaClientFactory = deps.wdaClientFactory ?? ((url) => new WdaClient(url));
    this.hid = deps.hidClient ?? new HidClient({
      helper: () => resolveHidHelper(),
      env: () => ({ ...process.env, GO_IOS_AGENT_HOST: this.client.agentHost, GO_IOS_AGENT_PORT: String(this.client.agentPort) }),
    });
    this.pinnedImageDir = deps.pinnedImageDir ?? path.join(iosDir, 'devimages-pinned');
    this.ensurePinned = deps.ensurePinnedImage ?? ((dir) => ensurePinnedImage(dir, this.fetchFn));
    this.sleep = deps.sleep ?? sleepMs;
  }

  start(): void {
    log('Starting iOS device manager');
    this.stopped = false;
    if (this.lifetime.signal.aborted) this.lifetime = new AbortController();
    this.poll().finally(() => this.schedulePoll());
  }

  stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    // Starts still in flight see `stopped` and kill their runner themselves.
    for (const udid of [...this.wda.keys()]) this.killWda(udid);
    for (const udid of [...this.syslogStreams.keys()]) void this.stopSyslog(udid);
    for (const stream of [...this.screenStreams.values()]) stream.stop();
    this.hid.closeAll();
    this.lifetime.abort();
    void this.tunnel.stop();
    log('iOS device manager stopped');
  }

  private schedulePoll(): void {
    if (this.stopped) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    const interval = this.pollBackoff ? IOS_POLL_BACKOFF_INTERVAL : IOS_POLL_INTERVAL;
    this.pollTimer = setTimeout(() => {
      this.poll().finally(() => this.schedulePoll());
    }, interval);
  }

  /** Whether the Apple USB stack and go-ios are reachable (true until a poll proves otherwise). */
  isAvailable(): boolean {
    return this.reachable !== false;
  }

  /** Why iOS is unavailable, for the provider's hint. */
  unavailableReason(): string {
    return this.lastPollError;
  }

  /** Devices this manager knows about: everything attached now, plus iOS devices seen before. */
  async getDevices(): Promise<Array<{ udid: string; name: string | null; isOnline: boolean }>> {
    const rows = this.db.select().from(devices).where(eq(devices.platform, 'ios')).all();
    return rows.map((r) => ({ udid: r.id, name: r.name, isOnline: this.onlineDevices.has(r.id) }));
  }

  // ---- Discovery -----------------------------------------------------------

  private async poll(): Promise<void> {
    let udids: string[];
    try {
      udids = await this.client.listUdids();
    } catch (err: any) {
      this.reachable = false;
      const hint = err instanceof GoIosError ? remedyFor(err.code) : null;
      this.lastPollError = hint ? `${err.message} — ${hint}` : String(err?.message ?? err);
      if (!this.pollBackoff) {
        this.pollBackoff = true;
        log(`iOS poll failed, backing off to ${IOS_POLL_BACKOFF_INTERVAL / 1000}s interval: ${this.lastPollError}`);
      }
      return;
    }
    this.reachable = true;
    this.lastPollError = '';
    if (this.pollBackoff) {
      this.pollBackoff = false;
      log('iOS poll recovered, resuming normal interval');
    }

    const seen = new Set(udids);
    for (const id of [...this.onlineDevices]) {
      if (!seen.has(id)) {
        this.onlineDevices.delete(id);
        this.pairedState.delete(id);
        this.unpairedCheckedAt.delete(id);
        this.infoCache.delete(id);
        this.killWda(id);
        void this.stopSyslog(id);
        this.screenStreams.get(id)?.stop();
        log(`iOS device offline: ${id}`);
        broadcastToAll({ type: 'device-status', deviceId: id, status: 'offline' });
      }
    }

    for (const udid of udids) {
      const isNew = !this.onlineDevices.has(udid);
      this.onlineDevices.add(udid);

      const wasPaired = this.pairedState.get(udid) === true;
      const lastTry = this.unpairedCheckedAt.get(udid) ?? 0;
      if (!wasPaired && Date.now() - lastTry >= UNPAIRED_RETRY_MS) {
        this.unpairedCheckedAt.set(udid, Date.now());
        await this.refreshDevice(udid);
      } else if (isNew) {
        this.upsertDevice(udid, null);
      }

      if (isNew) {
        log(`iOS device discovered: ${udid}`);
        broadcastToAll({ type: 'device-status', deviceId: udid, status: 'online' });
      }
    }
  }

  /** Read lockdown values; a failure means the device is not paired (or is locked). */
  private async refreshDevice(udid: string): Promise<IosDeviceInfo | null> {
    try {
      const values = await this.client.lockdownValues(udid);
      const info = this.toDeviceInfo(udid, values, null);
      this.pairedState.set(udid, true);
      // Not cached: this read has no battery, and getDeviceInfo's cache must not serve it.
      this.upsertDevice(udid, info);
      this.ensureTunnelFor(info.ios_version);
      return info;
    } catch (err: any) {
      this.pairedState.set(udid, false);
      this.upsertDevice(udid, null);
      if (err instanceof GoIosError && err.code !== 'NOT_PAIRED' && err.code !== 'DEVICE_LOCKED') {
        log(`Could not read iOS device ${udid}: ${err.message}`);
      }
      return null;
    }
  }

  private ensureTunnelFor(version: string | null): void {
    if (!needsTunnel(version)) {
      const v = parseVersion(version);
      if (v && v.major === 17 && !this.tunnelUnsupportedLogged.has(version ?? '')) {
        this.tunnelUnsupportedLogged.add(version ?? '');
        log(`iOS ${version} is older than 17.4: go-ios's userspace tunnel is not supported, so screenshots, app launch and process access need a newer iOS`);
      }
      return;
    }
    this.tunnel.ensureRunning().catch((err) => error(`Tunnel agent: ${err?.message ?? err}`));
  }

  private toDeviceInfo(udid: string, v: Record<string, any>, battery: { level: number | null; charging: boolean } | null): IosDeviceInfo {
    const productType: string | null = v.ProductType ?? null;
    return {
      udid,
      device_name: v.DeviceName ?? null,
      product_type: productType,
      model_name: modelNameForProductType(productType),
      model_number: v.ModelNumber ?? null,
      hardware_model: v.HardwareModel ?? null,
      ios_version: v.ProductVersion ?? null,
      build_version: v.BuildVersion ?? null,
      serial_number: v.SerialNumber ?? null,
      wifi_address: v.WiFiAddress ?? null,
      wifi_ssid: '',
      bluetooth_address: v.BluetoothAddress ?? null,
      phone_number: v.PhoneNumber ?? null,
      cpu_architecture: v.CPUArchitecture ?? null,
      battery: battery ?? {},
      storage: {},
      paired: true,
    };
  }

  private upsertDevice(udid: string, info: IosDeviceInfo | null): void {
    const existing = this.db.select().from(devices).where(eq(devices.id, udid)).all()[0];
    const modelDisplay = info ? (info.model_name || info.product_type) : null;
    if (!existing) {
      this.db.insert(devices).values({
        id: udid,
        name: info?.device_name ?? null,
        platform: 'ios',
        manufacturer: 'Apple',
        model: modelDisplay,
        iosVersion: info?.ios_version ?? null,
        serialNumber: info?.serial_number ?? null,
        cpuAbi: info?.cpu_architecture ?? null,
        lastSeen: new Date(),
      }).run();
      return;
    }
    this.db.update(devices).set({
      platform: 'ios',
      manufacturer: 'Apple',
      name: info?.device_name ?? existing.name,
      model: modelDisplay || existing.model,
      iosVersion: info?.ios_version || existing.iosVersion,
      serialNumber: info?.serial_number ?? existing.serialNumber,
      cpuAbi: info?.cpu_architecture ?? existing.cpuAbi,
      lastSeen: new Date(),
    }).where(eq(devices.id, udid)).run();
  }

  async pair(udid: string): Promise<{ success: boolean }> {
    await this.client.pair(udid);
    this.unpairedCheckedAt.delete(udid);
    await this.refreshDevice(udid);
    return { success: true };
  }

  async checkPaired(udid: string): Promise<{ paired: boolean }> {
    try {
      await this.client.lockdownValues(udid);
      return { paired: true };
    } catch {
      return { paired: false };
    }
  }

  async getDeviceInfo(udid: string): Promise<IosDeviceInfo> {
    const cached = this.infoCache.get(udid);
    if (cached && Date.now() - cached.at < DEVICE_INFO_TTL_MS) return cached.info;

    const values = await this.client.lockdownValues(udid);
    let battery: { level: number | null; charging: boolean } | null = null;
    try {
      const b = await this.client.batteryValues(udid);
      battery = {
        level: typeof b.BatteryCurrentCapacity === 'number' ? b.BatteryCurrentCapacity : null,
        charging: b.BatteryIsCharging === true,
      };
    } catch {
      // battery is best-effort
    }
    const info = this.toDeviceInfo(udid, values, battery);
    this.pairedState.set(udid, true);
    this.infoCache.set(udid, { info, at: Date.now() });
    return info;
  }

  // ---- Developer services (developer image + tunnel) -----------------------

  private async waitForTunnel(udid: string, timeoutMs = 10_000): Promise<boolean> {
    await this.tunnel.ensureRunning();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await this.tunnel.tunnelFor(udid)) return true;
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  }

  private mountDeveloperImage(udid: string): Promise<void> {
    const pending = this.imageMounting.get(udid);
    if (pending) return pending;
    const job = (async () => {
      if (await this.client.developerModeEnabled(udid).catch(() => true) === false) {
        throw new GoIosError('Developer Mode is off on the device', 'DEVELOPER_MODE_OFF');
      }
      log(`Mounting the developer disk image on ${udid} (the first mount downloads it)`);
      const version = await this.getDeviceInfo(udid).then((i) => i.ios_version, () => null);
      if (usesPinnedImage(version)) {
        // go-ios would pick an image without the iOS 27 HID services (developer-image.ts).
        try {
          const restore = await this.ensurePinned(this.pinnedImageDir);
          await this.client.mountDeveloperImageAt(udid, restore, this.lifetime.signal);
        } catch (err: any) {
          if (err instanceof GoIosError && err.code === 'CANCELLED') throw err;
          // Everything but touch over HID works on go-ios's own pick, so fall back to it.
          log(`Mounting the pinned Xcode 27 image on ${udid} failed, using go-ios's image instead: ${err?.message ?? err}`);
          await this.client.mountDeveloperImage(udid, this.imageDir, this.lifetime.signal);
        }
      } else {
        await this.client.mountDeveloperImage(udid, this.imageDir, this.lifetime.signal);
      }
      // A fresh image adds services the tunnel agent only learns about on reconnect.
      await this.tunnel.refresh(udid);
      if (needsTunnel(version)) await this.waitForImageServices(udid);
    })().finally(() => this.imageMounting.delete(udid));
    this.imageMounting.set(udid, job);
    return job;
  }

  private withRemedy(err: GoIosError): GoIosError {
    const hint = remedyFor(err.code);
    if (!hint || err.message.includes(hint)) return err;
    return new GoIosError(`${err.message} — ${hint}`, err.code, err.exitCode, err.command, err.logs);
  }

  /**
   * Run a command that needs developer services, fixing the two common
   * causes of failure once each: no tunnel yet (iOS 17.4+) and no mounted
   * developer image. Anything else surfaces with an actionable hint.
   */
  private async withDeveloperServices<T>(udid: string, fn: () => Promise<T>): Promise<T> {
    const fixed = new Set<string>();
    for (;;) {
      try {
        return await fn();
      } catch (err) {
        if (!(err instanceof GoIosError)) throw err;
        if (err.code === 'TUNNEL_REQUIRED' && !fixed.has('tunnel')) {
          fixed.add('tunnel');
          if (await this.waitForTunnel(udid)) continue;
        } else if (err.code === 'DEV_IMAGE_REQUIRED' && !fixed.has('image')) {
          fixed.add('image');
          try {
            await this.mountDeveloperImage(udid);
            continue;
          } catch (mountErr) {
            throw mountErr instanceof GoIosError ? this.withRemedy(mountErr) : mountErr;
          }
        }
        throw this.withRemedy(err);
      }
    }
  }

  /** What is and is not set up on a device, so the UI (or a curl) can say what to do next. */
  async getReadiness(udid: string): Promise<IosReadiness> {
    const paired = (await this.checkPaired(udid)).paired;
    let version: string | null = null;
    if (paired) {
      try { version = (await this.getDeviceInfo(udid)).ios_version; } catch { /* leave null */ }
    }

    let developerMode: boolean | null = null;
    let developerImage: boolean | null = null;
    if (paired) {
      developerMode = await this.client.developerModeEnabled(udid).catch(() => null);
      try {
        const images = await this.client.listMountedImages(udid);
        developerImage = images.length > 0;
      } catch { /* unknown */ }
    }

    const required = needsTunnel(version);
    const wda = await this.wdaStatus(udid);
    return {
      udid,
      paired,
      iosVersion: version,
      developerMode,
      developerImage,
      tunnel: {
        required,
        supported: required,
        up: required ? !!(await this.tunnel.tunnelFor(udid)) : false,
        agent: this.tunnel.state,
      },
      wda: { running: wda.running, bundleId: await this.wdaBundleId(udid), port: wda.port },
    };
  }

  /** Bring the device to a state where developer services work: tunnel up and image mounted. */
  async prepareDevice(udid: string): Promise<IosReadiness> {
    const info = await this.getDeviceInfo(udid);
    if (needsTunnel(info.ios_version) && !(await this.waitForTunnel(udid))) {
      throw new Error(`The go-ios tunnel agent has no tunnel for this device. ${this.tunnel.lastError ?? 'Check that the device is unlocked and attached over USB.'}`);
    }
    try {
      await this.mountDeveloperImage(udid);
    } catch (err) {
      throw err instanceof GoIosError ? this.withRemedy(err) : err;
    }
    return this.getReadiness(udid);
  }

  // ---- WebDriverAgent ------------------------------------------------------

  /** The setting, then IOS_WDA_BUNDLE_ID, then a runner found on the device, then go-ios's default. */
  private async wdaBundleId(udid: string): Promise<string> {
    const row = this.db.select().from(settings).where(eq(settings.key, 'ios_wda_bundle_id')).all()[0];
    const configured = row?.value?.trim() || process.env.IOS_WDA_BUNDLE_ID?.trim();
    if (configured) return configured;
    try {
      const found = pickWdaBundleId(await this.userAndSystemApps(udid));
      if (found) return found;
    } catch {
      // app list unavailable (not paired, locked): fall back
    }
    return DEFAULT_WDA_BUNDLE_ID;
  }

  /** Pick a WDA port and hold it until releaseWdaPort. The hold is taken before any await. */
  private async allocateWdaPort(): Promise<number> {
    for (let port = WDA_PORT_START; port <= WDA_PORT_END; port++) {
      if (this.wdaPorts.has(port)) continue;
      this.wdaPorts.add(port);
      if (await isFreePort(port)) return port;
      this.wdaPorts.delete(port);
    }
    throw new Error(`No free local port for WebDriverAgent in ${WDA_PORT_START}-${WDA_PORT_END}`);
  }

  private releaseWdaPort(port: number): void {
    this.wdaPorts.delete(port);
  }

  /** Not supported yet: installing WebDriverAgent needs a signing identity. */
  async installWda(_udid: string): Promise<{ success: boolean }> {
    throw new Error(
      'Installing WebDriverAgent from DarkRide is not supported yet because it needs an Apple signing identity. '
      + 'Install WebDriverAgent on the device yourself (see docs/ios.md). DarkRide finds an installed runner by its '
      + 'bundle id (anything containing "WebDriverAgentRunner"); set ios_wda_bundle_id if it has a different name.',
    );
  }

  /**
   * Start WebDriverAgent (or reuse a running one). With `waitMs`, give up
   * waiting after that long: the start carries on in the background and a
   * later call picks it up. Callers that must not stall (opening the live
   * view, an automation's setup) pass it; a first start can otherwise take
   * minutes when it has to mount the developer image.
   */
  async launchWda(udid: string, opts: { waitMs?: number } = {}): Promise<{ success: boolean; port?: number; already_running?: boolean }> {
    const existing = this.wda.get(udid);
    if (existing && await existing.client.isReachable()) {
      return { success: true, port: existing.port, already_running: true };
    }
    if (existing) this.killWda(udid);

    const pending = this.wdaStarting.get(udid) ?? this.startWda(udid);
    let runtime: WdaRuntime;
    if (opts.waitMs === undefined) {
      runtime = await pending;
    } else {
      pending.catch(() => {}); // the caller may stop listening; its failure is not unhandled
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new GoIosError(
          `WebDriverAgent is still starting after ${Math.round(opts.waitMs! / 1000)}s; it carries on in the background`,
          'TIMEOUT',
        )), opts.waitMs);
      });
      try {
        runtime = await Promise.race([pending, waited]);
      } finally {
        clearTimeout(timer);
      }
    }
    return { success: true, port: runtime.port };
  }

  private startWda(udid: string): Promise<WdaRuntime> {
    const job = this.doStartWda(udid).finally(() => this.wdaStarting.delete(udid));
    this.wdaStarting.set(udid, job);
    return job;
  }

  private async doStartWda(udid: string): Promise<WdaRuntime> {
    // stopWda, the device going offline and stop() all bump the epoch or set
    // `stopped`; a start that sees either kills its runner instead of
    // registering it, so nothing outlives the device or the server.
    const epoch = this.wdaEpoch.get(udid) ?? 0;
    const cancelled = (): boolean => this.stopped || (this.wdaEpoch.get(udid) ?? 0) !== epoch;
    const cancelError = () => new GoIosError('WebDriverAgent start was cancelled', 'CANCELLED');

    const bundleId = await this.wdaBundleId(udid);
    const info = await this.getDeviceInfo(udid);
    if (needsTunnel(info.ios_version)) await this.waitForTunnel(udid).catch(() => false);
    if (cancelled()) throw cancelError();

    const port = await this.allocateWdaPort();
    const baseUrl = `http://127.0.0.1:${port}`;

    const attempt = async (): Promise<WdaRuntime> => {
      if (cancelled()) throw cancelError();
      const proc = await this.client.start(
        ['ui', 'run', 'wda', `--bundleid=${bundleId}`, `--host-port=${port}`],
        { udid },
      );
      const client = this.wdaClientFactory(baseUrl);
      let exited = false;
      const failed = proc.exited.then((r) => {
        exited = true;
        throw r.error ?? new GoIosError(`WebDriverAgent runner exited (code ${r.code})`, 'UNKNOWN', r.code);
      });
      failed.catch(() => {});
      const ready = (async () => {
        const deadline = Date.now() + WDA_START_TIMEOUT_MS;
        // Stop polling once the runner has exited (`failed` carries the error) or the start is cancelled.
        while (!exited && Date.now() < deadline) {
          if (cancelled()) throw cancelError();
          if (await client.isReachable()) return;
          await new Promise((r) => setTimeout(r, 500));
        }
        if (exited) return;
        throw new GoIosError(`WebDriverAgent did not answer on ${baseUrl} within ${WDA_START_TIMEOUT_MS / 1000}s`, 'TIMEOUT');
      })();
      try {
        await Promise.race([ready, failed]);
        if (exited) await failed;
        if (cancelled()) throw cancelError();
      } catch (err) {
        proc.kill();
        throw err;
      }
      return { port, client, proc };
    };

    let runtime: WdaRuntime;
    try {
      runtime = await this.withDeveloperServices(udid, attempt);
    } catch (err: any) {
      this.releaseWdaPort(port);
      if (err instanceof GoIosError && err.code === 'CANCELLED') throw err;
      throw new Error(
        `Could not start WebDriverAgent (${bundleId}): ${err?.message ?? err}. `
        + 'WebDriverAgent must already be installed and trusted on the device — see docs/ios.md.',
      );
    }

    this.wda.set(udid, runtime);
    void runtime.proc.exited.then(() => {
      this.releaseWdaPort(runtime.port);
      if (this.wda.get(udid) === runtime) {
        this.wda.delete(udid);
        this.domCache.delete(udid);
        log(`WebDriverAgent runner for ${udid} stopped`);
      }
    });
    log(`WebDriverAgent running for ${udid} on port ${port}`);
    return runtime;
  }

  private killWda(udid: string): void {
    // Also cancels a start still in flight (it checks the epoch).
    this.wdaEpoch.set(udid, (this.wdaEpoch.get(udid) ?? 0) + 1);
    const runtime = this.wda.get(udid);
    if (!runtime) return;
    this.wda.delete(udid);
    this.domCache.delete(udid);
    runtime.proc.kill();
  }

  async stopWda(udid: string): Promise<{ success: boolean }> {
    this.killWda(udid);
    return { success: true };
  }

  async wdaStatus(udid: string): Promise<{ running: boolean; port?: number }> {
    const runtime = this.wda.get(udid);
    if (!runtime) return { running: false };
    if (!(await runtime.client.isReachable())) return { running: false, port: runtime.port };
    return { running: true, port: runtime.port };
  }

  /** The running runner's client, without waiting. For calls polled often (screenshots, window size). */
  private requireWda(udid: string): WdaClient {
    const runtime = this.wda.get(udid);
    if (!runtime) {
      throw new WdaError('WebDriverAgent is not running for this device. Launch it first.', 'unreachable');
    }
    return runtime.client;
  }

  /**
   * The runner's client, waiting for a start still in progress. Live view and
   * automation setup stop waiting for WebDriverAgent after a few seconds and
   * let the start finish in the background, so a script's first tap can
   * arrive before it is up; it waits here instead of failing, under the run's
   * own timeout and cancel.
   */
  private async wdaReady(udid: string): Promise<WdaClient> {
    const runtime = this.wda.get(udid);
    if (runtime) return runtime.client;
    const pending = this.wdaStarting.get(udid);
    if (pending) {
      try {
        return (await pending).client;
      } catch (err: any) {
        throw new WdaError(`WebDriverAgent could not be started: ${err?.message ?? err}`, 'unreachable');
      }
    }
    return this.requireWda(udid);
  }

  async wdaScreenshot(udid: string): Promise<{ image: string; format: string }> {
    return { image: await this.requireWda(udid).screenshot(), format: 'png' };
  }

  async wdaDom(udid: string): Promise<{ source: string; format: string }> {
    return { source: await (await this.wdaReady(udid)).sourceXml(), format: 'xml' };
  }

  /** The `ios_touch_backend` setting, then IOS_TOUCH_BACKEND, then `wda`. */
  private touchMode(): TouchMode {
    const row = this.db.select().from(settings).where(eq(settings.key, 'ios_touch_backend')).all()[0];
    return parseTouchMode(row?.value || process.env.IOS_TOUCH_BACKEND);
  }

  /**
   * Who sends taps, swipes and button presses for this device. `hid` and
   * `auto` use HID only when it works. `space` is the screen size the
   * caller's coordinates are in, when it keeps its own (the live view).
   */
  private async touchFor(udid: string, space?: ScreenSpace): Promise<TouchBackend> {
    const mode = this.touchMode();
    if (mode === 'wda') return this.wdaReady(udid);
    try {
      return await this.hidTouch(udid, space);
    } catch (err) {
      if (mode === 'hid' || !(err instanceof HidUnavailableError)) throw err;
      return this.wdaReady(udid);
    }
  }

  /**
   * Touch over HID for this device, or HidUnavailableError saying why not.
   * Needs iOS 27+. When the helper reports the digitizer service missing, the
   * mounted developer image is the wrong one (go-ios `image auto` picks one
   * without it): swap it for the pinned Xcode 27 image once, then retry.
   */
  private async hidTouch(udid: string, space?: ScreenSpace): Promise<TouchBackend> {
    const session = await this.hidSession(udid);
    return new HidTouch(session, async () => (space && space.width > 0 && space.height > 0 ? space : this.touchSpaceFor(udid)));
  }

  /** The device's HID session (see hidTouch), or HidUnavailableError saying why there is none. */
  private async hidSession(udid: string): Promise<HidSession> {
    const failed = this.hidFailed.get(udid);
    if (failed && Date.now() - failed.at < HID_RETRY_MS) throw failed.err;
    try {
      const version = (await this.getDeviceInfo(udid)).ios_version;
      if (!usesPinnedImage(version)) {
        throw new HidUnavailableError(`Touch over HID needs iOS ${PINNED_IMAGE_MIN_IOS} or later; this device runs iOS ${version ?? 'unknown'}.`);
      }
      let session;
      try {
        session = await this.hid.session(udid);
      } catch (err) {
        if (!(err instanceof HidUnavailableError) || err.code !== 'SERVICE_MISSING' || this.hidImageSwapped.has(udid)) throw err;
        this.hidImageSwapped.add(udid);
        await this.mountPinnedImage(udid);
        try {
          session = await this.hid.session(udid);
        } catch (retryErr) {
          if (retryErr instanceof HidUnavailableError && retryErr.code === 'SERVICE_MISSING') {
            throw new HidUnavailableError(
              `${retryErr.message}. Replacing the developer image did not help: restart the phone so nothing is mounted, then try again.`,
              'SERVICE_MISSING',
            );
          }
          throw retryErr;
        }
      }
      this.hidFailed.delete(udid);
      return session;
    } catch (err) {
      const unavailable = err instanceof HidUnavailableError
        ? err
        : new HidUnavailableError(`Touch over HID failed to start: ${(err as Error)?.message ?? err}`);
      this.hidFailed.set(udid, { at: Date.now(), err: unavailable });
      throw unavailable;
    }
  }

  /**
   * Replace whatever developer image is mounted with the pinned Xcode 27 one.
   * Stops a running WebDriverAgent's tests. Holds the same per-device lock as
   * mountDeveloperImage, so a command that finds no image mounted in the gap
   * waits for this instead of mounting go-ios's pick again.
   */
  private mountPinnedImage(udid: string): Promise<void> {
    const job = (async () => {
      await this.imageMounting.get(udid)?.catch(() => {});
      const restore = await this.ensurePinned(this.pinnedImageDir);
      log(`Replacing the developer image on ${udid} with the Xcode 27 image, which provides touch over HID`);
      try {
        await this.client.unmountDeveloperImage(udid);
      } catch (err: any) {
        log(`Unmounting the developer image on ${udid} failed (mounting anyway): ${err?.message ?? err}`);
      }
      const result = await this.client.mountDeveloperImageAt(udid, restore, this.lifetime.signal);
      // Something mounted an image in between. It may be the right one: the retried session says.
      if (result === 'already-mounted') log(`An image was already mounted again on ${udid}; trying it`);
      await this.tunnel.refresh(udid);
      await this.waitForImageServices(udid);
    })().finally(() => {
      if (this.imageMounting.get(udid) === job) this.imageMounting.delete(udid);
    });
    this.imageMounting.set(udid, job);
    return job;
  }

  /** After a mount, wait for the image's services to register, so the next command does not fail with InvalidService. */
  private async waitForImageServices(udid: string): Promise<void> {
    if (!(await this.client.waitForRsdServices(udid, [INSTRUMENTS_SERVICE]))) {
      log(`The developer image's services did not appear on ${udid} within 20 s of mounting; carrying on`);
    }
  }

  /** The size the caller's coordinates are in: the last one handed out, else the current one. */
  private async touchSpaceFor(udid: string): Promise<ScreenSpace> {
    return this.touchSpace.get(udid) ?? this.wdaWindowSize(udid);
  }

  /** The screenshot's pixel size, read from the PNG header once per device. */
  private async nativeScreenSize(udid: string): Promise<ScreenSpace> {
    const cached = this.nativeSize.get(udid);
    if (cached) return cached;
    const png = await this.withDeveloperServices(udid, () => this.client.screenshot(udid));
    const size = pngSize(png);
    if (!size) throw new Error('Could not read the screen size from a screenshot');
    this.nativeSize.set(udid, size);
    return size;
  }

  async wdaTap(udid: string, x: number, y: number, space?: ScreenSpace): Promise<{ success: boolean }> {
    await (await this.touchFor(udid, space)).tap(x, y);
    return { success: true };
  }

  async wdaLongPress(udid: string, x: number, y: number, durationSec = 1, space?: ScreenSpace): Promise<{ success: boolean }> {
    await (await this.touchFor(udid, space)).longPress(x, y, durationSec);
    return { success: true };
  }

  async wdaSwipe(udid: string, startX: number, startY: number, endX: number, endY: number, duration = 0.3, space?: ScreenSpace): Promise<{ success: boolean }> {
    await (await this.touchFor(udid, space)).swipe(startX, startY, endX, endY, duration);
    return { success: true };
  }

  /** Open the app switcher: the slow drag up from the bottom edge (see app-switcher.ts). */
  async appSwitcher(udid: string, space?: ScreenSpace): Promise<{ success: boolean }> {
    const size = space ?? await this.touchSpaceFor(udid);
    const g = appSwitcherGesture(size);
    return this.wdaSwipe(udid, g.fromX, g.fromY, g.toX, g.toY, g.durationSec, size);
  }

  async wdaTypeText(udid: string, text: string): Promise<{ success: boolean }> {
    await (await this.wdaReady(udid)).typeText(text);
    this.invalidateDomCache(udid);
    return { success: true };
  }

  /**
   * The screen size touch coordinates are measured in: WebDriverAgent's
   * points when it is up, otherwise, when touch goes over HID, the
   * screenshot's pixels. Throws when neither can take touches.
   */
  async wdaWindowSize(udid: string): Promise<{ width: number; height: number }> {
    let size: ScreenSpace;
    try {
      size = await this.requireWda(udid).windowSize();
    } catch (wdaErr) {
      if (this.touchMode() === 'wda') throw wdaErr;
      try {
        await this.hidTouch(udid);
      } catch {
        throw wdaErr;
      }
      size = await this.nativeScreenSize(udid);
    }
    this.touchSpace.set(udid, size);
    return size;
  }

  /** Whether touch for this device goes over HID right now (so the live view need not wait for WebDriverAgent). */
  async hidTouchReady(udid: string): Promise<boolean> {
    if (this.touchMode() === 'wda') return false;
    try {
      await this.hidTouch(udid);
      this.hidReasonLogged.delete(udid);
      return true;
    } catch (err: any) {
      const reason = String(err?.message ?? err);
      if (this.hidReasonLogged.get(udid) !== reason) {
        this.hidReasonLogged.set(udid, reason);
        log(`Touch over HID is not available for ${udid}: ${reason}`);
      }
      return false;
    }
  }

  /**
   * Why the live view cannot take touches on this device, in words for the
   * person looking at it: what to turn on or fix. Called when neither
   * WebDriverAgent nor touch over HID gave the stream a screen size.
   */
  async touchUnavailableReason(udid: string): Promise<string> {
    const mode = this.touchMode();
    const noWda = 'WebDriverAgent is not running on this iPhone';
    if (mode === 'wda') {
      let version: string | null | undefined;
      try {
        version = (await this.getDeviceInfo(udid)).ios_version;
      } catch {
        version = null;
      }
      return usesPinnedImage(version)
        ? `Touch is off: ${noWda}. On iOS ${PINNED_IMAGE_MIN_IOS} and later DarkRide can touch without it: set Touch input to "Touch over HID" in Settings → iOS.`
        : `Touch is off: ${noWda}. Install and start it to tap and swipe in the live view (see docs/ios.md).`;
    }
    try {
      await this.hidTouch(udid);
      return 'Touch over HID is ready but the screen size is not known yet. Reopen the live view.';
    } catch (err: any) {
      const why = String(err?.message ?? err).replace(/\.?$/, '.');
      return mode === 'hid' ? `Touch is off: ${why}` : `Touch is off: ${why} ${noWda} either.`;
    }
  }

  async wdaPressButton(udid: string, button: string): Promise<{ success: boolean }> {
    await (await this.touchFor(udid)).pressButton(button);
    return { success: true };
  }

  async wdaActiveAppId(udid: string): Promise<string> {
    return (await (await this.wdaReady(udid)).activeApp()).bundleId;
  }

  /**
   * Get the parsed DOM (DOMNode) for an iOS device with aggressive caching.
   * WDA /source can take 1-10s, so we cache for 3s.
   */
  async wdaDomParsed(udid: string, forceRefresh = false): Promise<DOMNode> {
    if (!forceRefresh) {
      const cached = this.domCache.get(udid);
      if (cached && (Date.now() - cached.fetchedAt) < IOS_DOM_CACHE_TTL_MS) {
        return cached.dom;
      }
    }
    const dom = await (await this.wdaReady(udid)).domTree();
    this.domCache.set(udid, { dom, fetchedAt: Date.now() });
    return dom;
  }

  /** Invalidate DOM cache for a device (after mutations like tap/swipe). */
  invalidateDomCache(udid: string): void {
    this.domCache.delete(udid);
  }

  /** Find a single element via WDA server-side search. */
  async wdaFindElement(udid: string, selector: Selector): Promise<{
    elementId: string;
    bounds: [number, number, number, number];
    text: string;
    className: string;
    enabled: boolean;
    clickable: boolean;
  }> {
    return (await this.wdaReady(udid)).findElement(selector);
  }

  /** Find multiple elements via WDA server-side search. */
  async wdaFindElements(udid: string, selector: Selector): Promise<Array<{
    elementId: string;
    bounds: [number, number, number, number];
    text: string;
    className: string;
  }>> {
    return (await this.wdaReady(udid)).findElements(selector);
  }

  /** Click an element by WDA element ID. */
  async wdaClickElement(udid: string, elementId: string): Promise<{ success: boolean }> {
    this.invalidateDomCache(udid);
    await (await this.wdaReady(udid)).clickElement(elementId);
    return { success: true };
  }

  // ---- Native (no WebDriverAgent) ------------------------------------------

  private async userAndSystemApps(udid: string): Promise<Array<Record<string, unknown>>> {
    const cached = this.appCache.get(udid);
    if (cached && Date.now() - cached.at < APP_LIST_TTL_MS) return cached.apps;
    const apps = await this.client.listApps(udid, 'all');
    this.appCache.set(udid, { apps, at: Date.now() });
    return apps;
  }

  async listApps(deviceId: string): Promise<Array<{
    packageName: string;
    name: string;
    versionName: string;
    versionCode: string;
    sizeBytes: number;
  }>> {
    const apps = await this.client.listApps(deviceId, 'user');
    return apps.map((a) => ({
      packageName: String(a.CFBundleIdentifier ?? ''),
      name: String(a.CFBundleDisplayName ?? a.CFBundleName ?? a.CFBundleIdentifier ?? ''),
      versionName: String(a.CFBundleShortVersionString ?? ''),
      versionCode: String(a.CFBundleVersion ?? ''),
      sizeBytes: Number(a.DynamicDiskUsage ?? a.StaticDiskUsage ?? 0) || 0,
    }));
  }

  async getAppInfo(udid: string, bundleId: string): Promise<AppInfo> {
    const app = (await this.userAndSystemApps(udid)).find((a) => a.CFBundleIdentifier === bundleId);
    if (!app) throw new Error(`App ${bundleId} is not installed on ${udid}`);
    return {
      packageName: bundleId,
      name: String(app.CFBundleDisplayName ?? app.CFBundleName ?? bundleId),
      versionCode: parseInt(String(app.CFBundleVersion ?? '0'), 10) || 0,
      versionName: String(app.CFBundleShortVersionString ?? ''),
      apkPath: String(app.Path ?? ''),
    };
  }

  // ---- Configuration profiles (always-on capture, ios-capture-tunnel.ts) ---

  addProfile(udid: string, file: string): Promise<void> {
    return this.client.addProfile(udid, file);
  }

  listProfiles(udid: string): Promise<IosProfileInfo[]> {
    return this.client.listProfiles(udid);
  }

  removeProfile(udid: string, identifier: string): Promise<void> {
    return this.client.removeProfile(udid, identifier);
  }

  async userAppIds(udid: string): Promise<string[]> {
    const apps = await this.client.listApps(udid, 'user');
    return apps.map((a) => String(a.CFBundleIdentifier ?? '')).filter(Boolean);
  }

  async launchApp(udid: string, bundleId: string): Promise<void> {
    try {
      await this.withDeveloperServices(udid, () => this.client.launch(udid, bundleId));
    } catch (err) {
      const runtime = this.wda.get(udid);
      if (!runtime) throw err;
      log(`go-ios could not launch ${bundleId} (${(err as Error).message}); using WebDriverAgent instead`);
      await runtime.client.launchApp(bundleId);
    }
    this.invalidateDomCache(udid);
  }

  /** Stop an app. A no-op when it is not running, like Android's force-stop. */
  async killApp(udid: string, bundleId: string): Promise<void> {
    try {
      await this.withDeveloperServices(udid, () => this.client.kill(udid, bundleId));
    } catch (err) {
      const runtime = this.wda.get(udid);
      if (!runtime) throw err;
      await runtime.client.terminateApp(bundleId);
    }
    this.invalidateDomCache(udid);
  }

  // ---- Fast screen stream (opt-in) ----------------------------------------

  /**
   * Whether the live view may use `ios screenshot --stream`. Off by default:
   * go-ios v1.3.2 serves that stream on 0.0.0.0 with no authentication, so
   * while it runs anyone who can reach the host on its port can watch the
   * device's screen.
   */
  fastStreamEnabled(): boolean {
    const row = this.db.select().from(settings).where(eq(settings.key, 'ios_fast_stream')).all()[0];
    if (row?.value !== undefined && row.value !== null && row.value.trim() !== '') return truthy(row.value);
    return truthy(process.env.IOS_FAST_STREAM);
  }

  private async allocateScreenStreamPort(): Promise<number> {
    if (!GO_IOS_STREAM_HONOURS_PORT) {
      const port = GO_IOS_STREAM_DEFAULT_PORT;
      if (this.screenStreamPorts.has(port)) {
        throw new Error(`Another iOS device is using the fast stream (go-ios 1.3.2 always serves it on port ${port}); this one uses screenshots`);
      }
      this.screenStreamPorts.add(port);
      if (await isFreePort(port, '0.0.0.0')) return port;
      this.screenStreamPorts.delete(port);
      throw new Error(`Port ${port}, which go-ios's screen stream always uses, is taken by another program`);
    }
    for (let port = SCREEN_STREAM_PORT_START; port <= SCREEN_STREAM_PORT_END; port++) {
      if (this.screenStreamPorts.has(port)) continue;
      this.screenStreamPorts.add(port);
      // go-ios binds every interface, so probe the same.
      if (await isFreePort(port, '0.0.0.0')) return port;
      this.screenStreamPorts.delete(port);
    }
    throw new Error(`No free local port for the iOS screen stream in ${SCREEN_STREAM_PORT_START}-${SCREEN_STREAM_PORT_END}`);
  }

  /**
   * Stream the screen as JPEG frames through one long-lived
   * `ios screenshot --stream`, instead of starting a go-ios process per
   * screenshot. Needs no signing identity. `onFrame` gets each JPEG;
   * `onEnd` is called once, with the reason, when the stream ends for any
   * reason other than `stop()` (process exit, stalled capture, read error).
   *
   * The developer image is checked (and mounted) first with one ordinary
   * screenshot, which is also returned as the first frame (a PNG).
   */
  async startScreenStream(
    udid: string,
    onFrame: (image: Buffer, format: 'jpeg' | 'png') => void,
    onEnd: (reason: string) => void,
  ): Promise<ScreenStreamHandle> {
    this.screenStreams.get(udid)?.stop();

    const first = await this.withDeveloperServices(udid, () => this.client.screenshot(udid));
    onFrame(first, 'png');

    const port = await this.allocateScreenStreamPort();
    let proc: ManagedProcess;
    // go-ios's own log lines, for saying why a stream never came up.
    const said: string[] = [];
    const goIosSaid = (): string => (said.length ? ` (go-ios: ${said.slice(-2).join(' | ')})` : '');
    try {
      proc = await this.client.start(['screenshot', '--stream', `--port=${port}`], {
        udid,
        onLog: (l) => {
          if (l.level === 'ERROR' || (l.level === 'WARN' && !/agent is not running/.test(l.msg))) {
            said.push(describeLog(l));
            if (said.length > 5) said.shift();
          }
        },
      });
    } catch (err) {
      this.screenStreamPorts.delete(port);
      throw err;
    }
    log(`iOS screen stream for ${udid} serving on 0.0.0.0:${port} — visible to anyone who can reach this host on that port while it runs`);

    const abort = new AbortController();
    let ended = false;
    let lastFrameAt = Date.now();
    const finish = (reason: string | null): void => {
      if (ended) return;
      ended = true;
      clearInterval(watchdog);
      abort.abort();
      proc.kill();
      this.screenStreamPorts.delete(port);
      if (this.screenStreams.get(udid) === handle) this.screenStreams.delete(udid);
      if (reason !== null) {
        log(`iOS screen stream for ${udid} ended: ${reason}`);
        onEnd(reason);
      }
    };
    const handle: ScreenStream = { udid, port, stop: () => finish(null) };
    this.screenStreams.set(udid, handle);

    const watchdog = setInterval(() => {
      if (Date.now() - lastFrameAt > SCREEN_STREAM_STALL_MS) finish(`no frame for ${SCREEN_STREAM_STALL_MS / 1000}s`);
    }, 1000);
    watchdog.unref?.();

    void proc.exited.then((r) => finish(r.error ? `go-ios exited: ${r.error.message}` : `go-ios exited (code ${r.code})${goIosSaid()}`));

    void (async () => {
      const url = `http://127.0.0.1:${port}/`;
      const deadline = Date.now() + SCREEN_STREAM_CONNECT_MS;
      let res: Response | null = null;
      while (!ended && !res) {
        try {
          const r = await this.fetchFn(url, { signal: abort.signal });
          if (r.ok && r.body) res = r;
          else throw new Error(`HTTP ${r.status}`);
        } catch (err: any) {
          if (ended) return;
          if (Date.now() >= deadline) { finish(`stream server did not answer: ${err?.message ?? err}${goIosSaid()}`); return; }
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      if (!res?.body) return;
      const reader = new MjpegReader();
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          if (ended) return;
          for (const jpeg of reader.push(Buffer.from(chunk))) {
            lastFrameAt = Date.now();
            onFrame(jpeg, 'jpeg');
          }
        }
        finish('stream closed by go-ios');
      } catch (err: any) {
        finish(`stream read failed: ${err?.message ?? err}`);
      }
    })();

    return handle;
  }

  async screenshotNative(deviceId: string): Promise<{ image: string; format: string }> {
    const png = await this.withDeveloperServices(deviceId, () => this.client.screenshot(deviceId));
    return { image: png.toString('base64'), format: 'png' };
  }

  /** Kept for API compatibility: the native path is the same on every iOS version now. */
  async screenshotTunnel(deviceId: string): Promise<{ image: string; format: string }> {
    return this.screenshotNative(deviceId);
  }

  /** WebDriverAgent when it is up (fast, no tunnel), otherwise the native screenshot service. */
  async screenshotWithFallback(deviceId: string): Promise<{ image: string; format: string }> {
    if (this.wda.has(deviceId)) {
      try {
        return await this.wdaScreenshot(deviceId);
      } catch (err) {
        if (!(err instanceof WdaError)) throw err;
      }
    }
    return this.screenshotNative(deviceId);
  }

  async tunnelStatus(): Promise<{ available: boolean; devices: Record<string, { host: string; port: number }> }> {
    const tunnels = await this.tunnel.listTunnels();
    const devicesMap: Record<string, { host: string; port: number }> = {};
    for (const t of tunnels) devicesMap[t.udid] = { host: t.address, port: t.rsdPort };
    return { available: this.tunnel.state === 'running' || this.tunnel.state === 'adopted', devices: devicesMap };
  }

  async restartDevice(deviceId: string): Promise<{ status: string }> {
    await this.client.reboot(deviceId);
    return { status: 'rebooting' };
  }

  async shutdownDevice(deviceId: string): Promise<{ status: string }> {
    await this.client.shutdown(deviceId);
    return { status: 'shutting_down' };
  }

  /**
   * Turn the display off. go-ios has no sleep command: with touch over HID
   * this presses the side button, which toggles sleep, so only when the
   * display is on. Otherwise WebDriverAgent locks the screen.
   */
  async sleepDevice(deviceId: string): Promise<{ status: string }> {
    const session = await this.hidForPower(deviceId);
    if (session) {
      if (await this.displayAsleep(deviceId)) return { status: 'sleeping' };
      await session.button('lock');
      return { status: 'sleeping' };
    }
    await (await this.wdaReady(deviceId)).lock();
    return { status: 'sleeping' };
  }

  /**
   * Wake the display and, on a phone with no passcode, unlock it, as Android
   * does before an automation run. Needs touch over HID (iOS 27+,
   * `ios_touch_backend` auto or hid): the side button toggles sleep, then a
   * swipe up from the bottom edge dismisses the lock screen.
   *
   * The display state is read from a screenshot (all black while asleep). The
   * swipe is only sent right after waking it: on a display that was already
   * on, the phone may be in an app, and the same swipe would go home.
   */
  async wakeAndUnlock(deviceId: string): Promise<{ status: 'unlocked' | 'awake' | 'locked-passcode' | 'unsupported'; detail: string }> {
    const session = await this.hidForPower(deviceId);
    if (!session) {
      return { status: 'unsupported', detail: 'Waking and unlocking an iPhone needs touch over HID (iOS 27+ with ios_touch_backend set to auto or hid).' };
    }
    if (!(await this.displayAsleep(deviceId))) {
      return { status: 'awake', detail: 'The display was already on; left as it was.' };
    }
    await session.button('lock');
    await this.sleep(WAKE_SETTLE_MS);
    if (await this.displayAsleep(deviceId)) {
      throw new Error('Pressed the side button, but the display stayed off.');
    }
    const values = await this.client.lockdownValues(deviceId).catch(() => ({} as Record<string, unknown>));
    if (values.PasswordProtected === true) {
      return { status: 'locked-passcode', detail: 'Woke the display; the phone has a passcode, so it stays on the lock screen.' };
    }
    await session.swipe(0.5, 0.995, 0.5, 0.45, 300, 'bottom');
    await this.sleep(WAKE_SETTLE_MS);
    return { status: 'unlocked', detail: 'Woke the display and swiped up past the lock screen.' };
  }

  /** The HID session for power and wake actions, or null when touch over HID is off or unavailable. */
  private async hidForPower(udid: string): Promise<HidSession | null> {
    if (this.touchMode() === 'wda') return null;
    try {
      return await this.hidSession(udid);
    } catch (err) {
      if (err instanceof HidUnavailableError) return null;
      throw err;
    }
  }

  /** Whether the display is off, from a screenshot. */
  private async displayAsleep(udid: string): Promise<boolean> {
    const png = await this.withDeveloperServices(udid, () => this.client.screenshot(udid));
    return isDisplayAsleep(png);
  }

  /**
   * Crash reports on the device, newest first (by the date in the file name),
   * optionally only those whose name or path contains `contains`, cut to
   * `limit`. `total` counts every match before the cut.
   */
  async listCrashLogs(
    deviceId: string,
    opts: { contains?: string; limit?: number } = {},
  ): Promise<{ items: Array<{ filename: string; path: string }>; total: number }> {
    const files = await this.client.listCrashReports(deviceId);
    const needle = opts.contains?.trim().toLowerCase() || null;
    const all = sortCrashReportsNewestFirst(files.map((f) => ({ filename: f.split('/').pop() ?? f, path: f })))
      .filter((c) => !needle || c.path.toLowerCase().includes(needle));
    return { items: all.slice(0, opts.limit ?? CRASH_LIST_LIMIT), total: all.length };
  }

  async getCrashLog(deviceId: string, logPath: string): Promise<{ content: string }> {
    return { content: await this.client.readCrashReport(deviceId, logPath) };
  }

  async listProcesses(deviceId: string): Promise<Array<{ pid: number; name: string }>> {
    const procs = await this.withDeveloperServices(deviceId, () => this.client.processes(deviceId));
    return procs.map((p) => ({ pid: p.Pid, name: p.RealAppName || p.Name }));
  }

  // ---- Syslog streaming ----------------------------------------------------

  private appendSyslog(stream: SyslogStream, entry: SyslogEntry): void {
    stream.buffer.push(entry);
    stream.total++;
    if (stream.buffer.length > SYSLOG_BUFFER_SIZE) stream.buffer.shift();
  }

  async startSyslog(deviceId: string): Promise<{ status: string }> {
    const existing = this.syslogStreams.get(deviceId);
    if (existing?.running) return { status: 'started' };

    const stream: SyslogStream = { proc: null, buffer: [], total: 0, running: true };
    this.syslogStreams.set(deviceId, stream);

    let proc: ManagedProcess;
    try {
      proc = await this.client.streamOsTrace(deviceId, {
        onEntry: (e) => this.appendSyslog(stream, toSyslogEntry(e)),
      });
    } catch (err) {
      // Do not leave a "running" stream with no process behind.
      if (this.syslogStreams.get(deviceId) === stream) this.syslogStreams.delete(deviceId);
      throw err;
    }
    if (this.syslogStreams.get(deviceId) !== stream) {
      // stopSyslog ran while the process was starting; it could not kill it then.
      proc.kill();
      return { status: 'stopped' };
    }
    stream.proc = proc;
    void proc.exited.then((result) => {
      stream.running = false;
      if (result.error && this.syslogStreams.get(deviceId) === stream) {
        const hint = remedyFor(result.error.code);
        this.appendSyslog(stream, {
          timestamp: '', pid: 0, process: 'go-ios', level: 'ERROR', subsystem: '', category: '',
          message: `Syslog stream ended: ${result.error.message}${hint ? ` — ${hint}` : ''}`,
        });
      }
    });
    return { status: 'started' };
  }

  async stopSyslog(deviceId: string): Promise<{ status: string }> {
    const stream = this.syslogStreams.get(deviceId);
    if (stream) {
      stream.running = false;
      stream.proc?.kill();
      this.syslogStreams.delete(deviceId);
    }
    return { status: 'stopped' };
  }

  /** Entries since an absolute index. The buffer keeps the most recent 1000. */
  async pollSyslog(deviceId: string, sinceIndex: number): Promise<{
    entries: SyslogEntry[];
    running: boolean;
    nextIndex: number;
  }> {
    const stream = this.syslogStreams.get(deviceId);
    if (!stream) return { entries: [], running: false, nextIndex: sinceIndex };
    const bufferStart = stream.total - stream.buffer.length;
    if (sinceIndex >= stream.total) return { entries: [], running: stream.running, nextIndex: stream.total };
    const from = Math.max(sinceIndex, bufferStart) - bufferStart;
    return { entries: stream.buffer.slice(from), running: stream.running, nextIndex: stream.total };
  }

  // ---- Busy / status -------------------------------------------------------

  tryAcquireBusy(deviceId: string, reason: BusyReason = 'other'): boolean {
    if (this.busyDevices.has(deviceId)) return false;
    this.busyDevices.set(deviceId, { at: Date.now(), reason });
    return true;
  }

  markBusy(deviceId: string, reason: BusyReason = 'other'): void {
    this.busyDevices.set(deviceId, { at: Date.now(), reason });
  }

  markIdle(deviceId: string): void {
    this.busyDevices.delete(deviceId);
  }

  isOnline(deviceId: string): boolean {
    return this.onlineDevices.has(deviceId);
  }

  isBusy(deviceId: string): boolean {
    return this.busyDevices.has(deviceId);
  }

  async getDeviceStatus(deviceId: string): Promise<DeviceStatus | null> {
    const device = this.db.select().from(devices).where(eq(devices.id, deviceId)).all()[0];
    if (!device || device.platform !== 'ios') return null;

    const isOnline = this.onlineDevices.has(device.id);
    let batteryLevel: number | null = null;
    let wifiAddress: string | null = null;
    let wifiSsid: string | null = null;
    let bluetoothAddress: string | null = null;
    let phoneNumber: string | null = null;

    if (isOnline && this.pairedState.get(deviceId) !== false) {
      try {
        const info = await this.getDeviceInfo(deviceId);
        batteryLevel = (info.battery as { level?: number | null }).level ?? null;
        wifiAddress = info.wifi_address ?? null;
        wifiSsid = info.wifi_ssid ?? null;
        bluetoothAddress = info.bluetooth_address ?? null;
        phoneNumber = info.phone_number ?? null;
      } catch {
        // ignore
      }
    }

    return {
      id: device.id,
      name: device.name,
      platform: 'ios',
      isRooted: false,
      setupVersion: 0,
      bridgePort: device.bridgePort,
      lastSeen: device.lastSeen,
      batteryLevel,
      needsSetup: false,
      isBusy: this.busyDevices.has(device.id),
      busyReason: this.busyDevices.get(device.id)?.reason ?? null,
      isOnline,
      manufacturer: 'Apple',
      model: device.model ?? null,
      androidVersion: null,
      iosVersion: device.iosVersion ?? null,
      apiLevel: null,
      cpuAbi: device.cpuAbi ?? null,
      serialNumber: device.serialNumber ?? null,
      bootloaderLocked: null,
      wifiAddress,
      wifiSsid,
      bluetoothAddress,
      phoneNumber,
    };
  }

  async getAllDeviceStatuses(): Promise<DeviceStatus[]> {
    const iosDevices = this.db.select().from(devices).where(eq(devices.platform, 'ios')).all();
    const statuses: DeviceStatus[] = [];

    for (const device of iosDevices) {
      const isOnline = this.onlineDevices.has(device.id);
      statuses.push({
        id: device.id,
        name: device.name,
        platform: 'ios',
        isRooted: false,
        setupVersion: 0,
        bridgePort: device.bridgePort,
        lastSeen: device.lastSeen,
        batteryLevel: null,
        needsSetup: false,
        isBusy: this.busyDevices.has(device.id),
        busyReason: this.busyDevices.get(device.id)?.reason ?? null,
        isOnline,
        manufacturer: 'Apple',
        model: device.model ?? null,
        androidVersion: null,
        iosVersion: device.iosVersion ?? null,
        apiLevel: null,
        cpuAbi: device.cpuAbi ?? null,
        serialNumber: device.serialNumber ?? null,
        bootloaderLocked: null,
      });
    }

    return statuses;
  }
}

/** Width and height from a PNG's IHDR chunk, or null when it is not a PNG. */
export function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || png.readUInt32BE(0) !== 0x89504e47 || png.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}
