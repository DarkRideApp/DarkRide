import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

// Hermetic: no adb. Every exec/execFile fails fast and spawn throws, so the
// boot cleanup, stopStream's pkills and startDeviceStream's wake call are inert.
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const fail = (...args: any[]) => {
    const cb = args[args.length - 1];
    if (typeof cb === 'function') queueMicrotask(() => cb(new Error('adb stubbed in test'), '', ''));
    return new EventEmitter() as any;
  };
  return {
    ...actual,
    exec: fail,
    execFile: fail,
    spawn: vi.fn(() => { throw new Error('spawn stubbed in test'); }),
  };
});

import { getWebsocketHandler, clearWebsocketHandlers, notifySocketScopesChanged } from './handlers';
import { currentCaller, runWithCaller } from '../auth/request-caller';
import {
  registerLiveStreamEndpoints,
  activeStreams,
  stopStream,
  attachScrcpyH264Pipeline,
  attachScrcpyControlSocket,
  attachScrcpyVideoCloseHandler,
  attachScrcpyExitHandlerForTest,
  createKeyframeCoordinator,
  triggerStreamResetForTest,
  __setPendingForTest,
  __setStartStreamOverridesForTest,
  __clearCarriedInputForTest,
  hasActiveViewers,
  __stopIosStreamForTest,
} from './live-stream';
import { ControlChannel } from './h264/control-channel';
import { newAdapterState } from './h264/bitrate-adapter';
import { RESET_VIDEO_BYTE } from './h264/scrcpy-control';

// ---- fakes ----------------------------------------------------------------

function fakeWs() {
  const ws = new EventEmitter() as any;
  ws.readyState = 1;
  ws.OPEN = 1;
  ws.send = vi.fn();
  /** Parsed JSON text messages, in order. */
  ws.msgs = () => ws.send.mock.calls
    .map((c: any[]) => c[0])
    .filter((m: unknown) => typeof m === 'string')
    .map((m: string) => JSON.parse(m));
  ws.ofType = (t: string) => ws.msgs().filter((m: any) => m.type === t);
  return ws;
}

/** A control socket: ControlSink plus the net.Socket surface live-stream uses. */
function fakeControlSocket() {
  const s = new EventEmitter() as any;
  s.writes = [] as Buffer[];
  s.writableLength = 0;
  s.writable = true;
  s.write = vi.fn((b: Buffer) => { s.writes.push(Buffer.from(b)); return true; });
  s.destroy = vi.fn(() => { queueMicrotask(() => s.emit('close')); });
  s.end = vi.fn(() => { queueMicrotask(() => s.emit('finish')); });
  return s;
}

function fakeVideoSocket() {
  return new EventEmitter() as any;
}

function fakeProc() {
  const p = new EventEmitter() as any;
  p.kill = vi.fn();
  return p;
}

const PROPS = { arch: 'arm64-v8a', apiLevel: 34, screenWidth: 1080, screenHeight: 2400, binariesPushed: true };

/** A DeviceStream with the same input-state broadcast wiring as startDeviceStream. */
function seedStream(deviceId: string, over: Record<string, any> = {}) {
  const stream: any = {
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
    hasLiveVideo: true,
    screenWidth: 1080,
    screenHeight: 2400,
    viewers: new Map(),
    registeredSocketHandlers: new Set(),
    banner: null,
    minicapPort: 0,
    minitouchPort: 0,
    buffer: Buffer.alloc(0),
    readingBanner: false,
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
    keyframeCoordinator: null,
    keyframeStats: { requestsReceived: 0, requestsSent: 0, requestsCoalesced: 0, lastReason: null },
    videoKind: 'h264',
    scrcpyGeneration: 0,
    ...over,
  };
  stream.controlChannel = new ControlChannel({
    onStateChange: (state, reason) => {
      for (const ws of new Set(stream.viewers.values()) as Set<any>) {
        ws.send(JSON.stringify({ type: 'device-input-state', deviceId, state, reason }));
      }
    },
  });
  stream.keyframeCoordinator = createKeyframeCoordinator(stream);
  activeStreams.set(deviceId, stream);
  return stream;
}

/** Attach a control sink and mark capture live: input is ready. */
function makeReady(stream: any) {
  const ctrl = fakeControlSocket();
  attachScrcpyControlSocket(stream, ctrl);
  stream.controlChannel.setCaptureReady(true);
  expect(stream.controlChannel.state).toBe('ready');
  return ctrl;
}

const down = (pointerId = 0, x = 100, y = 200) => ({ kind: 'touch', action: 'down', pointerId, x, y, w: 1080, h: 2400 });
const up = (pointerId = 0, x = 100, y = 200) => ({ kind: 'touch', action: 'up', pointerId, x, y, w: 1080, h: 2400 });

const TOUCH = 2;
const ACTION_DOWN = 0;
const ACTION_UP = 1;
const isTouch = (b: Buffer, action: number) => b[0] === TOUCH && b[1] === action;

let fakeDm: any;
const handler = (name: string) => getWebsocketHandler(name)!.handler;
const input = (msg: any, ws: any) => handler('device-input')({ action: 'device-input', ...msg }, ws);

beforeEach(() => {
  clearWebsocketHandlers();
  fakeDm = {
    onDeviceOffline() {},
    recordInteraction() {},
    noteHumanInput: vi.fn(),
    getDeviceStatus: async () => ({ platform: 'android', isRooted: false }),
  };
  registerLiveStreamEndpoints(fakeDm);
});

afterEach(() => {
  vi.useRealTimers();
  __setStartStreamOverridesForTest(null);
  __clearCarriedInputForTest();
  for (const [id, s] of activeStreams) {
    if (s.pollTimer) clearInterval(s.pollTimer);
    s.keyframeCoordinator?.reset?.();
    activeStreams.delete(id);
  }
});

// ---- device-stream-started + device-input-state ---------------------------

describe('device-stream-started', () => {
  it('device-stream-started advertises video=h264,input=scrcpy for an h264 stream and jpeg/legacy for minicap', async () => {
    seedStream('d-h264', { videoKind: 'h264' });
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-h264', viewerId: 'v1' }, ws);
    expect(ws.ofType('device-stream-started')[0]).toMatchObject({ backend: 'scrcpy', video: 'h264', input: 'scrcpy' });

    seedStream('d-minicap', { videoKind: 'jpeg', minicapProcess: fakeProc() });
    const ws2 = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-minicap', viewerId: 'v2' }, ws2);
    expect(ws2.ofType('device-stream-started')[0]).toMatchObject({ backend: 'minicap', video: 'jpeg', input: 'legacy' });

    seedStream('d-poll', { videoKind: 'jpeg' });
    const ws3 = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-poll', viewerId: 'v3' }, ws3);
    expect(ws3.ofType('device-stream-started')[0]).toMatchObject({ backend: 'polling', video: 'jpeg', input: 'legacy' });
  });

  it('join during restart advertises scrcpy + paused', async () => {
    const stream = seedStream('d-restarting', { videoKind: 'h264', scrcpyProcess: null });
    makeReady(stream);
    triggerStreamResetForTest(stream, 'manual');
    expect(stream.controlChannel.state).toBe('paused');
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-restarting', viewerId: 'v1' }, ws);
    const msgs = ws.msgs();
    const i = msgs.findIndex((m: any) => m.type === 'device-stream-started');
    expect(msgs[i]).toMatchObject({ backend: 'scrcpy', video: 'h264', input: 'scrcpy' });
    expect(msgs[i + 1]).toEqual({ type: 'device-input-state', deviceId: 'd-restarting', state: 'paused', reason: 'restart' });
  });

  it('joining viewer receives device-input-state right after started', async () => {
    const stream = seedStream('d-join');
    makeReady(stream);
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-join', viewerId: 'v1' }, ws);
    const msgs = ws.msgs();
    const i = msgs.findIndex((m: any) => m.type === 'device-stream-started');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(msgs[i + 1]).toEqual({ type: 'device-input-state', deviceId: 'd-join', state: 'ready', reason: null });
  });

  it('iOS streams advertise wda-polling/none/none and send unavailable/backend-wda', async () => {
    vi.useFakeTimers();
    clearWebsocketHandlers();
    const ios: any = {
      isOnline: () => true, fastStreamEnabled: () => false,
      wdaStatus: async () => ({ running: true }),
      hidTouchReady: async () => false,
      launchWda: async () => {},
      wdaScreenshot: async () => ({ image: null }),
      screenshotWithFallback: async () => ({ image: null }),
    };
    fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
    registerLiveStreamEndpoints(fakeDm, ios);
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'ios-1', viewerId: 'v1' }, ws);
    const msgs = ws.msgs();
    const i = msgs.findIndex((m: any) => m.type === 'device-stream-started');
    expect(msgs[i]).toMatchObject({ backend: 'wda-polling', video: 'none', input: 'none' });
    expect(msgs[i + 1]).toEqual({ type: 'device-input-state', deviceId: 'ios-1', state: 'unavailable', reason: 'backend-wda' });

    const ws2 = fakeWs();
    await handler('device-stream-restart')({ deviceId: 'ios-1', viewerId: 'v2' }, ws2);
    const m2 = ws2.msgs();
    const j = m2.findIndex((m: any) => m.type === 'device-stream-started');
    expect(m2[j]).toMatchObject({ backend: 'wda-polling', video: 'none', input: 'none' });
    expect(m2[j + 1]).toEqual({ type: 'device-input-state', deviceId: 'ios-1', state: 'unavailable', reason: 'backend-wda' });
    ws.emit('close');
    ws2.emit('close');
    vi.clearAllTimers();
  });

  // WebDriverAgent taps in points; screenshots are in pixels (2x or 3x on
  // Retina). The viewer scales clicks into whatever screen size the started
  // message reports, so it must be the point size or every tap misses.
  it('iOS streams report the WebDriverAgent window size in points, on start and restart', async () => {
    vi.useFakeTimers();
    clearWebsocketHandlers();
    const ios: any = {
      isOnline: () => true, fastStreamEnabled: () => false,
      wdaStatus: async () => ({ running: false }),
      hidTouchReady: async () => false,
      launchWda: vi.fn(async () => ({ success: true })),
      wdaWindowSize: vi.fn(async () => ({ width: 393, height: 852 })),
      wdaTap: vi.fn(async () => ({ success: true })),
      screenshotWithFallback: async () => ({ image: null }),
    };
    fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
    registerLiveStreamEndpoints(fakeDm, ios);

    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'ios-pt', viewerId: 'v1' }, ws);
    expect(ws.ofType('device-stream-started')[0]).toMatchObject({ screenWidth: 393, screenHeight: 852 });

    expect(ios.launchWda).toHaveBeenCalledWith('ios-pt', { waitMs: 10_000 });

    // Taps arrive in the reported (point) space and go to WDA unchanged, on release.
    await handler('device-touch')({ deviceId: 'ios-pt', eventType: 'down', x: 196, y: 426 }, ws);
    expect(ios.wdaTap).not.toHaveBeenCalled();
    await handler('device-touch')({ deviceId: 'ios-pt', eventType: 'up', x: 196, y: 426 }, ws);
    expect(ios.wdaTap).toHaveBeenCalledWith('ios-pt', 196, 426, { width: 393, height: 852 });
    expect(ws.ofType('device-touch-state').at(-1)).toEqual({ type: 'device-touch-state', deviceId: 'ios-pt', available: true });

    const ws2 = fakeWs();
    await handler('device-stream-restart')({ deviceId: 'ios-pt', viewerId: 'v2' }, ws2);
    expect(ws2.ofType('device-stream-started')[0]).toMatchObject({ screenWidth: 393, screenHeight: 852 });
    ws.emit('close');
    ws2.emit('close');
    vi.clearAllTimers();
  });

  // The Recents button has no iPhone equivalent: the app switcher is a drag up
  // from the bottom edge, so it is sent as that gesture in the live view's own
  // screen size, and refused (with the reason) while touch is off.
  it('iOS Recents opens the app switcher in the live view\'s screen size', async () => {
    vi.useFakeTimers();
    clearWebsocketHandlers();
    const ios: any = {
      isOnline: () => true, fastStreamEnabled: () => false,
      wdaStatus: async () => ({ running: false }),
      hidTouchReady: async () => false,
      launchWda: vi.fn(async () => ({ success: true })),
      wdaWindowSize: vi.fn(async () => ({ width: 393, height: 852 })),
      appSwitcher: vi.fn(async () => ({ success: true })),
      wdaPressButton: vi.fn(async () => ({ success: true })),
      screenshotWithFallback: async () => ({ image: null }),
    };
    fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
    registerLiveStreamEndpoints(fakeDm, ios);
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'ios-rc', viewerId: 'v1' }, ws);

    await handler('device-nav')({ deviceId: 'ios-rc', button: 'recents' }, ws);
    expect(ios.appSwitcher).toHaveBeenCalledWith('ios-rc', { width: 393, height: 852 });
    expect(ios.wdaPressButton).not.toHaveBeenCalled();
    expect(ws.ofType('device-nav-done').at(-1)).toEqual({ type: 'device-nav-done', deviceId: 'ios-rc', button: 'recents' });
    expect(ws.ofType('error')).toHaveLength(0);

    // Home still goes through the button, and a button iOS lacks is still refused.
    await handler('device-nav')({ deviceId: 'ios-rc', button: 'home' }, ws);
    expect(ios.wdaPressButton).toHaveBeenCalledWith('ios-rc', 'home');
    await handler('device-nav')({ deviceId: 'ios-rc', button: 'back' }, ws);
    expect(ws.ofType('error').at(-1).error).toMatch(/Unsupported iOS nav button: back/);

    // A failed drag goes back to the viewer that pressed it.
    ios.appSwitcher.mockRejectedValueOnce(new Error('HID is off'));
    await handler('device-nav')({ deviceId: 'ios-rc', button: 'recents' }, ws);
    expect(ws.ofType('error').at(-1).error).toMatch(/Nav failed: HID is off/);
    expect(ws.ofType('device-touch-error').at(-1)).toMatchObject({ deviceId: 'ios-rc', error: 'HID is off' });
    ws.emit('close');
    vi.clearAllTimers();
  });

  it('iOS Recents is refused, with the reason, while touch is off', async () => {
    vi.useFakeTimers();
    clearWebsocketHandlers();
    const ios: any = {
      isOnline: () => true, fastStreamEnabled: () => false,
      wdaStatus: async () => ({ running: false }),
      hidTouchReady: async () => false,
      launchWda: async () => { throw new Error('still starting'); },
      wdaWindowSize: async () => { throw new Error('not running'); },
      appSwitcher: vi.fn(async () => ({ success: true })),
      touchUnavailableReason: async () => 'Touch is off: WebDriverAgent is not running on this iPhone.',
      screenshotWithFallback: async () => ({ image: 'UE5H', format: 'png' }),
    };
    fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
    registerLiveStreamEndpoints(fakeDm, ios);
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'ios-rc-off', viewerId: 'v1' }, ws);

    await handler('device-nav')({ deviceId: 'ios-rc-off', button: 'recents' }, ws);
    expect(ios.appSwitcher).not.toHaveBeenCalled();
    expect(ws.ofType('error').at(-1).error).toMatch(/needs WebDriverAgent/);
    expect(ws.ofType('device-touch-state').at(-1)).toMatchObject({ available: false });
    ws.emit('close');
    vi.clearAllTimers();
  });

  // WebDriverAgent's start outlives the live view's 10 s wait, so it can come
  // up after the viewer was told 0x0. Touches in that window would be pixel
  // coordinates sent to a points API, so they are dropped; once it answers,
  // viewers get the point size and touch works.
  it('iOS live view: drops touches until WebDriverAgent is up, then announces the point size', async () => {
    vi.useFakeTimers();
    clearWebsocketHandlers();
    let up = false;
    const ios: any = {
      isOnline: () => true, fastStreamEnabled: () => false,
      wdaStatus: async () => ({ running: false }),
      hidTouchReady: async () => false,
      launchWda: async () => { throw new Error('still starting'); },
      wdaWindowSize: vi.fn(async () => { if (!up) throw new Error('not running'); return { width: 393, height: 852 }; }),
      wdaTap: vi.fn(async () => ({ success: true })),
      wdaSwipe: vi.fn(async () => ({ success: true })),
      touchUnavailableReason: vi.fn(async () => 'Touch is off: WebDriverAgent is not running on this iPhone.'),
      screenshotWithFallback: async () => ({ image: 'UE5H', format: 'png' }),
    };
    fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
    registerLiveStreamEndpoints(fakeDm, ios);
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'ios-late', viewerId: 'v1' }, ws);
    expect(ws.ofType('device-stream-started')).toHaveLength(1);
    expect(ws.ofType('device-stream-started')[0]).toMatchObject({ screenWidth: 0, screenHeight: 0 });

    // The viewer is told why touch is off, on start and again when it tries.
    expect(ws.ofType('device-touch-state')).toEqual([
      { type: 'device-touch-state', deviceId: 'ios-late', available: false, reason: 'Touch is off: WebDriverAgent is not running on this iPhone.' },
    ]);
    await handler('device-touch')({ deviceId: 'ios-late', eventType: 'down', x: 600, y: 1200 }, ws);
    await handler('device-touch')({ deviceId: 'ios-late', eventType: 'up', x: 600, y: 1200 }, ws);
    expect(ios.wdaTap).not.toHaveBeenCalled();
    expect(ws.ofType('device-touch-state')).toHaveLength(2);
    await handler('device-swipe')({ deviceId: 'ios-late', startX: 1, startY: 2, endX: 3, endY: 4 }, ws);
    expect(ios.wdaSwipe).not.toHaveBeenCalled();
    expect(ws.ofType('error').at(-1).error).toMatch(/needs WebDriverAgent/);

    up = true;
    await vi.advanceTimersByTimeAsync(200 * 11);
    const started = ws.ofType('device-stream-started');
    expect(started).toHaveLength(2);
    expect(started[1]).toMatchObject({ screenWidth: 393, screenHeight: 852 });

    expect(ws.ofType('device-touch-state').at(-1)).toEqual({ type: 'device-touch-state', deviceId: 'ios-late', available: true });

    await handler('device-touch')({ deviceId: 'ios-late', eventType: 'down', x: 196, y: 426 }, ws);
    await handler('device-touch')({ deviceId: 'ios-late', eventType: 'up', x: 196, y: 426 }, ws);
    expect(ios.wdaTap).toHaveBeenCalledWith('ios-late', 196, 426, { width: 393, height: 852 });

    // Once known, the size is not probed again.
    const probes = ios.wdaWindowSize.mock.calls.length;
    await vi.advanceTimersByTimeAsync(200 * 30);
    expect(ios.wdaWindowSize.mock.calls.length).toBe(probes);
    ws.emit('close');
    vi.clearAllTimers();
  });

  // A drag used to send only a tap where it started, so nothing on an iPhone could be scrolled.
  it('iOS live view: a drag becomes a swipe, a held click a long press, and a failure reaches the viewer', async () => {
    vi.useFakeTimers();
    clearWebsocketHandlers();
    const ios: any = {
      isOnline: () => true, fastStreamEnabled: () => false,
      wdaStatus: async () => ({ running: true }),
      hidTouchReady: async () => true,
      launchWda: vi.fn(async () => ({ success: true })),
      wdaWindowSize: vi.fn(async () => ({ width: 1170, height: 2532 })),
      wdaTap: vi.fn(async () => { throw new Error('the HID helper exited'); }),
      wdaSwipe: vi.fn(async () => ({ success: true })),
      wdaLongPress: vi.fn(async () => ({ success: true })),
      screenshotWithFallback: async () => ({ image: null }),
    };
    fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
    registerLiveStreamEndpoints(fakeDm, ios);
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'ios-drag', viewerId: 'v1' }, ws);
    const touch = (eventType: string, x: number, y: number) => handler('device-touch')({ deviceId: 'ios-drag', eventType, x, y }, ws);
    const space = { width: 1170, height: 2532 };

    await touch('down', 585, 2000);
    vi.advanceTimersByTime(100);
    await touch('move', 585, 1500);
    vi.advanceTimersByTime(150);
    await touch('move', 585, 900);
    vi.advanceTimersByTime(400);
    await touch('up', 585, 900);
    expect(ios.wdaSwipe).toHaveBeenCalledWith('ios-drag', 585, 2000, 585, 900, 0.25, space);
    expect(ios.wdaTap).not.toHaveBeenCalled();

    await touch('down', 300, 300);
    vi.advanceTimersByTime(800);
    await touch('up', 300, 300);
    expect(ios.wdaLongPress).toHaveBeenCalledWith('ios-drag', 300, 300, 0.8, space);

    await touch('down', 300, 300);
    await touch('up', 300, 300);
    expect(ios.wdaTap).toHaveBeenCalledWith('ios-drag', 300, 300, space);
    expect(ws.ofType('device-touch-error')).toEqual([
      { type: 'device-touch-error', deviceId: 'ios-drag', gesture: 'tap', error: 'the HID helper exited' },
    ]);
    ws.emit('close');
    vi.clearAllTimers();
  });

  it('iOS live view: reports each distinct capture error once, and stops after 10 failures in a row', async () => {
    vi.useFakeTimers();
    clearWebsocketHandlers();
    const ios: any = {
      isOnline: () => true, fastStreamEnabled: () => false,
      wdaStatus: async () => ({ running: false }),
      hidTouchReady: async () => false,
      launchWda: async () => { throw new Error('not installed'); },
      wdaWindowSize: async () => { throw new Error('not running'); },
      screenshotWithFallback: vi.fn(async () => { throw new Error('Developer Mode is off'); }),
    };
    fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
    registerLiveStreamEndpoints(fakeDm, ios);
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'ios-fail', viewerId: 'v1' }, ws);

    await vi.advanceTimersByTimeAsync(200 * 5);
    expect(ws.ofType('error')).toEqual([{ type: 'error', error: 'Screen capture failed: Developer Mode is off' }]);
    expect(hasActiveViewers('ios-fail')).toBe(true);

    await vi.advanceTimersByTimeAsync(200 * 10);
    expect(ws.ofType('error').map((m: any) => m.error)).toEqual([
      'Screen capture failed: Developer Mode is off',
      'Screen capture keeps failing — stream stopped.',
    ]);
    expect(hasActiveViewers('ios-fail')).toBe(false);
    const calls = ios.screenshotWithFallback.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(ios.screenshotWithFallback.mock.calls.length).toBe(calls);
    vi.clearAllTimers();
  });

  it('iOS live view: a successful frame resets the failure count', async () => {
    vi.useFakeTimers();
    clearWebsocketHandlers();
    let n = 0;
    const ios: any = {
      isOnline: () => true, fastStreamEnabled: () => false,
      wdaStatus: async () => ({ running: false }),
      hidTouchReady: async () => false,
      launchWda: async () => { throw new Error('not installed'); },
      wdaWindowSize: async () => { throw new Error('not running'); },
      // fail 9 times, succeed once, repeat
      screenshotWithFallback: vi.fn(async () => {
        if (++n % 10 === 0) return { image: 'UE5H', format: 'png' };
        throw new Error('slow device');
      }),
    };
    fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
    registerLiveStreamEndpoints(fakeDm, ios);
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'ios-flaky', viewerId: 'v1' }, ws);
    await vi.advanceTimersByTimeAsync(200 * 35);
    expect(hasActiveViewers('ios-flaky')).toBe(true);
    expect(ws.ofType('device-frame').length).toBeGreaterThanOrEqual(3);
    ws.emit('close');
    vi.clearAllTimers();
  });

  describe('iOS fast feed (opt-in ios screenshot --stream)', () => {
    function fakeIos(enabled: boolean) {
      let onFrame!: (img: Buffer, fmt: 'jpeg' | 'png') => void;
      let onEnd!: (reason: string) => void;
      const handle = { port: 9500, stop: vi.fn() };
      const ios: any = {
        isOnline: () => true,
        wdaStatus: async () => ({ running: false }),
        hidTouchReady: async () => false,
        launchWda: async () => { throw new Error('not installed'); },
        wdaWindowSize: async () => { throw new Error('not running'); },
        screenshotWithFallback: vi.fn(async () => ({ image: 'UE9MTA==', format: 'png' })),
        fastStreamEnabled: () => enabled,
        startScreenStream: vi.fn(async (_id: string, f: typeof onFrame, e: typeof onEnd) => { onFrame = f; onEnd = e; return handle; }),
      };
      return { ios, handle, frame: (s: string, fmt: 'jpeg' | 'png' = 'jpeg') => onFrame(Buffer.from(s), fmt), end: (r: string) => onEnd(r) };
    }

    async function open(f: ReturnType<typeof fakeIos>, id: string) {
      vi.useFakeTimers();
      clearWebsocketHandlers();
      fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
      registerLiveStreamEndpoints(fakeDm, f.ios);
      const ws = fakeWs();
      await handler('device-stream-start')({ deviceId: id, viewerId: 'v1' }, ws);
      await vi.advanceTimersByTimeAsync(200); // the first tick with a viewer starts the feed
      return ws;
    }

    it('is not used unless enabled', async () => {
      const f = fakeIos(false);
      const ws = await open(f, 'ios-nofast');
      expect(f.ios.startScreenStream).not.toHaveBeenCalled();
      ws.emit('close');
      vi.clearAllTimers();
    });

    it('forwards feed frames to viewers and pauses screenshot polling while it delivers', async () => {
      const f = fakeIos(true);
      const ws = await open(f, 'ios-fast');
      expect(f.ios.startScreenStream).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 10; i++) {
        f.frame(`J${i}`);
        await vi.advanceTimersByTimeAsync(200);
      }
      const frames = ws.ofType('device-frame').map((m: any) => Buffer.from(m.frame, 'base64').toString());
      expect(frames).toEqual(['J0', 'J1', 'J2', 'J3', 'J4', 'J5', 'J6', 'J7', 'J8', 'J9']);
      expect(f.ios.screenshotWithFallback).not.toHaveBeenCalled();
      ws.emit('close');
      vi.clearAllTimers();
    });

    it('falls back to polling, and says so, when the feed ends', async () => {
      const f = fakeIos(true);
      const ws = await open(f, 'ios-fast-end');
      f.frame('J0');
      f.end('no frame for 10s');
      expect(ws.ofType('error').at(-1).error).toBe('Fast iOS stream stopped (no frame for 10s); using screenshots');
      await vi.advanceTimersByTimeAsync(400);
      expect(f.ios.screenshotWithFallback).toHaveBeenCalled();
      ws.emit('close');
      vi.clearAllTimers();
    });

    it('falls back to polling when the feed cannot start', async () => {
      const f = fakeIos(true);
      f.ios.startScreenStream.mockRejectedValue(new Error('Developer Mode is off'));
      const ws = await open(f, 'ios-fast-fail');
      expect(ws.ofType('error').at(-1).error).toMatch(/Fast iOS stream unavailable \(Developer Mode is off\)/);
      await vi.advanceTimersByTimeAsync(400);
      expect(f.ios.screenshotWithFallback).toHaveBeenCalled();
      ws.emit('close');
      vi.clearAllTimers();
    });

    it('stops the feed when the last viewer leaves', async () => {
      const f = fakeIos(true);
      const ws = await open(f, 'ios-fast-close');
      ws.emit('close');
      await vi.advanceTimersByTimeAsync(0);
      // The stream may linger briefly for a reconnect; stopping it stops the feed.
      __stopIosStreamForTest('ios-fast-close');
      expect(f.handle.stop).toHaveBeenCalled();
      vi.clearAllTimers();
    });

    it('a slow viewer skips frames instead of queueing them', async () => {
      const f = fakeIos(true);
      const ws = await open(f, 'ios-fast-slow');
      ws.bufferedAmount = 5 * 1024 * 1024;
      f.frame('J0');
      expect(ws.ofType('device-frame')).toHaveLength(0);
      ws.bufferedAmount = 1024;
      f.frame('J1');
      expect(ws.ofType('device-frame')).toHaveLength(1);
      ws.emit('close');
      vi.clearAllTimers();
    });
  });

  it('iOS live view with touch over HID does not wait for WebDriverAgent and reports the HID touch size', async () => {
    vi.useFakeTimers();
    clearWebsocketHandlers();
    const ios: any = {
      isOnline: () => true, fastStreamEnabled: () => false,
      wdaStatus: async () => ({ running: false }),
      hidTouchReady: vi.fn(async () => true),
      launchWda: vi.fn(async () => { throw new Error('not installed'); }),
      // With HID and no WebDriverAgent the manager reports screenshot pixels.
      wdaWindowSize: vi.fn(async () => ({ width: 1125, height: 2436 })),
      screenshotWithFallback: async () => ({ image: null }),
    };
    fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
    registerLiveStreamEndpoints(fakeDm, ios);
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'ios-hid', viewerId: 'v1' }, ws);
    // Started for typing, but not waited for.
    expect(ios.launchWda).toHaveBeenCalledWith('ios-hid');
    expect(ws.ofType('device-stream-started')[0]).toMatchObject({ screenWidth: 1125, screenHeight: 2436 });
    ws.emit('close');
    vi.clearAllTimers();
  });

  it('iOS streams report no screen size when WebDriverAgent is not running (read-only view)', async () => {
    vi.useFakeTimers();
    clearWebsocketHandlers();
    const ios: any = {
      isOnline: () => true, fastStreamEnabled: () => false,
      wdaStatus: async () => ({ running: false }),
      hidTouchReady: async () => false,
      launchWda: async () => { throw new Error('not installed'); },
      wdaWindowSize: vi.fn(async () => { throw new Error('WebDriverAgent is not running'); }),
      screenshotWithFallback: async () => ({ image: null }),
    };
    fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
    registerLiveStreamEndpoints(fakeDm, ios);
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'ios-ro', viewerId: 'v1' }, ws);
    expect(ws.ofType('device-stream-started')[0]).toMatchObject({ screenWidth: 0, screenHeight: 0 });
    ws.emit('close');
    vi.clearAllTimers();
  });
});

// ---- device-input -----------------------------------------------------------

describe('device-input', () => {
  it('device-input touch down writes 32-byte INJECT_TOUCH to the control socket', () => {
    const stream = seedStream('d-in1');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    input({ deviceId: 'd-in1', viewerId: 'v1', events: [down()] }, ws);
    expect(ctrl.writes).toHaveLength(1);
    expect(ctrl.writes[0]).toHaveLength(32);
    expect(isTouch(ctrl.writes[0], ACTION_DOWN)).toBe(true);
  });

  it('the handler is synchronous (no promise returned)', () => {
    const stream = seedStream('d-sync');
    makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    const r = input({ deviceId: 'd-sync', viewerId: 'v1', events: [down()] }, ws);
    expect(r).toBeUndefined();
  });

  it('device-input does not request a keyframe and calls noteHumanInput once', () => {
    const stream = seedStream('d-in2');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    const req = vi.spyOn(stream.keyframeCoordinator, 'request');
    input({ deviceId: 'd-in2', viewerId: 'v1', events: [down(0), down(1), up(0), up(1)] }, ws);
    expect(req).not.toHaveBeenCalled();
    expect(ctrl.writes.some((b: Buffer) => b.length === 1 && b[0] === RESET_VIDEO_BYTE)).toBe(false);
    expect(fakeDm.noteHumanInput).toHaveBeenCalledTimes(1);
    expect(fakeDm.noteHumanInput).toHaveBeenCalledWith('d-in2');
  });

  it('65 events → one error, nothing written', () => {
    const stream = seedStream('d-in3');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    input({ deviceId: 'd-in3', viewerId: 'v1', events: Array.from({ length: 65 }, () => down()) }, ws);
    expect(ctrl.writes).toHaveLength(0);
    expect(ws.ofType('error')).toEqual([{ type: 'error', error: 'device-input: too many events' }]);
  });

  it('64 events are accepted', () => {
    const stream = seedStream('d-in3b');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    const evs = Array.from({ length: 32 }, (_, i) => [down(i % 10), up(i % 10)]).flat();
    input({ deviceId: 'd-in3b', viewerId: 'v1', events: evs }, ws);
    expect(ctrl.writes).toHaveLength(64);
    expect(ws.ofType('error')).toHaveLength(0);
  });

  it('[] → nothing, no error', () => {
    const stream = seedStream('d-in4');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    input({ deviceId: 'd-in4', viewerId: 'v1', events: [] }, ws);
    expect(ctrl.writes).toHaveLength(0);
    expect(ws.send).not.toHaveBeenCalled();
    expect(fakeDm.noteHumanInput).not.toHaveBeenCalled();
  });

  it('events that are not an array → error, nothing written', () => {
    const stream = seedStream('d-in4b');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    input({ deviceId: 'd-in4b', viewerId: 'v1', events: { 0: down() } }, ws);
    expect(ctrl.writes).toHaveLength(0);
    expect(ws.ofType('error')).toHaveLength(1);
  });

  it('invalid event skipped, valid sibling written', () => {
    const stream = seedStream('d-in5');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    input({ deviceId: 'd-in5', viewerId: 'v1', events: [{ kind: 'touch', action: 'press' }, down()] }, ws);
    expect(ctrl.writes).toHaveLength(1);
    expect(isTouch(ctrl.writes[0], ACTION_DOWN)).toBe(true);
    expect(stream.controlChannel.counters('v1').rejected).toBe(1);
  });

  it('unknown viewer → error, nothing written', () => {
    vi.useFakeTimers();
    const stream = seedStream('d-in6');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    const other = fakeWs();
    stream.viewers.set('v1', other);
    input({ deviceId: 'd-in6', viewerId: 'v1', events: [down()] }, ws); // bound to another socket
    input({ deviceId: 'd-in6', viewerId: 'nobody', events: [down()] }, ws);
    expect(ctrl.writes).toHaveLength(0);
    expect(ws.ofType('error')).toEqual([{ type: 'error', error: 'device-input: unknown viewer' }]);
    vi.advanceTimersByTime(1001);
    input({ deviceId: 'd-in6', viewerId: 'nobody', events: [down()] }, ws);
    expect(ws.ofType('error')).toHaveLength(2);
    expect(fakeDm.noteHumanInput).not.toHaveBeenCalled();
  });

  it('no stream → device-input-state unavailable/no-stream, rate limited', () => {
    vi.useFakeTimers();
    const ws = fakeWs();
    input({ deviceId: 'd-none', viewerId: 'v1', events: [down()] }, ws);
    input({ deviceId: 'd-none', viewerId: 'v1', events: [down()] }, ws);
    expect(ws.ofType('device-input-state')).toEqual([
      { type: 'device-input-state', deviceId: 'd-none', state: 'unavailable', reason: 'no-stream' },
    ]);
    vi.advanceTimersByTime(1001);
    input({ deviceId: 'd-none', viewerId: 'v1', events: [down()] }, ws);
    expect(ws.ofType('device-input-state')).toHaveLength(2);
    // A different socket has its own limit.
    const ws2 = fakeWs();
    input({ deviceId: 'd-none', viewerId: 'v1', events: [down()] }, ws2);
    expect(ws2.ofType('device-input-state')).toHaveLength(1);
  });

  it('start still pending → no-stream, nothing written', () => {
    const stream = seedStream('d-pend');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    __setPendingForTest('d-pend', new Promise(() => {}));
    try {
      input({ deviceId: 'd-pend', viewerId: 'v1', events: [down()] }, ws);
    } finally {
      __setPendingForTest('d-pend', null);
    }
    expect(ctrl.writes).toHaveLength(0);
    expect(ws.ofType('device-input-state')[0]).toMatchObject({ state: 'unavailable', reason: 'no-stream' });
  });

  it('two back-to-back messages write in order', () => {
    const stream = seedStream('d-in7');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    input({ deviceId: 'd-in7', viewerId: 'v1', events: [down()] }, ws);
    input({ deviceId: 'd-in7', viewerId: 'v1', events: [up()] }, ws);
    expect(ctrl.writes).toHaveLength(2);
    expect(isTouch(ctrl.writes[0], ACTION_DOWN)).toBe(true);
    expect(isTouch(ctrl.writes[1], ACTION_UP)).toBe(true);
  });

  it('same viewerId from new socket releases old pointers before new down', async () => {
    const stream = seedStream('d-rebind');
    const ctrl = makeReady(stream);
    const ws1 = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-rebind', viewerId: 'v1' }, ws1);
    input({ deviceId: 'd-rebind', viewerId: 'v1', events: [down()] }, ws1);

    const ws2 = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-rebind', viewerId: 'v1' }, ws2);
    expect(stream.viewers.get('v1')).toBe(ws2);
    input({ deviceId: 'd-rebind', viewerId: 'v1', events: [down()] }, ws2);

    expect(ctrl.writes).toHaveLength(3);
    expect(isTouch(ctrl.writes[0], ACTION_DOWN)).toBe(true);
    expect(isTouch(ctrl.writes[1], ACTION_UP)).toBe(true);
    expect(isTouch(ctrl.writes[2], ACTION_DOWN)).toBe(true);
    // The old socket can no longer drive this viewer.
    input({ deviceId: 'd-rebind', viewerId: 'v1', events: [up()] }, ws1);
    expect(ctrl.writes).toHaveLength(3);
  });

  it('old socket closing after rebind releases nothing', async () => {
    const stream = seedStream('d-rebind2');
    const ctrl = makeReady(stream);
    const ws1 = fakeWs();
    const ws2 = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-rebind2', viewerId: 'v1' }, ws1);
    await handler('device-stream-start')({ deviceId: 'd-rebind2', viewerId: 'v1' }, ws2);
    input({ deviceId: 'd-rebind2', viewerId: 'v1', events: [down()] }, ws2);
    const before = ctrl.writes.length;
    ws1.emit('close');
    expect(ctrl.writes).toHaveLength(before);
    expect(stream.viewers.get('v1')).toBe(ws2);
    // The bound socket closing does release.
    ws2.emit('close');
    expect(ctrl.writes).toHaveLength(before + 1);
    expect(isTouch(ctrl.writes[before], ACTION_UP)).toBe(true);
  });

  it('stream stop releases the viewer\'s held pointers', () => {
    const stream = seedStream('d-stop');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    input({ deviceId: 'd-stop', viewerId: 'v1', events: [down()] }, ws);
    handler('device-stream-stop')({ deviceId: 'd-stop', viewerId: 'v1' }, ws);
    expect(ctrl.writes).toHaveLength(2);
    expect(isTouch(ctrl.writes[1], ACTION_UP)).toBe(true);
    expect(stream.viewers.has('v1')).toBe(false);
    expect(ws.ofType('device-stream-stopped')).toEqual([{ type: 'device-stream-stopped', deviceId: 'd-stop', reason: 'stopped' }]);
  });

  it('stream stop with a viewerId bound to another socket does nothing', () => {
    const stream = seedStream('d-stopother');
    const ctrl = makeReady(stream);
    const owner = fakeWs();
    const stranger = fakeWs();
    stream.viewers.set('v1', owner);
    input({ deviceId: 'd-stopother', viewerId: 'v1', events: [down()] }, owner);
    handler('device-stream-stop')({ deviceId: 'd-stopother', viewerId: 'v1' }, stranger);
    expect(stream.viewers.get('v1')).toBe(owner);
    expect(ctrl.writes).toHaveLength(1); // no release
    input({ deviceId: 'd-stopother', viewerId: 'v1', events: [up()] }, owner);
    expect(ctrl.writes).toHaveLength(2);
  });

  it('rebind starts the viewer\'s counters afresh', async () => {
    const stream = seedStream('d-rebindcount');
    makeReady(stream);
    const ws1 = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-rebindcount', viewerId: 'v1' }, ws1);
    input({ deviceId: 'd-rebindcount', viewerId: 'v1', events: [down(), up()] }, ws1);
    expect(stream.controlChannel.counters('v1').events).toBe(2);
    const ws2 = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-rebindcount', viewerId: 'v1' }, ws2);
    expect(stream.controlChannel.counters('v1').events).toBe(0);
    input({ deviceId: 'd-rebindcount', viewerId: 'v1', events: [down()] }, ws2);
    expect(stream.controlChannel.counters('v1').events).toBe(1);
  });

  it('stream stop without viewerId releases every viewer bound to that socket', () => {
    const stream = seedStream('d-stop2');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    const other = fakeWs();
    stream.viewers.set('a', ws);
    stream.viewers.set('b', ws);
    stream.viewers.set('c', other);
    input({ deviceId: 'd-stop2', viewerId: 'a', events: [down()] }, ws);
    input({ deviceId: 'd-stop2', viewerId: 'b', events: [down()] }, ws);
    input({ deviceId: 'd-stop2', viewerId: 'c', events: [down()] }, other);
    handler('device-stream-stop')({ deviceId: 'd-stop2' }, ws);
    expect(ctrl.writes.slice(3).every((b: Buffer) => isTouch(b, ACTION_UP))).toBe(true);
    expect(ctrl.writes).toHaveLength(5);
    expect([...stream.viewers.keys()]).toEqual(['c']);
  });
});

// ---- scrcpy lifecycle -------------------------------------------------------

describe('scrcpy lifecycle → input state', () => {
  function liveScrcpyStream(id: string) {
    const stream = seedStream(id, { scrcpyProcess: fakeProc(), scrcpyLastStartAt: Date.now() });
    stream.viewers.set('v1', fakeWs());
    makeReady(stream);
    const video = fakeVideoSocket();
    return { stream, video };
  }

  it('unexpected scrcpy death then respawn stays paused, not unavailable', async () => {
    vi.useFakeTimers();
    const { stream, video } = liveScrcpyStream('d-death');
    const relaunch = vi.fn(async () => true);
    attachScrcpyVideoCloseHandler('d-death', stream, video, PROPS as any, { relaunch, kill: async () => {} });
    attachScrcpyExitHandlerForTest('d-death', stream, stream.scrcpyProcess);
    const proc = stream.scrcpyProcess;
    video.emit('close');
    expect(stream.controlChannel.state).toBe('paused');
    expect(stream.controlChannel.reason).toBe('restart');
    proc.emit('exit', 1); // interim polling: input state untouched
    expect(stream.controlChannel.state).toBe('paused');
    await vi.advanceTimersByTimeAsync(1500);
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(stream.controlChannel.state).toBe('paused');
    expect(stream.controlChannel.reason).toBe('restart');
  });

  it('close then exit ends unavailable/fallback-polling (relaunch fails)', async () => {
    vi.useFakeTimers();
    const { stream, video } = liveScrcpyStream('d-ce');
    attachScrcpyVideoCloseHandler('d-ce', stream, video, PROPS as any, { relaunch: async () => false, kill: async () => {} });
    attachScrcpyExitHandlerForTest('d-ce', stream, stream.scrcpyProcess);
    const proc = stream.scrcpyProcess;
    video.emit('close');
    proc.emit('exit', 1);
    await vi.advanceTimersByTimeAsync(1500);
    expect(stream.controlChannel.state).toBe('unavailable');
    expect(stream.controlChannel.reason).toBe('fallback-polling');
    expect(stream.videoKind).toBe('jpeg');
    expect(stream.pollTimer).not.toBeNull();
  });

  it('exit then close ends unavailable/fallback-polling', () => {
    vi.useFakeTimers();
    const { stream, video } = liveScrcpyStream('d-ec');
    const relaunch = vi.fn(async () => true);
    attachScrcpyVideoCloseHandler('d-ec', stream, video, PROPS as any, { relaunch, kill: async () => {} });
    attachScrcpyExitHandlerForTest('d-ec', stream, stream.scrcpyProcess);
    stream.scrcpyProcess.emit('exit', 1);
    expect(stream.controlChannel.state).toBe('ready'); // exit handler leaves the channel alone
    video.emit('close');
    expect(stream.controlChannel.state).toBe('unavailable');
    expect(stream.controlChannel.reason).toBe('fallback-polling');
    expect(stream.videoKind).toBe('jpeg');
    expect(stream.scrcpyControlSocket).toBeNull();
    expect(relaunch).not.toHaveBeenCalled();
  });

  it('relaunch failure ends unavailable/fallback-polling', async () => {
    vi.useFakeTimers();
    const { stream, video } = liveScrcpyStream('d-relfail');
    attachScrcpyVideoCloseHandler('d-relfail', stream, video, PROPS as any, {
      relaunch: async () => { throw new Error('boom'); },
      kill: async () => {},
    });
    triggerStreamResetForTest(stream, 'manual');
    expect(stream.controlChannel.state).toBe('paused');
    video.emit('close');
    await vi.advanceTimersByTimeAsync(500);
    expect(stream.controlChannel.state).toBe('unavailable');
    expect(stream.controlChannel.reason).toBe('fallback-polling');
    expect(stream.videoKind).toBe('jpeg');
    expect(stream.pollTimer).not.toBeNull();
  });

  it('relaunch returning false after a controlled restart ends unavailable/fallback-polling', async () => {
    vi.useFakeTimers();
    const { stream, video } = liveScrcpyStream('d-relfalse');
    attachScrcpyVideoCloseHandler('d-relfalse', stream, video, PROPS as any, { relaunch: async () => false, kill: async () => {} });
    triggerStreamResetForTest(stream, 'manual');
    video.emit('close');
    await vi.advanceTimersByTimeAsync(500);
    expect(stream.controlChannel.reason).toBe('fallback-polling');
    expect(stream.pollTimer).not.toBeNull();
  });

  it('giving up after rapid restarts ends unavailable/fallback-polling', () => {
    const { stream, video } = liveScrcpyStream('d-giveup');
    stream.scrcpyRestartCount = 2;
    attachScrcpyVideoCloseHandler('d-giveup', stream, video, PROPS as any, { relaunch: async () => true, kill: async () => {} });
    video.emit('close');
    expect(stream.controlChannel.state).toBe('unavailable');
    expect(stream.controlChannel.reason).toBe('fallback-polling');
    expect(stream.videoKind).toBe('jpeg');
  });

  it('close with no viewers ends unavailable/stopped', () => {
    const { stream, video } = liveScrcpyStream('d-noview');
    stream.viewers.clear();
    attachScrcpyVideoCloseHandler('d-noview', stream, video, PROPS as any, { relaunch: async () => true, kill: async () => {} });
    video.emit('close');
    expect(stream.controlChannel.state).toBe('unavailable');
    expect(stream.controlChannel.reason).toBe('stopped');
  });

  it('a stopped stream\'s late close and exit touch nothing', () => {
    const { stream, video } = liveScrcpyStream('d-late');
    const relaunch = vi.fn(async () => true);
    attachScrcpyVideoCloseHandler('d-late', stream, video, PROPS as any, { relaunch, kill: async () => {} });
    const proc = stream.scrcpyProcess;
    attachScrcpyExitHandlerForTest('d-late', stream, proc);
    stopStream('d-late');
    const reason = stream.controlChannel.reason;
    proc.emit('exit', 1);
    video.emit('close');
    expect(stream.controlChannel.reason).toBe(reason);
    expect(stream.pollTimer).toBeNull();
    expect(relaunch).not.toHaveBeenCalled();
  });

  it('a stream stopped during the relaunch kill is not relaunched and its viewers hear nothing more', async () => {
    vi.useFakeTimers();
    __setStartStreamOverridesForTest({
      getDeviceProperties: async () => ({ ...PROPS }),
      tryStartMinicap: async () => false,
      startMinitouch: async () => false,
      tryStartScrcpy: async () => true,
    });
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-killstop', viewerId: 'v1' }, ws);
    const stream: any = activeStreams.get('d-killstop');
    stream.scrcpyProcess = fakeProc();
    stream.scrcpyLastStartAt = Date.now();
    makeReady(stream);
    const video = fakeVideoSocket();
    const relaunch = vi.fn(async () => true);
    attachScrcpyVideoCloseHandler('d-killstop', stream, video, PROPS as any, {
      relaunch,
      kill: async () => { stopStream('d-killstop'); },
    });
    video.emit('close');
    await vi.advanceTimersByTimeAsync(1500);
    expect(relaunch).not.toHaveBeenCalled();
    const after = ws.send.mock.calls.length;
    // A late state change on the dead stream's channel reaches no one.
    stream.controlChannel.attach(fakeControlSocket());
    stream.controlChannel.setCaptureReady(true);
    expect(ws.send.mock.calls.length).toBe(after);
    expect(ws.ofType('device-input-state').at(-1)).toMatchObject({ state: 'unavailable', reason: 'stopped' });
    vi.clearAllTimers();
  });

  it('exit first with no viewers ends unavailable/stopped with no video', () => {
    const { stream, video } = liveScrcpyStream('d-exit0');
    stream.viewers.clear();
    attachScrcpyVideoCloseHandler('d-exit0', stream, video, PROPS as any, { relaunch: async () => true, kill: async () => {} });
    attachScrcpyExitHandlerForTest('d-exit0', stream, stream.scrcpyProcess);
    stream.scrcpyProcess.emit('exit', 1);
    video.emit('close');
    expect(stream.controlChannel.reason).toBe('stopped');
    expect(stream.videoKind).toBe('none');
    expect(stream.pollTimer).toBeNull();
  });

  it('a viewer joining a dead stream (closed with no viewers) gets a fresh stream with video', async () => {
    vi.useFakeTimers();
    const { stream, video } = liveScrcpyStream('d-idlejoin');
    stream.viewers.clear();
    attachScrcpyVideoCloseHandler('d-idlejoin', stream, video, PROPS as any, { relaunch: async () => true, kill: async () => {} });
    video.emit('close');
    expect(stream.videoKind).toBe('none');
    __setStartStreamOverridesForTest({
      getDeviceProperties: async () => ({ ...PROPS }),
      tryStartMinicap: async () => false,
      startMinitouch: async () => false,
      tryStartScrcpy: async () => true,
    });
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-idlejoin', viewerId: 'late' }, ws);
    const fresh: any = activeStreams.get('d-idlejoin');
    expect(fresh).not.toBe(stream);
    expect(fresh.viewers.get('late')).toBe(ws);
    expect(ws.ofType('device-stream-stopped')).toHaveLength(0); // the dead stream had no viewers
    expect(ws.ofType('device-stream-started')[0]).toMatchObject({ backend: 'scrcpy', video: 'h264', input: 'scrcpy' });
    vi.clearAllTimers();
  });

  it('a stream that still has a video source is joined, not replaced', async () => {
    const stream = seedStream('d-alive', { videoKind: 'jpeg', pollTimer: setInterval(() => {}, 60_000) });
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-alive', viewerId: 'v1' }, ws);
    expect(activeStreams.get('d-alive')).toBe(stream);
  });

  it('a late exit from a previous run is ignored', () => {
    const { stream } = liveScrcpyStream('d-lateexit');
    const oldProc = stream.scrcpyProcess;
    attachScrcpyExitHandlerForTest('d-lateexit', stream, oldProc);
    const newProc = fakeProc();
    stream.scrcpyProcess = newProc; // a relaunch replaced the process
    oldProc.emit('exit', 137);
    expect(stream.scrcpyProcess).toBe(newProc);
    expect(stream.pollTimer).toBeNull();
    expect(stream.controlChannel.state).toBe('ready');
  });

  it('control socket connect failure is reported as no-control-socket (attach then first frame stays unavailable)', () => {
    // Exercised through the channel directly: the connect-failure site calls
    // markUnavailable('no-control-socket'); a later first frame cannot make it ready.
    const stream = seedStream('d-noctrl');
    attachScrcpyH264Pipeline(stream, fakeVideoSocket());
    stream.controlChannel.markUnavailable('no-control-socket');
    stream.controlChannel.setCaptureReady(true);
    expect(stream.controlChannel.state).toBe('unavailable');
  });
});

describe('keyframes and the per-run generation', () => {
  it('keyframe request before first frame after restart is dropped', () => {
    const stream = seedStream('d-kf');
    const v1 = fakeVideoSocket();
    attachScrcpyH264Pipeline(stream, v1);
    const c1 = fakeControlSocket();
    attachScrcpyControlSocket(stream, c1);
    v1.emit('data', Buffer.from([0, 0, 0, 1, 0x67]));
    expect(stream.controlChannel.state).toBe('ready');
    expect(stream.keyframeCoordinator.request()).toBe('sent');
    expect(c1.writes.filter((b: Buffer) => b[0] === RESET_VIDEO_BYTE)).toHaveLength(1);

    triggerStreamResetForTest(stream, 'manual');
    const v2 = fakeVideoSocket();
    attachScrcpyH264Pipeline(stream, v2);
    const c2 = fakeControlSocket();
    attachScrcpyControlSocket(stream, c2);
    expect(stream.controlChannel.state).toBe('paused');
    stream.keyframeCoordinator.request();
    expect(c2.writes).toHaveLength(0);

    v2.emit('data', Buffer.from([0, 0, 0, 1, 0x67]));
    expect(stream.controlChannel.state).toBe('ready');
    stream.keyframeCoordinator.reset();
    stream.keyframeCoordinator.request();
    expect(c2.writes.filter((b: Buffer) => b.length === 1 && b[0] === RESET_VIDEO_BYTE)).toHaveLength(1);
  });

  it('a previous run\'s first frame never marks the new run ready', () => {
    const stream = seedStream('d-gen');
    const oldVideo = fakeVideoSocket();
    attachScrcpyH264Pipeline(stream, oldVideo); // run 1: no frame yet
    const newVideo = fakeVideoSocket();
    attachScrcpyH264Pipeline(stream, newVideo); // run 2
    const ctrl = fakeControlSocket();
    attachScrcpyControlSocket(stream, ctrl);

    oldVideo.emit('data', Buffer.from([0, 0, 0, 1, 0x67])); // late, stale
    expect(stream.controlChannel.state).toBe('paused');
    expect(stream.captureReady).toBe(false);
    stream.keyframeCoordinator.request();
    expect(ctrl.writes).toHaveLength(0);

    newVideo.emit('data', Buffer.from([0, 0, 0, 1, 0x67]));
    expect(stream.controlChannel.state).toBe('ready');
    expect(stream.captureReady).toBe(true);
  });

  it('device-touch keeps requesting keyframes through the coordinator', async () => {
    const stream = seedStream('d-touch', { minitouchSocket: { write: vi.fn() } });
    const ctrl = makeReady(stream);
    await handler('device-touch')({ deviceId: 'd-touch', eventType: 'down', x: 1, y: 1 }, fakeWs());
    expect(ctrl.writes.filter((b: Buffer) => b.length === 1 && b[0] === RESET_VIDEO_BYTE)).toHaveLength(1);
  });
});

// ---- stop / restart ---------------------------------------------------------

describe('stopStream and device-stream-restart', () => {
  it('stopStream sends device-stream-stopped with reason to every viewer', () => {
    const stream = seedStream('d-stopall', { videoKind: 'jpeg' });
    const a = fakeWs();
    const b = fakeWs();
    stream.viewers.set('a1', a);
    stream.viewers.set('a2', a); // one socket, two viewers: one message
    stream.viewers.set('b1', b);
    stopStream('d-stopall', 'idle');
    expect(a.ofType('device-stream-stopped')).toEqual([{ type: 'device-stream-stopped', deviceId: 'd-stopall', reason: 'idle' }]);
    expect(b.ofType('device-stream-stopped')).toEqual([{ type: 'device-stream-stopped', deviceId: 'd-stopall', reason: 'idle' }]);
    expect(stream.controlChannel.state).toBe('unavailable');
    expect(stream.controlChannel.reason).toBe('stopped');
    expect(activeStreams.has('d-stopall')).toBe(false);
  });

  it('stopStream lifts held pointers, ends the control socket and defers the scrcpy kill', async () => {
    vi.useFakeTimers();
    const proc = fakeProc();
    const stream = seedStream('d-stopheld', { scrcpyProcess: proc });
    const ctrl = makeReady(stream);
    ctrl.end = vi.fn(); // never finishes: the 100 ms timer must fire the kill
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    input({ deviceId: 'd-stopheld', viewerId: 'v1', events: [down()] }, ws);
    stopStream('d-stopheld');
    expect(ctrl.writes).toHaveLength(2);
    expect(isTouch(ctrl.writes[1], ACTION_UP)).toBe(true);
    expect(ctrl.end).toHaveBeenCalled();
    expect(ctrl.destroy).not.toHaveBeenCalled();
    expect(proc.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(proc.kill).toHaveBeenCalledTimes(1);
  });

  it('stopStream while ready lifts a held key', () => {
    const stream = seedStream('d-stopkey');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    input({ deviceId: 'd-stopkey', viewerId: 'v1', events: [{ kind: 'key', action: 'down', keycode: 59, repeat: 0, metaState: 1 }] }, ws);
    stopStream('d-stopkey');
    expect(ctrl.writes).toHaveLength(2);
    expect(ctrl.writes[1][0]).toBe(0); // INJECT_KEYCODE
    expect(ctrl.writes[1][1]).toBe(1); // up
    expect(ctrl.writes[1].readInt32BE(2)).toBe(59);
    expect(ctrl.writes[1].readInt32BE(10)).toBe(1);
    expect(ctrl.end).toHaveBeenCalled();
  });

  it('stopStream while ready lifts a held back-or-screen-on', () => {
    const stream = seedStream('d-stopback');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    input({ deviceId: 'd-stopback', viewerId: 'v1', events: [{ kind: 'back-or-screen-on', action: 'down' }] }, ws);
    stopStream('d-stopback');
    expect(ctrl.writes).toHaveLength(2);
    expect([...ctrl.writes[1]]).toEqual([4, 1]); // BACK_OR_SCREEN_ON up
    expect(ctrl.end).toHaveBeenCalled();
  });

  it('repeated restarts keep one close listener per carried socket', async () => {
    vi.useFakeTimers();
    const old = seedStream('d-restarts', { videoKind: 'h264' });
    const a = fakeWs();
    const b = fakeWs();
    old.viewers.set('A', a);
    old.viewers.set('B', b);
    __setStartStreamOverridesForTest({
      getDeviceProperties: async () => ({ ...PROPS }),
      tryStartMinicap: async () => false,
      startMinitouch: async () => false,
      tryStartScrcpy: async () => true,
    });
    for (let i = 0; i < 3; i++) {
      await handler('device-stream-restart')({ deviceId: 'd-restarts', viewerId: 'A' }, a);
    }
    expect(a.listenerCount('close')).toBe(1);
    expect(b.listenerCount('close')).toBe(1);
    const fresh: any = activeStreams.get('d-restarts');
    expect(fresh.viewers.get('B')).toBe(b);
    b.emit('close');
    expect(fresh.viewers.has('B')).toBe(false);
    vi.clearAllTimers();
  });

  it('stopStream kills scrcpy on the control socket finish when that comes first', async () => {
    const proc = fakeProc();
    const stream = seedStream('d-stopfin', { scrcpyProcess: proc });
    makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    input({ deviceId: 'd-stopfin', viewerId: 'v1', events: [down()] }, ws);
    stopStream('d-stopfin');
    expect(proc.kill).not.toHaveBeenCalled();
    await Promise.resolve(); // fake end() emits finish on a microtask
    expect(proc.kill).toHaveBeenCalledTimes(1);
  });

  it('stopStream with nothing held destroys the control socket and kills at once', () => {
    const proc = fakeProc();
    const stream = seedStream('d-stopnone', { scrcpyProcess: proc });
    const ctrl = makeReady(stream);
    stopStream('d-stopnone');
    expect(ctrl.destroy).toHaveBeenCalled();
    expect(proc.kill).toHaveBeenCalledTimes(1);
  });

  it('device-stream-restart keeps other viewers and releases held pointers on new ready', async () => {
    vi.useFakeTimers();
    const old = seedStream('d-restart', { videoKind: 'h264' });
    const oldCtrl = makeReady(old);
    const a = fakeWs();
    const b = fakeWs();
    old.viewers.set('A', a);
    old.viewers.set('B', b);
    input({ deviceId: 'd-restart', viewerId: 'A', events: [down()] }, a);
    expect(oldCtrl.writes).toHaveLength(1);
    // The control socket dies with the finger still down: paused, pointer held.
    oldCtrl.emit('close');
    expect(old.controlChannel.state).toBe('paused');

    __setStartStreamOverridesForTest({
      getDeviceProperties: async () => ({ ...PROPS }),
      tryStartMinicap: async () => false,
      startMinitouch: async () => false,
      tryStartScrcpy: async () => true,
    });
    await handler('device-stream-restart')({ deviceId: 'd-restart', viewerId: 'A' }, a);

    const fresh: any = activeStreams.get('d-restart');
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(old);
    expect(fresh.viewers.get('A')).toBe(a);
    expect(fresh.viewers.get('B')).toBe(b);
    for (const ws of [a, b]) {
      expect(ws.ofType('device-stream-stopped')).toEqual([{ type: 'device-stream-stopped', deviceId: 'd-restart', reason: 'restarted' }]);
      const msgs = ws.msgs();
      const i = msgs.findIndex((m: any) => m.type === 'device-stream-started');
      expect(msgs[i]).toMatchObject({ backend: 'scrcpy', video: 'h264', input: 'scrcpy' });
      expect(msgs[i + 1]).toMatchObject({ type: 'device-input-state', deviceId: 'd-restart' });
    }

    // New run becomes ready: the carried pointer is lifted first.
    const newCtrl = fakeControlSocket();
    attachScrcpyControlSocket(fresh, newCtrl);
    fresh.controlChannel.setCaptureReady(true);
    expect(newCtrl.writes.length).toBeGreaterThanOrEqual(1);
    expect(isTouch(newCtrl.writes[0], ACTION_UP)).toBe(true);
    // ...and B's state change was broadcast.
    expect(b.ofType('device-input-state').at(-1)).toMatchObject({ state: 'ready', reason: null });

    // B's socket closing is handled by the new stream.
    b.emit('close');
    expect(fresh.viewers.has('B')).toBe(false);
    vi.clearAllTimers();
  });

  it('device-stream-restart from a ready stream releases on the old socket and carries nothing', async () => {
    vi.useFakeTimers();
    const old = seedStream('d-restart2', { videoKind: 'h264' });
    const oldCtrl = makeReady(old);
    const a = fakeWs();
    old.viewers.set('A', a);
    input({ deviceId: 'd-restart2', viewerId: 'A', events: [down()] }, a);
    __setStartStreamOverridesForTest({
      getDeviceProperties: async () => ({ ...PROPS }),
      tryStartMinicap: async () => false,
      startMinitouch: async () => false,
      tryStartScrcpy: async () => true,
    });
    await handler('device-stream-restart')({ deviceId: 'd-restart2', viewerId: 'A' }, a);
    expect(isTouch(oldCtrl.writes[1], ACTION_UP)).toBe(true);
    const fresh: any = activeStreams.get('d-restart2');
    const newCtrl = fakeControlSocket();
    attachScrcpyControlSocket(fresh, newCtrl);
    fresh.controlChannel.setCaptureReady(true);
    expect(newCtrl.writes).toHaveLength(0);
    vi.clearAllTimers();
  });

  it('startDeviceStream reports backend-minicap / backend-polling as unavailable', async () => {
    vi.useFakeTimers();
    __setStartStreamOverridesForTest({
      getDeviceProperties: async () => ({ ...PROPS }),
      tryStartMinicap: async () => true,
      startMinitouch: async () => false,
      tryStartScrcpy: async () => false,
    });
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-mc', viewerId: 'v1' }, ws);
    expect(ws.ofType('device-stream-started')[0]).toMatchObject({ video: 'jpeg', input: 'legacy' });
    expect(ws.ofType('device-input-state').at(-1)).toMatchObject({ state: 'unavailable', reason: 'backend-minicap' });

    __setStartStreamOverridesForTest({
      getDeviceProperties: async () => ({ ...PROPS }),
      tryStartMinicap: async () => false,
      startMinitouch: async () => false,
      tryStartScrcpy: async () => false,
    });
    const ws2 = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-pl', viewerId: 'v1' }, ws2);
    expect(ws2.ofType('device-stream-started')[0]).toMatchObject({ backend: 'polling', video: 'jpeg', input: 'legacy' });
    expect(ws2.ofType('device-input-state').at(-1)).toMatchObject({ state: 'unavailable', reason: 'backend-polling' });
    vi.clearAllTimers();
  });
});

// ---- held input across streams, failed restarts -----------------------------

const SCRCPY_START = {
  getDeviceProperties: async () => ({ ...PROPS }),
  tryStartMinicap: async () => false,
  startMinitouch: async () => false,
  tryStartScrcpy: async () => true,
};

/** Attach a control socket to a fresh stream and let it reach ready; returns the socket. */
function readyFresh(deviceId: string) {
  const fresh: any = activeStreams.get(deviceId);
  const ctrl = fakeControlSocket();
  attachScrcpyControlSocket(fresh, ctrl);
  fresh.controlChannel.setCaptureReady(true);
  return ctrl;
}

const KEYCODE = 0;
const isKeyUp = (b: Buffer, keycode: number) => b[0] === KEYCODE && b[1] === 1 && b.readInt32BE(2) === keycode;

describe('held input when a stream ends without a control socket', () => {
  it('a restart from an unavailable channel carries held pointers and keys to the new channel', async () => {
    vi.useFakeTimers();
    const old = seedStream('d-unav', { videoKind: 'h264' });
    makeReady(old);
    const a = fakeWs();
    old.viewers.set('A', a);
    input({ deviceId: 'd-unav', viewerId: 'A', events: [down(), { kind: 'key', action: 'down', keycode: 66, repeat: 0, metaState: 0 }] }, a);
    old.controlChannel.markUnavailable('fallback-polling');
    expect(old.controlChannel.state).toBe('unavailable');

    __setStartStreamOverridesForTest(SCRCPY_START);
    await handler('device-stream-restart')({ deviceId: 'd-unav', viewerId: 'A' }, a);
    const ctrl = readyFresh('d-unav');

    expect(isTouch(ctrl.writes[0], ACTION_UP)).toBe(true);
    expect(ctrl.writes.some((b: Buffer) => isKeyUp(b, 66))).toBe(true);
    vi.clearAllTimers();
  });

  it('a stop while paused hands held input to the device\'s next stream, which releases it before ready', async () => {
    vi.useFakeTimers();
    const old = seedStream('d-pstop', { videoKind: 'h264' });
    const oldCtrl = makeReady(old);
    const a = fakeWs();
    old.viewers.set('A', a);
    input({ deviceId: 'd-pstop', viewerId: 'A', events: [down()] }, a);
    oldCtrl.emit('close'); // control socket gone: paused, finger still down
    expect(old.controlChannel.state).toBe('paused');
    stopStream('d-pstop');
    expect(oldCtrl.writes).toHaveLength(1); // only the DOWN: nothing could be written

    __setStartStreamOverridesForTest(SCRCPY_START);
    const b = fakeWs();
    await handler('device-stream-start')({ deviceId: 'd-pstop', viewerId: 'B' }, b);
    const ctrl = readyFresh('d-pstop');
    expect(ctrl.writes.length).toBeGreaterThanOrEqual(1);
    expect(isTouch(ctrl.writes[0], ACTION_UP)).toBe(true);
    expect(b.ofType('device-input-state').at(-1)).toMatchObject({ state: 'ready' });

    // Released once: a later stream owes nothing.
    stopStream('d-pstop');
    await handler('device-stream-start')({ deviceId: 'd-pstop', viewerId: 'B' }, b);
    expect(readyFresh('d-pstop').writes).toHaveLength(0);
    vi.clearAllTimers();
  });

  it('held input stays owed across a stream that never becomes ready', async () => {
    vi.useFakeTimers();
    const old = seedStream('d-owed', { videoKind: 'h264' });
    const oldCtrl = makeReady(old);
    const a = fakeWs();
    old.viewers.set('A', a);
    input({ deviceId: 'd-owed', viewerId: 'A', events: [down()] }, a);
    oldCtrl.emit('close');
    stopStream('d-owed');

    // A minicap stream has no scrcpy control socket: it stays unavailable.
    __setStartStreamOverridesForTest({ ...SCRCPY_START, tryStartMinicap: async () => true });
    await handler('device-stream-start')({ deviceId: 'd-owed', viewerId: 'A' }, a);
    stopStream('d-owed');

    __setStartStreamOverridesForTest(SCRCPY_START);
    await handler('device-stream-start')({ deviceId: 'd-owed', viewerId: 'A' }, a);
    expect(isTouch(readyFresh('d-owed').writes[0], ACTION_UP)).toBe(true);
    vi.clearAllTimers();
  });

  it('a failed start keeps what it adopted for the next one', async () => {
    vi.useFakeTimers();
    const old = seedStream('d-failkeep', { videoKind: 'h264' });
    const oldCtrl = makeReady(old);
    const a = fakeWs();
    old.viewers.set('A', a);
    input({ deviceId: 'd-failkeep', viewerId: 'A', events: [down()] }, a);
    oldCtrl.emit('close');
    stopStream('d-failkeep');

    __setStartStreamOverridesForTest({ ...SCRCPY_START, tryStartScrcpy: async () => { throw new Error('boom'); } });
    await handler('device-stream-start')({ deviceId: 'd-failkeep', viewerId: 'A' }, a);
    expect(activeStreams.has('d-failkeep')).toBe(false);

    __setStartStreamOverridesForTest(SCRCPY_START);
    await handler('device-stream-start')({ deviceId: 'd-failkeep', viewerId: 'A' }, a);
    expect(isTouch(readyFresh('d-failkeep').writes[0], ACTION_UP)).toBe(true);
    vi.clearAllTimers();
  });

  it('a failed restart tells the carried viewers the stream has stopped', async () => {
    vi.useFakeTimers();
    const old = seedStream('d-rfail', { videoKind: 'h264' });
    const a = fakeWs();
    const b = fakeWs();
    const c = fakeWs();
    old.viewers.set('A', a);
    old.viewers.set('B', b);
    old.viewers.set('C', c);
    __setStartStreamOverridesForTest({ ...SCRCPY_START, tryStartScrcpy: async () => { throw new Error('boom'); } });
    await handler('device-stream-restart')({ deviceId: 'd-rfail', viewerId: 'A' }, a);

    for (const ws of [b, c]) {
      expect(ws.ofType('device-stream-stopped')).toEqual([
        { type: 'device-stream-stopped', deviceId: 'd-rfail', reason: 'restarted' },
        { type: 'device-stream-stopped', deviceId: 'd-rfail', reason: 'stopped' },
      ]);
    }
    // The requester gets the error instead.
    expect(a.ofType('error')[0].error).toMatch(/Failed to restart stream: boom/);
    expect(a.ofType('device-stream-stopped')).toEqual([{ type: 'device-stream-stopped', deviceId: 'd-rfail', reason: 'restarted' }]);
    vi.clearAllTimers();
  });
});

describe('a token socket that loses core.devices:read', () => {
  it('stops viewing: its pointers are released, its viewers dropped, and it is told', () => {
    vi.useFakeTimers();
    const stream = seedStream('d-revoke');
    const ctrl = makeReady(stream);
    const ws = fakeWs();
    const other = fakeWs();
    stream.viewers.set('v1', ws);
    stream.viewers.set('v2', ws);
    stream.viewers.set('o', other);
    input({ deviceId: 'd-revoke', viewerId: 'v1', events: [down()] }, ws);

    notifySocketScopesChanged(ws, new Set(['core.traffic:read']));

    expect(isTouch(ctrl.writes[1], ACTION_UP)).toBe(true);
    expect([...stream.viewers.keys()]).toEqual(['o']);
    expect(ws.ofType('device-stream-stopped')).toEqual([{ type: 'device-stream-stopped', deviceId: 'd-revoke', reason: 'stopped' }]);
    expect(other.ofType('device-stream-stopped')).toEqual([]);
    vi.clearAllTimers();
  });

  it('keeps viewing while it still holds the scope', () => {
    const stream = seedStream('d-keep');
    makeReady(stream);
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    notifySocketScopesChanged(ws, new Set(['core.devices:read']));
    expect(stream.viewers.get('v1')).toBe(ws);
    expect(ws.ofType('device-stream-stopped')).toEqual([]);
  });

  it('the last viewer leaving that way starts the idle stop', () => {
    vi.useFakeTimers();
    const stream = seedStream('d-revoke-idle');
    const ws = fakeWs();
    stream.viewers.set('v1', ws);
    notifySocketScopesChanged(ws, new Set());
    expect(activeStreams.has('d-revoke-idle')).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(activeStreams.has('d-revoke-idle')).toBe(false);
  });

  it('drops its iOS viewers too', async () => {
    vi.useFakeTimers();
    clearWebsocketHandlers();
    const ios: any = { isOnline: () => true, fastStreamEnabled: () => false, wdaStatus: async () => ({ running: true }), launchWda: async () => {}, wdaScreenshot: async () => ({ image: null }), screenshotWithFallback: async () => ({ image: null }) };
    fakeDm.getDeviceStatus = async () => ({ platform: 'ios' });
    registerLiveStreamEndpoints(fakeDm, ios);
    const ws = fakeWs();
    await handler('device-stream-start')({ deviceId: 'ios-revoke', viewerId: 'v1' }, ws);
    expect(hasActiveViewers('ios-revoke')).toBe(true);

    notifySocketScopesChanged(ws, new Set());

    expect(hasActiveViewers('ios-revoke')).toBe(false);
    expect(ws.ofType('device-stream-stopped')).toEqual([{ type: 'device-stream-stopped', deviceId: 'ios-revoke', reason: 'stopped' }]);
    vi.advanceTimersByTime(30_000);
    vi.clearAllTimers();
  });
});

describe('work a stream start leaves behind', () => {
  it('does not carry the caller of the request that opened the stream', async () => {
    vi.useFakeTimers();
    let inStart: unknown = 'unset';
    let inTimer: unknown = 'unset';
    __setStartStreamOverridesForTest({
      ...SCRCPY_START,
      tryStartScrcpy: async () => {
        inStart = currentCaller();
        setTimeout(() => { inTimer = currentCaller(); }, 10);
        return true;
      },
    });
    const ws = fakeWs();
    const caller = { via: 'apikey', effectiveScopes: new Set(['core.devices:read']) };
    await runWithCaller(caller, () => handler('device-stream-start')({ deviceId: 'd-caller', viewerId: 'v1' }, ws));
    vi.advanceTimersByTime(10);

    expect(inStart).toBeUndefined();
    expect(inTimer).toBeUndefined();
    expect(ws.ofType('device-stream-started')).toHaveLength(1);
    vi.clearAllTimers();
  });
});

// ---- time-sync --------------------------------------------------------------

describe('time-sync', () => {
  it('time-sync echoes t0 with hostNow', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const ws = fakeWs();
    handler('time-sync')({ action: 'time-sync', t0: 123.5 }, ws);
    expect(ws.msgs()).toEqual([{ type: 'time-sync', t0: 123.5, hostNow: 1_700_000_000_000 }]);
  });

  it('ignores a non-finite t0', () => {
    const ws = fakeWs();
    handler('time-sync')({ action: 'time-sync', t0: 'now' }, ws);
    handler('time-sync')({ action: 'time-sync' }, ws);
    handler('time-sync')({ action: 'time-sync', t0: Infinity }, ws);
    expect(ws.send).not.toHaveBeenCalled();
  });
});
