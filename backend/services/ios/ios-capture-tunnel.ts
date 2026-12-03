import { X509Certificate } from 'crypto';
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
 *    Certificate Trust Settings > enable the CA, listed under its own name
 *    (mitmproxy's: "mitmproxy"). Apple requires both taps on a phone that
 *    is not supervised.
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
  /** When the phone's tunnel first carried traffic after the push: WireGuard has taken it over. */
  connectedAt?: string;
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
  reservePassthrough(deviceId: string, port: number): void;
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
  /** When the tunnel first carried traffic after the push (ISO), or null: the one-time "open WireGuard" step is done. */
  connectedAt: string | null;
  /** The profile is installed on the phone (null: could not ask the phone). */
  profileInstalled: boolean | null;
  /** The WireGuard app is installed (null: could not ask the phone). */
  wireguardAppInstalled: boolean | null;
  /** The pass-through mitmdump is serving the port (always true while enabled, unless it is restarting). */
  passthroughRunning: boolean;
  capturing: boolean;
  /** When the phone's tunnel last carried a new connection (ISO), or null if not since the server started. */
  lastTrafficAt: string | null;
  /** The name Certificate Trust Settings lists the CA under (its subject CN), or null before mitmproxy has made it. */
  certificateName: string | null;
  /** When profileInstalled and wireguardAppInstalled were read from the phone (ISO). */
  checkedAt: string | null;
}

/** How long what the phone reported is reused: each check runs two go-ios commands on it. */
export const PHONE_CHECK_TTL_MS = 60_000;

/** The subject CN of a PEM certificate: the name iOS shows it under. */
export function certificateCommonName(pem: string): string | null {
  try {
    const subject = new X509Certificate(pem).subject;
    return /(?:^|\n)CN=([^\n]+)/.exec(subject)?.[1] ?? null;
  } catch {
    return null;
  }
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

interface PhoneCheck { at: number; profileInstalled: boolean | null; wireguardAppInstalled: boolean | null }

export class IosCaptureTunnel {
  private readonly now: () => Date;
  private phoneChecks = new Map<string, PhoneCheck>();
  /** Checks still running, shared by every caller: a hung go-ios is never started twice for one phone. */
  private pendingChecks = new Map<string, Promise<PhoneCheck>>();
  /** enable/disable run one at a time: each reads the records, awaits the phone, then writes them. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly db: AppDatabase,
    private readonly device: CaptureTunnelDevice,
    private readonly proxy: CaptureTunnelProxy,
    private readonly deps: CaptureTunnelDeps,
  ) {
    this.now = deps.now ?? (() => new Date());
  }

  /** Bumped whenever the phone changes, so a check already running does not cache a stale answer. */
  private checkGen = 0;

  private forgetPhone(udid: string): void {
    this.checkGen++;
    this.phoneChecks.delete(udid);
    this.pendingChecks.delete(udid);
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  /** Delete a profile file; a failure is logged, never thrown (the push already happened or already failed). */
  private removeFile(file: string): void {
    try {
      fs.rmSync(file, { force: true });
    } catch (err: any) {
      error(`Could not delete the pushed profile ${file}: ${err?.message ?? err}`);
    }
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
    // A push cut short by a crash can leave a profile (and its private key) behind.
    try {
      for (const f of fs.readdirSync(this.deps.scratchDir)) {
        if (f.endsWith('.mobileconfig')) this.removeFile(path.join(this.deps.scratchDir, f));
      }
    } catch { /* no scratch dir yet */ }
    const records = Object.entries(this.records());
    // Every port first: a capture that starts while an earlier phone is still
    // coming up must already land on its own phone's port.
    for (const [udid, r] of records) this.proxy.reservePassthrough(udid, r.port);
    for (const [udid, r] of records) {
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
  enable(udid: string): Promise<{ port: number; endpoint: string; profileIdentifier: string }> {
    return this.serial(() => this.enableNow(udid));
  }

  private async enableNow(udid: string): Promise<{ port: number; endpoint: string; profileIdentifier: string }> {
    const records = this.records();
    const wasEnabled = !!records[udid];
    const port = this.portFor(udid, records);
    const endpoint = `${this.host()}:${port}`;
    const file = path.join(this.deps.scratchDir, `${captureProfileIdentifier(udid)}.mobileconfig`);
    try {
      // The pass-through first: it is also what creates mitmproxy's CA on a fresh install.
      await this.proxy.enablePassthrough(udid, port);
      const xml = this.build(udid, port, endpoint);
      fs.mkdirSync(this.deps.scratchDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, xml, { mode: 0o600 });
      await this.device.addProfile(udid, file);
    } catch (err) {
      // A phone that was not set up keeps nothing: no pass-through holding a port no record owns.
      if (!wasEnabled) await this.proxy.disablePassthrough(udid).catch(() => {});
      throw err;
    } finally {
      this.removeFile(file);
    }
    this.forgetPhone(udid);
    records[udid] = { port, endpoint, pushedAt: this.now().toISOString() };
    this.save(records);
    log(`Capture profile sent to ${udid} (tunnel to ${endpoint}); waiting for Install on the phone`);
    return { port, endpoint, profileIdentifier: captureProfileIdentifier(udid) };
  }

  /**
   * Take the profile off the phone, then stop the always-on tunnel. If the
   * profile cannot be removed, the tunnel stays up (`disabled: false`):
   * stopping it would leave the phone tunnelling to nothing, with no
   * internet. Remove the profile by hand (Settings > General > VPN & Device
   * Management) and call again, or pass `force`.
   */
  disable(udid: string, opts: { force?: boolean } = {}): Promise<{ disabled: boolean; profileRemoved: boolean; detail?: string }> {
    return this.serial(() => this.disableNow(udid, opts));
  }

  private async disableNow(udid: string, opts: { force?: boolean }): Promise<{ disabled: boolean; profileRemoved: boolean; detail?: string }> {
    let profileRemoved = false;
    let detail: string | undefined;
    const id = captureProfileIdentifier(udid);
    try {
      // Sent but never installed (or removed by hand): nothing to take off, and
      // RemoveProfile would fail on it. If the phone cannot be asked, try anyway.
      const installed = await this.device.listProfiles(udid).then((ps) => ps.some((p) => p.Identifier === id), () => true);
      if (installed) await this.device.removeProfile(udid, id);
      profileRemoved = true;
    } catch (err: any) {
      detail = String(err?.message ?? err);
      if (!opts.force) return { disabled: false, profileRemoved, detail };
    }
    await this.proxy.disablePassthrough(udid);
    const records = this.records();
    delete records[udid];
    this.save(records);
    this.forgetPhone(udid);
    return { disabled: true, profileRemoved, ...(detail ? { detail } : {}) };
  }

  /** Ask the phone which steps are done, or reuse the last answer for PHONE_CHECK_TTL_MS. */
  private phoneCheck(udid: string, force: boolean): Promise<PhoneCheck> {
    const cached = this.phoneChecks.get(udid);
    if (!force && cached && this.now().getTime() - cached.at < PHONE_CHECK_TTL_MS) return Promise.resolve(cached);
    const pending = this.pendingChecks.get(udid);
    if (pending) return pending;
    const run: Promise<PhoneCheck> = this.askPhone(udid).finally(() => {
      if (this.pendingChecks.get(udid) === run) this.pendingChecks.delete(udid);
    });
    this.pendingChecks.set(udid, run);
    return run;
  }

  private async askPhone(udid: string): Promise<PhoneCheck> {
    const id = captureProfileIdentifier(udid);
    const gen = this.checkGen;
    const [profiles, apps] = await Promise.all([
      this.device.listProfiles(udid).catch(() => null),
      this.device.userAppIds(udid).catch(() => null),
    ]);
    const check = {
      at: this.now().getTime(),
      profileInstalled: profiles ? profiles.some((p) => p.Identifier === id) : null,
      wireguardAppInstalled: apps ? apps.includes(WIREGUARD_APP_ID) : null,
    };
    if (gen === this.checkGen) this.phoneChecks.set(udid, check);
    return check;
  }

  /** Setup state. `refresh` asks the phone now instead of reusing an answer under a minute old. */
  async status(udid: string, opts: { refresh?: boolean } = {}): Promise<CaptureTunnelStatus> {
    const records = this.records();
    const r = records[udid];
    let nextPort: number | null = null;
    try { nextPort = this.portFor(udid, records); } catch { /* every port taken: enable says so */ }
    const currentEndpoint = `${this.host()}:${r?.port ?? nextPort ?? '-'}`;
    const check = await this.phoneCheck(udid, !!opts.refresh);
    const caPem = this.deps.caPem();
    // Traffic only counts for a set-up phone (a QR-code capture also reports connections).
    const last = r ? this.proxy.lastClientActivity(udid) : undefined;
    if (r && last && !r.connectedAt && last >= Date.parse(r.pushedAt)) this.markConnected(udid, last);
    return {
      enabled: !!r,
      port: r?.port ?? null,
      endpoint: r?.endpoint ?? null,
      currentEndpoint,
      endpointChanged: !!r && r.endpoint !== currentEndpoint,
      pushedAt: r?.pushedAt ?? null,
      connectedAt: r?.connectedAt ?? (r && last && last >= Date.parse(r.pushedAt) ? new Date(last).toISOString() : null),
      profileInstalled: check.profileInstalled,
      wireguardAppInstalled: check.wireguardAppInstalled,
      passthroughRunning: this.proxy.isPassthroughRunning(udid),
      capturing: this.proxy.isCapturing(udid),
      lastTrafficAt: last ? new Date(last).toISOString() : null,
      certificateName: caPem ? certificateCommonName(caPem) : null,
      checkedAt: new Date(check.at).toISOString(),
    };
  }

  /** Record the first traffic after a push, unless a push or removal is running (it rewrites the records). */
  private markConnected(udid: string, at: number): void {
    void this.serial(async () => {
      const records = this.records();
      if (!records[udid] || records[udid].connectedAt) return;
      records[udid].connectedAt = new Date(at).toISOString();
      this.save(records);
    });
  }
}
