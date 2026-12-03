/**
 * A one-shot check of the go-ios integration against a real iPhone, for the
 * parts that need no Apple signing identity. It runs each command DarkRide
 * relies on, times it, checks the output has the shape the code assumes
 * (several shapes were read from go-ios source, never from a device), and
 * saves what it saw in two forms:
 *
 * - `fixtures/<name>.json`: the shape only. Every key is kept and every value
 *   is replaced by a placeholder of its type, so it carries nothing from the
 *   phone. This is what unit tests should be built from.
 * - `raw/<name>`: the output itself, with known identifiers (serial, phone
 *   number, MAC addresses, UDID…) replaced. It still holds personal data (app
 *   list, process list, log lines, a screenshot) and is never to be committed.
 *
 * Entry point: scripts/ios-device-check.ts.
 */
import type { GoIosClient } from './go-ios-client';
import { GoIosError, describeLog, remedyFor } from './go-ios-errors';
import { normalizeTunnel } from './ios-tunnel-supervisor';
import { MjpegReader } from './mjpeg-reader';
import { INSTRUMENTS_SERVICE, XCODE27_IMAGE, usesPinnedImage } from './developer-image';
import type { HidSessions } from './hid-client';

export interface CheckStep {
  name: string;
  ok: boolean;
  /** Skipped steps are neither passes nor failures (e.g. tunnel on iOS < 17.4). */
  skipped?: boolean;
  ms: number;
  detail: string;
  /** Files written for this step, relative to the output directory (raw/ and fixtures/). */
  files: string[];
}

export interface CheckIo {
  writeFile(relPath: string, data: string | Buffer): void;
  now(): number;
  sleep(ms: number): Promise<void>;
  fetchJson(url: string): Promise<unknown>;
  /** Raw HTTP, for reading the screen stream's MJPEG body. */
  fetch: typeof fetch;
}

export interface CheckOptions {
  udid?: string;
  /** Pair when the device is not paired, waiting for the Trust tap. */
  pair?: boolean;
  /** Mount the developer image when it is missing (downloads it the first time). */
  mount?: boolean;
  /** Where the developer image is cached when mounting. */
  imageDir?: string;
  /**
   * The pinned Xcode 27 image's Restore directory, downloading it if needed
   * (developer-image.ts). On iOS 27+ it is what --mount mounts, as the server does.
   */
  pinnedImage?: () => Promise<string>;
  /** On iOS 27+, replace a mounted image with the pinned one, the way the server swaps it for touch over HID. */
  remount?: boolean;
  /** Called after an image is mounted, so the tunnel agent sees the new services. */
  refreshTunnel?: (udid: string) => Promise<void>;
  /** Check touch over HID (iOS 27+) through darkride-ios-hid. */
  hid?: HidSessions;
  /** Bundle id launched and killed to check app control. */
  launchBundleId?: string;
  /** How long to collect os_trace entries. */
  ostraceMs?: number;
  /** How long to sample the fast screen stream. */
  streamMs?: number;
  /** Port for the fast screen stream. */
  streamPort?: number;
  /** Total time allowed to get the stream server's response headers. */
  streamConnectMs?: number;
}

/** Lockdown and other keys whose values identify a device or its owner. */
const SENSITIVE_KEYS = new Set([
  'SerialNumber', 'UniqueDeviceID', 'UniqueChipID', 'DieID', 'ChipID', 'PhoneNumber', 'InternationalMobileEquipmentIdentity',
  'InternationalMobileEquipmentIdentity2', 'MobileEquipmentIdentifier', 'IntegratedCircuitCardIdentity', 'InternationalMobileSubscriberIdentity',
  'WiFiAddress', 'BluetoothAddress', 'EthernetAddress', 'DeviceName', 'Udid', 'udid', 'UDID', 'MLBSerialNumber', 'ProductionSOC',
  'HostAttached', 'ProposalTicket', 'DeviceCertificate', 'DevicePublicKey', 'EscrowBag', 'ActivationPublicKey', 'BasebandSerialNumber',
]);

/** Replace identifying values (recursively) and any occurrence of the UDID. */
export function redact(value: unknown, udid: string): unknown {
  if (Array.isArray(value)) return value.map((v) => redact(v, udid));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEYS.has(k) ? '<redacted>' : redact(v, udid);
    }
    return out;
  }
  if (typeof value === 'string' && udid && value.includes(udid)) return value.split(udid).join('<udid>');
  return value;
}

/** A key that looks like a field name, not like data (no dots, hyphens, slashes, colons or spaces). */
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The app fields DarkRide reads. An app's Info.plist carries much more
 * (network-exception domains, entitlements, SDK settings) that identifies
 * which apps are installed, so the apps fixture keeps only these.
 */
export const APP_FIXTURE_FIELDS = ['CFBundleIdentifier', 'CFBundleDisplayName', 'CFBundleName', 'CFBundleShortVersionString', 'CFBundleVersion', 'Path'] as const;

/**
 * Keys and types only: strings become "<string>", numbers 0, booleans false,
 * nulls stay null. Arrays keep their first three elements (shaped), enough to
 * show the element shape without carrying a whole app or process list.
 */
export function shapeOf(value: unknown, keep?: readonly string[]): unknown {
  if (Array.isArray(value)) return value.slice(0, 3).map((v) => shapeOf(v, keep));
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (keep && !keep.includes(k)) continue;
      // Keys are data too: an app's plist is keyed by domains, entitlements,
      // app groups. Only field-name-shaped keys survive; the rest collapse.
      out[FIELD_NAME.test(k) ? k : '<key>'] = shapeOf(v);
    }
    return out;
  }
  if (typeof value === 'string') return '<string>';
  if (typeof value === 'number') return 0;
  if (typeof value === 'boolean') return false;
  return null;
}

function redactText(text: string, udid: string): string {
  return udid ? text.split(udid).join('<udid>') : text;
}

/** Keys the manager reads, per command. Missing ones mean the code's assumption is wrong. */
export function missingKeys(obj: unknown, keys: string[]): string[] {
  if (!obj || typeof obj !== 'object') return keys;
  return keys.filter((k) => !(k in (obj as Record<string, unknown>)));
}

function describe(err: unknown): string {
  if (err instanceof GoIosError) {
    const hint = remedyFor(err.code);
    return `${err.code}: ${err.message}${hint ? ` (${hint})` : ''}`;
  }
  return err instanceof Error ? err.message : String(err);
}

function needsTunnel(version: string | null): boolean {
  const m = /^(\d+)(?:\.(\d+))?/.exec(version ?? '');
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2] ?? 0);
  return major > 17 || (major === 17 && minor >= 4);
}

export async function runDeviceCheck(client: GoIosClient, io: CheckIo, opts: CheckOptions = {}): Promise<CheckStep[]> {
  const steps: CheckStep[] = [];
  let udid = opts.udid ?? '';

  /** Run one step; `fn` returns a detail line, or throws. A thrown 'SKIP:' message marks it skipped. */
  const step = async (name: string, fn: (files: string[]) => Promise<string>): Promise<boolean> => {
    const files: string[] = [];
    const t0 = io.now();
    try {
      const detail = await fn(files);
      steps.push({ name, ok: true, ms: io.now() - t0, detail, files });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('SKIP:')) {
        steps.push({ name, ok: true, skipped: true, ms: io.now() - t0, detail: message.slice(5).trim(), files });
        return true;
      }
      steps.push({ name, ok: false, ms: io.now() - t0, detail: describe(err), files });
      return false;
    }
  };

  /** Raw (redacted) under raw/, and for JSON-shaped output a shape-only copy under fixtures/. */
  const save = (files: string[], rel: string, data: unknown, keep?: readonly string[]): void => {
    const body = typeof data === 'string' ? redactText(data, udid) : JSON.stringify(redact(data, udid), null, 2) + '\n';
    io.writeFile(`raw/${rel}`, body);
    files.push(`raw/${rel}`);
    let parsed: unknown = data;
    if (typeof data === 'string') {
      try { parsed = JSON.parse(data); } catch { return; }
    }
    const fixture = `fixtures/${rel.replace(/\.[a-z]+$/, '')}.json`;
    io.writeFile(fixture, JSON.stringify(shapeOf(parsed, keep), null, 2) + '\n');
    files.push(fixture);
  };

  const shapeCheck = (obj: unknown, keys: string[]): string => {
    const missing = missingKeys(obj, keys);
    if (missing.length) throw new Error(`output is missing keys the code reads: ${missing.join(', ')}`);
    return `has ${keys.join(', ')}`;
  };

  await step('go-ios version', async (files) => {
    const r = await client.run(['version']);
    save(files, 'version.json', r.stdout.trim());
    return r.stdout.trim();
  });

  const listed = await step('list devices', async (files) => {
    const udids = await client.listUdids();
    if (udids.length === 0) throw new Error('no device attached: plug it in, unlock it and tap Trust');
    if (!udid) udid = udids[0];
    else if (!udids.includes(udid)) throw new Error(`device ${udid} is not attached (attached: ${udids.length})`);
    save(files, 'list.json', { deviceList: udids });
    return `${udids.length} device(s); using <udid>`;
  });
  if (!listed) return steps;

  let version: string | null = null;
  const paired = await step('lockdown get (pairing, device details)', async (files) => {
    let v: Record<string, any>;
    try {
      v = await client.lockdownValues(udid);
    } catch (err) {
      if (!(err instanceof GoIosError) || err.code !== 'NOT_PAIRED') throw err;
      if (!opts.pair) {
        throw new GoIosError(`${err.message}. Rerun with --pair to pair now (tap Trust on the device when asked)`, 'NOT_PAIRED');
      }
      await client.pair(udid);
      v = await client.lockdownValues(udid);
    }
    save(files, 'lockdown.json', v);
    version = typeof v.ProductVersion === 'string' ? v.ProductVersion : null;
    return `iOS ${version ?? '?'}, ${String(v.ProductType ?? '?')}; ${shapeCheck(v, ['ProductType', 'ProductVersion', 'DeviceName', 'BuildVersion'])}`;
  });
  if (!paired) return steps;

  await step('battery', async (files) => {
    const b = await client.batteryValues(udid);
    save(files, 'battery.json', b);
    return `${String(b.BatteryCurrentCapacity)}%; ${shapeCheck(b, ['BatteryCurrentCapacity', 'BatteryIsCharging'])}`;
  });

  await step('developer mode', async (files) => {
    const r = await client.run(['devmode', 'get'], { udid });
    save(files, 'devmode.json', r.stdout.trim());
    const parsed = JSON.parse(r.stdout);
    shapeCheck(parsed, ['DeveloperModeEnabled']);
    if (parsed.DeveloperModeEnabled !== true) throw new Error('Developer Mode is off: Settings → Privacy & Security → Developer Mode');
    return 'on';
  });

  await step('tunnel agent (iOS 17.4+)', async (files) => {
    if (!needsTunnel(version)) throw new Error(`SKIP: iOS ${version ?? '?'} does not use the userspace tunnel`);
    const url = `http://${client.agentHost}:${client.agentPort}/tunnels`;
    for (let i = 0; i < 30; i++) {
      const raw = await io.fetchJson(url).catch(() => null);
      if (Array.isArray(raw)) {
        const mine = raw.map(normalizeTunnel).find((t) => t?.udid === udid);
        if (mine) {
          save(files, 'tunnels.json', raw);
          if (!mine.address || !mine.rsdPort) throw new Error('tunnel entry found but address/rsdPort did not parse; check tunnels.json field names');
          return `up (userspace=${mine.userspace})`;
        }
      }
      await io.sleep(1000);
    }
    throw new Error(`no tunnel for this device after 30s at ${url}; is the agent running (the script starts one)?`);
  });

  let imageMounted = false;
  await step('developer image', async (files) => {
    // The signatures are per-device personalisation data: keep only the count.
    const signatures = await client.listMountedImages(udid);
    save(files, 'image-list.json', { mounted: signatures.length });
    imageMounted = signatures.length > 0;
    const pinned = usesPinnedImage(version) && opts.pinnedImage;
    if (imageMounted && !(opts.remount && pinned)) return 'mounted';
    if (!imageMounted && !opts.mount && !opts.remount) throw new Error('not mounted; rerun with --mount to mount it (downloads it the first time)');
    if (pinned) {
      // The server's path on iOS 27+: go-ios's `image mount --path` with the pinned image.
      const restore = await opts.pinnedImage!();
      const replacing = imageMounted;
      if (replacing) await client.unmountDeveloperImage(udid);
      const result = await client.mountDeveloperImageAt(udid, restore);
      if (result === 'already-mounted') throw new Error('go-ios kept the image that was mounted; restart the phone and run again');
      await opts.refreshTunnel?.(udid);
      imageMounted = true;
      // As the server does: the image's services take a few seconds to register.
      const t = io.now();
      const ready = await client.waitForRsdServices(udid, [INSTRUMENTS_SERVICE]);
      const verb = replacing ? 'replaced with' : 'mounted';
      if (!ready) throw new Error(`${verb} the Xcode ${XCODE27_IMAGE.build} image, but ${INSTRUMENTS_SERVICE} did not appear within 20 s`);
      return `${verb} the Xcode ${XCODE27_IMAGE.build} image; its services ready after ${io.now() - t} ms`;
    }
    if (!opts.imageDir) throw new Error('not mounted, and no image directory was given to mount into');
    await client.mountDeveloperImage(udid, opts.imageDir);
    imageMounted = true;
    return 'mounted now';
  });

  await step('apps', async (files) => {
    const apps = await client.listApps(udid, 'user');
    save(files, 'apps.json', apps.slice(0, 5), APP_FIXTURE_FIELDS);
    if (apps.length === 0) return 'no user apps installed (nothing to check)';
    return `${apps.length} user app(s); ${shapeCheck(apps[0], ['CFBundleIdentifier', 'CFBundleShortVersionString', 'CFBundleVersion'])}`;
  });

  await step('process list', async (files) => {
    const ps = await client.processes(udid);
    save(files, 'ps.json', ps.slice(0, 20));
    if (ps.length === 0) throw new Error('empty process list');
    return `${ps.length} processes; ${shapeCheck(ps[0], ['Pid', 'Name', 'RealAppName', 'IsApplication'])}`;
  });

  const bundle = opts.launchBundleId ?? 'com.apple.Preferences';
  await step(`launch and kill ${bundle}`, async (files) => {
    const pid = await client.launch(udid, bundle, { killExisting: true });
    await io.sleep(1500);
    const killed = await client.kill(udid, bundle);
    save(files, 'launch.json', { pid, killed });
    if (pid === null) throw new Error('launched, but no pid in the "process launched" log line; the log shape differs from v1.3.2 source');
    return `pid ${pid}, killed=${killed}`;
  });

  await step('screenshot', async (files) => {
    const png = await client.screenshot(udid);
    io.writeFile('raw/screenshot.png', png);
    files.push('raw/screenshot.png');
    if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) throw new Error('output is not a PNG');
    return `${png.length} bytes, ${png.readUInt32BE(16)}x${png.readUInt32BE(20)} px`;
  });

  // Touch over HID, the way the server drives it: the helper, one session, normalized points.
  if (opts.hid) {
    const hid = opts.hid;
    await step('touch over HID (iOS 27+)', async (files) => {
      if (!usesPinnedImage(version)) return `skipped: needs iOS 27 or later (this is iOS ${version ?? '?'})`;
      const time = async (fn: () => Promise<void>): Promise<number> => {
        const t = io.now();
        await fn();
        return io.now() - t;
      };
      let session!: Awaited<ReturnType<HidSessions['session']>>;
      const readyMs = await time(async () => { session = await hid.session(udid); });
      try {
        // Settings in front, then a swipe up from the bottom edge should go home.
        await client.launch(udid, bundle, { killExisting: true });
        await io.sleep(2000);
        const before = await client.screenshot(udid);
        const swipeMs = await time(() => session.swipe(0.5, 0.995, 0.5, 0.45, 300, 'bottom'));
        await io.sleep(1500);
        const after = await client.screenshot(udid);
        io.writeFile('raw/hid-before.png', before);
        io.writeFile('raw/hid-after.png', after);
        files.push('raw/hid-before.png', 'raw/hid-after.png');
        // A tap on the status bar, which does nothing on the home screen, and the home button.
        const tapMs = await time(() => session.tap(0.5, 0.02));
        const buttonMs = await time(() => session.button('home'));
        save(files, 'hid.json', { readyMs, swipeMs, tapMs, buttonMs });
        if (before.equals(after)) {
          throw new Error('the screen did not change after the swipe home: is the display asleep? Press the side button and run again (raw/hid-*.png)');
        }
        return `session ready in ${readyMs} ms; swipe home ${swipeMs} ms and the screen changed; tap ${tapMs} ms; home button ${buttonMs} ms`;
      } finally {
        hid.close(udid);
      }
    });
  }

  // The opt-in fast live view. Measures what it is worth: frames per second
  // and frame size. go-ios serves it on 0.0.0.0 for the few seconds this runs.
  await step('fast screen stream (fps)', async (files) => {
    // go-ios 1.3.2 ignores --port here and always serves on 3333 (see ios-device-manager.ts).
    const port = opts.streamPort ?? 3333;
    const sampleMs = opts.streamMs ?? 5000;
    // Keep go-ios's own log lines: when the server never answers, they say why.
    const logs: string[] = [];
    const proc = await client.start(['screenshot', '--stream', `--port=${port}`], {
      udid,
      onLog: (l) => { if (l.level !== 'WARN' || !/agent is not running/.test(l.msg)) logs.push(`${l.level} ${describeLog(l)}`); },
    });
    let exited: string | null = null;
    void proc.exited.then((r) => { exited = r.error ? r.error.message : `exited with code ${r.code}`; });
    const abort = new AbortController();
    try {
      let res: Response | null = null;
      let lastFetchError = '';
      const connectMs = opts.streamConnectMs ?? 10_000;
      const connectDeadline = Date.now() + connectMs;
      while (!res && !exited && Date.now() < connectDeadline) {
        // A server that accepts but never sends headers must not hang the step:
        // give each attempt 5 s to get headers. The timer is cleared once they
        // arrive, so it never cuts the body off.
        const attempt = new AbortController();
        const onOuterAbort = () => attempt.abort();
        abort.signal.addEventListener('abort', onOuterAbort, { once: true });
        const waitMs = Math.max(1, Math.min(5000, connectDeadline - Date.now()));
        const headerTimer = setTimeout(() => attempt.abort(new Error(`no response headers within ${waitMs} ms`)), waitMs);
        try {
          const r = await io.fetch(`http://127.0.0.1:${port}/`, { signal: attempt.signal });
          if (r.ok && r.body) res = r;
          else lastFetchError = `HTTP ${r.status}`;
        } catch (err: any) {
          // undici hides the socket error in `cause` (ECONNREFUSED, ECONNRESET, a timeout…).
          lastFetchError = [err?.message, err?.cause?.code ?? err?.cause?.message].filter(Boolean).join(': ');
        } finally {
          clearTimeout(headerTimer);
        }
        if (!res && Date.now() < connectDeadline) await new Promise((r) => setTimeout(r, 250));
      }
      if (!res?.body) {
        const why = (exited ? `go-ios ${exited}` : 'go-ios still running') + (lastFetchError ? `; last attempt: ${lastFetchError}` : '');
        const said = logs.length ? `; go-ios said: ${logs.slice(-3).join(' | ')}` : '; go-ios logged nothing';
        throw new Error(`stream server did not answer on port ${port} (${why}${said})`);
      }
      const reader = new MjpegReader();
      const sizes: number[] = [];
      let firstAt = 0;
      let lastAt = 0;
      const deadline = io.now() + sampleMs;
      // A stream that goes quiet would block the read forever: cut it off.
      const cutoff = setTimeout(() => abort.abort(), sampleMs + 5000);
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          for (const jpeg of reader.push(Buffer.from(chunk))) {
            lastAt = io.now();
            if (!firstAt) firstAt = lastAt;
            sizes.push(jpeg.length);
          }
          if (io.now() >= deadline) break;
        }
      } catch (err) {
        if (!abort.signal.aborted) throw err;
      } finally {
        clearTimeout(cutoff);
      }
      save(files, 'stream.json', { frames: sizes.length, firstFrameMs: firstAt, spanMs: lastAt - firstAt, bytes: sizes });
      if (sizes.length < 2) throw new Error(`only ${sizes.length} frame(s) in ${sampleMs / 1000}s`);
      const fps = ((sizes.length - 1) * 1000) / Math.max(1, lastAt - firstAt);
      const avgKb = Math.round(sizes.reduce((a, b) => a + b, 0) / sizes.length / 1024);
      return `${fps.toFixed(1)} fps over ${sizes.length} frames, ~${avgKb} KiB per frame`;
    } finally {
      abort.abort();
      proc.kill();
    }
  });

  await step('crash reports', async (files) => {
    const list = await client.listCrashReports(udid);
    save(files, 'crash-ls.json', list.slice(0, 20));
    return `${list.length} report(s)`;
  });

  await step('device log (os_trace)', async (files) => {
    const entries: unknown[] = [];
    const proc = await client.streamOsTrace(udid, { onEntry: (e) => { if (entries.length < 50) entries.push(e); } });
    await io.sleep(opts.ostraceMs ?? 5000);
    proc.kill();
    const ended = await proc.exited;
    save(files, 'ostrace.json', entries);
    if (entries.length === 0) throw new Error(ended.error ? describe(ended.error) : 'no entries in the sample window');
    return `${entries.length} entries; ${shapeCheck(entries[0], ['pid', 'timestamp', 'levelName', 'message', 'filename'])}`;
  });

  return steps;
}

/**
 * Text safe inside one Markdown table cell: a backslash is escaped before a
 * pipe, so a detail ending in a Windows path cannot turn the next pipe into
 * an escaped one and shift the columns, and a multi-line error stays on its row.
 */
export function tableCell(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** Markdown summary written next to the raw outputs. */
export function formatReport(steps: CheckStep[], meta: { date: string; goIos: string; host: string }): string {
  const mark = (s: CheckStep) => (s.skipped ? 'skip' : s.ok ? 'pass' : 'FAIL');
  const lines = [
    `# iOS device check, ${meta.date}`,
    '',
    `Host: ${meta.host}. go-ios: ${meta.goIos}.`,
    '',
    '| Step | Result | Time | Detail |',
    '|---|---|---|---|',
    ...steps.map((s) => `| ${s.name} | ${mark(s)} | ${s.ms} ms | ${tableCell(s.detail)} |`),
    '',
    `${steps.filter((s) => s.ok && !s.skipped).length} passed, ${steps.filter((s) => !s.ok).length} failed, ${steps.filter((s) => s.skipped).length} skipped.`,
    '',
  ];
  return lines.join('\n');
}
