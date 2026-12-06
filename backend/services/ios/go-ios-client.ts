import { spawn as nodeSpawn } from 'child_process';
import { mkdtemp, readFile, readdir, rm } from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';
import {
  GoIosError,
  classifyError,
  describeLog,
  parseLogLine,
  parseLogLines,
  type GoIosErrorCode,
  type GoIosLogLine,
} from './go-ios-errors';
import { goCertDirEnv } from './apple-root-ca';

/** The slice of ChildProcess this client needs, so tests can supply a fake. */
export interface SpawnedProcess {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'close', cb: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', cb: (err: Error) => void): this;
}

export type SpawnFn = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; cwd?: string; windowsHide: boolean },
) => SpawnedProcess;

export interface GoIosClientOptions {
  /** Absolute path to the `ios` binary, or a resolver that downloads it on first use. */
  binary: string | (() => Promise<string>);
  /** Host/port of the go-ios tunnel agent. Exported to every command as GO_IOS_AGENT_HOST/PORT. */
  agentHost?: string;
  agentPort?: number;
  spawn?: SpawnFn;
  /** Where to put scratch files (screenshots, crash logs). Defaults to the OS temp dir. */
  scratchDir?: string;
  /**
   * A directory holding the Apple Root CA (see apple-root-ca.ts). On Linux it
   * is added to go-ios's SSL_CERT_DIR so mounting the developer image can
   * reach Apple's signing server.
   */
  appleCertDir?: string;
  /** For tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
}

export interface RunOptions {
  udid?: string;
  timeoutMs?: number;
  cwd?: string;
  /** Accept ERROR log lines on a zero exit instead of treating them as failure. */
  tolerateErrorLogs?: boolean;
  /** Kills the command and rejects with code CANCELLED when aborted. */
  signal?: AbortSignal;
}

/** One installed profile, as go-ios v1.3.2 prints it (ios/mcinstall/mcinstall.go ProfileInfo). */
export interface IosProfileInfo {
  Identifier: string;
  Manifest?: { Description?: string; IsActive?: boolean };
  Metadata?: { PayloadDisplayName?: string; PayloadUUID?: string; PayloadVersion?: number };
  Status?: string;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  logs: GoIosLogLine[];
  exitCode: number;
}

export const DEFAULT_AGENT_HOST = '127.0.0.1';
export const DEFAULT_AGENT_PORT = 60105;
const DEFAULT_TIMEOUT_MS = 30_000;

export interface IosAppInfo {
  [key: string]: unknown;
}

export interface IosProcessInfo {
  IsApplication: boolean;
  Name: string;
  Pid: number;
  RealAppName: string;
  StartDate?: string;
}

export interface IosOsTraceEntry {
  pid: number;
  timestamp: string;
  level: number;
  levelName: string;
  threadId: number;
  imageName: string;
  imageOffset: number;
  filename: string;
  message: string;
  label?: { subsystem: string; category: string };
}

export interface ManagedProcess {
  pid: number | undefined;
  /** Resolves when the process has ended; rejects never. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: GoIosError }>;
  kill(): void;
}

export interface StartOptions {
  udid?: string;
  cwd?: string;
  onStdoutLine?: (line: string) => void;
  onLog?: (log: GoIosLogLine) => void;
}

export class GoIosClient {
  private readonly spawnFn: SpawnFn;
  private resolvedBinary: string | null = null;
  private resolving: Promise<string> | null = null;

  constructor(private readonly opts: GoIosClientOptions) {
    this.spawnFn = opts.spawn ?? ((file, args, o) => nodeSpawn(file, args, { ...o, stdio: ['ignore', 'pipe', 'pipe'] }));
  }

  get agentHost(): string { return this.opts.agentHost ?? DEFAULT_AGENT_HOST; }
  get agentPort(): number { return this.opts.agentPort ?? DEFAULT_AGENT_PORT; }

  private async binary(): Promise<string> {
    if (this.resolvedBinary) return this.resolvedBinary;
    if (typeof this.opts.binary === 'string') {
      this.resolvedBinary = this.opts.binary;
      return this.resolvedBinary;
    }
    // One download at a time, and a failed attempt can be retried.
    this.resolving ??= this.opts.binary().then(
      (p) => { this.resolvedBinary = p; return p; },
      (err) => { this.resolving = null; throw err; },
    );
    return this.resolving;
  }

  /** Resolve (and if necessary download) the binary. Throws BINARY_MISSING on failure. */
  async ensureBinary(): Promise<string> {
    try {
      return await this.binary();
    } catch (err: any) {
      if (err instanceof GoIosError) throw err;
      throw new GoIosError(`go-ios binary unavailable: ${err?.message ?? err}`, 'BINARY_MISSING');
    }
  }

  private env(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GO_IOS_AGENT_HOST: this.agentHost,
      GO_IOS_AGENT_PORT: String(this.agentPort),
    };
    if (this.opts.appleCertDir) {
      const dirs = goCertDirEnv(this.opts.platform ?? process.platform, process.env.SSL_CERT_DIR, this.opts.appleCertDir);
      if (dirs) env.SSL_CERT_DIR = dirs;
    }
    return env;
  }

  private argv(args: string[], udid?: string): string[] {
    return udid ? [...args, `--udid=${udid}`] : args;
  }

  /** Run a command to completion. */
  async run(args: string[], opts: RunOptions = {}): Promise<RunResult> {
    const file = await this.ensureBinary();
    const argv = this.argv(args, opts.udid);
    const commandLabel = `ios ${args.join(' ')}`;
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    if (opts.signal?.aborted) {
      throw new GoIosError(`${commandLabel} was cancelled`, 'CANCELLED', null, commandLabel);
    }

    return new Promise<RunResult>((resolve, reject) => {
      let child: SpawnedProcess;
      try {
        child = this.spawnFn(file, argv, { env: this.env(), cwd: opts.cwd, windowsHide: true });
      } catch (err: any) {
        reject(new GoIosError(`failed to start ios: ${err?.message ?? err}`, 'BINARY_MISSING', null, commandLabel));
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      child.stdout?.on('data', (d: Buffer | string) => { stdout += d.toString(); });
      child.stderr?.on('data', (d: Buffer | string) => { stderr += d.toString(); });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        detachAbort();
        child.kill('SIGKILL');
        reject(new GoIosError(`${commandLabel} timed out after ${timeoutMs}ms`, 'TIMEOUT', null, commandLabel, parseLogLines(stderr)));
      }, timeoutMs);

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        reject(new GoIosError(`${commandLabel} was cancelled`, 'CANCELLED', null, commandLabel, parseLogLines(stderr)));
      };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const detachAbort = (): void => opts.signal?.removeEventListener('abort', onAbort);

      child.on('error', (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        detachAbort();
        const code: GoIosErrorCode = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'BINARY_MISSING' : 'UNKNOWN';
        reject(new GoIosError(`failed to run ios: ${err.message}`, code, null, commandLabel));
      });

      child.on('close', (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        detachAbort();
        const logs = parseLogLines(stderr);
        const exitCode = code ?? -1;
        const errorLogs = logs.filter((l) => l.level === 'ERROR');
        const failed = exitCode !== 0 || (!opts.tolerateErrorLogs && errorLogs.length > 0);
        if (failed) {
          const message = errorLogs.length > 0
            ? errorLogs.map(describeLog).join('; ')
            : (logs.filter((l) => l.level !== 'WARN').map(describeLog).slice(-3).join('; ') || `exited with code ${exitCode}`);
          reject(new GoIosError(message, classifyError(message), exitCode, commandLabel, logs));
          return;
        }
        resolve({ stdout, stderr, logs, exitCode });
      });
    });
  }

  /** Run a command and parse its stdout as JSON. */
  async json<T>(args: string[], opts: RunOptions = {}): Promise<T> {
    const result = await this.run(args, opts);
    return parseJsonOutput<T>(result.stdout, `ios ${args.join(' ')}`);
  }

  /**
   * Start a long-running command (tunnel agent, WDA runner, log streams).
   * Never rejects: failures come back through `exited`.
   */
  async start(args: string[], opts: StartOptions = {}): Promise<ManagedProcess> {
    const file = await this.ensureBinary();
    const argv = this.argv(args, opts.udid);
    const commandLabel = `ios ${args.join(' ')}`;

    let child: SpawnedProcess;
    try {
      child = this.spawnFn(file, argv, { env: this.env(), cwd: opts.cwd, windowsHide: true });
    } catch (err: any) {
      const error = new GoIosError(`failed to start ios: ${err?.message ?? err}`, 'BINARY_MISSING', null, commandLabel);
      return { pid: undefined, exited: Promise.resolve({ code: null, signal: null, error }), kill: () => {} };
    }

    const logs: GoIosLogLine[] = [];
    let stdoutBuf = '';
    let stderrBuf = '';

    const flush = (buf: string, final: boolean, handle: (line: string) => void): string => {
      const parts = buf.split(/\r?\n/);
      const rest = final ? '' : (parts.pop() ?? '');
      for (const p of parts) if (p.trim()) handle(p);
      if (final && rest.trim()) handle(rest);
      return rest;
    };
    const handleStdout = (line: string) => opts.onStdoutLine?.(line);
    const handleStderr = (line: string) => {
      const log = parseLogLine(line.trim());
      logs.push(log);
      if (logs.length > 200) logs.shift();
      opts.onLog?.(log);
    };

    child.stdout?.on('data', (d: Buffer | string) => { stdoutBuf = flush(stdoutBuf + d.toString(), false, handleStdout); });
    child.stderr?.on('data', (d: Buffer | string) => { stderrBuf = flush(stderrBuf + d.toString(), false, handleStderr); });

    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: GoIosError }>((resolve) => {
      child.on('error', (err: Error) => {
        const code: GoIosErrorCode = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'BINARY_MISSING' : 'UNKNOWN';
        resolve({ code: null, signal: null, error: new GoIosError(`failed to run ios: ${err.message}`, code, null, commandLabel) });
      });
      child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        flush(stdoutBuf, true, handleStdout);
        flush(stderrBuf, true, handleStderr);
        const errorLogs = logs.filter((l) => l.level === 'ERROR');
        if (code !== 0 && code !== null && signal === null) {
          const message = errorLogs.length > 0 ? errorLogs.map(describeLog).join('; ') : `exited with code ${code}`;
          resolve({ code, signal, error: new GoIosError(message, classifyError(message), code, commandLabel, [...logs]) });
          return;
        }
        resolve({ code, signal });
      });
    });

    return { pid: child.pid, exited, kill: () => { child.kill('SIGTERM'); } };
  }

  // ---- Typed commands ----------------------------------------------------

  async version(): Promise<string> {
    const out = await this.json<{ version: string }>(['version']);
    return out.version;
  }

  /** UDIDs of attached devices. Needs no pairing, so it works for unpaired devices too. */
  async listUdids(): Promise<string[]> {
    const out = await this.json<{ deviceList: string[] }>(['list']);
    return Array.isArray(out.deviceList) ? out.deviceList : [];
  }

  /** All lockdown values (ProductType, ProductVersion, DeviceName, …). Fails when not paired. */
  async lockdownValues(udid: string): Promise<Record<string, any>> {
    return this.json<Record<string, any>>(['lockdown', 'get'], { udid });
  }

  /** Battery domain: BatteryCurrentCapacity (percent) and BatteryIsCharging. */
  async batteryValues(udid: string): Promise<Record<string, any>> {
    return this.json<Record<string, any>>(['lockdown', 'get', '--domain=com.apple.mobile.battery'], { udid });
  }

  /**
   * Pair with the device, waiting for the user to tap Trust. go-ios v1.3.2
   * does not wait: while the Trust dialog is up (even one already on screen
   * before the call) `ios pair` fails with "Please accept the PairingDialog on
   * the device and run pairing again!", and a second call after the tap
   * succeeds. Seen on a real iPhone, 2026-12-01. So retry that case every
   * `pollMs` until `waitMs` runs out; any other failure (the user tapped Don't
   * Trust, no device) is thrown at once.
   */
  async pair(udid: string, opts: { waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
    const waitMs = opts.waitMs ?? 60_000;
    const pollMs = opts.pollMs ?? 2000;
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        await this.run(['pair'], { udid, timeoutMs: 30_000 });
        return;
      } catch (err) {
        if (!(err instanceof GoIosError) || !isPairingDialogPending(err.message)) throw err;
        if (Date.now() + pollMs > deadline) {
          throw new GoIosError(
            `Pairing timed out after ${Math.round(waitMs / 1000)}s: tap "Trust" on the device (it may ask for the passcode) and try again`,
            'NOT_PAIRED', err.exitCode, err.command, err.logs,
          );
        }
        await sleep(pollMs);
      }
    }
  }

  async developerModeEnabled(udid: string): Promise<boolean> {
    const out = await this.json<{ DeveloperModeEnabled: boolean }>(['devmode', 'get'], { udid });
    return out.DeveloperModeEnabled === true;
  }

  /** Download (cached under `baseDir`) and mount the developer disk image. */
  async mountDeveloperImage(udid: string, baseDir: string, signal?: AbortSignal): Promise<void> {
    await this.run(['image', 'auto', `--basedir=${baseDir}`], { udid, timeoutMs: 10 * 60_000, signal });
  }

  /**
   * Mount the personalized developer image whose `Restore` directory is at
   * `restoreDir`. go-ios v1.3.2 does nothing (exit 0, one warning) when any
   * image is mounted already (imagemounter.MountImage), so that comes back as
   * `already-mounted`: unmount first to replace an image.
   */
  async mountDeveloperImageAt(udid: string, restoreDir: string, signal?: AbortSignal): Promise<'mounted' | 'already-mounted'> {
    const result = await this.run(['image', 'mount', `--path=${restoreDir}`], { udid, timeoutMs: 5 * 60_000, signal });
    return result.logs.some((l) => /already a developer image mounted/i.test(l.msg)) ? 'already-mounted' : 'mounted';
  }

  async unmountDeveloperImage(udid: string): Promise<void> {
    await this.run(['image', 'unmount'], { udid, timeoutMs: 60_000 });
  }

  /**
   * Send a configuration profile to the device (`ios profile add`). On a phone
   * that is not supervised this does not install it: iOS holds it under
   * Settings as "Profile Downloaded" until someone taps Install, and drops it
   * if nobody does within a few minutes.
   */
  async addProfile(udid: string, file: string): Promise<void> {
    await this.run(['profile', 'add', file], { udid, timeoutMs: 60_000 });
  }

  /** Installed configuration profiles (`ios profile list`, JSON of mcinstall.ProfileInfo). */
  async listProfiles(udid: string): Promise<IosProfileInfo[]> {
    const out = await this.json<IosProfileInfo[] | null>(['profile', 'list'], { udid, timeoutMs: 60_000 });
    return Array.isArray(out) ? out : [];
  }

  async removeProfile(udid: string, identifier: string): Promise<void> {
    await this.run(['profile', 'remove', identifier], { udid, timeoutMs: 60_000 });
  }

  /** Names of the services the device offers over RSD (iOS 17+, through the tunnel): `ios rsd ls`. */
  async listRsdServices(udid: string): Promise<string[]> {
    const out = await this.json<Record<string, unknown> | null>(['rsd', 'ls'], { udid });
    return out && typeof out === 'object' ? Object.keys(out) : [];
  }

  /**
   * Wait until the device offers every service in `names`. A freshly mounted
   * developer image registers its services over a few seconds: on an iPhone
   * on iOS 27.2.1, `ios ps` right after a mount failed with InvalidService
   * for the instruments service and worked on the next run (2026-12-02).
   * Returns false when they did not all appear in time.
   */
  async waitForRsdServices(udid: string, names: string[], timeoutMs = 20_000, pollMs = 500): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const offered = new Set(await this.listRsdServices(udid).catch(() => [] as string[]));
      if (names.every((n) => offered.has(n))) return true;
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  /**
   * Signatures (hex) of the mounted developer images; empty when none is.
   * go-ios v1.3.2 prints nothing on stdout for `image list`: the result is
   * only in its log lines, `"msg":"none"` or one `"msg":"image signature"`
   * with a `signature` attribute per image (main.go listMountedImages).
   * Reading stdout made every device look unmounted (seen on an iPhone with
   * the image mounted, 2026-12-01).
   */
  async listMountedImages(udid: string): Promise<string[]> {
    const result = await this.run(['image', 'list'], { udid });
    return result.logs
      .filter((l) => l.msg === 'image signature')
      .map((l) => String(l.attrs.signature ?? ''));
  }

  async listApps(udid: string, kind: 'user' | 'system' | 'all' = 'user'): Promise<IosAppInfo[]> {
    const flag = kind === 'all' ? ['--all'] : kind === 'system' ? ['--system'] : [];
    const out = await this.json<IosAppInfo[] | null>(['apps', ...flag], { udid, timeoutMs: 60_000 });
    return Array.isArray(out) ? out : [];
  }

  async install(udid: string, appPath: string): Promise<void> {
    await this.run(['install', `--path=${appPath}`], { udid, timeoutMs: 10 * 60_000 });
  }

  async uninstall(udid: string, bundleId: string): Promise<void> {
    await this.run(['uninstall', bundleId], { udid, timeoutMs: 120_000 });
  }

  /** Launch an app and return its pid (go-ios reports it on stderr, not stdout). */
  async launch(
    udid: string,
    bundleId: string,
    opts: { args?: string[]; env?: Record<string, string>; killExisting?: boolean } = {},
  ): Promise<number | null> {
    const args = ['launch', bundleId];
    if (opts.killExisting) args.push('--kill-existing');
    for (const a of opts.args ?? []) args.push(`--arg=${a}`);
    for (const [k, v] of Object.entries(opts.env ?? {})) args.push(`--env=${k}=${v}`);
    const result = await this.run(args, { udid, timeoutMs: 60_000 });
    const launched = result.logs.find((l) => /process launched/i.test(l.msg));
    const pid = launched?.attrs.pid;
    return typeof pid === 'number' ? pid : null;
  }

  /** Kill by bundle id. Returns false when the app was not running (not an error). */
  async kill(udid: string, bundleId: string): Promise<boolean> {
    try {
      await this.run(['kill', bundleId], { udid, timeoutMs: 30_000 });
      return true;
    } catch (err) {
      if (err instanceof GoIosError && /process not found/i.test(err.message)) return false;
      throw err;
    }
  }

  async processes(udid: string, appsOnly = false): Promise<IosProcessInfo[]> {
    const out = await this.json<IosProcessInfo[] | null>(['ps', ...(appsOnly ? ['--apps'] : [])], { udid, timeoutMs: 30_000 });
    return Array.isArray(out) ? out : [];
  }

  /** PNG bytes of the current screen. Needs the developer image (and the tunnel on iOS 17+). */
  async screenshot(udid: string): Promise<Buffer> {
    const dir = await mkdtemp(path.join(this.opts.scratchDir ?? tmpdir(), 'darkride-ios-'));
    const file = path.join(dir, 'screenshot.png');
    try {
      await this.run(['screenshot', `--output=${file}`], { udid, timeoutMs: 30_000 });
      return await readFile(file);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async listCrashReports(udid: string, pattern = '*'): Promise<string[]> {
    const out = await this.json<{ files: string[] | null }>(['crash', 'ls', pattern], { udid });
    return Array.isArray(out.files) ? out.files : [];
  }

  /** Copy one crash report off the device and return its text. */
  async readCrashReport(udid: string, remotePath: string): Promise<string> {
    // The path comes from a caller; a leading dash would be read by go-ios as a flag.
    if (!remotePath || remotePath.startsWith('-') || /[\u0000-\u001f]/.test(remotePath)) {
      throw new Error(`invalid crash report path: ${JSON.stringify(remotePath.slice(0, 100))}`);
    }
    const dir = await mkdtemp(path.join(this.opts.scratchDir ?? tmpdir(), 'darkride-ios-crash-'));
    try {
      await this.run(['crash', 'cp', remotePath, dir], { udid, timeoutMs: 60_000 });
      const files = await readdir(dir);
      if (files.length === 0) throw new GoIosError(`crash report not found: ${remotePath}`, 'NOT_FOUND');
      return await readFile(path.join(dir, files[0]), 'utf8');
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async reboot(udid: string): Promise<void> {
    await this.run(['reboot'], { udid });
  }

  async shutdown(udid: string): Promise<void> {
    await this.run(['shutdown'], { udid });
  }

  /**
   * Stream structured device logs (os_trace). One JSON entry per stdout line.
   * `process` resolves a name to a pid on the device; `follow` keeps going across app restarts.
   */
  async streamOsTrace(
    udid: string,
    opts: {
      process?: string;
      pid?: number;
      levels?: string;
      subsystem?: string;
      follow?: boolean;
      onEntry: (entry: IosOsTraceEntry) => void;
    },
  ): Promise<ManagedProcess> {
    const args = ['ostrace'];
    if (opts.process) args.push(`--process=${opts.process}`);
    if (opts.pid !== undefined) args.push(`--pid=${opts.pid}`);
    if (opts.levels) args.push(`--level=${opts.levels}`);
    if (opts.subsystem) args.push(`--subsystem=${opts.subsystem}`);
    if (opts.follow) args.push('--follow');
    return this.start(args, {
      udid,
      onStdoutLine: (line) => {
        try {
          opts.onEntry(JSON.parse(line) as IosOsTraceEntry);
        } catch {
          // not an entry (a stray log line) — ignore
        }
      },
    });
  }
}

/** go-ios's "the Trust dialog is still up" pairing failure (v1.3.2 wording, and the lockdown error name). */
export function isPairingDialogPending(message: string): boolean {
  return /accept the PairingDialog|PairingDialogResponsePending/i.test(message);
}

/** Parse a command's stdout as JSON, tolerating leading noise by falling back to the last line. */
export function parseJsonOutput<T>(stdout: string, label: string): T {
  const text = stdout.trim();
  if (!text) throw new GoIosError(`${label} produced no output`, 'UNKNOWN');
  try {
    return JSON.parse(text) as T;
  } catch {
    const lastLine = text.split(/\r?\n/).filter((l) => l.trim()).pop() ?? '';
    try {
      return JSON.parse(lastLine) as T;
    } catch {
      throw new GoIosError(`${label} did not return JSON: ${text.slice(0, 200)}`, 'UNKNOWN');
    }
  }
}
