import { spawn as nodeSpawn, type ChildProcess } from 'child_process';
import readline from 'readline';
import { createLoggers } from '../../logs';

const { log } = createLoggers('ios-hid');

/**
 * Touch over HID: tools/ios-hid (darkride-ios-hid), one long-running process
 * per device, holding a go-ios DigitizerSession open. That drives the touch
 * screen and buttons through CoreDevice's Indigo service, with no
 * WebDriverAgent and no signing identity.
 *
 * Verified on an iPhone 13 mini on iOS 27.2.1 (2026-12-02), over go-ios's
 * userspace tunnel: tap, edge swipe to home, long press and the home button.
 * A session opens in about 45 ms and each event is sent at once; spawning
 * the go-ios CLI per tap would cost about 1.2 s. Requirements:
 * - iOS 27 or later (older versions do not offer the service).
 * - A developer disk image that provides com.apple.coredevice.hid.indigo:
 *   Xcode 27's does, the image go-ios `image auto` picks does not (see
 *   developer-image.ts).
 * - Touches while the display is asleep are accepted and dropped: press
 *   `lock` to wake it first.
 */

/** Why the helper could not start a session, from its first line. */
export type HidSetupCode =
  | 'HELPER_MISSING'
  | 'USAGE'
  | 'DEVICE_NOT_FOUND'
  | 'NO_TUNNEL'
  | 'SERVICE_MISSING'
  | 'CONNECT_FAILED'
  | 'EXITED'
  | 'TIMEOUT';

export class HidUnavailableError extends Error {
  constructor(message = 'Touch over HID is not available for this device.', readonly code?: HidSetupCode) {
    super(message);
    this.name = 'HidUnavailableError';
  }
}

export class HidSetupError extends HidUnavailableError {
  constructor(message: string, code: HidSetupCode, readonly services: string[] = []) {
    super(message, code);
    this.name = 'HidSetupError';
  }
}

/** Edges a swipe can start a system gesture from (go-ios hid.Edge). */
export type HidEdge = 'none' | 'top' | 'left' | 'bottom' | 'right';

/** One device's open digitizer. Points are normalized: 0..1 in the display's native portrait axes. */
export interface HidSession {
  tap(x: number, y: number): Promise<void>;
  swipe(fromX: number, fromY: number, toX: number, toY: number, ms: number, edge?: HidEdge): Promise<void>;
  press(x: number, y: number, ms: number): Promise<void>;
  /** go-ios button names: home, volumeup, volumedown, lock, cameracontrol, action. */
  button(name: string, holdMs?: number): Promise<void>;
}

/** What the device manager needs from HID. */
export interface HidSessions {
  /** The device's session, starting the helper when none is running. Throws HidUnavailableError. */
  session(udid: string): Promise<HidSession>;
  close(udid: string): void;
  closeAll(): void;
}

export type HidSpawnFn = (file: string, args: string[], opts: { env: NodeJS.ProcessEnv; windowsHide: boolean }) => ChildProcess;

export interface HidClientOptions {
  /** Path to darkride-ios-hid. Throws (HidUnavailableError) when there is none. */
  helper: () => Promise<string>;
  /** GO_IOS_AGENT_HOST / GO_IOS_AGENT_PORT for the helper, the same tunnel agent the go-ios CLI uses. */
  env: () => NodeJS.ProcessEnv;
  spawn?: HidSpawnFn;
  /** How long the helper may take to resolve the device and open the session. */
  readyTimeoutMs?: number;
}

const READY_TIMEOUT_MS = 15_000;
/** Allowed on top of a gesture's own duration before a request counts as hung. */
const REQUEST_SLACK_MS = 10_000;

interface Pending {
  resolve: () => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One running helper. */
class HelperProcess implements HidSession {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private exited: Error | null = null;
  readonly ready: Promise<void>;
  private stderrTail: string[] = [];

  constructor(
    private readonly udid: string,
    private readonly child: ChildProcess,
    readyTimeoutMs: number,
    private readonly onExit: () => void,
  ) {
    let settleReady!: (err?: Error) => void;
    this.ready = new Promise<void>((resolve, reject) => {
      settleReady = (err) => (err ? reject(err) : resolve());
    });
    let readySettled = false;
    const finishReady = (err?: Error) => {
      if (readySettled) return;
      readySettled = true;
      clearTimeout(readyTimer);
      settleReady(err);
    };
    const readyTimer = setTimeout(() => {
      finishReady(new HidSetupError(`The HID helper did not get ready within ${readyTimeoutMs} ms`, 'TIMEOUT'));
      this.kill();
    }, readyTimeoutMs);

    child.stderr?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        this.stderrTail.push(line.trim());
        if (this.stderrTail.length > 20) this.stderrTail.shift();
      }
    });

    const rl = readline.createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.event === 'ready') {
        finishReady();
      } else if (msg.event === 'error') {
        finishReady(new HidSetupError(String(msg.error ?? 'HID helper failed'), (msg.code ?? 'CONNECT_FAILED') as HidSetupCode, msg.services ?? []));
      } else if (msg.event === 'lost') {
        log(`HID session for ${udid} lost: ${msg.error}`);
      } else if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve();
        else p.reject(new Error(`HID ${String(msg.error ?? 'request failed')}`));
      }
    });

    const onGone = (err: Error) => {
      if (this.exited) return;
      this.exited = err;
      finishReady(new HidSetupError(`${err.message}${this.stderrHint()}`, 'EXITED'));
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
      this.onExit();
    };
    child.on('error', (err) => onGone(new Error(`HID helper failed to run: ${err.message}`)));
    // A write racing the helper's exit fails on the pipe: without a listener that error would crash the server.
    child.stdin?.on('error', (err) => onGone(new Error(`HID helper pipe closed: ${err.message}`)));
    child.on('exit', (code, signal) => onGone(new Error(`HID helper exited (${signal ?? `code ${code}`})`)));
  }

  private stderrHint(): string {
    const last = this.stderrTail[this.stderrTail.length - 1];
    return last ? `: ${last}` : '';
  }

  private request(body: Record<string, unknown>, gestureMs = 0): Promise<void> {
    if (this.exited) return Promise.reject(this.exited);
    const stdin = this.child.stdin;
    if (!stdin || !stdin.writable) return Promise.reject(new Error('HID helper is stopping'));
    const id = this.nextId++;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`HID request ${String(body.op)} timed out`));
        // The helper answers in order, so one hung request means it is stuck: start over next time.
        this.kill();
      }, gestureMs + REQUEST_SLACK_MS);
      this.pending.set(id, { resolve, reject, timer });
      stdin.write(`${JSON.stringify({ id, ...body })}\n`);
    });
  }

  tap(x: number, y: number): Promise<void> {
    return this.request({ op: 'tap', x, y });
  }

  swipe(fromX: number, fromY: number, toX: number, toY: number, ms: number, edge: HidEdge = 'none'): Promise<void> {
    return this.request({ op: 'swipe', x: fromX, y: fromY, toX, toY, ms: Math.round(ms), edge }, ms);
  }

  press(x: number, y: number, ms: number): Promise<void> {
    return this.request({ op: 'press', x, y, ms: Math.round(ms) }, ms);
  }

  button(name: string, holdMs = 0): Promise<void> {
    return this.request({ op: 'button', name, ms: Math.round(holdMs) }, holdMs + 1_000);
  }

  kill(): void {
    if (this.exited) return;
    try {
      this.child.stdin?.end();
      this.child.kill();
    } catch {
      // already gone
    }
  }
}

export class HidClient implements HidSessions {
  private helpers = new Map<string, HelperProcess>();
  private starting = new Map<string, Promise<HelperProcess>>();
  /** Bumped by close/closeAll, so a start still in flight kills its helper instead of keeping it. */
  private generation = new Map<string, number>();
  private readonly spawnFn: HidSpawnFn;

  constructor(private readonly opts: HidClientOptions) {
    this.spawnFn = opts.spawn ?? ((file, args, o) => nodeSpawn(file, args, { ...o, stdio: ['pipe', 'pipe', 'pipe'] }));
  }

  async session(udid: string): Promise<HidSession> {
    const running = this.helpers.get(udid);
    if (running) return running;
    let start = this.starting.get(udid);
    if (!start) {
      start = this.start(udid).finally(() => this.starting.delete(udid));
      this.starting.set(udid, start);
    }
    return start;
  }

  private async start(udid: string): Promise<HelperProcess> {
    const gen = this.generation.get(udid) ?? 0;
    let file: string;
    try {
      file = await this.opts.helper();
    } catch (err: any) {
      throw err instanceof HidUnavailableError ? err : new HidSetupError(String(err?.message ?? err), 'HELPER_MISSING');
    }
    const child = this.spawnFn(file, [`--udid=${udid}`], { env: this.opts.env(), windowsHide: true });
    const helper = new HelperProcess(udid, child, this.opts.readyTimeoutMs ?? READY_TIMEOUT_MS, () => {
      if (this.helpers.get(udid) === helper) this.helpers.delete(udid);
    });
    try {
      await helper.ready;
    } catch (err) {
      helper.kill();
      throw err;
    }
    if ((this.generation.get(udid) ?? 0) !== gen) {
      helper.kill();
      throw new HidUnavailableError('The HID session was closed while it was starting.');
    }
    this.helpers.set(udid, helper);
    log(`HID session open for ${udid}`);
    return helper;
  }

  close(udid: string): void {
    this.generation.set(udid, (this.generation.get(udid) ?? 0) + 1);
    this.helpers.get(udid)?.kill();
    this.helpers.delete(udid);
  }

  closeAll(): void {
    for (const udid of new Set([...this.helpers.keys(), ...this.starting.keys()])) this.close(udid);
  }
}
