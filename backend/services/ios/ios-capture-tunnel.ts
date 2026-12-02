import fs from 'fs';
import path from 'path';
import { eq } from 'drizzle-orm';
import { settings } from '../../db/schema';
import type { AppDatabase } from '../../db/index';
import { createLoggers } from '../../logs';
import { buildCaptureProfile, captureProfileIdentifier } from './capture-profile';
import type { IosProfileInfo } from './go-ios-client';

const { log, error } = createLoggers('ios-capture-tunnel');

/**
 * Always-on HTTPS capture for iPhones, set up once from the browser.
 *
 * Each phone that is set up keeps a WireGuard tunnel to DarkRide permanently
 * (installed by a configuration profile, Connect On Demand). It gets its own
 * UDP port, so it never collides with Android captures on 51820 or with
 * another phone. Between captures a pass-through mitmdump serves that port,
 * so the phone stays online; a capture swaps in the recording mitmdump on
 * the same port and keys (MitmproxyManager), and the phone's tunnel carries
 * on with nothing to do on the phone.
 *
 * Setup, per phone:
 * 1. enable(): pick the port, start the pass-through, build the profile
 *    (capture-profile.ts) and send it with `ios profile add`.
 * 2. On the phone (from the live view, with touch over HID): Settings >
 *    Profile Downloaded > Install; then Settings > General > About >
 *    Certificate Trust Settings > enable the DarkRide certificate. Apple
 *    requires both taps on a phone that is not supervised.
 * 3. The WireGuard app installed from the App Store and opened once (it moves
 *    a tunnel from a profile into its keychain on first open).
 * status() reports each step it can observe.
 */

/** The ports DarkRide hands out to always-on iPhone tunnels. 51820 stays Android's. */
export const TUNNEL_PORT_MIN = 51821;
export const TUNNEL_PORT_MAX = 51899;

export const WIREGUARD_APP_ID = 'com.wireguard.ios';
/** The setting that overrides the host the phone connects to (default: this machine's LAN address). */
export const HOST_SETTING = 'ios_capture_host';
const STATE_SETTING = 'ios_capture_tunnels';

interface TunnelRecord {
  port: number;
  /** host:port baked into the pushed profile. */
  endpoint: string;
  pushedAt: string;
}

/** What the service needs from the phone (IosDeviceManager provides it). */
export interface CaptureTunnelDevice {
  addProfile(udid: string, file: string): Promise<void>;
  listProfiles(udid: string): Promise<IosProfileInfo[]>;
  removeProfile(udid: string, identifier: string): Promise<void>;
  userAppIds(udid: string): Promise<string[]>;
}

/** What the service needs from mitmproxy (MitmproxyManager provides it). */
export interface CaptureTunnelProxy {
  enablePassthrough(deviceId: string, port: number): Promise<void>;
  disablePassthrough(deviceId: string): Promise<void>;
  isPassthroughRunning(deviceId: string): boolean;
  isCapturing(deviceId: string): boolean;
  lastClientActivity(deviceId: string): number | undefined;
}

export interface CaptureTunnelDeps {
  /** The device's WireGuard keys, from wireguard-config ensureConfigs. */
  keys(deviceId: string, port: number): { clientPrivateKey: string; serverPublicKey: string; clientAddress: string };
  /** This machine's LAN address, as the phone should reach it (wireguard-config getServerIp). */
  hostIp(): string;
  /** The mitmproxy CA certificate (PEM), or null before mitmproxy has ever run. */
  caPem(): string | null;
  /** Where the profile is written for the push; it is deleted right after. */
  scratchDir: string;
  now?: () => Date;
}

export interface CaptureTunnelStatus {
  enabled: boolean;
  port: number | null;
  /** host:port the pushed profile points the phone at. */
  endpoint: string | null;
  /** host:port a profile pushed now would use. */
  currentEndpoint: string;
  /** The machine's address changed since the push: the phone's tunnel points at the old one. Push again. */
  endpointChanged: boolean;
  pushedAt: string | null;
  /** The profile is installed on the phone (null: could not ask the phone). */
  profileInstalled: boolean | null;
  /** The WireGuard app is installed (null: could not ask the phone). */
  wireguardAppInstalled: boolean | null;
  /** The pass-through mitmdump is serving the port (always true while enabled, unless it is restarting). */
  passthroughRunning: boolean;
  capturing: boolean;
  /** When the phone's tunnel last carried a new connection (ISO), or null if not since the server started. */
  lastTrafficAt: string | null;
}

/** The wg-quick config the WireGuard app gets for the tunnel (as in utils/qr-code.ts, with the pinned endpoint). */
export function tunnelWgQuickConfig(k: { clientPrivateKey: string; serverPublicKey: string; clientAddress: string }, endpoint: string): string {
  return [
    '[Interface]',
    `PrivateKey = ${k.clientPrivateKey}`,
    `Address = ${k.clientAddress}`,
    'DNS = 1.1.1.1, 8.8.8.8',
    '',
    '[Peer]',
    `PublicKey = ${k.serverPublicKey}`,
    `Endpoint = ${endpoint}`,
    'AllowedIPs = 0.0.0.0/0',
    'PersistentKeepalive = 25',
  ].join('\n');
}

export class IosCaptureTunnel {
  private readonly now: () => Date;

  constructor(
    private readonly db: AppDatabase,
    private readonly device: CaptureTunnelDevice,
    private readonly proxy: CaptureTunnelProxy,
    private readonly deps: CaptureTunnelDeps,
  ) {
    this.now = deps.now ?? (() => new Date());
  }

  private records(): Record<string, TunnelRecord> {
    const row = this.db.select().from(settings).where(eq(settings.key, STATE_SETTING)).all()[0];
    if (!row?.value) return {};
    try {
      const parsed = JSON.parse(row.value);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  private save(records: Record<string, TunnelRecord>): void {
    const value = JSON.stringify(records);
    this.db.insert(settings).values({ key: STATE_SETTING, value })
      .onConflictDoUpdate({ target: settings.key, set: { value } }).run();
  }

  private host(): string {
    const row = this.db.select().from(settings).where(eq(settings.key, HOST_SETTING)).all()[0];
    return row?.value?.trim() || this.deps.hostIp();
  }

  /** The device's port: the one it has, else the lowest free one. */
  private portFor(udid: string, records: Record<string, TunnelRecord>): number {
    if (records[udid]) return records[udid].port;
    const used = new Set(Object.values(records).map((r) => r.port));
    for (let p = TUNNEL_PORT_MIN; p <= TUNNEL_PORT_MAX; p++) if (!used.has(p)) return p;
    throw new Error(`No free port for another iPhone tunnel (${TUNNEL_PORT_MIN}-${TUNNEL_PORT_MAX} are all taken)`);
  }

  isEnabled(udid: string): boolean {
    return !!this.records()[udid];
  }

  /** Start the pass-through for every phone set up before the server restarted. */
  async restore(): Promise<void> {
    for (const [udid, r] of Object.entries(this.records())) {
      try {
        await this.proxy.enablePassthrough(udid, r.port);
        log(`Always-on capture tunnel for ${udid} serving UDP ${r.port}`);
      } catch (err: any) {
        // enablePassthrough keeps retrying in the background.
        error(`Always-on capture tunnel for ${udid} did not start (retrying): ${err?.message ?? err}`);
      }
    }
  }

  /** The profile for this device, as pushed (the tunnel's private key is in it). */
  profileFor(udid: string): string {
    const r = this.records()[udid];
    if (!r) throw new Error('Always-on capture is not set up for this device');
    return this.build(udid, r.port, r.endpoint);
  }

  private build(udid: string, port: number, endpoint: string): string {
    const caPem = this.deps.caPem();
    if (!caPem) throw new Error('The mitmproxy certificate does not exist yet: mitmproxy has never run on this machine');
    return buildCaptureProfile({ udid, endpoint, caPem, wgQuickConfig: tunnelWgQuickConfig(this.deps.keys(udid, port), endpoint) });
  }

  /**
   * Set the phone up (or push again): its port, the pass-through, and the
   * profile sent to the phone, waiting in Settings for Install.
   */
  async enable(udid: string): Promise<{ port: number; endpoint: string; profileIdentifier: string }> {
    const records = this.records();
    const port = this.portFor(udid, records);
    const endpoint = `${this.host()}:${port}`;
    // The pass-through first: it is also what creates mitmproxy's CA on a fresh install.
    await this.proxy.enablePassthrough(udid, port);
    const xml = this.build(udid, port, endpoint);

    fs.mkdirSync(this.deps.scratchDir, { recursive: true, mode: 0o700 });
    const file = path.join(this.deps.scratchDir, `${captureProfileIdentifier(udid)}.mobileconfig`);
    fs.writeFileSync(file, xml, { mode: 0o600 });
    try {
      await this.device.addProfile(udid, file);
    } finally {
      fs.rmSync(file, { force: true });
    }
    records[udid] = { port, endpoint, pushedAt: this.now().toISOString() };
    this.save(records);
    log(`Capture profile sent to ${udid} (tunnel to ${endpoint}); waiting for Install on the phone`);
    return { port, endpoint, profileIdentifier: captureProfileIdentifier(udid) };
  }

  /**
   * Stop the always-on tunnel and try to take the profile off the phone.
   * Without the profile removed, the phone keeps a tunnel to nothing and has
   * no internet: `profileRemoved: false` means remove it by hand (Settings >
   * General > VPN & Device Management).
   */
  async disable(udid: string): Promise<{ profileRemoved: boolean; detail?: string }> {
    const records = this.records();
    await this.proxy.disablePassthrough(udid);
    delete records[udid];
    this.save(records);
    try {
      await this.device.removeProfile(udid, captureProfileIdentifier(udid));
      return { profileRemoved: true };
    } catch (err: any) {
      return { profileRemoved: false, detail: String(err?.message ?? err) };
    }
  }

  async status(udid: string): Promise<CaptureTunnelStatus> {
    const r = this.records()[udid];
    const currentEndpoint = `${this.host()}:${r?.port ?? this.portFor(udid, this.records())}`;
    const id = captureProfileIdentifier(udid);
    const [profiles, apps] = await Promise.all([
      this.device.listProfiles(udid).catch(() => null),
      this.device.userAppIds(udid).catch(() => null),
    ]);
    const last = this.proxy.lastClientActivity(udid);
    return {
      enabled: !!r,
      port: r?.port ?? null,
      endpoint: r?.endpoint ?? null,
      currentEndpoint,
      endpointChanged: !!r && r.endpoint !== currentEndpoint,
      pushedAt: r?.pushedAt ?? null,
      profileInstalled: profiles ? profiles.some((p) => p.Identifier === id) : null,
      wireguardAppInstalled: apps ? apps.includes(WIREGUARD_APP_ID) : null,
      passthroughRunning: this.proxy.isPassthroughRunning(udid),
      capturing: this.proxy.isCapturing(udid),
      lastTrafficAt: last ? new Date(last).toISOString() : null,
    };
  }
}
