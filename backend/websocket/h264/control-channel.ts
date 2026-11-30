/**
 * Per-device write path to scrcpy's control socket.
 *
 * Owns the input state (ready / paused / unavailable), maps each viewer's
 * pointers into a private scrcpy pointer-id range, and guarantees that no
 * finger is left down on the device: every pointer a viewer put down is
 * lifted by the viewer, by a synthetic UP when the viewer leaves, or by a
 * synthetic UP the next time input becomes ready.
 *
 * scrcpy server behaviour this relies on (v3.3.4, Controller.java /
 * PointersState.java):
 *  - a positional event whose w/h differs from the current video size is
 *    ignored before pointer state is touched, so every UP (a viewer's own,
 *    the one after a cancel, and every synthetic one) is written at its size
 *    and at the transpose (one of them matches if the device rotated); at a
 *    square size a single UP is written;
 *  - a pointer is only forgotten on ACTION_UP (CANCEL leaves it held), so
 *    a cancel is always followed by an UP;
 *  - down/up of a non-first pointer is turned into POINTER_DOWN/UP by the
 *    server, so we only ever send DOWN/UP/MOVE/CANCEL;
 *  - before the first video frame there is no display mapping, so input is
 *    only 'ready' once a sink is attached AND capture has produced a frame;
 *  - PointersState holds at most 10 pointers (MAX_POINTERS) for every id
 *    together, and ignores a down beyond that, so the channel caps held
 *    pointers across all viewers at the same number.
 *
 * Keys get the same guarantee: every key a viewer holds down is lifted by
 * the viewer's own key up, or by a synthetic INJECT_KEYCODE up (with the
 * metaState of its down) when the viewer leaves or input is next ready.
 *
 * Every event is written as exactly one sink.write, so a message is never
 * split across writes.
 */
import { serializeBackOrScreenOn, serializeKeycode, serializeResetVideo, serializeScroll, serializeSetClipboard, serializeText, serializeTouch } from './scrcpy-control';
import type { InputEvent } from './input-events';

export type InputState = 'ready' | 'paused' | 'unavailable';
export type InputStateReason =
  | 'restart'
  | 'starting'
  | 'backend-wda'
  | 'backend-minicap'
  | 'backend-polling'
  | 'fallback-polling'
  | 'no-control-socket'
  | 'stopped'
  | 'no-stream';

/** The control socket. net.Socket satisfies this. */
export interface ControlSink {
  write(buf: Buffer): boolean;
  readonly writableLength: number;
}

/**
 * Per-viewer counters.
 *  - events: every send() call for the viewer, whatever its outcome;
 *    the dropped* counters are subsets of it.
 *  - rejected: events that failed validation upstream (noteRejected).
 *  - stuckReleases: synthetic UPs written for this viewer's pointers and
 *    keys when input became ready again (resume, or restoreHeld into a ready
 *    channel).
 *    Releases done by releaseViewer while ready are not counted here.
 *  - droppedPointerLimit: downs of a new pointer refused because
 *    MAX_HELD_POINTERS were already held across all viewers.
 *  - firstInputAt: Date.now() of the first send() call, or null.
 * Counters survive releaseViewer so they can be read after a viewer leaves.
 */
export interface ViewerCounters {
  events: number;
  rejected: number;
  droppedPaused: number;
  droppedUnheld: number;
  droppedBackpressure: number;
  droppedPointerLimit: number;
  stuckReleases: number;
  firstInputAt: number | null;
}

export interface HeldPointer {
  viewerId: string;
  pointerId: number;
  scrcpyId: bigint;
  /** Last known position and the size it was reported in. */
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface HeldKey {
  viewerId: string;
  /** What is held: an INJECT_KEYCODE key, or BACK_OR_SCREEN_ON. Absent means 'keycode'. */
  kind?: 'keycode' | 'back-or-screen-on';
  /** The keycode; for back-or-screen-on it is KEYCODE_BACK (4), informational only. */
  keycode: number;
  /** metaState of the down, reused for the synthetic up. */
  metaState: number;
}

const KEYCODE_BACK = 4;

/** Pointers and keys still down on the device, carried across a device-stream restart. */
export interface HeldPointers {
  pointers: readonly HeldPointer[];
  /** Absent in older snapshots; treated as none. */
  keys?: readonly HeldKey[];
  lastSize: { w: number; h: number } | null;
}

export interface ControlChannelOptions {
  onStateChange: (s: InputState, reason: InputStateReason | null) => void;
  /** Writes of droppable events are skipped while sink.writableLength exceeds this. */
  maxBuffered?: number;
}

const DEFAULT_MAX_BUFFERED = 262144;
/** scrcpy's PointersState.MAX_POINTERS: pointers held at once, all viewers together. */
export const MAX_HELD_POINTERS = 10;
const SLOT_WIDTH = 16;

const ACTION_DOWN = 0;
const ACTION_UP = 1;
const ACTION_MOVE = 2;
const ACTION_CANCEL = 3;

const zeroCounters = (): ViewerCounters => ({
  events: 0,
  rejected: 0,
  droppedPaused: 0,
  droppedUnheld: 0,
  droppedBackpressure: 0,
  droppedPointerLimit: 0,
  stuckReleases: 0,
  firstInputAt: null,
});

const clamp = (v: number, max: number): number => Math.min(Math.max(v, 0), max - 1);

/**
 * UP at w x h, plus UP at the transposed h x w when it differs, x,y clamped
 * into each. scrcpy ignores the copy whose size does not match the current
 * video, so exactly one lands; at a square size both would, so only one is sent.
 */
function upPair(id: bigint, x: number, y: number, w: number, h: number, pressure: number): Buffer {
  const up = serializeTouch(ACTION_UP, id, clamp(x, w), clamp(y, h), w, h, pressure);
  if (w === h) return up;
  return Buffer.concat([up, serializeTouch(ACTION_UP, id, clamp(x, h), clamp(y, w), h, w, pressure)]);
}

/** Identity of a held key on the device (shared by every viewer). */
const keyId = (k: HeldKey): string => (k.kind === 'back-or-screen-on' ? 'back' : `k${k.keycode}`);

const keyUp = (k: HeldKey): Buffer =>
  k.kind === 'back-or-screen-on' ? serializeBackOrScreenOn(1) : serializeKeycode(1, k.keycode, 0, k.metaState);

export class ControlChannel {
  private readonly onStateChange: ControlChannelOptions['onStateChange'];
  private readonly maxBuffered: number;

  private _state: InputState = 'unavailable';
  private _reason: InputStateReason | null = 'starting';
  private sink: ControlSink | null = null;
  private captureReady = false;

  private lastSize: { w: number; h: number } | null = null;
  /** Held pointers of present viewers, keyed by `${viewerId}\0${pointerId}`. */
  private readonly held = new Map<string, HeldPointer>();
  /** Held pointers awaiting release on the next ready (departed viewers, restored pointers). */
  private queued: HeldPointer[] = [];
  /** Held keys of present viewers, keyed by `${viewerId}\0${keyId}`. */
  private readonly heldKeys = new Map<string, HeldKey>();
  /** Held keys awaiting release on the next ready. */
  private queuedKeys: HeldKey[] = [];
  private readonly slots = new Map<string, number>();
  private readonly viewerCounters = new Map<string, ViewerCounters>();

  constructor(opts: ControlChannelOptions) {
    this.onStateChange = opts.onStateChange;
    this.maxBuffered = opts.maxBuffered ?? DEFAULT_MAX_BUFFERED;
  }

  get state(): InputState {
    return this._state;
  }

  get reason(): InputStateReason | null {
    return this._reason;
  }

  attach(sink: ControlSink): void {
    this.sink = sink;
    if (this.captureReady) {
      this.enterReadyIfPossible();
    } else if (this._state === 'unavailable') {
      this.setState('paused', 'starting');
    }
  }

  setCaptureReady(ready: boolean): void {
    this.captureReady = ready;
    if (ready) {
      this.enterReadyIfPossible();
    } else if (this._state === 'ready') {
      this.setState('paused', 'restart');
    }
  }

  /** Keeps held pointers; they are released when input is next ready. */
  detach(reason: 'restart'): void {
    if (this._state === 'unavailable') return;
    this.sink = null;
    this.captureReady = false;
    this.setState('paused', reason);
  }

  /** Keeps held pointers; they are released when input is next ready. */
  markUnavailable(reason: InputStateReason): void {
    this.sink = null;
    this.captureReady = false;
    this.setState('unavailable', reason);
  }

  send(viewerId: string, ev: InputEvent): 'sent' | 'dropped' {
    const c = this.countersFor(viewerId);
    c.events++;
    if (c.firstInputAt === null) c.firstInputAt = Date.now();

    if (this._state !== 'ready' || !this.sink) {
      c.droppedPaused++;
      return 'dropped';
    }
    const sink = this.sink;
    const congested = sink.writableLength > this.maxBuffered;
    const dropForBackpressure = (): 'dropped' => {
      c.droppedBackpressure++;
      return 'dropped';
    };

    switch (ev.kind) {
      case 'touch':
        return this.sendTouch(viewerId, ev, c, sink, congested);
      case 'scroll':
        if (congested) return dropForBackpressure();
        sink.write(serializeScroll(ev.x, ev.y, ev.w, ev.h, ev.hscroll, ev.vscroll));
        this.lastSize = { w: ev.w, h: ev.h };
        return 'sent';
      case 'key': {
        // Ups are never dropped for backpressure: a dropped up leaves the key down.
        if (congested && ev.action === 'down') return dropForBackpressure();
        sink.write(serializeKeycode(ev.action === 'down' ? 0 : 1, ev.keycode, ev.repeat, ev.metaState));
        this.trackKey(viewerId, ev.action, { viewerId, kind: 'keycode', keycode: ev.keycode, metaState: ev.metaState });
        return 'sent';
      }
      case 'back-or-screen-on':
        // Tracked like a key: the up is never dropped for backpressure, and a
        // held down is lifted on resume, release and stop.
        if (congested && ev.action === 'down') return dropForBackpressure();
        sink.write(serializeBackOrScreenOn(ev.action === 'down' ? 0 : 1));
        this.trackKey(viewerId, ev.action, { viewerId, kind: 'back-or-screen-on', keycode: KEYCODE_BACK, metaState: 0 });
        return 'sent';
      case 'text':
        if (congested) return dropForBackpressure();
        sink.write(serializeText(ev.text));
        return 'sent';
      case 'clipboard':
        if (congested) return dropForBackpressure();
        sink.write(serializeSetClipboard(ev.text, ev.paste));
        return 'sent';
    }
  }

  /** Requests a keyframe. Writes only when a sink is attached and capture is ready. */
  sendResetVideo(): boolean {
    if (!this.sink || !this.captureReady) return false;
    this.sink.write(serializeResetVideo());
    return true;
  }

  /**
   * Lifts every pointer and key the viewer holds (now if ready, otherwise on
   * the next ready) and frees its slot immediately.
   */
  releaseViewer(viewerId: string): void {
    const mine: HeldPointer[] = [];
    for (const [key, p] of this.held) {
      if (p.viewerId === viewerId) {
        mine.push(p);
        this.held.delete(key);
      }
    }
    const myKeys: HeldKey[] = [];
    for (const [key, k] of this.heldKeys) {
      if (k.viewerId === viewerId) {
        myKeys.push(k);
        this.heldKeys.delete(key);
      }
    }
    this.slots.delete(viewerId);
    if (this._state === 'ready' && this.sink) {
      for (const p of mine) this.sink.write(this.syntheticUp(p));
      // A key another present viewer still holds stays down: its own up lifts it.
      const done = new Set([...this.heldKeys.values()].map(keyId));
      for (const k of myKeys) {
        if (done.has(keyId(k))) continue;
        done.add(keyId(k));
        this.sink.write(keyUp(k));
      }
    } else {
      this.queued.push(...mine);
      this.queuedKeys.push(...myKeys);
    }
  }

  /** Removes and returns every pointer and key this channel still has to release. */
  takeHeld(): HeldPointers {
    const pointers = [...this.queued, ...this.held.values()];
    const keys = [...this.queuedKeys, ...this.heldKeys.values()];
    this.held.clear();
    this.queued = [];
    this.heldKeys.clear();
    this.queuedKeys = [];
    return { pointers, keys, lastSize: this.lastSize };
  }

  /**
   * Starts a fresh counter set for the viewer (e.g. when its viewerId moves
   * to a new socket), so a later summary covers only the new binding.
   */
  resetCounters(viewerId: string): void {
    this.viewerCounters.delete(viewerId);
  }

  /**
   * Adopts pointers from another channel. If ready, only the restored pointers
   * are released now (current viewers' held pointers are left alone, and an id
   * a current viewer holds is skipped: that viewer's own UP lifts it);
   * otherwise they join the release queue for the next ready.
   */
  restoreHeld(h: HeldPointers): void {
    if (this.lastSize === null && h.lastSize !== null) this.lastSize = { ...h.lastSize };
    const restored = h.pointers.map((p) => ({ ...p }));
    const restoredKeys = (h.keys ?? []).map((k) => ({ ...k }));
    if (this._state === 'ready' && this.sink) {
      const live = new Set([...this.held.values()].map((p) => p.scrcpyId));
      this.writeReleases(this.sink, restored, live);
      // A key a current viewer holds is lifted by that viewer's own up.
      const liveKeys = new Set([...this.heldKeys.values()].map(keyId));
      this.writeKeyReleases(this.sink, restoredKeys, liveKeys);
    } else {
      this.queued.push(...restored);
      this.queuedKeys.push(...restoredKeys);
    }
  }

  /** A snapshot; all zero (firstInputAt null) for a viewer never seen. */
  counters(viewerId: string): ViewerCounters {
    const c = this.viewerCounters.get(viewerId);
    return c ? { ...c } : zeroCounters();
  }

  noteRejected(viewerId: string): void {
    this.countersFor(viewerId).rejected++;
  }

  private sendTouch(
    viewerId: string,
    ev: Extract<InputEvent, { kind: 'touch' }>,
    c: ViewerCounters,
    sink: ControlSink,
    congested: boolean,
  ): 'sent' | 'dropped' {
    // lastSize only follows events that reach the sink.
    const key = `${viewerId}\0${ev.pointerId}`;
    const existing = this.held.get(key);

    if (ev.action === 'down') {
      if (congested) {
        c.droppedBackpressure++;
        return 'dropped';
      }
      // scrcpy would ignore it; its later move/up are then dropped as unheld.
      if (!existing && this.held.size >= MAX_HELD_POINTERS) {
        c.droppedPointerLimit++;
        return 'dropped';
      }
      this.lastSize = { w: ev.w, h: ev.h };
      const scrcpyId = existing ? existing.scrcpyId : BigInt(this.slotFor(viewerId) * SLOT_WIDTH + ev.pointerId);
      const down = serializeTouch(ACTION_DOWN, scrcpyId, ev.x, ev.y, ev.w, ev.h, ev.pressure);
      sink.write(existing ? Buffer.concat([this.syntheticUp(existing), down]) : down);
      this.held.set(key, { viewerId, pointerId: ev.pointerId, scrcpyId, x: ev.x, y: ev.y, w: ev.w, h: ev.h });
      return 'sent';
    }

    if (!existing) {
      c.droppedUnheld++;
      return 'dropped';
    }

    switch (ev.action) {
      case 'move':
        if (congested) {
          c.droppedBackpressure++;
          return 'dropped';
        }
        sink.write(serializeTouch(ACTION_MOVE, existing.scrcpyId, ev.x, ev.y, ev.w, ev.h, ev.pressure));
        this.lastSize = { w: ev.w, h: ev.h };
        Object.assign(existing, { x: ev.x, y: ev.y, w: ev.w, h: ev.h });
        return 'sent';
      case 'up':
        // The client's size may be stale (rotation in flight); the transposed
        // copy lands instead, so the pointer is never forgotten while still down.
        sink.write(upPair(existing.scrcpyId, ev.x, ev.y, ev.w, ev.h, ev.pressure));
        this.lastSize = { w: ev.w, h: ev.h };
        this.held.delete(key);
        return 'sent';
      case 'cancel': {
        // CANCEL leaves the pointer held in scrcpy, so an UP pair follows it.
        const cancel = serializeTouch(ACTION_CANCEL, existing.scrcpyId, ev.x, ev.y, ev.w, ev.h, ev.pressure);
        sink.write(Buffer.concat([cancel, upPair(existing.scrcpyId, ev.x, ev.y, ev.w, ev.h, 0)]));
        this.lastSize = { w: ev.w, h: ev.h };
        this.held.delete(key);
        return 'sent';
      }
    }
  }

  /** UP pair at lastSize (falling back to the pointer's own size). */
  private syntheticUp(p: HeldPointer): Buffer {
    const { w, h } = this.lastSize ?? { w: p.w, h: p.h };
    return upPair(p.scrcpyId, p.x, p.y, w, h, 0);
  }

  /** Lowest free slot >= 0, assigned on the viewer's first down. */
  private slotFor(viewerId: string): number {
    const have = this.slots.get(viewerId);
    if (have !== undefined) return have;
    const used = new Set(this.slots.values());
    let slot = 0;
    while (used.has(slot)) slot++;
    this.slots.set(viewerId, slot);
    return slot;
  }

  private enterReadyIfPossible(): void {
    if (!this.sink || !this.captureReady || this._state === 'ready') return;
    // Releases go out before the state flips, so no new input (and no reused
    // slot) can reach the device ahead of them.
    this.flushReleases();
    this.setState('ready', null);
  }

  /** Writes a synthetic UP for every held and queued pointer, one write each. */
  private flushReleases(): void {
    const sink = this.sink;
    if (!sink) return;
    const all = [...this.queued, ...this.held.values()];
    const keys = [...this.queuedKeys, ...this.heldKeys.values()];
    this.held.clear();
    this.queued = [];
    this.heldKeys.clear();
    this.queuedKeys = [];
    this.writeReleases(sink, all, new Set());
    this.writeKeyReleases(sink, keys, new Set());
  }

  private trackKey(viewerId: string, action: 'down' | 'up', k: HeldKey): void {
    const key = `${viewerId}\0${keyId(k)}`;
    if (action === 'down') this.heldKeys.set(key, k);
    else this.heldKeys.delete(key);
  }

  /** One synthetic up per distinct held key, skipping key ids in `skip`. */
  private writeKeyReleases(sink: ControlSink, keys: readonly HeldKey[], skip: Set<string>): void {
    const done = new Set(skip);
    for (const k of keys) {
      if (done.has(keyId(k))) continue;
      done.add(keyId(k));
      sink.write(keyUp(k));
      this.countersFor(k.viewerId).stuckReleases++;
    }
  }

  /** One synthetic UP write per distinct scrcpy id, skipping ids in `skip`. */
  private writeReleases(sink: ControlSink, pointers: readonly HeldPointer[], skip: Set<bigint>): void {
    const done = new Set(skip);
    for (const p of pointers) {
      if (done.has(p.scrcpyId)) continue;
      done.add(p.scrcpyId);
      sink.write(this.syntheticUp(p));
      this.countersFor(p.viewerId).stuckReleases++;
    }
  }

  private countersFor(viewerId: string): ViewerCounters {
    let c = this.viewerCounters.get(viewerId);
    if (!c) {
      c = zeroCounters();
      this.viewerCounters.set(viewerId, c);
    }
    return c;
  }

  private setState(state: InputState, reason: InputStateReason | null): void {
    if (state === this._state && reason === this._reason) return;
    this._state = state;
    this._reason = reason;
    this.onStateChange(state, reason);
  }
}
