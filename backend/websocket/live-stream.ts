import { spawn, ChildProcess } from 'child_process';
import { adb, adbGlobal, adbShell, isDeviceSerial, shQuote, toInt } from '../services/adb-exec';
import { statSync } from 'fs';
import { randomUUID } from 'crypto';
import { createConnection, createServer, Socket } from 'net';
import type { WebSocket } from 'ws';
import { onSocketScopesChanged, registerWebsocketEndpoint } from './handlers';
import { scopeMatches } from '../auth/scope-matcher';
import { runOutsideCaller } from '../auth/request-caller';
import { DeviceManager } from '../services/device-manager';
import type { IosDeviceManager, ScreenStreamHandle } from '../services/ios-device-manager';
import { ensureMinicap, ensureMinitouch, getScrcpyServerJar, SCRCPY_VERSION } from '../services/vendor-manager';
import { createLoggers } from '../logs';
import { StreamBroadcaster } from './h264/stream-broadcaster';
import { ScrcpyVideoFramer } from './h264/scrcpy-framer';
import { newAdapterState, onReset, onTick, bitrateForTier, AdapterState } from './h264/bitrate-adapter';
import { KeyframeCoordinator } from './h264/keyframe-coordinator';
import { ControlChannel, type HeldPointers, type InputStateReason } from './h264/control-channel';
import { validateInputEvent, MAX_EVENTS_PER_MESSAGE } from './h264/input-events';
import { GestureTracker, type LiveGesture } from '../services/ios/live-gesture';


const { log, error } = createLoggers('live-stream');

/**
 * Kill a process on-device by name and wait until it's actually gone.
 * Uses multiple kill strategies for reliability across Android versions,
 * then polls `pidof` until the process is confirmed dead.
 */
async function killDeviceProcess(deviceId: string, name: string, timeoutMs = 3000): Promise<void> {
  // Use multiple kill strategies — pkill/killall/pgrep behave differently
  // across Android versions and busybox builds.
  // Also try with su for processes started as root (e.g. minitouch via su -c
  // on rooted devices) — the shell user can't signal root-owned processes.
  await Promise.all([
    adbShell(deviceId, `pkill -9 -f ${name}`, { timeout: 3000 }).catch(() => {}),
    adbShell(deviceId, `killall -9 ${name}`, { timeout: 3000 }).catch(() => {}),
    adbShell(deviceId, `su -c 'pkill -9 -f ${name}'`, { timeout: 3000 }).catch(() => {}),
    adbShell(deviceId, `su -c 'killall -9 ${name}'`, { timeout: 3000 }).catch(() => {}),
  ]);

  // Poll until process is gone. `pidof` is the most portable check
  // across Android devices (works even when pgrep is missing/broken).
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { stdout } = await adbShell(deviceId, `pidof ${name}`, { timeout: 2000 });
      const pid = stdout.trim();
      if (!pid) break;
      // Still alive — try root kill by PID as last resort
      await adbShell(deviceId, `su -c 'kill -9 ${pid}'`, { timeout: 2000 }).catch(() => {});
    } catch {
      // pidof returns exit code 1 when no processes match — process is gone
      break;
    }
    await new Promise(r => setTimeout(r, 100));
  }
}

/**
 * Push a local file to the device only if the remote file doesn't already
 * exist or has a different size. Saves 1-3 seconds per binary on each
 * stream start by skipping redundant adb push calls.
 */
async function pushIfNeeded(deviceId: string, localPath: string, remotePath: string): Promise<boolean> {
  try {
    const localSize = statSync(localPath).size;
    const { stdout } = await adbShell(
      deviceId, `stat -c %s ${remotePath}`,
      { timeout: 3000 },
    );
    const remoteSize = parseInt(stdout.trim(), 10);
    if (remoteSize === localSize) {
      log(`Skipping push — ${remotePath} already exists on ${deviceId} (${localSize} bytes)`);
      return false;
    }
  } catch {
    // File doesn't exist on device or stat failed — push needed
  }
  await adb(deviceId, ['push', localPath, remotePath]);
  return true;
}

// Port range for minicap/minitouch forwarding
/**
 * How long opening an iOS live view waits for WebDriverAgent before showing
 * the read-only view. The start continues in the background.
 */
const IOS_VIEW_WDA_WAIT_MS = 10_000;

const STREAM_PORT_START = 9200;
const STREAM_PORT_END = 9399;
let nextPort = STREAM_PORT_START;

/**
 * Cap scrcpy's capture/encode rate. High-refresh devices (the Pixel 7 Pro here
 * is 120 Hz) burst to 100+ fps under motion, which (a) overruns a ~60 Hz client
 * — frames pile up in the decoder queue and latency climbs to seconds — and
 * (b) keeps the device's display-capture + H.264 encoder pinned, which on this
 * hardware correlates with the ADB/USB link degrading (ingest sagging to a few
 * fps) and occasionally dropping the device off the bus entirely.
 *
 * 30 fps is smooth for device viewing/control, halves the encode + USB + client
 * decode load versus 60, and trades peak fluidity for stability. Raise back to
 * 60 on a setup with a rock-solid USB connection and a fast client.
 */
const SCRCPY_MAX_FPS = 30;

/**
 * GOP length in seconds — how often scrcpy's encoder emits a full IDR keyframe.
 * IDRs are large and expensive; forcing one every 2s hammered the Pixel 7 Pro's
 * Exynos encoder under sustained heavy motion, stalling its output to ~0 fps for
 * seconds (a multi-second on-screen freeze that repeated as long as the motion
 * lasted). A longer GOP lets the encoder spend its budget on the motion instead
 * of frequent keyframes. Late-joining viewers no longer need a short GOP: we
 * send an on-demand RESET_VIDEO (IDR) when a viewer joins, so they still get a
 * decodable frame immediately without paying the keyframe cost stream-wide.
 */
const SCRCPY_IFRAME_INTERVAL_S = 10;

/**
 * Cap the encoded frame's longer/– shorter dimension. The Pixel 7 Pro's Exynos
 * H.264 encoder saturates at full 1080-wide resolution under sustained heavy
 * motion, stalling its output for seconds. Encoding fewer pixels frees encoder
 * headroom; 900 keeps the device screen crisp while cutting ~30% of the pixel
 * load versus 1080. Raise toward 1080 on devices whose encoder keeps up.
 */
const SCRCPY_MAX_SIZE = 900;

/**
 * Minimum spacing between RESET_VIDEO writes to scrcpy (keyframe-coordinator
 * rate limit). On scrcpy 3.3.4 / Android 16 a RESET_VIDEO triggers a full
 * "Video capture reset" that takes ~2s and briefly stalls the encoder — it is
 * NOT the cheap "emit one IDR" it was on older builds. At the old 500ms limit,
 * a client whose watchdog fired repeatedly during a momentary encoder dip could
 * stack capture resets faster than the device recovered, spiralling into a hard
 * multi-second freeze (each reset re-starved the viewer → another reset). 3s
 * spacing keeps a single recovery keyframe useful while making that spiral
 * impossible — resets can never outpace the device's own reset-recovery time.
 */
const KEYFRAME_MIN_INTERVAL_MS = 3000;

/**
 * Auto bitrate up-step opportunistically raises quality after a healthy window,
 * but bitrate can only change by respawning scrcpy — a multi-second dropout
 * every ~90s. Disabled for seamlessness: the stream holds its tier and only
 * ever steps *down* on real congestion (which is a genuine recovery, not
 * gratuitous). Users can still pin a higher tier manually. */
const AUTO_BITRATE_UPSTEP = false;

/**
 * Poll interval for the adb-screencap fallback stream. ADB exec-out
 * round-trips ~200-500ms; 500ms (2fps) gives headroom without saturating
 * the ADB channel.
 */
const POLL_FALLBACK_INTERVAL_MS = 500;

/** Check if a TCP port is free by attempting to listen on it. */
function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

/** Allocate the next free port in the range, probing to skip ports in use. */
async function allocatePort(): Promise<number> {
  const start = nextPort;
  do {
    const port = nextPort;
    nextPort++;
    if (nextPort > STREAM_PORT_END) {
      nextPort = STREAM_PORT_START;
    }
    if (await isPortFree(port)) {
      return port;
    }
    log(`Port ${port} in use, skipping`);
  } while (nextPort !== start);
  throw new Error('No free ports available in stream port range');
}

/**
 * Parse the minicap banner (24 bytes).
 * Banner format:
 *   version (1 byte), length (1 byte), pid (4 bytes LE),
 *   realWidth (4 bytes LE), realHeight (4 bytes LE),
 *   virtualWidth (4 bytes LE), virtualHeight (4 bytes LE),
 *   orientation (1 byte), quirks (1 byte)
 */
export interface MinicapBanner {
  version: number;
  length: number;
  pid: number;
  realWidth: number;
  realHeight: number;
  virtualWidth: number;
  virtualHeight: number;
  orientation: number;
  quirks: number;
}

export function parseMinicapBanner(data: Buffer): MinicapBanner | null {
  if (data.length < 24) return null;
  return {
    version: data.readUInt8(0),
    length: data.readUInt8(1),
    pid: data.readUInt32LE(2),
    realWidth: data.readUInt32LE(6),
    realHeight: data.readUInt32LE(10),
    virtualWidth: data.readUInt32LE(14),
    virtualHeight: data.readUInt32LE(18),
    orientation: data.readUInt8(22),
    quirks: data.readUInt8(23),
  };
}

/**
 * Build a minitouch command string for a given touch event.
 * Minitouch protocol:
 *   d <contact> <x> <y> <pressure>\n  (finger down)
 *   m <contact> <x> <y> <pressure>\n  (finger move)
 *   u <contact>\n                      (finger up)
 *   c\n                                (commit)
 */
export function buildMinitouchCommand(
  eventType: 'down' | 'move' | 'up',
  x: number,
  y: number,
  contact: number = 0,
  pressure: number = 50,
): string {
  switch (eventType) {
    case 'down':
      return `d ${contact} ${Math.round(x)} ${Math.round(y)} ${pressure}\nc\n`;
    case 'move':
      return `m ${contact} ${Math.round(x)} ${Math.round(y)} ${pressure}\nc\n`;
    case 'up':
      return `u ${contact}\nc\n`;
  }
}

/**
 * Translate browser coordinates (0-1 normalized) to device coordinates.
 */
export function translateCoordinates(
  browserX: number,
  browserY: number,
  deviceWidth: number,
  deviceHeight: number,
): { x: number; y: number } {
  return {
    x: Math.round(browserX * deviceWidth),
    y: Math.round(browserY * deviceHeight),
  };
}

/**
 * A canvas-drag gesture being streamed to the device via a persistent
 * `adb shell` as `input motionevent` lines. This is the touch path for
 * non-rooted Android 12+ devices, where minitouch cannot open /dev/input
 * (SELinux denies the shell domain). The `input` command spawns a JVM per
 * call (~70ms), so we (a) hold one shell open per gesture to avoid the adb
 * round-trip, and (b) throttle MOVE events to `MIN_MOVE_INTERVAL_MS` and only
 * send the latest coordinate, so slow `input` calls can't queue up unbounded.
 */
interface AdbGesture {
  deviceId: string;
  proc: ChildProcess;
  lastMoveAt: number;
  pendingMove: { x: number; y: number } | null;
  moveTimer: NodeJS.Timeout | null;
  lastX: number;
  lastY: number;
  /** Last two raw (unthrottled) move samples, for release-velocity → fling. */
  samples: { x: number; y: number; t: number }[];
}

/** Min spacing between MOVE motionevents; the on-device `input` JVM costs
 *  ~70ms, so faster than this just backs up. ~14 moves/s — steppy but scrolls
 *  and follows direction changes (minitouch is smoother but needs root here). */
const MIN_MOVE_INTERVAL_MS = 70;
/** Release speed (device px/s) above which we inject a fling on `up`. */
const FLING_MIN_SPEED = 1200;

/** Start a persistent adb shell for a drag gesture and send the initial DOWN. */
function startAdbGesture(deviceId: string, x: number, y: number): AdbGesture {
  const proc = spawn('adb', ['-s', deviceId, 'shell']);
  proc.on('error', (err) => error(`adb gesture shell error for ${deviceId}: ${err.message}`));
  const g: AdbGesture = {
    deviceId, proc, lastMoveAt: 0, pendingMove: null, moveTimer: null,
    lastX: x, lastY: y, samples: [{ x, y, t: Date.now() }],
  };
  writeMotionEvent(g, 'DOWN', x, y);
  return g;
}

/** Throttled MOVE: coalesce to the latest coordinate, emit at most one per
 *  MIN_MOVE_INTERVAL_MS so slow on-device `input` calls don't queue. Every raw
 *  sample is recorded (for release velocity) even when the wire event is
 *  throttled away. */
function feedAdbGesture(g: AdbGesture, x: number, y: number): void {
  g.samples.push({ x, y, t: Date.now() });
  if (g.samples.length > 4) g.samples.shift();
  g.pendingMove = { x, y };
  const since = Date.now() - g.lastMoveAt;
  if (since >= MIN_MOVE_INTERVAL_MS) {
    flushAdbMove(g);
  } else if (!g.moveTimer) {
    g.moveTimer = setTimeout(() => { g.moveTimer = null; flushAdbMove(g); }, MIN_MOVE_INTERVAL_MS - since);
  }
}

function flushAdbMove(g: AdbGesture): void {
  if (!g.pendingMove) return;
  const { x, y } = g.pendingMove;
  g.pendingMove = null;
  g.lastMoveAt = Date.now();
  writeMotionEvent(g, 'MOVE', x, y);
}

/**
 * End the gesture. If the finger was moving fast at release, inject a fling:
 * our throttled MOVE stream flattens the release velocity so Android never
 * sees a flick, so we replay the recent motion vector as a short, fast
 * `input swipe` (confirmed on-device to trigger momentum). A slow/precise drag
 * just gets a plain UP so it settles exactly where released.
 */
function endAdbGesture(g: AdbGesture, x: number, y: number): void {
  if (g.moveTimer) { clearTimeout(g.moveTimer); g.moveTimer = null; }
  const upX = Number.isFinite(x) ? x : g.lastX;
  const upY = Number.isFinite(y) ? y : g.lastY;

  // Release velocity from the last two raw samples.
  const s = g.samples;
  let speed = 0, vx = 0, vy = 0;
  if (s.length >= 2) {
    const a = s[s.length - 2], b = s[s.length - 1];
    const dt = Math.max(1, b.t - a.t) / 1000;
    vx = (b.x - a.x) / dt; vy = (b.y - a.y) / dt;
    speed = Math.hypot(vx, vy);
  }
  const willFling = speed >= FLING_MIN_SPEED;
  log(`adb gesture release ${g.deviceId}: speed=${Math.round(speed)}px/s fling=${willFling}`);

  // End the drag contact cleanly.
  writeMotionEvent(g, 'UP', upX, upY);
  try { g.proc.stdin?.end('exit\n'); } catch { /* closing */ }

  // Fling: injected `input motionevent` MOVEs run ~70ms apart (JVM spawn per
  // call), so Android's velocity tracker never sees a fast flick from them — it
  // only flings from the native `input swipe` primitive (confirmed on-device).
  // So on a fast release, throw a short `input swipe` along the release vector.
  // The drag scroll already positioned the content; this swipe adds momentum
  // from where the finger lifted. Slow/precise drags skip it and settle exactly.
  if (willFling) {
    const throwMs = 50; // short = fast = Android reads it as a flick
    const endX = Math.round(upX + vx * 0.10);
    const endY = Math.round(upY + vy * 0.10);
    adbShell(
      g.deviceId, `input swipe ${toInt(upX, -100_000, 100_000, 0)} ${toInt(upY, -100_000, 100_000, 0)} ${toInt(endX, -100_000, 100_000, 0)} ${toInt(endY, -100_000, 100_000, 0)} ${throwMs}`,
      { timeout: 5000 },
    ).catch((err: any) => error(`ADB fling swipe failed for ${g.deviceId}: ${err.message}`));
  }
}

function writeMotionEvent(g: AdbGesture, action: 'DOWN' | 'MOVE' | 'UP', x: number, y: number): void {
  g.lastX = x; g.lastY = y;
  try { g.proc.stdin?.write(`input motionevent ${action} ${Math.round(x)} ${Math.round(y)}\n`); }
  catch { /* shell gone — gesture aborted */ }
}

export interface DeviceStream {
  deviceId: string;
  minicapProcess: ChildProcess | null;
  minicapSocket: Socket | null;
  minitouchProcess: ChildProcess | null;
  minitouchSocket: Socket | null;
  scrcpyProcess: ChildProcess | null;
  broadcaster: StreamBroadcaster | null;
  /** True once the current scrcpy capture has produced >=1 H.264 frame.
   *  Reset to false on every (re)attach of the scrcpy pipeline. Used to gate
   *  the join-time RESET_VIDEO: scrcpy 3.3.4 throws an NPE (null
   *  SurfaceCapture.CaptureListener) and dies if a RESET_VIDEO arrives before
   *  capture is live. A fresh start emits its own initial IDR anyway. */
  captureReady: boolean;
  /** Persistent `adb shell` for streaming a canvas-drag gesture as
   *  `input motionevent` DOWN/MOVE/UP lines, used when minitouch is
   *  unavailable (non-rooted Android 12+ where SELinux blocks the shell
   *  domain from /dev/input). One shell per in-progress gesture keeps latency
   *  to the ~70ms `input` JVM spawn instead of a full adb round-trip per event.
   *  See startAdbGesture / feedAdbGesture / endAdbGesture. */
  adbGesture: AdbGesture | null;
  scrcpyPort: number;
  hasLiveVideo: boolean;
  screenWidth: number;
  screenHeight: number;
  viewers: Map<string, WebSocket>;
  registeredSocketHandlers: Set<WebSocket>;
  banner: MinicapBanner | null;
  minicapPort: number;
  minitouchPort: number;
  buffer: Buffer;
  readingBanner: boolean;
  frameSize: number;
  frameData: Buffer | null;
  framePos: number;
  pausedViewers: Set<string>;
  scrcpyRestartCount: number;
  scrcpyLastStartAt: number;
  pollTimer: NodeJS.Timeout | null;
  bitrateState: AdapterState;
  bitrateUpstepTimer: ReturnType<typeof setInterval> | null;
  /** True between triggerStreamReset() and the next attachScrcpyH264Pipeline.
   *  Prevents the scrcpy exit handler from misinterpreting a controlled
   *  restart as a crash and switching to polling. */
  intentionalRestart: boolean;
  /** When non-null, pins the bitrate to this tier and disables auto-upstep. */
  manualTier: number | null;
  /** Second TCP socket to scrcpy for control messages. Opened immediately
   *  after the video socket connects (when scrcpy is spawned with
   *  control=true). Null while disconnected; written to with a single byte
   *  per RESET_VIDEO request. */
  scrcpyControlSocket: Socket | null;
  /** Per-stream keyframe-request rate-limiter. Coalesces bursts of requests
   *  from one or more viewers into at most one scrcpy write per 500ms. */
  keyframeCoordinator: KeyframeCoordinator;
  /** Write path for input and RESET_VIDEO on the scrcpy control socket; owns
   *  the input state reported to viewers as device-input-state. */
  controlChannel: ControlChannel;
  /** What the viewers decode: scrcpy H.264, JPEG frames (minicap or adb
   *  polling), or nothing yet. Set at start; changed only by a fall back to
   *  polling. */
  videoKind: 'h264' | 'jpeg' | 'none';
  /** Bumped on every scrcpy pipeline (re)attach. A first-frame callback from
   *  an older run compares unequal and is ignored. */
  scrcpyGeneration: number;
  /** Diagnostic counters for keyframe-request flow. Logged on stream stop. */
  keyframeStats: {
    requestsReceived: number;
    requestsSent: number;
    requestsCoalesced: number;
    lastReason: 'gap' | 'decode-error' | 'watchdog' | null;
  };
}

const activeStreams = new Map<string, DeviceStream>();
const pendingStarts = new Map<string, Promise<DeviceStream>>();

// ---- iOS WDA-based streaming (screenshot polling) ----

interface IosStream {
  deviceId: string;
  viewers: Map<string, WebSocket>;
  registeredSocketHandlers: Set<WebSocket>;
  pausedViewers: Set<string>;
  pollTimer: ReturnType<typeof setInterval> | null;
  screenWidth: number;
  screenHeight: number;
  /** The opt-in `ios screenshot --stream` feed, when running. */
  fast: ScreenStreamHandle | null;
  /** When the fast feed last delivered a frame; polling pauses while it is fresh. */
  lastFastFrameAt: number;
  /** Each viewer socket's drag in progress: iOS gets the whole gesture on release (see live-gesture.ts). */
  gestures: Map<WebSocket, GestureTracker>;
  /** Why touch is off while screenWidth is 0, for the viewers. */
  touchReason: string | null;
}

/** While the fast feed delivered a frame this recently, screenshot polling stays idle. */
const IOS_FAST_FRAME_FRESH_MS = 3000;
/** Skip a frame for a viewer whose socket already holds this much unsent data. */
const IOS_FRAME_BACKPRESSURE_BYTES = 4 * 1024 * 1024;

const activeIosStreams = new Map<string, IosStream>();
let _iosDeviceManagerRef: IosDeviceManager | null = null;

function startIosStream(deviceId: string): IosStream {
  const stream: IosStream = {
    deviceId,
    viewers: new Map(),
    registeredSocketHandlers: new Set(),
    pausedViewers: new Set(),
    pollTimer: null,
    screenWidth: 0,
    screenHeight: 0,
    fast: null,
    lastFastFrameAt: 0,
    gestures: new Map(),
    touchReason: null,
  };

  // Poll screenshots and broadcast to viewers. WebDriverAgent when it is up
  // (~5 fps), otherwise the device's native screenshot service, which is
  // slower, so a capture still in flight skips the next tick instead of
  // queueing behind it.
  const pollInterval = 200;
  const MAX_CONSECUTIVE_FAILURES = 10;
  let inFlight = false;
  let consecutiveFailures = 0;
  let lastError = '';
  const notifyViewers = (payload: object): void => {
    const text = JSON.stringify(payload);
    for (const [, ws] of stream.viewers) {
      if (ws.readyState === 1) ws.send(text);
    }
  };

  // WebDriverAgent can come up after the viewer was told 0x0 (its start
  // outlives the live view's wait). Until it does, touches are dropped; every
  // ~2 s ask again, and once it answers, re-announce the stream with the point
  // size so viewers scale their clicks correctly.
  const SIZE_PROBE_EVERY_TICKS = 10;
  let ticksSinceSizeProbe = 0;
  let sizeProbe: Promise<void> | null = null;
  const probeScreenSize = (): void => {
    if (stream.screenWidth > 0 || sizeProbe || !_iosDeviceManagerRef) return;
    if (++ticksSinceSizeProbe < SIZE_PROBE_EVERY_TICKS) return;
    ticksSinceSizeProbe = 0;
    sizeProbe = _iosDeviceManagerRef.wdaWindowSize(deviceId)
      .then((size) => {
        if (!(size.width > 0 && size.height > 0) || activeIosStreams.get(deviceId) !== stream) return;
        stream.screenWidth = size.width;
        stream.screenHeight = size.height;
        log(`WebDriverAgent is up for ${deviceId}: touch input enabled (${size.width}x${size.height} pt)`);
        stream.touchReason = null;
        for (const [, ws] of stream.viewers) {
          if (ws.readyState === 1) {
            sendIosStarted(ws, deviceId, size.width, size.height);
            sendIosTouchState(ws, stream);
          }
        }
      })
      .catch(() => { /* still not running */ })
      .finally(() => { sizeProbe = null; });
  };

  // Started from the first tick that has a viewer, so a failure to start
  // reaches someone, and nothing runs for a stream nobody watches.
  let fastFeedTried = false;

  stream.pollTimer = setInterval(async () => {
    if (!_iosDeviceManagerRef || stream.viewers.size === 0) return;
    if (!fastFeedTried) {
      fastFeedTried = true;
      if (_iosDeviceManagerRef.fastStreamEnabled()) {
        void startIosFastFeed(stream, notifyViewers);
        return;
      }
    }
    probeScreenSize();
    // The fast feed is delivering: no need to poll.
    if (Date.now() - stream.lastFastFrameAt < IOS_FAST_FRAME_FRESH_MS) return;
    if (inFlight) return;
    inFlight = true;
    try {
      const { image } = await _iosDeviceManagerRef.screenshotWithFallback(deviceId);
      consecutiveFailures = 0;
      lastError = '';
      if (!image) return;

      const msg = JSON.stringify({
        type: 'device-frame',
        deviceId,
        frame: image,
        timestamp: Date.now(),
      });

      for (const [viewerId, ws] of stream.viewers) {
        if (stream.pausedViewers.has(viewerId)) continue;
        if (ws.readyState === 1) { // OPEN
          ws.send(msg);
        }
      }
    } catch (err: any) {
      consecutiveFailures++;
      const message = err?.message ?? String(err);
      // Say what is wrong once per distinct problem, not once per tick.
      if (message !== lastError) {
        lastError = message;
        error(`iOS screen capture failed for ${deviceId}: ${message}`);
        notifyViewers({ type: 'error', error: `Screen capture failed: ${message}` });
      }
      if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        notifyViewers({ type: 'error', error: 'Screen capture keeps failing — stream stopped.' });
        stopIosStream(deviceId);
      }
    } finally {
      inFlight = false;
    }
  }, pollInterval);

  activeIosStreams.set(deviceId, stream);
  log(`iOS stream started for ${deviceId} (screenshot polling, up to ${1000 / pollInterval} fps)`);
  return stream;
}

/**
 * The opt-in fast feed: one long-lived `ios screenshot --stream` instead of a
 * screenshot per poll. Polling stays as the fallback: it pauses while the
 * feed delivers and resumes if the feed ends or stalls.
 */
async function startIosFastFeed(stream: IosStream, notifyViewers: (payload: object) => void): Promise<void> {
  const mgr = _iosDeviceManagerRef;
  if (!mgr) return;
  const { deviceId } = stream;
  const live = (): boolean => activeIosStreams.get(deviceId) === stream;
  try {
    const handle = await mgr.startScreenStream(
      deviceId,
      (image, format) => {
        if (!live()) return;
        if (format === 'jpeg') stream.lastFastFrameAt = Date.now();
        const msg = JSON.stringify({ type: 'device-frame', deviceId, frame: image.toString('base64'), timestamp: Date.now() });
        for (const [viewerId, ws] of stream.viewers) {
          if (stream.pausedViewers.has(viewerId) || ws.readyState !== 1) continue;
          // A slow viewer skips frames rather than queueing them.
          const buffered = (ws as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0;
          if (buffered > IOS_FRAME_BACKPRESSURE_BYTES) continue;
          ws.send(msg);
        }
      },
      (reason) => {
        if (stream.fast) stream.fast = null;
        stream.lastFastFrameAt = 0;
        if (live()) notifyViewers({ type: 'error', error: `Fast iOS stream stopped (${reason}); using screenshots` });
      },
    );
    if (!live()) { handle.stop(); return; }
    stream.fast = handle;
    log(`iOS fast stream on for ${deviceId}`);
  } catch (err: any) {
    const message = err?.message ?? String(err);
    error(`iOS fast stream could not start for ${deviceId}: ${message}`);
    if (live()) notifyViewers({ type: 'error', error: `Fast iOS stream unavailable (${message}); using screenshots` });
  }
}

/** Test hook: stop an iOS stream directly. */
export function __stopIosStreamForTest(deviceId: string): void {
  stopIosStream(deviceId);
}

function stopIosStream(deviceId: string): void {
  const stream = activeIosStreams.get(deviceId);
  if (!stream) return;
  if (stream.pollTimer) clearInterval(stream.pollTimer);
  activeIosStreams.delete(deviceId);
  stream.fast?.stop();
  stream.fast = null;
  log(`iOS stream stopped for ${deviceId}`);
}

// --- Performance caches (persist across stream stop/start cycles) ---

/** Cached device properties to avoid redundant ADB shell calls. */
export interface DeviceProperties {
  arch: string;
  apiLevel: number;
  screenWidth: number;
  screenHeight: number;
  binariesPushed: boolean;
}

const devicePropsCache = new Map<string, DeviceProperties>();

/** Persistent port allocations per device (survive stream stop for reuse). */
const allocatedPorts = new Map<string, { minicap?: number; minitouch?: number; scrcpy?: number }>();

/** Devices that have had a stream stopped — controls whether killDeviceProcess runs on next start. */
const previouslyStreamed = new Set<string>();

/**
 * Get all device properties in a single call (or from cache).
 * Runs arch, apiLevel, and screen size ADB calls in parallel on cache miss.
 */
async function getDeviceProperties(deviceId: string): Promise<DeviceProperties> {
  const cached = devicePropsCache.get(deviceId);
  if (cached) return cached;

  const [archResult, apiResult, screenResult] = await Promise.all([
    adbShell(deviceId, `getprop ro.product.cpu.abi`),
    adbShell(deviceId, `getprop ro.build.version.sdk`),
    adbShell(deviceId, `wm size`),
  ]);

  const arch = archResult.stdout.trim();
  const apiLevel = parseInt(apiResult.stdout.trim(), 10);
  const match = screenResult.stdout.match(/(\d+)x(\d+)/);
  if (!match) throw new Error('Could not determine screen size');

  const props: DeviceProperties = {
    arch,
    apiLevel,
    screenWidth: parseInt(match[1], 10),
    screenHeight: parseInt(match[2], 10),
    binariesPushed: false,
  };

  devicePropsCache.set(deviceId, props);
  return props;
}

/**
 * Get a cached port or allocate a new one for a device+process type.
 * Returns the port and whether a new ADB forward is needed.
 */
async function getOrAllocatePort(deviceId: string, type: 'minicap' | 'minitouch' | 'scrcpy'): Promise<{ port: number; isNew: boolean }> {
  let ports = allocatedPorts.get(deviceId);
  if (!ports) {
    ports = {};
    allocatedPorts.set(deviceId, ports);
  }
  if (ports[type] != null) {
    return { port: ports[type]!, isNew: false };
  }
  const port = await allocatePort();
  ports[type] = port;
  return { port, isNew: true };
}

/**
 * Clear all cached state for a device (call on device disconnect).
 */
function clearDeviceStreamCache(deviceId: string): void {
  devicePropsCache.delete(deviceId);
  const ports = allocatedPorts.get(deviceId);
  if (ports) {
    // Clean up any lingering ADB forwards
    if (ports.minicap) adb(deviceId, ['forward', '--remove', `tcp:${ports.minicap}`]).catch(() => {});
    if (ports.minitouch) adb(deviceId, ['forward', '--remove', `tcp:${ports.minitouch}`]).catch(() => {});
    if (ports.scrcpy) adb(deviceId, ['forward', '--remove', `tcp:${ports.scrcpy}`]).catch(() => {});
    allocatedPorts.delete(deviceId);
  }
  previouslyStreamed.delete(deviceId);
}

/**
 * Start minitouch for a device. Returns true if minitouch is operational.
 * On non-rooted devices, minitouch may fail if /dev/input/event* nodes
 * are not accessible — the caller should fall back to ADB input commands.
 * When the device is rooted, minitouch is run via `su -c`.
 */
async function startMinitouch(deviceId: string, stream: DeviceStream, props: DeviceProperties, isRooted: boolean = false): Promise<boolean> {
  try {
    // Only kill leftover minitouch if a previous stream was stopped for this device.
    // On first start (cold boot), skip — saves 200-500ms. Boot cleanup handles stale processes.
    if (previouslyStreamed.has(deviceId)) {
      await killDeviceProcess(deviceId, 'minitouch');
    }

    const minitouchPath = await ensureMinitouch(props.arch);

    if (!props.binariesPushed) {
      const pushed = await pushIfNeeded(deviceId, minitouchPath, '/data/local/tmp/minitouch');
      if (pushed) {
        await adbShell(deviceId, `chmod 755 /data/local/tmp/minitouch`);
      }
    }

    const shellCmd = isRooted
      ? "su -c '/data/local/tmp/minitouch'"
      : '/data/local/tmp/minitouch';

    const minitouchProcess = spawn('adb', [
      '-s', deviceId, 'shell', shellCmd,
    ]);

    minitouchProcess.stderr?.on('data', (data) => {
      log(`minitouch [${deviceId}]: ${data.toString().trim()}`);
    });

    // Wait for minitouch to start or crash (same pattern as tryStartMinicap)
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => {
        minitouchProcess.on('exit', (code) => {
          error(`minitouch exited early with code ${code} for ${deviceId}`);
          resolve(true);
        });
      }),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);

    if (exited) {
      log(`minitouch unavailable for ${deviceId} (likely /dev/input permission denied) — will use ADB input fallback`);
      return false;
    }

    // Re-establish forward — remove stale entry then create fresh
    const { port: minitouchPort } = await getOrAllocatePort(deviceId, 'minitouch');
    // Remove both by port and by abstract name (either could be stale)
    await adb(deviceId, ['forward', '--remove', `tcp:${minitouchPort}`]).catch(() => {});
    await adbGlobal(['forward', '--remove', `tcp:${minitouchPort}`]).catch(() => {});
    await adb(deviceId, ['forward', `tcp:${minitouchPort}`, 'localabstract:minitouch']);

    stream.minitouchProcess = minitouchProcess;
    stream.minitouchPort = minitouchPort;

    stream.minitouchSocket = createConnection(minitouchPort, '127.0.0.1', () => {
      log(`Connected to minitouch socket for device ${deviceId}`);
    });

    stream.minitouchSocket.on('error', (err) => {
      error(`Minitouch socket error for ${deviceId}: ${err.message}`);
    });

    // If minitouch dies after initial startup, clean up the socket
    // so the touch handler falls back to ADB input
    minitouchProcess.on('exit', () => {
      log(`minitouch process exited for ${deviceId} — disabling minitouch socket`);
      stream.minitouchSocket?.destroy();
      stream.minitouchSocket = null;
      stream.minitouchProcess = null;
    });

    return true;
  } catch (err: any) {
    error(`Failed to start minitouch for ${deviceId}: ${err.message}`);
    return false;
  }
}

/**
 * Try to start minicap for a device. Returns true if successful, false otherwise.
 * Minicap is known to fail on Android 11+ (API 30+) due to ABI incompatibilities.
 */
async function tryStartMinicap(deviceId: string, stream: DeviceStream, props: DeviceProperties): Promise<boolean> {
  try {
    // Minicap's native .so is incompatible with API 33+ — prebuilt libs only go
    // up to API 32 and the linker will fail with "cannot locate symbol" errors.
    // Skip entirely and let the caller fall back to scrcpy.
    if (props.apiLevel >= 33) {
      log(`Skipping minicap for ${deviceId} — API ${props.apiLevel} is unsupported (max API 32)`);
      return false;
    }

    // Only kill leftover minicap if a previous stream was stopped for this device.
    if (previouslyStreamed.has(deviceId)) {
      await killDeviceProcess(deviceId, 'minicap');
    }

    log(`Attempting minicap for ${props.arch} (API ${props.apiLevel})`);
    const minicapPaths = await ensureMinicap(props.arch, props.apiLevel);

    if (!props.binariesPushed) {
      const [pushedBin, pushedSo] = await Promise.all([
        pushIfNeeded(deviceId, minicapPaths.binary, '/data/local/tmp/minicap'),
        pushIfNeeded(deviceId, minicapPaths.sharedLib, '/data/local/tmp/minicap.so'),
      ]);
      if (pushedBin) {
        await adbShell(deviceId, `chmod 755 /data/local/tmp/minicap`);
      }
    }

    const sizeStr = `${props.screenWidth}x${props.screenHeight}@${props.screenWidth}x${props.screenHeight}/0`;
    const minicapProcess = spawn('adb', [
      '-s', deviceId, 'shell',
      'LD_LIBRARY_PATH=/data/local/tmp', '/data/local/tmp/minicap',
      '-P', sizeStr,
    ]);

    // Collect stderr to detect linker errors
    let stderrOutput = '';
    minicapProcess.stderr?.on('data', (data) => {
      const msg = data.toString().trim();
      stderrOutput += msg + '\n';
      log(`minicap [${deviceId}]: ${msg}`);
    });

    // Wait for minicap to start (or crash)
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => {
        minicapProcess.on('exit', (code) => {
          error(`minicap exited early with code ${code} for ${deviceId}`);
          resolve(true);
        });
      }),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 500)),
    ]);

    if (exited) {
      // Process crashed (e.g. linker error on API 31+)
      const reason = stderrOutput.includes('CANNOT LINK')
        ? 'ABI incompatibility (minicap does not support this Android version)'
        : `process exited: ${stderrOutput.slice(0, 200)}`;
      error(`Minicap failed for ${deviceId}: ${reason}`);
      return false;
    }

    const { port: minicapPort, isNew: needsForward } = await getOrAllocatePort(deviceId, 'minicap');
    if (needsForward) {
      await adb(deviceId, ['forward', `tcp:${minicapPort}`, 'localabstract:minicap']);
    }

    stream.minicapProcess = minicapProcess;
    stream.minicapPort = minicapPort;

    stream.minicapSocket = createConnection(minicapPort, '127.0.0.1', () => {
      log(`Connected to minicap socket for device ${deviceId}`);
    });

    stream.minicapSocket.on('data', (chunk) => handleMinicapData(stream, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));

    stream.minicapSocket.on('error', (err) => {
      error(`Minicap socket error for ${deviceId}: ${err.message}`);
    });

    attachMinicapExitHandler(deviceId, stream, minicapProcess);

    return true;
  } catch (err: any) {
    error(`Failed to start minicap for ${deviceId}: ${err.message}`);
    return false;
  }
}

/**
 * Broadcast a JPEG frame to all viewers of a stream.
 */
function broadcastFrame(stream: DeviceStream, jpegData: Buffer): void {
  const base64Frame = jpegData.toString('base64');
  const message = JSON.stringify({
    type: 'device-frame',
    deviceId: stream.deviceId,
    frame: base64Frame,
    timestamp: Date.now(),
  });
  const sent = new Set<WebSocket>();
  for (const [viewerId, viewer] of stream.viewers.entries()) {
    if (!sent.has(viewer) && viewer.readyState === 1 && !stream.pausedViewers.has(viewerId)) {
      viewer.send(message);
      sent.add(viewer);
    }
  }
}

/**
 * Capture a single PNG frame via `adb exec-out screencap -p`. No /sdcard
 * round-trip — frame goes straight through stdout. Intended for the
 * polling fallback loop, where 2fps × per-device cost is hot.
 */
async function captureFrameViaAdb(deviceId: string): Promise<Buffer> {
  const { stdout } = await adb(
    deviceId, ['exec-out', 'screencap', '-p'],
    { encoding: 'buffer' as any, maxBuffer: 50 * 1024 * 1024, timeout: 5000 },
  );
  return stdout as unknown as Buffer;
}

/**
 * Start ADB-screencap polling as a last-resort fallback when minicap +
 * scrcpy are unavailable or have died. No-op if `stream.pollTimer` is
 * already set. Tick captures a frame only when at least one viewer is
 * watching, and broadcasts via the existing `device-frame` path.
 */
function startPollingFallback(
  deviceId: string,
  stream: DeviceStream,
): void {
  if (stream.pollTimer) return;
  log(`Starting adb-screencap polling fallback for ${deviceId} @ ${1000 / POLL_FALLBACK_INTERVAL_MS} fps`);
  stream.pollTimer = setInterval(async () => {
    if (stream.viewers.size === 0) return;
    try {
      const frame = await captureFrameViaAdb(deviceId);
      broadcastFrame(stream, frame);
    } catch (err: any) {
      error(`adb polling capture failed for ${deviceId}: ${err.message}`);
    }
  }, POLL_FALLBACK_INTERVAL_MS);
}

/**
 * Attach a persistent exit handler to a minicap child process so that if it
 * dies after startup — while viewers are still watching — the stream
 * transparently switches to adb-screencap polling instead of going black.
 *
 * Only wire this up AFTER startup is confirmed successful; the
 * Promise.race-based handler inside tryStartMinicap is a separate one-shot
 * that resolves the startup decision.
 */
function attachMinicapExitHandler(deviceId: string, stream: DeviceStream, proc: ChildProcess): void {
  proc.on('exit', (code) => {
    log(`minicap exited for ${deviceId} (code ${code})`);
    stream.minicapProcess = null;
    stream.minicapSocket?.destroy();
    stream.minicapSocket = null;
    if (stream.viewers.size > 0 && !stream.pollTimer) {
      log(`minicap died while viewers active on ${deviceId} — switching to adb polling`);
      startPollingFallback(deviceId, stream);
    }
  });
}

/** Null (and destroy) the control socket, then report input as unavailable. */
function markInputUnavailable(stream: DeviceStream, reason: InputStateReason): void {
  const controlSocket = stream.scrcpyControlSocket;
  stream.scrcpyControlSocket = null;
  if (controlSocket) {
    try { controlSocket.destroy(); } catch { /* ignore */ }
  }
  stream.controlChannel.markUnavailable(reason);
}

/**
 * scrcpy closed and will not be relaunched. With viewers, polling takes
 * over. With none, nothing streams until the idle stop, so a viewer joining
 * in that window is told there is no video rather than h264/scrcpy.
 */
function endWithoutScrcpy(deviceId: string, stream: DeviceStream): void {
  if (stream.viewers.size === 0) {
    markInputUnavailable(stream, 'stopped');
    stream.videoKind = 'none';
    return;
  }
  fallBackToPolling(stream);
  if (!stream.pollTimer) {
    startPollingFallback(deviceId, stream);
    stream.hasLiveVideo = true;
  }
}

/** scrcpy is gone for good on this stream: viewers get JPEG polling and legacy input. */
function fallBackToPolling(stream: DeviceStream): void {
  markInputUnavailable(stream, 'fallback-polling');
  stream.videoKind = 'jpeg';
}

/**
 * Persistent exit handler for scrcpy-server. Same contract as
 * attachMinicapExitHandler — fires only on deaths that happen after the
 * startup handshake has completed.
 */
function attachScrcpyExitHandler(deviceId: string, stream: DeviceStream, proc: ChildProcess): void {
  proc.on('exit', (code) => {
    log(`scrcpy-server exited for ${deviceId} (code ${code})`);
    // A stopped or replaced stream: its viewers belong to someone else now.
    if (activeStreams.get(deviceId) !== stream) return;
    // A late exit from a previous run (the close handler already let go of it,
    // or a relaunch replaced it) must not read as the current run dying.
    if (stream.scrcpyProcess !== proc) return;
    // Input state is left to the video socket's close handler: polling started
    // here is interim if that handler relaunches scrcpy.
    stream.scrcpyProcess = null;
    if (stream.intentionalRestart) {
      // Controlled restart triggered by triggerStreamReset (bitrate upstep or
      // backpressure-driven reset). The socket close handler will relaunch
      // scrcpy — do NOT fall back to polling.
      return;
    }
    if (stream.viewers.size > 0 && !stream.pollTimer) {
      log(`scrcpy died while viewers active on ${deviceId} — switching to adb polling`);
      startPollingFallback(deviceId, stream);
    }
  });
}

/**
 * Wire a scrcpy socket into the stream's StreamBroadcaster (H.264 binary broadcast).
 * Creates the broadcaster if not already present, re-registers any existing viewers,
 * and pipes raw Annex-B H.264 data from the socket into the broadcaster.
 */
export function attachScrcpyH264Pipeline(stream: DeviceStream, scrcpySocket: Socket): void {
  // Fresh capture: the join-keyframe gate stays closed until the first frame.
  stream.captureReady = false;
  stream.controlChannel.setCaptureReady(false);
  // A first frame from an older run's socket must not open the gate for this
  // run: a RESET_VIDEO before this run's first frame kills scrcpy 3.3.4.
  const generation = ++stream.scrcpyGeneration;
  if (!stream.broadcaster) {
    stream.broadcaster = new StreamBroadcaster(() => Date.now(), {
      onResetRequested: (viewerId) => {
        log(`Viewer ${viewerId} requested reset due to backpressure on ${stream.deviceId}`);
        triggerStreamReset(stream, 'congestion');
      },
      onKeyframeWanted: (viewerId) => {
        // A viewer just joined — ask scrcpy for an immediate IDR so its first
        // decodable frame lands within the coordinator's rate-limit window
        // instead of waiting up to a full GOP. Coalesced across rapid joins.
        //
        // But only once capture is live: scrcpy 3.3.4 dereferences a still-null
        // SurfaceCapture.CaptureListener if a RESET_VIDEO lands before the first
        // frame (fresh start or mid-restart), throwing an NPE that kills the
        // server (SIGKILL / exit 137). A fresh start emits its own initial IDR,
        // so a viewer joining before then loses nothing by us skipping this.
        if (!stream.captureReady) {
          log(`keyframe-request ${stream.deviceId} viewer=${viewerId} reason=join action=skipped (capture not ready)`);
          return;
        }
        const action = stream.keyframeCoordinator.request();
        log(`keyframe-request ${stream.deviceId} viewer=${viewerId} reason=join action=${action}`);
      },
      onIngestStats: (info) => {
        log(`scrcpy ingest fps for ${stream.deviceId}: ${info.fps.toFixed(1)} (${info.frames} frames / 2s)`);
      },
    });
  }
  // Re-add any viewers already on this stream (in case the broadcaster was just created post-restart)
  for (const [viewerId, viewer] of stream.viewers.entries()) {
    if (!stream.broadcaster.hasViewer(viewerId)) {
      stream.broadcaster.addViewer(viewerId, viewer);
    }
  }
  let h264BytesReceived = 0;
  const framer = new ScrcpyVideoFramer();
  scrcpySocket.on('data', (chunk: Buffer) => {
    if (h264BytesReceived === 0 && generation === stream.scrcpyGeneration) {
      log(`scrcpy: first H.264 data received for ${stream.deviceId} (${chunk.length} bytes)`);
      // Capture is live — safe to honor join-time RESET_VIDEO from here on.
      stream.captureReady = true;
      stream.controlChannel.setCaptureReady(true);
      // If a screencap polling fallback was started while scrcpy was down/
      // restarting, tear it down now that live H.264 is flowing again.
      // Otherwise the 2 fps JPEG poller keeps broadcasting stale full-screen
      // frames on the same `device-frame` channel, which paint over the smooth
      // H.264 video and cause a visible ~2 fps glitch under motion.
      if (stream.pollTimer) {
        log(`scrcpy live again for ${stream.deviceId} — stopping redundant adb polling fallback`);
        clearInterval(stream.pollTimer);
        stream.pollTimer = null;
      }
    }
    h264BytesReceived += chunk.length;
    let packets;
    try {
      packets = framer.push(chunk);
    } catch (err: any) {
      // Out of step with scrcpy's framing: nothing after this can be trusted.
      // Closing the socket takes the normal scrcpy-died restart path.
      error(`scrcpy video framing failed for ${stream.deviceId}: ${err.message}`);
      scrcpySocket.destroy();
      return;
    }
    for (const p of packets) stream.broadcaster?.ingest(p.data);
  });
  scrcpySocket.on('end', () => {
    log(`scrcpy socket closed for ${stream.deviceId} (${h264BytesReceived} bytes total)`);
  });
  scrcpySocket.on('error', (err: Error) => {
    error(`scrcpy socket error for ${stream.deviceId}: ${err.message}`);
  });
}

function triggerStreamReset(stream: DeviceStream, reason: 'congestion' | 'manual'): void {
  const newBitrate = reason === 'congestion'
    ? bitrateForTier(Math.min(stream.bitrateState.tier + 1, 4))
    : bitrateForTier(stream.bitrateState.tier);
  for (const viewer of stream.viewers.values()) {
    if (viewer.readyState === 1) {
      viewer.send(JSON.stringify({
        type: 'video-reset',
        deviceId: stream.deviceId,
        reason,
        newBitrate,
      }));
    }
  }
  if (reason === 'congestion') {
    stream.bitrateState = onReset(stream.bitrateState, Date.now());
  }
  stream.broadcaster?.reset();
  // Null before destroy so the socket's close listener sees a solicited close
  // and does not detach a second time.
  const controlSocket = stream.scrcpyControlSocket;
  stream.scrcpyControlSocket = null;
  if (controlSocket) {
    try { controlSocket.destroy(); } catch { /* ignore */ }
  }
  stream.controlChannel.detach('restart');
  stream.keyframeCoordinator.reset();
  // Mark the kill as a controlled restart so the exit/close handlers know not
  // to fall back to polling — the close handler will relaunch scrcpy at the
  // (potentially new) tier.
  stream.intentionalRestart = true;
  stream.scrcpyProcess?.kill();
  // The existing scrcpy auto-restart logic in scrcpySocket.on('close') will respawn
  // tryStartScrcpy, which reads stream.bitrateState.tier and passes the new bitrate.
}

function startBitrateUpstepTimer(stream: DeviceStream): void {
  if (!AUTO_BITRATE_UPSTEP) return;  // seamless: never respawn scrcpy just to raise bitrate
  if (stream.bitrateUpstepTimer) return;
  stream.bitrateUpstepTimer = setInterval(() => {
    if (!stream.broadcaster) return;
    if (stream.manualTier !== null) return;  // user pinned tier — no auto-upstep
    const prevTier = stream.bitrateState.tier;
    stream.bitrateState = onTick(stream.bitrateState, Date.now(), stream.broadcaster.isHealthy());
    if (stream.bitrateState.tier < prevTier) {
      log(`Stream healthy — upstepping ${stream.deviceId} from tier ${prevTier} to ${stream.bitrateState.tier} (${bitrateForTier(stream.bitrateState.tier)} bps)`);
      // Notify viewers so the reconnecting overlay shows during the brief gap.
      // Use 'manual' reason so triggerStreamReset doesn't downstep again.
      triggerStreamReset(stream, 'manual');
    }
  }, 1000);
}

function stopBitrateUpstepTimer(stream: DeviceStream): void {
  if (stream.bitrateUpstepTimer) {
    clearInterval(stream.bitrateUpstepTimer);
    stream.bitrateUpstepTimer = null;
  }
}

/** scrcpy-server arguments after `adb -s <id> shell`. */
export function buildScrcpyServerArgs(o: { version: string; maxSize: number; maxFps: number; bitrate: number; iframeIntervalS: number }): string[] {
  return [
    'CLASSPATH=/data/local/tmp/scrcpy-server.jar',
    'app_process', '/', 'com.genymobile.scrcpy.Server', o.version,
    'tunnel_forward=true',
    'audio=false',
    'control=true',
    // The control socket carries input; without this, scrcpy would push every
    // device clipboard change back to us as a device message.
    'clipboard_autosync=false',
    'cleanup=false',
    // Framed video (scrcpy's 12-byte header per packet), no other metadata.
    // raw_stream=true would turn all four off; without the frame header the
    // host cannot tell where a frame ends, and a frame split across socket
    // reads went out cut short (see ScrcpyVideoFramer).
    'send_frame_meta=true',
    'send_device_meta=false',
    'send_codec_meta=false',
    'send_dummy_byte=false',
    'stay_awake=true',
    'power_off_on_close=false',
    `max_size=${o.maxSize}`,
    `max_fps=${o.maxFps}`,
    `video_bit_rate=${o.bitrate}`,
    `video_codec_options=i-frame-interval=${o.iframeIntervalS}`,
  ];
}

/**
 * Wire scrcpy's control socket into the stream. The socket is drained (scrcpy
 * sends device messages on it) and handed to the control channel. An
 * unsolicited close (the socket is still the stream's current one) pauses
 * input; a close after the stream already let go of it does nothing.
 */
export function attachScrcpyControlSocket(stream: DeviceStream, socket: Socket): void {
  socket.on('error', (err) => {
    error(`scrcpy control socket error for ${stream.deviceId}: ${err.message}`);
  });
  socket.on('data', () => { /* drain device messages */ });
  socket.on('close', () => {
    log(`scrcpy control socket closed for ${stream.deviceId}`);
    if (stream.scrcpyControlSocket === socket) {
      stream.scrcpyControlSocket = null;
      stream.controlChannel.detach('restart');
    }
  });
  stream.scrcpyControlSocket = socket;
  stream.controlChannel.attach(socket);
}

/** Auto-restart limits for unexpected scrcpy exits. */
const MAX_SCRCPY_RESTARTS = 3;
const MIN_HEALTHY_RUNTIME_MS = 15_000; // must run 15s+ to be considered healthy

export interface ScrcpyCloseDeps {
  relaunch: (deviceId: string, stream: DeviceStream, props: DeviceProperties) => Promise<boolean>;
  kill: (deviceId: string, name: string) => Promise<void>;
}

const defaultScrcpyCloseDeps: ScrcpyCloseDeps = {
  // Read the override at call time so tests can swap it after attach.
  relaunch: (deviceId, stream, props) => (_startStreamOverrides?.tryStartScrcpy ?? tryStartScrcpy)(deviceId, stream, props),
  kill: (deviceId, name) => killDeviceProcess(deviceId, name),
};

/**
 * Close handler for a scrcpy video socket: relaunch after a controlled
 * restart, auto-restart after an unexpected exit (rate limited), otherwise
 * give up.
 */
export function attachScrcpyVideoCloseHandler(
  deviceId: string,
  stream: DeviceStream,
  socket: Pick<Socket, 'on'>,
  props: DeviceProperties,
  deps: ScrcpyCloseDeps = defaultScrcpyCloseDeps,
): void {
  const isActive = () => activeStreams.get(deviceId) === stream;
  /** Relaunch after `delayMs`; on failure, fall back to polling for good. */
  const relaunchLater = (delayMs: number, what: string) => {
    setTimeout(async () => {
      // Stopped or replaced meanwhile (stopStream, device-stream-restart).
      if (!isActive()) return;
      let ok = false;
      try {
        await deps.kill(deviceId, 'scrcpy');
        if (!isActive()) return; // stopped during the (multi-second) kill
        ok = await deps.relaunch(deviceId, stream, props);
        if (ok) log(`scrcpy ${what} successful for ${deviceId}`);
      } catch (err: any) {
        error(`scrcpy ${what} failed for ${deviceId}: ${err.message}`);
      }
      if (ok || !isActive()) return;
      fallBackToPolling(stream);
      if (stream.viewers.size > 0 && !stream.pollTimer) {
        log(`scrcpy ${what} failed — falling back to adb polling on ${deviceId}`);
        startPollingFallback(deviceId, stream);
        stream.hasLiveVideo = true;
      }
    }, delayMs);
  };

  socket.on('close', () => {
    stream.hasLiveVideo = false;
    const runtime = Date.now() - stream.scrcpyLastStartAt;

    // Controlled restart (bitrate upstep / backpressure reset) — relaunch
    // scrcpy without rate-limit gating, regardless of scrcpyProcess state.
    // triggerStreamReset already paused input.
    if (stream.intentionalRestart) {
      stream.intentionalRestart = false;
      stream.scrcpyProcess = null; // its late exit is now ignored
      log(`scrcpy intentional restart on ${deviceId} — relaunching at tier ${stream.bitrateState.tier}`);
      relaunchLater(500, 'intentional restart');
      return;
    }

    // Only restart if: viewers connected, not intentionally stopped, under restart limit
    if (stream.viewers.size > 0 && stream.scrcpyProcess && stream.scrcpyRestartCount < MAX_SCRCPY_RESTARTS) {
      // If scrcpy keeps dying quickly, don't keep restarting
      if (runtime < MIN_HEALTHY_RUNTIME_MS) {
        stream.scrcpyRestartCount++;
      } else {
        stream.scrcpyRestartCount = 0; // Ran long enough — reset counter
      }

      if (stream.scrcpyRestartCount >= MAX_SCRCPY_RESTARTS) {
        error(`scrcpy keeps dying quickly for ${deviceId} (${stream.scrcpyRestartCount} rapid restarts) — giving up`);
        stream.scrcpyProcess = null;
        fallBackToPolling(stream);
        // scrcpy has terminally failed — fall back to adb polling so the
        // picture keeps flowing rather than emitting a hard failure event.
        if (stream.viewers.size > 0 && !stream.pollTimer) {
          log(`scrcpy terminal failure with viewers active on ${deviceId} — switching to adb polling`);
          startPollingFallback(deviceId, stream);
          stream.hasLiveVideo = true;
        }
        return;
      }

      log(`scrcpy closed for ${deviceId} after ${runtime}ms with ${stream.viewers.size} viewers — restarting (rapid restarts: ${stream.scrcpyRestartCount}/${MAX_SCRCPY_RESTARTS})`);
      stream.scrcpyProcess = null;
      // Pause input until the next run's first frame. Drop the old control
      // socket now so a late close from it cannot pause the next run.
      const controlSocket = stream.scrcpyControlSocket;
      stream.scrcpyControlSocket = null;
      if (controlSocket) {
        try { controlSocket.destroy(); } catch { /* ignore */ }
      }
      stream.controlChannel.detach('restart');
      relaunchLater(1500, 'restart');
    } else if (stream.scrcpyProcess) {
      log(`scrcpy closed for ${deviceId} — no viewers or restart limit reached, not restarting`);
      stream.scrcpyProcess = null;
      endWithoutScrcpy(deviceId, stream);
    } else if (isActive()) {
      // The exit handler got here first (it nulled scrcpyProcess and started
      // interim polling); nothing will relaunch scrcpy, so polling is final.
      endWithoutScrcpy(deviceId, stream);
    }
  });
}

/**
 * Try to start scrcpy-server as a fallback for minicap.
 * scrcpy works on all Android versions, streaming raw H.264 via StreamBroadcaster.
 *
 * Pipeline: scrcpy → localabstract:scrcpy → adb forward → Node TCP socket
 *           → StreamBroadcaster (NAL parse + binary WebSocket broadcast)
 */
async function tryStartScrcpy(deviceId: string, stream: DeviceStream, props: DeviceProperties): Promise<boolean> {
  try {
    // Only kill leftover scrcpy if a previous stream was stopped for this device.
    if (previouslyStreamed.has(deviceId)) {
      await killDeviceProcess(deviceId, 'scrcpy');
    }

    const scrcpyJar = getScrcpyServerJar();
    const maxSize = Math.min(props.screenWidth, props.screenHeight, SCRCPY_MAX_SIZE);

    await pushIfNeeded(deviceId, scrcpyJar, '/data/local/tmp/scrcpy-server.jar');

    // Set up port forward — remove stale entries then create fresh
    const { port: scrcpyPort } = await getOrAllocatePort(deviceId, 'scrcpy');
    await adb(deviceId, ['forward', '--remove', `tcp:${scrcpyPort}`]).catch(() => {});
    await adbGlobal(['forward', '--remove', `tcp:${scrcpyPort}`]).catch(() => {});
    await adb(deviceId, ['forward', `tcp:${scrcpyPort}`, 'localabstract:scrcpy']);

    // Start scrcpy-server on device
    const bitrate = bitrateForTier(stream.bitrateState.tier);
    log(`Starting scrcpy-server on ${deviceId} (port ${scrcpyPort}, max_size=${maxSize}, max_fps=${SCRCPY_MAX_FPS}, iframe=${SCRCPY_IFRAME_INTERVAL_S}s, tier=${stream.bitrateState.tier}, bitrate=${bitrate})`);
    const scrcpyProcess = spawn('adb', [
      '-s', deviceId, 'shell',
      ...buildScrcpyServerArgs({
        version: SCRCPY_VERSION,
        maxSize,
        maxFps: SCRCPY_MAX_FPS,
        bitrate,
        iframeIntervalS: SCRCPY_IFRAME_INTERVAL_S,
      }),
    ]);

    let scrcpyStderr = '';
    scrcpyProcess.stderr?.on('data', (data) => {
      const msg = data.toString().trim();
      if (msg) {
        scrcpyStderr += msg + '\n';
        log(`scrcpy [${deviceId}]: ${msg}`);
      }
    });

    scrcpyProcess.stdout?.on('data', (data) => {
      const msg = data.toString().trim();
      if (msg) log(`scrcpy stdout [${deviceId}]: ${msg}`);
    });

    // Wait for scrcpy-server to initialize
    const exited = await Promise.race([
      new Promise<boolean>((resolve) => {
        scrcpyProcess.on('exit', (code) => {
          error(`scrcpy-server exited early with code ${code} for ${deviceId}`);
          resolve(true);
        });
      }),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
    ]);

    if (exited) {
      error(`scrcpy-server failed to start for ${deviceId}: ${scrcpyStderr.slice(0, 300)}`);
      // Port forward stays allocated for potential reuse
      return false;
    }

    // Connect to scrcpy via our own TCP socket — retry since server may still be starting
    log(`Connecting to scrcpy socket on port ${scrcpyPort} for ${deviceId}`);
    const scrcpySocket = await (async (): Promise<Socket> => {
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          const sock = await new Promise<Socket>((resolve, reject) => {
            const s = createConnection(scrcpyPort, '127.0.0.1', () => {
              clearTimeout(timer);
              resolve(s);
            });
            s.on('error', (err) => { clearTimeout(timer); reject(err); });
            const timer = setTimeout(() => { s.destroy(); reject(new Error('timeout')); }, 2000);
          });
          log(`Connected to scrcpy socket for device ${deviceId} (attempt ${attempt + 1})`);
          return sock;
        } catch (err: any) {
          if (attempt < 4) {
            log(`scrcpy socket attempt ${attempt + 1} failed for ${deviceId}: ${err.message}, retrying...`);
            await new Promise(r => setTimeout(r, 500));
          } else {
            error(`scrcpy socket connection failed for ${deviceId} after 5 attempts: ${err.message}`);
            throw err;
          }
        }
      }
      throw new Error('unreachable');
    })();

    attachScrcpyH264Pipeline(stream, scrcpySocket);

    // With control=true, scrcpy expects a second TCP connection on the same
    // localabstract:scrcpy forward for control messages. Open it now and
    // hold it on the stream for the lifetime of this scrcpy invocation.
    try {
      const controlSocket = await new Promise<Socket>((resolve, reject) => {
        const s = createConnection(scrcpyPort, '127.0.0.1', () => {
          clearTimeout(timer);
          resolve(s);
        });
        s.on('error', (err) => { clearTimeout(timer); reject(err); });
        const timer = setTimeout(() => { s.destroy(); reject(new Error('timeout')); }, 2000);
      });
      attachScrcpyControlSocket(stream, controlSocket);
      log(`scrcpy control socket connected for ${deviceId}`);
    } catch (err: any) {
      // Non-fatal — video still works, we just lose recovery. Step-1
      // gap detection continues to observe drops; Step-3 backpressure
      // changes are unaffected.
      error(`scrcpy control socket connect failed for ${deviceId}: ${err.message} — continuing without recovery`);
      markInputUnavailable(stream, 'no-control-socket');
    }

    stream.scrcpyProcess = scrcpyProcess;
    stream.scrcpyPort = scrcpyPort;
    stream.hasLiveVideo = true;
    stream.videoKind = 'h264';

    // Track when scrcpy started for restart rate-limiting
    stream.scrcpyLastStartAt = Date.now();

    startBitrateUpstepTimer(stream);

    // Notify viewers of the active tier/bitrate so the health indicator stays accurate.
    const currentBitrate = bitrateForTier(stream.bitrateState.tier);
    for (const viewer of stream.viewers.values()) {
      if (viewer.readyState === 1) {
        viewer.send(JSON.stringify({
          type: 'video-config-change',
          deviceId,
          tier: stream.bitrateState.tier,
          bitrate: currentBitrate,
        }));
      }
    }

    attachScrcpyVideoCloseHandler(deviceId, stream, scrcpySocket, props);
    attachScrcpyExitHandler(deviceId, stream, scrcpyProcess);

    log(`scrcpy stream pipeline started for ${deviceId}`);
    return true;
  } catch (err: any) {
    error(`Failed to start scrcpy for ${deviceId}: ${err.message}`);
    return false;
  }
}

/**
 * Test-only override hooks for startDeviceStream internals.
 * Allows unit tests to inject fake implementations without real ADB calls.
 */
interface StartStreamOverrides {
  tryStartMinicap?: (deviceId: string, stream: DeviceStream, props: DeviceProperties) => Promise<boolean>;
  tryStartScrcpy?: (deviceId: string, stream: DeviceStream, props: DeviceProperties) => Promise<boolean>;
  startMinitouch?: (deviceId: string, stream: DeviceStream, props: DeviceProperties, isRooted: boolean) => Promise<boolean>;
  getDeviceProperties?: (deviceId: string) => Promise<DeviceProperties>;
}
let _startStreamOverrides: StartStreamOverrides | null = null;

/**
 * The stream's keyframe rate limiter. Its write callback is the only caller
 * of controlChannel.sendResetVideo(), which writes nothing until the current
 * scrcpy run has produced its first frame.
 */
export function createKeyframeCoordinator(stream: DeviceStream): KeyframeCoordinator {
  return new KeyframeCoordinator(() => {
    if (stream.controlChannel.sendResetVideo()) stream.keyframeStats.requestsSent++;
  }, KEYFRAME_MIN_INTERVAL_MS);
}

/**
 * Input-state changes go to every viewer socket of the stream, while it is the
 * device's active stream. A stopped stream keeps its viewers map, and after a
 * restart those sockets belong to the new stream, so a late change on the old
 * channel must not reach them. stopStream's own 'stopped' goes out before the
 * stream leaves activeStreams.
 */
function createControlChannel(stream: DeviceStream): ControlChannel {
  return new ControlChannel({
    onStateChange: (state, reason) => {
      if (activeStreams.get(stream.deviceId) !== stream) return;
      broadcastJson(stream, { type: 'device-input-state', deviceId: stream.deviceId, state, reason });
    },
  });
}

/** Each distinct viewer socket once (one socket may carry several viewerIds). */
function viewerSockets(stream: { viewers: Map<string, WebSocket> }): Set<WebSocket> {
  return new Set(stream.viewers.values());
}

function sendJson(ws: WebSocket, msg: object): void {
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}

function broadcastJson(stream: DeviceStream, msg: object): void {
  for (const ws of viewerSockets(stream)) sendJson(ws, msg);
}

function inputStateMessage(stream: DeviceStream): object {
  return {
    type: 'device-input-state',
    deviceId: stream.deviceId,
    state: stream.controlChannel.state,
    reason: stream.controlChannel.reason,
  };
}

/** device-stream-started, derived from what the viewers will decode. */
function startedMessage(stream: DeviceStream): object {
  const kind = stream.videoKind;
  return {
    type: 'device-stream-started',
    deviceId: stream.deviceId,
    banner: stream.banner,
    liveVideo: stream.hasLiveVideo,
    backend: kind === 'h264' ? 'scrcpy' : stream.minicapProcess ? 'minicap' : 'polling',
    video: kind,
    input: kind === 'h264' ? 'scrcpy' : kind === 'jpeg' ? 'legacy' : 'none',
    screenWidth: stream.screenWidth,
    screenHeight: stream.screenHeight,
  };
}

/** device-stream-started, immediately followed by the current input state. */
function sendStarted(ws: WebSocket, stream: DeviceStream): void {
  sendJson(ws, startedMessage(stream));
  sendJson(ws, inputStateMessage(stream));
}

function sendIosStarted(ws: WebSocket, deviceId: string, screenWidth: number, screenHeight: number): void {
  sendJson(ws, {
    type: 'device-stream-started',
    deviceId,
    banner: null,
    liveVideo: true,
    backend: 'wda-polling',
    video: 'none',
    input: 'none',
    screenWidth,
    screenHeight,
  });
  sendJson(ws, { type: 'device-input-state', deviceId, state: 'unavailable', reason: 'backend-wda' });
}

/** Whether the live view can touch this iPhone, and if not, why: shown under the view. */
function sendIosTouchState(ws: WebSocket, stream: IosStream): void {
  sendJson(ws, stream.screenWidth > 0
    ? { type: 'device-touch-state', deviceId: stream.deviceId, available: true }
    : { type: 'device-touch-state', deviceId: stream.deviceId, available: false, reason: stream.touchReason ?? 'Touch is not available on this iPhone.' });
}

/** `input-summary` for a viewer that sent input. */
function logInputSummary(stream: DeviceStream, viewerId: string): void {
  const c = stream.controlChannel.counters(viewerId);
  if (c.events === 0) return;
  const dropped = c.droppedPaused + c.droppedUnheld + c.droppedBackpressure + c.droppedPointerLimit;
  const dur = c.firstInputAt === null ? 0 : (Date.now() - c.firstInputAt) / 1000;
  log(`input-summary ${stream.deviceId} viewer=${viewerId} events=${c.events} rejected=${c.rejected} dropped=${dropped} released=${c.stuckReleases} dur=${dur.toFixed(1)}`);
}

/**
 * Lift the viewer's pointers and keys (now, or on the next ready), log its
 * summary, and start its counters afresh so a later summary for the same
 * viewerId (rebind, rejoin) does not count these events again.
 */
function releaseViewerInput(stream: DeviceStream, viewerId: string): void {
  stream.controlChannel.releaseViewer(viewerId);
  logInputSummary(stream, viewerId);
  stream.controlChannel.resetCounters(viewerId);
}

/**
 * Pointers and keys still down on a device whose stream ended while its input
 * was paused or unavailable, when there was no control socket to lift them.
 *
 * scrcpy does not lift injected input when it exits: in v3.3.4 the
 * Controller's shutdown only closes UHID devices and CleanUp only restores
 * settings, and its PointersState dies with the process. The events it had
 * already injected stay with Android's input dispatcher: it gives every
 * injected event the same virtual device id and nothing there reacts to the
 * injector exiting, so a touch stays down and a held key keeps repeating
 * until a matching up arrives. So the device's next stream adopts them
 * and its control channel writes the releases before it first reports ready,
 * the same way a restart within one stream does.
 */
const carriedInput = new Map<string, HeldPointers>();

function isEmptyHeld(h: HeldPointers): boolean {
  return h.pointers.length === 0 && (h.keys?.length ?? 0) === 0;
}

/** Keep what the device still has down for its next stream, merged with anything already carried. */
function carryHeldInput(deviceId: string, held: HeldPointers): void {
  if (isEmptyHeld(held)) return;
  const prev = carriedInput.get(deviceId);
  carriedInput.set(deviceId, prev
    ? { pointers: [...prev.pointers, ...held.pointers], keys: [...(prev.keys ?? []), ...(held.keys ?? [])], lastSize: held.lastSize ?? prev.lastSize }
    : held);
}

/** Test hook: forget every carried release. */
export function __clearCarriedInputForTest(): void {
  carriedInput.clear();
}

/**
 * Start a stream outside the current request's caller: the stream's timers,
 * processes and sockets serve every later viewer, so they must not inherit
 * the identity of whoever happened to open it first.
 */
function startStreamOutsideCaller(deviceId: string, deviceManager: DeviceManager): Promise<DeviceStream> {
  return runOutsideCaller(() => startDeviceStream(deviceId, deviceManager));
}

/**
 * Start a device stream. Sets up minitouch (touch input) and attempts minicap
 * (live video), then scrcpy as fallback. If both fail, the frontend uses
 * screenshot polling for display.
 */
async function startDeviceStream(deviceId: string, deviceManager: DeviceManager): Promise<DeviceStream> {
  // Wake the screen (but don't unlock — KEYCODE_MENU and wm dismiss-keyguard
  // cause display reconfigurations that kill scrcpy after ~2 seconds)
  try {
    await adbShell(deviceId, `input keyevent KEYCODE_WAKEUP`, { timeout: 3000 });
  } catch {
    // Device may not be connected yet — continue anyway
  }

  // Single cached call replaces 3-6 individual ADB shell calls
  const _getDeviceProperties = _startStreamOverrides?.getDeviceProperties ?? getDeviceProperties;
  const props = await _getDeviceProperties(deviceId);

  // Look up rooted status so minitouch can run with su when needed
  const deviceStatus = await deviceManager.getDeviceStatus(deviceId);
  const isRooted = deviceStatus?.isRooted ?? false;

  const stream: DeviceStream = {
    deviceId,
    minicapProcess: null,
    minicapSocket: null,
    minitouchProcess: null,
    minitouchSocket: null,
    scrcpyProcess: null,
    broadcaster: null,
    captureReady: false,
    adbGesture: null,
    scrcpyPort: 0,
    hasLiveVideo: false,
    screenWidth: props.screenWidth,
    screenHeight: props.screenHeight,
    viewers: new Map(),
    registeredSocketHandlers: new Set(),
    banner: null,
    minicapPort: 0,
    minitouchPort: 0,
    buffer: Buffer.alloc(0),
    readingBanner: true,
    frameSize: 0,
    frameData: null,
    framePos: 0,
    pausedViewers: new Set(),
    scrcpyRestartCount: 0,
    scrcpyLastStartAt: 0,
    pollTimer: null,
    bitrateState: newAdapterState(),
    bitrateUpstepTimer: null,
    intentionalRestart: false,
    manualTier: null,
    scrcpyControlSocket: null,
    keyframeCoordinator: null as any, // assigned immediately below
    controlChannel: null as any, // assigned immediately below
    videoKind: 'none',
    scrcpyGeneration: 0,
    keyframeStats: {
      requestsReceived: 0,
      requestsSent: 0,
      requestsCoalesced: 0,
      lastReason: null,
    },
  };
  stream.keyframeCoordinator = createKeyframeCoordinator(stream);
  stream.controlChannel = createControlChannel(stream);
  // Releases owed from an earlier stream go out before this one is first ready.
  const owed = carriedInput.get(deviceId);
  if (owed) {
    carriedInput.delete(deviceId);
    stream.controlChannel.restoreHeld(owed);
  }
  try {
    await startStreamBackends(deviceId, stream, props, isRooted);
  } catch (err) {
    // Nothing will release them on this stream: keep them for the next one.
    carryHeldInput(deviceId, stream.controlChannel.takeHeld());
    throw err;
  }

  activeStreams.set(deviceId, stream);
  return stream;
}

async function startStreamBackends(deviceId: string, stream: DeviceStream, props: DeviceProperties, isRooted: boolean): Promise<void> {
  // Start minitouch and minicap in parallel — minitouch is independent
  const _tryStartMinicap = _startStreamOverrides?.tryStartMinicap ?? tryStartMinicap;
  const _startMinitouch = _startStreamOverrides?.startMinitouch ?? startMinitouch;
  const [minicapOk, minitouchOk] = await Promise.all([
    _tryStartMinicap(deviceId, stream, props),
    _startMinitouch(deviceId, stream, props, isRooted),
  ]);

  // Mark binaries as pushed after first successful start
  props.binariesPushed = true;

  const touchBackend = minitouchOk ? 'minitouch' : 'adb input';

  if (minicapOk) {
    stream.hasLiveVideo = true;
    stream.videoKind = 'jpeg';
    markInputUnavailable(stream, 'backend-minicap');
    log(`Started stream for device ${deviceId} (minicap + ${touchBackend})`);
  } else {
    // Minicap failed — try scrcpy as fallback
    log(`Minicap unavailable for ${deviceId}, trying scrcpy fallback`);
    const _tryStartScrcpy = _startStreamOverrides?.tryStartScrcpy ?? tryStartScrcpy;
    const scrcpyOk = await _tryStartScrcpy(deviceId, stream, props);

    if (scrcpyOk) {
      stream.videoKind = 'h264';
      log(`Started stream for device ${deviceId} (scrcpy + ${touchBackend})`);
    } else {
      startPollingFallback(deviceId, stream);
      stream.hasLiveVideo = true;
      stream.videoKind = 'jpeg';
      markInputUnavailable(stream, 'backend-polling');
      log(`Started stream for device ${deviceId} (adb polling + ${touchBackend})`);
    }
  }
}

/**
 * Process incoming data from the minicap socket.
 * First reads the 24-byte banner, then processes frame chunks.
 */
function handleMinicapData(stream: DeviceStream, chunk: Buffer): void {
  stream.buffer = Buffer.concat([stream.buffer, chunk]);

  // Read banner first
  if (stream.readingBanner) {
    if (stream.buffer.length >= 24) {
      stream.banner = parseMinicapBanner(stream.buffer);
      if (stream.banner) {
        log(`Minicap banner: ${stream.banner.realWidth}x${stream.banner.realHeight}`);
        stream.buffer = stream.buffer.subarray(stream.banner.length);
      }
      stream.readingBanner = false;
    } else {
      return;
    }
  }

  // Process frames: each frame has a 4-byte LE size header followed by JPEG data
  while (stream.buffer.length >= 4) {
    if (stream.frameData === null) {
      // Read frame size (4 bytes LE)
      stream.frameSize = stream.buffer.readUInt32LE(0);
      stream.buffer = stream.buffer.subarray(4);
      stream.frameData = Buffer.alloc(stream.frameSize);
      stream.framePos = 0;
    }

    const remaining = stream.frameSize - stream.framePos;
    const available = Math.min(remaining, stream.buffer.length);
    stream.buffer.copy(stream.frameData!, stream.framePos, 0, available);
    stream.framePos += available;
    stream.buffer = stream.buffer.subarray(available);

    if (stream.framePos >= stream.frameSize) {
      // Complete frame — broadcast to all viewers
      const base64Frame = stream.frameData!.toString('base64');
      const message = JSON.stringify({
        type: 'device-frame',
        deviceId: stream.deviceId,
        frame: base64Frame,
        timestamp: Date.now(),
      });

      const sent = new Set<WebSocket>();
      for (const viewer of stream.viewers.values()) {
        if (!sent.has(viewer) && viewer.readyState === 1) { // OPEN
          viewer.send(message);
          sent.add(viewer);
        }
      }

      stream.frameData = null;
      stream.framePos = 0;
    } else {
      break; // Need more data
    }
  }
}

export type StreamStopReason = 'device-offline' | 'restarted' | 'idle' | 'stopped';

/** How long stopStream waits for released pointers to flush before killing scrcpy. */
const STOP_RELEASE_FLUSH_MS = 100;

/**
 * Stop streaming for a device and clean up resources. Viewers are told why;
 * any pointer still down on the device is lifted before scrcpy is killed.
 */
function stopStream(deviceId: string, reason: StreamStopReason = 'stopped'): void {
  const stream = activeStreams.get(deviceId);
  if (!stream) return;

  broadcastJson(stream, { type: 'device-stream-stopped', deviceId, reason });

  // Track that this device had a stream — next start will run killDeviceProcess
  previouslyStreamed.add(deviceId);

  stopBitrateUpstepTimer(stream);

  // Null out scrcpy/broadcaster references BEFORE killing so that async
  // exit handlers see scrcpyProcess=null and skip the restart logic.
  const { scrcpyProcess } = stream;
  stream.scrcpyProcess = null;
  stream.broadcaster?.reset();
  stream.broadcaster = null;

  // Lift every pointer and key still down while the control socket is usable, then
  // let the socket flush (end, not destroy) before scrcpy is killed.
  for (const viewerId of stream.viewers.keys()) logInputSummary(stream, viewerId);
  const controlSocket = stream.scrcpyControlSocket;
  stream.scrcpyControlSocket = null; // its close listener must not detach
  let lifted = false;
  if (stream.controlChannel.state === 'ready') {
    const held = stream.controlChannel.takeHeld();
    if (!isEmptyHeld(held)) {
      stream.controlChannel.restoreHeld(held); // ready: writes the UPs now
      lifted = true;
    }
  } else {
    // Paused or unavailable: there is no control socket to write to, and
    // scrcpy (already gone, or killed below) does not lift what it injected.
    // The device's next stream releases it (see carriedInput).
    carryHeldInput(deviceId, stream.controlChannel.takeHeld());
  }
  stream.controlChannel.markUnavailable('stopped');
  stream.keyframeCoordinator.reset();

  if (stream.pollTimer) {
    clearInterval(stream.pollTimer);
    stream.pollTimer = null;
  }

  // Tear down any in-progress ADB-input drag gesture (persistent shell).
  if (stream.adbGesture) {
    if (stream.adbGesture.moveTimer) clearTimeout(stream.adbGesture.moveTimer);
    try { stream.adbGesture.proc.stdin?.end('exit\n'); } catch { /* already gone */ }
    try { stream.adbGesture.proc.kill(); } catch { /* already gone */ }
    stream.adbGesture = null;
  }

  stream.minicapSocket?.destroy();
  stream.minitouchSocket?.destroy();
  stream.minicapProcess?.kill();
  stream.minitouchProcess?.kill();

  // Kill device-side processes explicitly — on Windows the adb shell
  // child may not propagate SIGHUP, leaving orphans holding the socket.
  // Try both shell user and root (su) kills for processes started via su -c.
  adbShell(deviceId, `pkill -9 -f minitouch`, { timeout: 3000 }).catch(() => {});
  adbShell(deviceId, `pkill -9 -f minicap`, { timeout: 3000 }).catch(() => {});
  adbShell(deviceId, `su -c 'pkill -9 -f minitouch'`, { timeout: 3000 }).catch(() => {});
  adbShell(deviceId, `su -c 'pkill -9 -f minicap'`, { timeout: 3000 }).catch(() => {});

  const killScrcpy = () => {
    scrcpyProcess?.kill();
    adbShell(deviceId, `pkill -9 -f scrcpy`, { timeout: 3000 }).catch(() => {});
    adbShell(deviceId, `su -c 'pkill -9 -f scrcpy'`, { timeout: 3000 }).catch(() => {});
  };
  if (controlSocket && lifted) {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      killScrcpy();
    };
    // The kill (and the pkill -f scrcpy) waits at most 100 ms. That has to
    // land before a following device-stream-restart spawns its new scrcpy, or
    // the pkill would take the new server down too. It does with a wide
    // margin: the new start first runs the wake keyevent, the device
    // properties and minicap attempts, then tryStartScrcpy's own
    // killDeviceProcess (4 adb kills plus pidof polling), the jar stat/push
    // and three forward commands, each an adb round trip, before it spawns.
    const timer = setTimeout(finish, STOP_RELEASE_FLUSH_MS);
    controlSocket.once('finish', finish);
    try { controlSocket.end(); } catch { finish(); }
  } else {
    if (controlSocket) {
      try { controlSocket.destroy(); } catch { /* ignore */ }
    }
    killScrcpy();
  }

  // Port forwards are intentionally NOT removed — they're lightweight and
  // reusable across stream restarts. Cleaned up on device disconnect via
  // clearDeviceStreamCache().

  activeStreams.delete(deviceId);
  log(`Stopped stream for device ${deviceId} (${reason})`);
  log(`keyframe-stats for ${deviceId}: received=${stream.keyframeStats.requestsReceived} sent=${stream.keyframeStats.requestsSent} coalesced=${stream.keyframeStats.requestsCoalesced}`);
}

/** True when nothing produces video for the stream any more (see endWithoutScrcpy). */
function isDeadStream(stream: DeviceStream): boolean {
  return stream.videoKind === 'none' && !stream.scrcpyProcess && !stream.pollTimer && !stream.minicapProcess;
}

/** Idle stop: 30 s after the last viewer leaves, if nobody came back. */
function scheduleIdleStop(deviceId: string): void {
  runOutsideCaller(() => setTimeout(() => {
    const cur = activeStreams.get(deviceId);
    if (cur && cur.viewers.size === 0) stopStream(deviceId, 'idle');
  }, 30_000));
}

function scheduleIosIdleStop(deviceId: string): void {
  runOutsideCaller(() => setTimeout(() => {
    const cur = activeIosStreams.get(deviceId);
    if (cur && cur.viewers.size === 0) stopIosStream(deviceId);
  }, 30_000));
}

/** Drop every viewerId bound to this socket, releasing its pointers and keys. Returns how many. */
function dropSocketViewers(stream: DeviceStream, socket: WebSocket): number {
  let dropped = 0;
  for (const [vid, sock] of stream.viewers) {
    if (sock !== socket) continue;
    releaseViewerInput(stream, vid);
    stream.viewers.delete(vid);
    stream.broadcaster?.removeViewer(vid);
    dropped++;
  }
  return dropped;
}

function dropIosSocketViewers(stream: IosStream, socket: WebSocket): number {
  let dropped = 0;
  for (const [vid, sock] of stream.viewers) {
    if (sock !== socket) continue;
    stream.viewers.delete(vid);
    dropped++;
  }
  return dropped;
}

// A token socket re-validated without core.devices:read stops viewing every
// stream at once, through the same release path as a close.
onSocketScopesChanged((socket, scopes) => {
  if (scopeMatches(scopes, 'core.devices:read')) return;
  for (const [deviceId, s] of activeStreams) {
    if (dropSocketViewers(s, socket) === 0) continue;
    sendJson(socket, { type: 'device-stream-stopped', deviceId, reason: 'stopped' });
    log(`Viewer scope revoked for device ${deviceId} (${s.viewers.size} viewers)`);
    if (s.viewers.size === 0) scheduleIdleStop(deviceId);
  }
  for (const [deviceId, s] of activeIosStreams) {
    if (dropIosSocketViewers(s, socket) === 0) continue;
    sendJson(socket, { type: 'device-stream-stopped', deviceId, reason: 'stopped' });
    log(`iOS viewer scope revoked for device ${deviceId} (${s.viewers.size} viewers)`);
    if (s.viewers.size === 0) scheduleIosIdleStop(deviceId);
  }
});

/** deviceIds that already have a close listener on a socket. */
const socketCloseListeners = new WeakMap<WebSocket, Set<string>>();

/**
 * On close, drop (and release the input of) only the viewerIds still bound
 * to this socket, on whichever stream is the device's active one by then. A
 * viewerId rebound to a newer socket is left alone. Because the listener
 * resolves the stream at close time, one listener per (socket, device) is
 * enough: a socket carried across any number of restarts keeps one listener.
 */
function registerViewerSocketClose(deviceId: string, stream: DeviceStream, socket: WebSocket): void {
  stream.registeredSocketHandlers.add(socket);
  let devices = socketCloseListeners.get(socket);
  if (!devices) {
    devices = new Set();
    socketCloseListeners.set(socket, devices);
  }
  if (devices.has(deviceId)) return;
  devices.add(deviceId);
  socket.on('close', () => {
    socketCloseListeners.get(socket)?.delete(deviceId);
    const s = activeStreams.get(deviceId);
    if (!s) return;
    dropSocketViewers(s, socket);
    s.registeredSocketHandlers.delete(socket);
    log(`Socket closed for device ${deviceId} (${s.viewers.size} viewers)`);
    if (s.viewers.size === 0) scheduleIdleStop(deviceId);
  });
}

function registerIosSocketClose(deviceId: string, iosStream: IosStream, socket: WebSocket): void {
  if (iosStream.registeredSocketHandlers.has(socket)) return;
  iosStream.registeredSocketHandlers.add(socket);
  socket.on('close', () => {
    const s = activeIosStreams.get(deviceId);
    if (!s) return;
    dropIosSocketViewers(s, socket);
    s.gestures.delete(socket);
    s.registeredSocketHandlers.delete(socket);
    log(`iOS socket closed for device ${deviceId} (${s.viewers.size} viewers)`);
    if (s.viewers.size === 0) scheduleIosIdleStop(deviceId);
  });
}

/** device-input complaints: at most one reply of each kind per socket per second. */
const DEVICE_INPUT_REPLY_INTERVAL_MS = 1000;
const REJECT_LOG_INTERVAL_MS = 10_000;
const noStreamRepliedAt = new WeakMap<WebSocket, number>();
const unknownViewerRepliedAt = new WeakMap<WebSocket, number>();
const rejectLoggedAt = new WeakMap<DeviceStream, Map<string, number>>();

function allowReply(map: WeakMap<WebSocket, number>, socket: WebSocket, now: number): boolean {
  const last = map.get(socket);
  if (last !== undefined && now - last < DEVICE_INPUT_REPLY_INTERVAL_MS) return false;
  map.set(socket, now);
  return true;
}

function noteRejectedEvent(stream: DeviceStream, viewerId: string, reason: string): void {
  stream.controlChannel.noteRejected(viewerId);
  let perViewer = rejectLoggedAt.get(stream);
  if (!perViewer) {
    perViewer = new Map();
    rejectLoggedAt.set(stream, perViewer);
  }
  const now = Date.now();
  const last = perViewer.get(viewerId);
  if (last !== undefined && now - last < REJECT_LOG_INTERVAL_MS) return;
  perViewer.set(viewerId, now);
  log(`device-input ${stream.deviceId} viewer=${viewerId} rejected event: ${reason}`);
}

/**
 * Register all WebSocket endpoints for device live streaming.
 */
export function registerLiveStreamEndpoints(deviceManager: DeviceManager, iosDeviceManager?: IosDeviceManager): void {
  _iosDeviceManagerRef = iosDeviceManager ?? null;

  // Release cached ports + adb forwards when a device drops. Without this,
  // allocatedPorts holds the deviceId → port mapping forever, and the ADB
  // forward keeps the local port busy, so the 9200–9399 range fills up.
  deviceManager.onDeviceOffline(deviceId => {
    stopStream(deviceId, 'device-offline');
    clearDeviceStreamCache(deviceId);
  });

  /**
   * The screen size, in points, that iOS viewers should scale their clicks
   * into. WebDriverAgent taps in points while frames are pixel screenshots
   * (2x or 3x on Retina), so reporting the pixel size would make every tap
   * miss. With touch over HID and no WebDriverAgent it is the screenshot's
   * pixel size, which is what HID taps are then normalized by. 0x0 when
   * neither can take touches: the view is read-only then.
   */
  const iosPointSize = async (deviceId: string): Promise<{ width: number; height: number }> => {
    try {
      const size = await iosDeviceManager!.wdaWindowSize(deviceId);
      if (size.width > 0 && size.height > 0) return size;
    } catch {
      // WebDriverAgent not running: read-only view
    }
    return { width: 0, height: 0 };
  };

  /** Why touch is off, for the viewer; never throws. */
  const iosTouchReason = async (deviceId: string): Promise<string> => {
    try {
      return await iosDeviceManager!.touchUnavailableReason(deviceId);
    } catch (err: any) {
      return `Touch is off: ${err?.message ?? err}`;
    }
  };

  /** Send one finished gesture to the iPhone; a failure goes back to the viewer that made it. */
  const runIosGesture = async (deviceId: string, stream: IosStream, g: LiveGesture, socket: WebSocket): Promise<void> => {
    const space = { width: stream.screenWidth, height: stream.screenHeight };
    try {
      if (g.kind === 'tap') await iosDeviceManager!.wdaTap(deviceId, g.x, g.y, space);
      else if (g.kind === 'longPress') await iosDeviceManager!.wdaLongPress(deviceId, g.x, g.y, g.durationSec, space);
      else await iosDeviceManager!.wdaSwipe(deviceId, g.fromX, g.fromY, g.toX, g.toY, g.durationSec, space);
    } catch (err: any) {
      const message = String(err?.message ?? err);
      error(`iOS ${g.kind} failed for ${deviceId}: ${message}`);
      sendJson(socket, { type: 'device-touch-error', deviceId, gesture: g.kind, error: message });
    }
  };

  /** Check if a device is iOS (cheap — synchronous Set lookup, no DB query). */
  const isIosDevice = (deviceId: string): boolean =>
    iosDeviceManager?.isOnline(deviceId) ?? false;

  // Start streaming for a device
  registerWebsocketEndpoint('device-stream-start', async (message, socket) => {
    const { deviceId, viewerId: rawViewerId } = message;
    const viewerId: string = rawViewerId ?? randomUUID();
    if (!deviceId) {
      socket.send(JSON.stringify({ type: 'error', error: 'Missing deviceId' }));
      return;
    }

    // iOS devices use WDA screenshot polling instead of ADB-based streaming
    const status = await deviceManager.getDeviceStatus(deviceId);
    if (status?.platform === 'ios') {
      if (!iosDeviceManager) {
        socket.send(JSON.stringify({ type: 'error', error: 'iOS device manager not available' }));
        return;
      }

      // WebDriverAgent gives touch input and fast frames. Without it (it needs
      // a signing identity to install) the view still works read-only from the
      // native screenshot service, so a failed launch is not fatal.
      const wdaStatus = await iosDeviceManager.wdaStatus(deviceId);
      // With touch over HID (iOS 27+) the view needs WebDriverAgent only for typing: start it without waiting.
      if (!wdaStatus.running && await iosDeviceManager.hidTouchReady(deviceId)) {
        iosDeviceManager.launchWda(deviceId).catch((err: any) => log(`WebDriverAgent not started for ${deviceId} (typing unavailable): ${err.message}`));
      } else if (!wdaStatus.running) {
        try {
          await iosDeviceManager.launchWda(deviceId, { waitMs: IOS_VIEW_WDA_WAIT_MS });
        } catch (err: any) {
          log(`WebDriverAgent unavailable for ${deviceId} — streaming read-only from native screenshots: ${err.message}`);
        }
      }

      deviceManager.noteHumanInput(deviceId);

      let iosStream = activeIosStreams.get(deviceId);
      if (!iosStream) {
        // Its poll timer outlives this request, so it must not carry the first viewer's caller.
        iosStream = runOutsideCaller(() => startIosStream(deviceId));
      }

      const size = await iosPointSize(deviceId);
      iosStream.screenWidth = size.width;
      iosStream.screenHeight = size.height;
      iosStream.touchReason = size.width > 0 ? null : await iosTouchReason(deviceId);
      iosStream.viewers.set(viewerId, socket);
      log(`iOS viewer connected to device ${deviceId} (${iosStream.viewers.size} viewers)`);

      sendIosStarted(socket, deviceId, iosStream.screenWidth, iosStream.screenHeight);
      sendIosTouchState(socket, iosStream);
      registerIosSocketClose(deviceId, iosStream, socket);
      return;
    }

    deviceManager.noteHumanInput(deviceId);

    let stream = activeStreams.get(deviceId);
    // A stream left with no video (scrcpy closed with nobody watching, no
    // poller, no minicap) would show the joiner a blank screen until the idle
    // stop. Replace it with a fresh one instead.
    if (stream && isDeadStream(stream)) {
      log(`Stream for ${deviceId} has no video source — restarting it for the joining viewer`);
      stopStream(deviceId, 'stopped');
      stream = undefined;
    }
    if (!stream) {
      try {
        // Guard against concurrent starts — if another viewer already
        // triggered startup, await that same promise instead of racing
        let pending = pendingStarts.get(deviceId);
        if (!pending) {
          pending = startStreamOutsideCaller(deviceId, deviceManager);
          pendingStarts.set(deviceId, pending);
        }
        stream = await pending;
        pendingStarts.delete(deviceId);
      } catch (err: any) {
        pendingStarts.delete(deviceId);
        error(`Failed to start stream for ${deviceId}: ${err.message}`);
        socket.send(JSON.stringify({ type: 'error', error: `Failed to start stream: ${err.message}` }));
        return;
      }
    }

    // A client keeps its viewerId across reconnects: a viewerId still bound
    // to an older socket has its pointers lifted and moves to this one.
    const bound = stream.viewers.get(viewerId);
    if (bound && bound !== socket) {
      releaseViewerInput(stream, viewerId);
      stream.broadcaster?.removeViewer(viewerId);
      log(`Viewer ${viewerId} rebound to a new socket on ${deviceId}`);
    }
    stream.viewers.set(viewerId, socket);
    stream.broadcaster?.addViewer(viewerId, socket);
    log(`Viewer connected to device ${deviceId} (${stream.viewers.size} viewers)`);

    sendStarted(socket, stream);
    registerViewerSocketClose(deviceId, stream, socket);
  }, { requires: ['core.devices:read'] });

  // Stop streaming for a device
  registerWebsocketEndpoint('device-stream-stop', (message, socket) => {
    const { deviceId, viewerId } = message;
    if (!deviceId) {
      socket.send(JSON.stringify({ type: 'error', error: 'Missing deviceId' }));
      return;
    }

    // Handle iOS stream stop
    const iosStream = activeIosStreams.get(deviceId);
    if (iosStream) {
      if (viewerId) {
        iosStream.viewers.delete(viewerId);
      } else {
        for (const [vid, sock] of iosStream.viewers) {
          if (sock === socket) iosStream.viewers.delete(vid);
        }
      }
      log(`iOS viewer stopped stream for device ${deviceId} (${iosStream.viewers.size} viewers)`);
      if (iosStream.viewers.size === 0) scheduleIosIdleStop(deviceId);
      socket.send(JSON.stringify({ type: 'device-stream-stopped', deviceId, reason: 'stopped' }));
      return;
    }

    const stream = activeStreams.get(deviceId);
    if (stream) {
      if (viewerId) {
        // Same rule as the close handler: a socket can only stop a viewerId
        // bound to it (not one that has since moved to a newer socket).
        if (stream.viewers.get(viewerId) === socket) {
          releaseViewerInput(stream, viewerId);
          stream.viewers.delete(viewerId);
          stream.broadcaster?.removeViewer(viewerId);
        }
      } else {
        // Fallback: remove all entries for this socket (legacy clients)
        dropSocketViewers(stream, socket);
      }
      log(`Viewer stopped stream for device ${deviceId} (${stream.viewers.size} viewers)`);
      if (stream.viewers.size === 0) scheduleIdleStop(deviceId);
    }

    socket.send(JSON.stringify({ type: 'device-stream-stopped', deviceId, reason: 'stopped' }));
  }, { requires: ['core.devices:read'] });

  // Pause frame delivery (tab hidden)
  registerWebsocketEndpoint('device-stream-pause', (message) => {
    const { deviceId, viewerId } = message;
    if (!deviceId || !viewerId) return;
    const iosStream = activeIosStreams.get(deviceId);
    if (iosStream) {
      iosStream.pausedViewers.add(viewerId);
      log(`iOS viewer ${viewerId} paused for device ${deviceId}`);
      return;
    }
    const stream = activeStreams.get(deviceId);
    if (stream) {
      stream.pausedViewers.add(viewerId);
      log(`Viewer ${viewerId} paused for device ${deviceId}`);
    }
  }, { requires: ['core.devices:read'] });

  // Resume frame delivery (tab visible)
  registerWebsocketEndpoint('device-stream-resume', (message) => {
    const { deviceId, viewerId } = message;
    if (!deviceId || !viewerId) return;
    const iosStream = activeIosStreams.get(deviceId);
    if (iosStream) {
      iosStream.pausedViewers.delete(viewerId);
      log(`iOS viewer ${viewerId} resumed for device ${deviceId}`);
      return;
    }
    const stream = activeStreams.get(deviceId);
    if (stream) {
      stream.pausedViewers.delete(viewerId);
      log(`Viewer ${viewerId} resumed for device ${deviceId}`);
    }
  }, { requires: ['core.devices:read'] });

  // Restart streaming (tear down + re-setup) — used by the "Retry Stream" button
  registerWebsocketEndpoint('device-stream-restart', async (message, socket) => {
    const { deviceId, viewerId: rawViewerId } = message;
    const viewerId: string = rawViewerId ?? randomUUID();
    if (!deviceId) {
      socket.send(JSON.stringify({ type: 'error', error: 'Missing deviceId' }));
      return;
    }

    const restartStatus = await deviceManager.getDeviceStatus(deviceId);
    if (restartStatus?.platform === 'ios') {
      // Restart iOS stream: stop and re-create
      stopIosStream(deviceId);
      if (iosDeviceManager) {
        try {
          if (await iosDeviceManager.hidTouchReady(deviceId)) {
            iosDeviceManager.launchWda(deviceId).catch((err: any) => log(`WebDriverAgent not started for ${deviceId} (typing unavailable): ${err.message}`));
          } else {
            await iosDeviceManager.launchWda(deviceId, { waitMs: IOS_VIEW_WDA_WAIT_MS });
          }
        } catch (err: any) {
          // Not fatal: the view carries on read-only from native screenshots.
          log(`WebDriverAgent unavailable on restart for ${deviceId}: ${err.message}`);
        }
        const iosStream = runOutsideCaller(() => startIosStream(deviceId));
        const size = await iosPointSize(deviceId);
        iosStream.screenWidth = size.width;
        iosStream.screenHeight = size.height;
        iosStream.touchReason = size.width > 0 ? null : await iosTouchReason(deviceId);
        iosStream.viewers.set(viewerId, socket);
        sendIosStarted(socket, deviceId, iosStream.screenWidth, iosStream.screenHeight);
        sendIosTouchState(socket, iosStream);
        registerIosSocketClose(deviceId, iosStream, socket);
      }
      return;
    }

    log(`Stream restart requested for device ${deviceId}`);

    // Save current tier so manual restart doesn't drop the user back to tier 1
    const existingStream = activeStreams.get(deviceId);
    const savedTier = existingStream?.bitrateState?.tier ?? 1;

    // Every other viewer moves to the new stream.
    const carried: [string, WebSocket][] = existingStream
      ? [...existingStream.viewers].filter(([vid, ws]) => vid !== viewerId && ws.readyState === 1)
      : [];
    // A ready channel lifts its pointers in stopStream. A paused or
    // unavailable one cannot write, so stopStream carries them to the new
    // stream's channel, which releases them before its first ready.

    // Tear down existing stream completely
    stopStream(deviceId, 'restarted');

    // Start fresh
    try {
      let pending = pendingStarts.get(deviceId);
      if (!pending) {
        pending = startStreamOutsideCaller(deviceId, deviceManager);
        pendingStarts.set(deviceId, pending);
      }
      const stream = await pending;
      // Restore the tier so the new stream starts at the same quality level
      stream.bitrateState = { tier: savedTier, lastRestartAtMs: Date.now(), healthySinceMs: null };
      pendingStarts.delete(deviceId);

      const joining: [string, WebSocket][] = [[viewerId, socket], ...carried];
      for (const [vid, ws] of joining) {
        stream.viewers.set(vid, ws);
        stream.broadcaster?.addViewer(vid, ws);
        registerViewerSocketClose(deviceId, stream, ws);
      }
      for (const ws of new Set(joining.map(([, ws]) => ws))) sendStarted(ws, stream);
    } catch (err: any) {
      pendingStarts.delete(deviceId);
      error(`Failed to restart stream for ${deviceId}: ${err.message}`);
      socket.send(JSON.stringify({ type: 'error', error: `Failed to restart stream: ${err.message}` }));
      // The other viewers heard 'restarted' and wait for a new start that is
      // not coming: tell them the stream has ended.
      for (const ws of new Set(carried.map(([, ws]) => ws))) {
        if (ws !== socket) sendJson(ws, { type: 'device-stream-stopped', deviceId, reason: 'stopped' });
      }
    }
  }, { requires: ['core.devices:read'] });

  // Native-client input over the scrcpy control socket. Synchronous from
  // parse to the last write, so one message's events are never interleaved
  // with another's.
  registerWebsocketEndpoint('device-input', (message, socket) => {
    const { deviceId, viewerId, events } = message ?? {};
    const now = Date.now();
    const stream = typeof deviceId === 'string' ? activeStreams.get(deviceId) : undefined;
    if (!stream || pendingStarts.has(deviceId)) {
      if (allowReply(noStreamRepliedAt, socket, now)) {
        const reason = typeof deviceId === 'string' && activeIosStreams.has(deviceId) ? 'backend-wda' : 'no-stream';
        sendJson(socket, { type: 'device-input-state', deviceId, state: 'unavailable', reason });
      }
      return;
    }
    if (typeof viewerId !== 'string' || stream.viewers.get(viewerId) !== socket) {
      if (allowReply(unknownViewerRepliedAt, socket, now)) {
        sendJson(socket, { type: 'error', error: 'device-input: unknown viewer' });
      }
      return;
    }
    if (!Array.isArray(events)) {
      sendJson(socket, { type: 'error', error: 'device-input: events must be an array' });
      return;
    }
    if (events.length === 0) return;
    if (events.length > MAX_EVENTS_PER_MESSAGE) {
      sendJson(socket, { type: 'error', error: 'device-input: too many events' });
      return;
    }
    for (const raw of events) {
      const result = validateInputEvent(raw);
      if (result.ok) {
        stream.controlChannel.send(viewerId, result.event);
      } else {
        noteRejectedEvent(stream, viewerId, result.reason);
      }
    }
    deviceManager.noteHumanInput(deviceId);
  }, { requires: ['core.devices:manage'] });

  // Clock offset for latency measurement: echo the client's t0 with host time.
  registerWebsocketEndpoint('time-sync', (message, socket) => {
    const t0 = message?.t0;
    if (typeof t0 !== 'number' || !Number.isFinite(t0)) return;
    sendJson(socket, { type: 'time-sync', t0, hostNow: Date.now() });
  }, { requires: ['core.devices:read'] });

  registerWebsocketEndpoint('device-stream-set-tier', (message) => {
    const { deviceId, tier } = message;
    if (!deviceId) return;
    const stream = activeStreams.get(deviceId);
    if (!stream) return;

    if (tier === null || tier === 'auto') {
      if (stream.manualTier === null) return; // already auto
      log(`Manual bitrate cleared for ${deviceId} — resuming auto`);
      stream.manualTier = null;
      return; // tier stays at whatever auto landed on; upstep timer will re-evaluate
    }

    const t = Number(tier);
    if (!Number.isInteger(t) || t < 0 || t > 4) return;
    if (stream.manualTier === t) return; // no-op

    log(`Manual bitrate set for ${deviceId} — pinning to tier ${t} (${bitrateForTier(t)} bps)`);
    stream.manualTier = t;
    stream.bitrateState = { tier: t, lastRestartAtMs: Date.now(), healthySinceMs: null };
    triggerStreamReset(stream, 'manual');
  }, { requires: ['core.devices:manage'] });

  registerWebsocketEndpoint('device-stream-request-keyframe', (message) => {
    const { deviceId, viewerId, reason } = message;
    if (!deviceId) return;
    const stream = activeStreams.get(deviceId);
    if (!stream) return; // viewer raced a stream stop — silent no-op

    if (reason !== 'gap' && reason !== 'decode-error' && reason !== 'watchdog') {
      log(`keyframe-request ${deviceId} ignored: unknown reason ${JSON.stringify(reason)}`);
      return;
    }
    stream.keyframeStats.requestsReceived++;
    stream.keyframeStats.lastReason = reason;
    const action = stream.keyframeCoordinator.request();
    if (action === 'coalesced') stream.keyframeStats.requestsCoalesced++;
    log(`keyframe-request ${deviceId} viewer=${viewerId ?? '?'} reason=${reason} action=${action}`);
  }, { requires: ['core.devices:read'] });

  // Forward touch input to device
  registerWebsocketEndpoint('device-touch', async (message, socket) => {
    const { deviceId, eventType, x, y } = message;
    if (!deviceId || !eventType) return;

    deviceManager.recordInteraction(deviceId);

    // iOS: neither WebDriverAgent nor the HID helper holds a finger down
    // between requests, so the drag is collected and sent on release as a
    // tap, long press or swipe (live-gesture.ts). Dropped until the stream
    // knows the screen size the clicks are measured in; the viewer is told why.
    if (isIosDevice(deviceId)) {
      const iosStream = activeIosStreams.get(deviceId);
      if (!iosStream || !iosDeviceManager) return;
      if (iosStream.screenWidth <= 0) {
        if (eventType === 'down') sendIosTouchState(socket, iosStream);
        return;
      }
      let tracker = iosStream.gestures.get(socket);
      if (!tracker) {
        tracker = new GestureTracker();
        iosStream.gestures.set(socket, tracker);
      }
      const gesture = tracker.feed(eventType, Number(x), Number(y), { width: iosStream.screenWidth, height: iosStream.screenHeight });
      if (gesture) await runIosGesture(deviceId, iosStream, gesture, socket);
      return;
    }

    const stream = activeStreams.get(deviceId);

    // Pre-emptive IDR: a touch-down often signals motion that stresses
    // the on-device H.264 encoder. Asking scrcpy for a fresh keyframe
    // here means the IDR lands during the high-motion period rather
    // than waiting up to one full GOP for the natural cadence. The
    // Step 2 coordinator's 500 ms rate-limit collapses rapid taps.
    if (stream && eventType === 'down') {
      const action = stream.keyframeCoordinator.request();
      log(`keyframe-request ${deviceId} reason=touch action=${action}`);
    }

    if (stream?.minitouchSocket) {
      // Minitouch available — coordinates are already device pixels
      const cmd = buildMinitouchCommand(eventType, x, y);
      stream.minitouchSocket.write(cmd);
    } else if (stream) {
      // ADB input fallback for devices without minitouch (non-rooted Android
      // 12+ where SELinux blocks the shell from /dev/input). Stream the drag as
      // `input motionevent` DOWN/MOVE/UP over a persistent shell so it scrolls
      // continuously and follows direction changes — not just a tap at the
      // start point (the old behavior) or a single straight swipe.
      if (eventType === 'down') {
        // A stray second down without an up — clean up the old gesture first.
        if (stream.adbGesture) endAdbGesture(stream.adbGesture, x, y);
        stream.adbGesture = startAdbGesture(deviceId, x, y);
      } else if (eventType === 'move') {
        if (stream.adbGesture) feedAdbGesture(stream.adbGesture, x, y);
      } else if (eventType === 'up') {
        if (stream.adbGesture) {
          endAdbGesture(stream.adbGesture, x, y);
          stream.adbGesture = null;
        }
      }
    }
  }, { requires: ['core.devices:manage'] });

  // Swipe / drag gesture
  registerWebsocketEndpoint('device-swipe', async (message, socket) => {
    const { deviceId, startX, startY, endX, endY, durationMs } = message;
    if (!deviceId || startX == null || startY == null || endX == null || endY == null) {
      socket.send(JSON.stringify({ type: 'error', error: 'Missing swipe parameters' }));
      return;
    }

    if (!isDeviceSerial(deviceId)) {
      socket.send(JSON.stringify({ type: 'error', error: 'Invalid device id' }));
      return;
    }
    deviceManager.recordInteraction(deviceId);
    // Every value below reaches the device shell: integers only.
    const duration = toInt(durationMs, 1, 60_000, 300);

    // iOS: route swipe through WDA; refused until WebDriverAgent is up (see device-touch).
    if (isIosDevice(deviceId)) {
      const iosStream = activeIosStreams.get(deviceId);
      if (iosStream && iosStream.screenWidth === 0) {
        socket.send(JSON.stringify({ type: 'error', error: 'Touch input needs WebDriverAgent, which is not running on this device' }));
        sendIosTouchState(socket, iosStream);
        return;
      }
      if (iosStream && iosDeviceManager) {
        try {
          await iosDeviceManager.wdaSwipe(deviceId, startX, startY, endX, endY, duration / 1000, { width: iosStream.screenWidth, height: iosStream.screenHeight });
          socket.send(JSON.stringify({ type: 'device-swipe-done', deviceId }));
        } catch (err: any) {
          error(`iOS swipe failed for ${deviceId}: ${err.message}`);
          socket.send(JSON.stringify({ type: 'error', error: `Swipe failed: ${err.message}` }));
          sendJson(socket, { type: 'device-touch-error', deviceId, gesture: 'swipe', error: String(err?.message ?? err) });
        }
      }
      return;
    }

    const stream = activeStreams.get(deviceId);
    if (stream?.minitouchSocket) {
      // Minitouch is active — real-time touch down/move/up events already
      // handled the swipe, so skip to avoid double-scrolling.
      socket.send(JSON.stringify({ type: 'device-swipe-done', deviceId }));
      return;
    } else {
      // ADB swipe fallback
      try {
        await adbShell(
          deviceId, `input swipe ${toInt(startX, -100_000, 100_000, 0)} ${toInt(startY, -100_000, 100_000, 0)} ${toInt(endX, -100_000, 100_000, 0)} ${toInt(endY, -100_000, 100_000, 0)} ${duration}`,
          { timeout: 10000 },
        );
      } catch (err: any) {
        error(`ADB swipe failed for ${deviceId}: ${err.message}`);
        socket.send(JSON.stringify({ type: 'error', error: `Swipe failed: ${err.message}` }));
        return;
      }
    }

    socket.send(JSON.stringify({ type: 'device-swipe-done', deviceId }));
  }, { requires: ['core.devices:manage'] });

  // Navigation buttons (back, home, recents)
  const NAV_KEYCODES: Record<string, string> = {
    back: 'KEYCODE_BACK',
    home: 'KEYCODE_HOME',
    recents: 'KEYCODE_APP_SWITCH',
    power: 'KEYCODE_POWER',
    wake: 'KEYCODE_WAKEUP',
    sleep: 'KEYCODE_SLEEP',
  };

  // iOS nav button → WDA button name mapping
  const IOS_NAV_BUTTONS: Record<string, string> = {
    home: 'home',
    power: 'power',
    wake: 'power',
    sleep: 'power',
    volumeup: 'volumeUp',
    volumedown: 'volumeDown',
  };

  registerWebsocketEndpoint('device-nav', async (message, socket) => {
    const { deviceId, button } = message;
    if (!deviceId || !button) {
      socket.send(JSON.stringify({ type: 'error', error: 'Missing deviceId or button' }));
      return;
    }

    deviceManager.recordInteraction(deviceId);

    // iOS: route nav through WDA press button (or drop if WDA unavailable)
    if (isIosDevice(deviceId)) {
      const iosStream = activeIosStreams.get(deviceId);
      if (iosStream && iosDeviceManager) {
        // No button opens the app switcher: it is a slow drag up from the bottom edge, which needs touch.
        if (button === 'recents') {
          if (iosStream.screenWidth <= 0) {
            socket.send(JSON.stringify({ type: 'error', error: 'Touch input needs WebDriverAgent, which is not running on this device' }));
            sendIosTouchState(socket, iosStream);
            return;
          }
          try {
            await iosDeviceManager.appSwitcher(deviceId, { width: iosStream.screenWidth, height: iosStream.screenHeight });
            socket.send(JSON.stringify({ type: 'device-nav-done', deviceId, button }));
          } catch (err: any) {
            error(`iOS app switcher failed for ${deviceId}: ${err.message}`);
            socket.send(JSON.stringify({ type: 'error', error: `Nav failed: ${err.message}` }));
            sendJson(socket, { type: 'device-touch-error', deviceId, gesture: 'swipe', error: String(err?.message ?? err) });
          }
          return;
        }
        const wdaButton = IOS_NAV_BUTTONS[button];
        if (!wdaButton) {
          socket.send(JSON.stringify({ type: 'error', error: `Unsupported iOS nav button: ${button}` }));
          return;
        }
        try {
          await iosDeviceManager.wdaPressButton(deviceId, wdaButton);
          socket.send(JSON.stringify({ type: 'device-nav-done', deviceId, button }));
        } catch (err: any) {
          error(`WDA nav button ${button} failed for ${deviceId}: ${err.message}`);
          socket.send(JSON.stringify({ type: 'error', error: `Nav failed: ${err.message}` }));
        }
      }
      return;
    }

    const keycode = Object.hasOwn(NAV_KEYCODES, button) ? NAV_KEYCODES[button] : undefined;
    if (!keycode) {
      socket.send(JSON.stringify({ type: 'error', error: `Unknown nav button: ${button}` }));
      return;
    }

    try {
      await adbShell(deviceId, `input keyevent ${keycode}`, { timeout: 5000 });
      socket.send(JSON.stringify({ type: 'device-nav-done', deviceId, button }));
    } catch (err: any) {
      error(`Nav button ${button} failed for ${deviceId}: ${err.message}`);
      socket.send(JSON.stringify({ type: 'error', error: `Nav failed: ${err.message}` }));
    }
  }, { requires: ['core.devices:manage'] });

  // Browser key name → ADB keycode mapping
  const KEY_MAP: Record<string, string> = {
    'Enter': 'KEYCODE_ENTER',
    'Backspace': 'KEYCODE_DEL',
    'Delete': 'KEYCODE_FORWARD_DEL',
    'Escape': 'KEYCODE_BACK',
    'Tab': 'KEYCODE_TAB',
    ' ': 'KEYCODE_SPACE',
    'ArrowUp': 'KEYCODE_DPAD_UP',
    'ArrowDown': 'KEYCODE_DPAD_DOWN',
    'ArrowLeft': 'KEYCODE_DPAD_LEFT',
    'ArrowRight': 'KEYCODE_DPAD_RIGHT',
    'Home': 'KEYCODE_HOME',
    'End': 'KEYCODE_MOVE_END',
    'PageUp': 'KEYCODE_PAGE_UP',
    'PageDown': 'KEYCODE_PAGE_DOWN',
  };

  // Forward key events to device via ADB (or WDA for iOS)
  registerWebsocketEndpoint('device-key', async (message, socket) => {
    const { deviceId, key } = message;
    if (!deviceId || !key) {
      socket.send(JSON.stringify({ type: 'error', error: 'Missing deviceId or key' }));
      return;
    }

    deviceManager.recordInteraction(deviceId);

    // iOS: key input not yet supported via WDA — skip silently
    if (isIosDevice(deviceId)) {
      return;
    }

    try {
      const keycode = typeof key === 'string' && Object.hasOwn(KEY_MAP, key) ? KEY_MAP[key] : undefined;
      if (keycode) {
        await adbShell(deviceId, `input keyevent ${keycode}`, { timeout: 5000 });
      } else if (key.length === 1) {
        // Single character. adb joins its arguments into one device shell line, so quote it for that shell.
        await adbShell(deviceId, `input text ${shQuote(key)}`, { timeout: 5000 });
      } else {
        // Unknown special key — ignore
        return;
      }
      socket.send(JSON.stringify({ type: 'device-key-sent', deviceId, key }));
    } catch (err: any) {
      error(`Failed to send key ${key} to ${deviceId}: ${err.message}`);
      socket.send(JSON.stringify({ type: 'error', error: `Key event failed: ${err.message}` }));
    }
  }, { requires: ['core.devices:manage'] });

  // Clean up stale ADB forwards and device processes from a previous server run.
  (async () => {
    try {
      // Remove all ADB forwards in our port range — they persist across restarts
      const { stdout: fwdList } = await adbGlobal(['forward', '--list'], { timeout: 5000 }).catch(() => ({ stdout: '' }));
      let removed = 0;
      for (const line of fwdList.split('\n')) {
        const match = line.match(/tcp:(\d+)/);
        if (match) {
          const port = parseInt(match[1], 10);
          if (port >= STREAM_PORT_START && port <= STREAM_PORT_END) {
            await adbGlobal(['forward', '--remove', `tcp:${port}`]).catch(() => {});
            removed++;
          }
        }
      }
      if (removed > 0) {
        log(`Boot: removed ${removed} stale ADB forward(s)`);
      }

      // Mark devices for stale process cleanup on first stream start
      const { stdout } = await adbGlobal(['devices'], { timeout: 5000 });
      const lines = stdout.split('\n').filter(l => l.includes('\tdevice'));
      for (const line of lines) {
        const id = line.split('\t')[0];
        previouslyStreamed.add(id);
      }
      if (lines.length > 0) {
        log(`Boot: marked ${lines.length} device(s) for stale process cleanup on first stream start`);
      }
    } catch {
      // ADB not available or no devices
    }
  })();

  log('Live stream WebSocket endpoints registered');
}

/** Check if a device has active stream viewers (used by standby to skip sleeping).
 *  Also returns true while a stream start is still in flight — during the
 *  multi-second Android stream setup no viewer is registered yet, which
 *  previously let the standby loop flip stay_on_while_plugged_in off and let
 *  the device's own idle timer turn the screen off mid-startup. */
export function hasActiveViewers(deviceId: string): boolean {
  if (pendingStarts.has(deviceId)) return true;
  const stream = activeStreams.get(deviceId);
  if ((stream?.viewers.size ?? 0) > 0) return true;
  const iosStream = activeIosStreams.get(deviceId);
  return (iosStream?.viewers.size ?? 0) > 0;
}

/** Test-only: seed/clear pendingStarts so unit tests can assert the behaviour above. */
export function __setPendingForTest(deviceId: string, pending: Promise<DeviceStream> | null): void {
  if (pending) pendingStarts.set(deviceId, pending);
  else pendingStarts.delete(deviceId);
}

export { activeStreams, stopStream, allocatePort, clearDeviceStreamCache, STREAM_PORT_START, STREAM_PORT_END };

// Test-only exports — keeps internals private in normal use.
export const startPollingFallbackForTest = startPollingFallback;
export const _captureFrameViaAdbImpl = captureFrameViaAdb;
export const startDeviceStreamForTest = startDeviceStream;
export const attachMinicapExitHandlerForTest = attachMinicapExitHandler;
export const attachScrcpyExitHandlerForTest = attachScrcpyExitHandler;
export const triggerStreamResetForTest = triggerStreamReset;
export function __setStartStreamOverridesForTest(overrides: StartStreamOverrides | null): void {
  _startStreamOverrides = overrides;
}
