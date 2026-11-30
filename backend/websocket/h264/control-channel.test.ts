import { describe, it, expect, beforeEach } from 'vitest';
import { ControlChannel, type ControlSink, type InputState, type InputStateReason } from './control-channel';
import { serializeTouch, serializeScroll, serializeKeycode, serializeText, serializeSetClipboard, serializeBackOrScreenOn } from './scrcpy-control';
import type { InputEvent } from './input-events';

class FakeSink implements ControlSink {
  writes: Buffer[] = [];
  writableLength = 0;
  write(buf: Buffer): boolean {
    this.writes.push(Buffer.from(buf));
    return true;
  }
}

type Touch = Extract<InputEvent, { kind: 'touch' }>;
const touch = (action: Touch['action'], pointerId: number, x = 10, y = 20, w = 450, h = 900, pressure?: number): Touch => ({
  kind: 'touch',
  action,
  pointerId,
  x,
  y,
  w,
  h,
  pressure: pressure ?? (action === 'down' || action === 'move' ? 1 : 0),
});

/** Decodes the touch messages in a buffer (32 bytes each). */
function touches(buf: Buffer): { action: number; id: bigint; x: number; y: number; w: number; h: number }[] {
  expect(buf.length % 32).toBe(0);
  const out = [];
  for (let o = 0; o < buf.length; o += 32) {
    expect(buf[o]).toBe(2);
    out.push({
      action: buf[o + 1],
      id: buf.readBigInt64BE(o + 2),
      x: buf.readInt32BE(o + 10),
      y: buf.readInt32BE(o + 14),
      w: buf.readUInt16BE(o + 18),
      h: buf.readUInt16BE(o + 20),
    });
  }
  return out;
}

let changes: [InputState, InputStateReason | null][];
let ch: ControlChannel;
let sink: FakeSink;

function makeChannel(maxBuffered?: number): ControlChannel {
  return new ControlChannel({ onStateChange: (s, r) => changes.push([s, r]), maxBuffered });
}

function readyChannel(maxBuffered?: number): ControlChannel {
  const c = makeChannel(maxBuffered);
  c.attach(sink);
  c.setCaptureReady(true);
  return c;
}

beforeEach(() => {
  changes = [];
  sink = new FakeSink();
  ch = makeChannel();
});

describe('ControlChannel', () => {
  it('starts unavailable with reason starting', () => {
    expect(ch.state).toBe('unavailable');
    expect(ch.reason).toBe('starting');
  });

  it('attach before first frame stays paused; first frame → releases then ready', () => {
    ch.attach(sink);
    expect(ch.state).toBe('paused');
    expect(ch.send('v1', touch('down', 0))).toBe('dropped');
    expect(sink.writes).toHaveLength(0);

    let stateInCallback: InputState | null = null;
    let reasonInCallback: InputStateReason | null | undefined;
    const c2 = new ControlChannel({
      onStateChange: (s) => {
        if (s === 'ready') {
          stateInCallback = c2.state;
          reasonInCallback = c2.reason;
        }
      },
    });
    c2.attach(sink);
    c2.setCaptureReady(true);
    expect(stateInCallback).toBe('ready');
    expect(reasonInCallback).toBeNull();

    ch.setCaptureReady(true);
    expect(ch.state).toBe('ready');
    expect(ch.reason).toBeNull();
    expect(changes.at(-1)).toEqual(['ready', null]);
  });

  it('setCaptureReady without a sink does not become ready', () => {
    ch.setCaptureReady(true);
    expect(ch.state).toBe('unavailable');
    ch.attach(sink);
    expect(ch.state).toBe('ready');
  });

  it('setCaptureReady(false) while ready pauses', () => {
    ch = readyChannel();
    ch.setCaptureReady(false);
    expect(ch.state).toBe('paused');
    expect(ch.send('v1', touch('down', 0))).toBe('dropped');
  });

  it('send while paused returns dropped and increments droppedPaused', () => {
    ch.attach(sink);
    expect(ch.send('v1', touch('down', 0))).toBe('dropped');
    expect(ch.send('v1', { kind: 'key', action: 'down', keycode: 4, repeat: 0, metaState: 0 })).toBe('dropped');
    const c = ch.counters('v1');
    expect(c.droppedPaused).toBe(2);
    expect(c.events).toBe(2);
    expect(c.firstInputAt).toEqual(expect.any(Number));
    expect(sink.writes).toHaveLength(0);
  });

  it('each event is exactly one sink.write of the serialized message', () => {
    ch = readyChannel();
    const evs: [InputEvent, Buffer][] = [
      [touch('down', 0, 1, 2), serializeTouch(0, 0n, 1, 2, 450, 900, 1)],
      [touch('move', 0, 3, 4), serializeTouch(2, 0n, 3, 4, 450, 900, 1)],
      [touch('up', 0, 3, 4), Buffer.concat([serializeTouch(1, 0n, 3, 4, 450, 900, 0), serializeTouch(1, 0n, 3, 4, 900, 450, 0)])],
      [{ kind: 'scroll', x: 5, y: 6, w: 450, h: 900, hscroll: 0, vscroll: -1 }, serializeScroll(5, 6, 450, 900, 0, -1)],
      [{ kind: 'key', action: 'down', keycode: 66, repeat: 0, metaState: 0 }, serializeKeycode(0, 66, 0, 0)],
      [{ kind: 'key', action: 'up', keycode: 66, repeat: 0, metaState: 0 }, serializeKeycode(1, 66, 0, 0)],
      [{ kind: 'text', text: 'héllo' }, serializeText('héllo')],
      [{ kind: 'clipboard', text: 'clip', paste: true }, serializeSetClipboard('clip', true)],
      [{ kind: 'back-or-screen-on', action: 'down' }, Buffer.from([4, 0])],
    ];
    for (const [ev, expected] of evs) {
      const before = sink.writes.length;
      expect(ch.send('v1', ev)).toBe('sent');
      expect(sink.writes.length).toBe(before + 1);
      expect(sink.writes.at(-1)!.equals(expected)).toBe(true);
    }
    expect(ch.counters('v1').events).toBe(evs.length);
  });

  it('two viewers same pointerId map to distinct scrcpy ids', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 3));
    ch.send('v2', touch('down', 3));
    const [a] = touches(sink.writes[0]);
    const [b] = touches(sink.writes[1]);
    expect(a.id).toBe(3n); // slot 0
    expect(b.id).toBe(19n); // slot 1 * 16 + 3
  });

  it('resume releases held pointers once capture is ready', () => {
    const sink2 = new FakeSink();
    let writesAtReady = -1;
    ch = new ControlChannel({
      onStateChange: (s, r) => {
        if (s === 'ready') writesAtReady = sink2.writes.length;
        changes.push([s, r]);
      },
    });
    ch.attach(sink);
    ch.setCaptureReady(true);
    ch.send('v1', touch('down', 0, 100, 200));
    ch.detach('restart');
    expect(ch.state).toBe('paused');
    expect(ch.reason).toBe('restart');

    ch.attach(sink2);
    expect(ch.state).toBe('paused');
    expect(sink2.writes).toHaveLength(0);

    changes = [];
    ch.setCaptureReady(true);
    const [up] = touches(sink2.writes[0]);
    expect(up.action).toBe(1);
    expect(up.id).toBe(0n);
    expect(up.x).toBe(100);
    expect(up.y).toBe(200);
    expect(ch.counters('v1').stuckReleases).toBe(1);
    expect(writesAtReady).toBe(1); // release written before the state change fires
    expect(changes).toEqual([['ready', null]]);

    // pointer is no longer held
    expect(ch.send('v1', touch('move', 0))).toBe('dropped');
    expect(ch.counters('v1').droppedUnheld).toBe(1);
  });

  it('release uses lastSize after a size change', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 0, 400, 800, 450, 900));
    ch.send('v1', touch('move', 0, 800, 400, 900, 450)); // rotation
    sink.writes = [];
    ch.releaseViewer('v1');
    expect(sink.writes).toHaveLength(1);
    const [first, second] = touches(sink.writes[0]);
    expect([first.action, first.w, first.h, first.x, first.y]).toEqual([1, 900, 450, 800, 400]);
    expect([second.action, second.w, second.h]).toEqual([1, 450, 900]);
    // clamped into the transposed size
    expect(second.x).toBe(449);
    expect(second.y).toBe(400);
  });

  it('synthetic release clamps the pointer position into lastSize', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 0, 800, 400, 900, 450));
    ch.send('v2', { kind: 'scroll', x: 0, y: 0, w: 300, h: 200, hscroll: 0, vscroll: 1 });
    sink.writes = [];
    ch.releaseViewer('v1');
    const [first, second] = touches(sink.writes[0]);
    expect([first.w, first.h, first.x, first.y]).toEqual([300, 200, 299, 199]);
    expect([second.w, second.h, second.x, second.y]).toEqual([200, 300, 199, 299]);
  });

  it('cancel writes CANCEL then UP and clears held', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 2, 5, 6));
    sink.writes = [];
    expect(ch.send('v1', touch('cancel', 2, 7, 8))).toBe('sent');
    expect(sink.writes).toHaveLength(1);
    expect(sink.writes[0].length).toBe(96);
    const msgs = touches(sink.writes[0]);
    expect(msgs.map((m) => [m.action, m.id, m.x, m.y, m.w, m.h])).toEqual([
      [3, 2n, 7, 8, 450, 900],
      [1, 2n, 7, 8, 450, 900],
      [1, 2n, 7, 8, 900, 450],
    ]);
    expect(ch.send('v1', touch('up', 2))).toBe('dropped');
    expect(ch.counters('v1').droppedUnheld).toBe(1);
  });

  it('client up also covers the transposed size', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 1, 400, 800, 450, 900));
    sink.writes = [];
    expect(ch.send('v1', touch('up', 1, 420, 880, 450, 900))).toBe('sent');
    expect(sink.writes).toHaveLength(1);
    expect(touches(sink.writes[0]).map((m) => [m.action, m.id, m.x, m.y, m.w, m.h])).toEqual([
      [1, 1n, 420, 880, 450, 900],
      [1, 1n, 420, 449, 900, 450], // clamped into the transposed size
    ]);
    // removed from held after the write
    expect(ch.send('v1', touch('move', 1))).toBe('dropped');
    expect(ch.counters('v1').droppedUnheld).toBe(1);
  });

  it('client up and cancel at a square size skip the transposed copy', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 0, 5, 5, 500, 500));
    ch.send('v1', touch('down', 1, 5, 5, 500, 500));
    sink.writes = [];
    ch.send('v1', touch('up', 0, 5, 5, 500, 500));
    ch.send('v1', touch('cancel', 1, 5, 5, 500, 500));
    expect(touches(sink.writes[0]).map((m) => m.action)).toEqual([1]);
    expect(touches(sink.writes[1]).map((m) => m.action)).toEqual([3, 1]);
  });

  it('down on held pointer writes UP first', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 1, 10, 10));
    ch.send('v1', touch('move', 1, 30, 40));
    sink.writes = [];
    expect(ch.send('v1', touch('down', 1, 50, 60))).toBe('sent');
    expect(sink.writes).toHaveLength(1);
    const msgs = touches(sink.writes[0]);
    expect(msgs.map((m) => m.action)).toEqual([1, 1, 0]);
    expect([msgs[0].x, msgs[0].y, msgs[0].w, msgs[0].h]).toEqual([30, 40, 450, 900]);
    expect([msgs[1].w, msgs[1].h]).toEqual([900, 450]);
    expect([msgs[2].x, msgs[2].y]).toEqual([50, 60]);
    expect(msgs.every((m) => m.id === 1n)).toBe(true);
    // still held exactly once
    sink.writes = [];
    ch.releaseViewer('v1');
    expect(sink.writes).toHaveLength(1);
  });

  it('move for unheld pointer is dropped and counted', () => {
    ch = readyChannel();
    expect(ch.send('v1', touch('move', 0))).toBe('dropped');
    expect(ch.send('v1', touch('up', 0))).toBe('dropped');
    expect(ch.send('v1', touch('cancel', 0))).toBe('dropped');
    expect(ch.counters('v1').droppedUnheld).toBe(3);
    expect(sink.writes).toHaveLength(0);
  });

  it('viewer removal releases its pointers', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 0));
    ch.send('v1', touch('down', 1));
    ch.send('v2', touch('down', 0)); // slot 1
    sink.writes = [];
    ch.releaseViewer('v1');
    expect(sink.writes).toHaveLength(2);
    const ids = sink.writes.map((b) => touches(b).map((m) => [m.action, m.id]));
    expect(ids).toEqual([
      [[1, 0n], [1, 0n]],
      [[1, 1n], [1, 1n]],
    ]);
    sink.writes = [];
    ch.send('v3', touch('down', 0));
    expect(touches(sink.writes[0])[0].id).toBe(0n); // slot 0 reused
  });

  it('releaseViewer while paused → UP on next ready', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 4, 11, 12));
    ch.send('v2', touch('down', 0)); // slot 1
    ch.detach('restart');
    ch.releaseViewer('v1');
    const sink2 = new FakeSink();
    ch.attach(sink2);
    expect(sink2.writes).toHaveLength(0);
    ch.setCaptureReady(true);
    const released = sink2.writes.map((b) => touches(b)[0]);
    expect(released.map((m) => [m.action, m.id])).toEqual([
      [1, 4n],
      [1, 16n],
    ]);
    expect(released[0].x).toBe(11);
  });

  it('releaseViewer while paused frees the slot immediately', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 0));
    ch.send('v2', touch('down', 0)); // slot 1
    ch.detach('restart');
    ch.releaseViewer('v1');
    const sink2 = new FakeSink();
    ch.attach(sink2);
    ch.setCaptureReady(true);
    sink2.writes = [];
    ch.send('v3', touch('down', 0));
    expect(touches(sink2.writes[0])[0].id).toBe(0n);
  });

  it('releaseViewer with nothing held writes nothing', () => {
    ch = readyChannel();
    ch.releaseViewer('nobody');
    expect(sink.writes).toHaveLength(0);
  });

  it('sendResetVideo writes 0x11 only when attached and capture ready', () => {
    expect(ch.sendResetVideo()).toBe(false);
    ch.attach(sink);
    expect(ch.sendResetVideo()).toBe(false);
    expect(sink.writes).toHaveLength(0);
    ch.setCaptureReady(true);
    expect(ch.sendResetVideo()).toBe(true);
    expect(sink.writes).toHaveLength(1);
    expect(sink.writes[0].toString('hex')).toBe('11');
    ch.detach('restart');
    expect(ch.sendResetVideo()).toBe(false);
  });

  it('backpressure over maxBuffered drops moves and downs and counts', () => {
    ch = readyChannel(100);
    ch.send('v1', touch('down', 0));
    sink.writes = [];
    sink.writableLength = 101;
    expect(ch.send('v1', touch('move', 0))).toBe('dropped');
    expect(ch.send('v1', touch('down', 1))).toBe('dropped');
    expect(ch.send('v1', { kind: 'scroll', x: 1, y: 1, w: 450, h: 900, hscroll: 0, vscroll: 1 })).toBe('dropped');
    expect(ch.counters('v1').droppedBackpressure).toBe(3);
    expect(sink.writes).toHaveLength(0);
    sink.writableLength = 100; // at the limit is not over it
    expect(ch.send('v1', touch('move', 0))).toBe('sent');
    // the dropped down was not recorded as held
    expect(ch.send('v1', touch('up', 1))).toBe('dropped');
    expect(ch.counters('v1').droppedUnheld).toBe(1);
  });

  it('backpressure on a down for a held pointer drops the whole event and keeps it held', () => {
    ch = readyChannel(100);
    ch.send('v1', touch('down', 0, 10, 10));
    sink.writes = [];
    sink.writableLength = 1000;
    expect(ch.send('v1', touch('down', 0, 50, 50))).toBe('dropped');
    expect(sink.writes).toHaveLength(0);
    expect(ch.send('v1', touch('up', 0, 10, 10))).toBe('sent');
  });

  it('default maxBuffered is 262144', () => {
    ch = readyChannel();
    sink.writableLength = 262144;
    expect(ch.send('v1', touch('down', 0))).toBe('sent');
    sink.writableLength = 262145;
    expect(ch.send('v1', touch('move', 0))).toBe('dropped');
  });

  it('backpressure never drops up/cancel', () => {
    ch = readyChannel(100);
    ch.send('v1', touch('down', 0));
    ch.send('v1', touch('down', 1));
    ch.send('v1', touch('down', 2));
    sink.writes = [];
    sink.writableLength = 10_000;
    expect(ch.send('v1', touch('up', 0))).toBe('sent');
    expect(ch.send('v1', touch('cancel', 1))).toBe('sent');
    ch.releaseViewer('v1'); // synthetic up for pointer 2
    expect(sink.writes).toHaveLength(3);
    expect(ch.counters('v1').droppedBackpressure).toBe(0);
  });

  it('backpressure writes key and back-or-screen-on up, drops their downs, text and clipboard', () => {
    ch = readyChannel(100);
    sink.writableLength = 10_000;
    expect(ch.send('v1', { kind: 'key', action: 'down', keycode: 4, repeat: 0, metaState: 0 })).toBe('dropped');
    expect(ch.send('v1', { kind: 'text', text: 'x' })).toBe('dropped');
    expect(ch.send('v1', { kind: 'clipboard', text: 'x', paste: false })).toBe('dropped');
    expect(ch.send('v1', { kind: 'back-or-screen-on', action: 'down' })).toBe('dropped');
    expect(ch.counters('v1').droppedBackpressure).toBe(4);
    expect(sink.writes).toHaveLength(0);
    expect(ch.send('v1', { kind: 'key', action: 'up', keycode: 4, repeat: 0, metaState: 0 })).toBe('sent');
    expect(ch.send('v1', { kind: 'back-or-screen-on', action: 'up' })).toBe('sent');
    expect(sink.writes.map((b) => b.toString('hex'))).toEqual([serializeKeycode(1, 4, 0, 0).toString('hex'), '0401']);
  });

  it('synthetic release also covers the transposed size', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 0, 100, 700, 450, 900));
    sink.writes = [];
    ch.releaseViewer('v1');
    const msgs = touches(sink.writes[0]);
    expect(msgs.map((m) => [m.action, m.id, m.w, m.h, m.x, m.y])).toEqual([
      [1, 0n, 450, 900, 100, 700],
      [1, 0n, 900, 450, 100, 449],
    ]);
  });

  it('synthetic release at a square size is a single UP', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 0, 5, 5, 500, 500));
    sink.writes = [];
    ch.releaseViewer('v1');
    expect(sink.writes).toHaveLength(1);
    expect(touches(sink.writes[0])).toHaveLength(1);
  });

  it('restoreHeld after ready releases immediately', () => {
    const old = readyChannel();
    old.send('v1', touch('down', 0, 10, 20));
    const held = old.takeHeld();
    const sink2 = new FakeSink();
    const fresh = makeChannel();
    fresh.attach(sink2);
    fresh.setCaptureReady(true);
    fresh.restoreHeld(held);
    expect(sink2.writes).toHaveLength(1);
    const msgs = touches(sink2.writes[0]);
    expect(msgs.map((m) => [m.action, m.id, m.x, m.y, m.w, m.h])).toEqual([
      [1, 0n, 10, 20, 450, 900],
      [1, 0n, 10, 20, 900, 450],
    ]);
    expect(fresh.counters('v1').stuckReleases).toBe(1);
  });

  it("restoreHeld into ready channel leaves current viewers' pointers held", () => {
    const old = readyChannel();
    old.send('o1', touch('down', 2, 10, 20)); // id 2
    old.send('o2', touch('down', 5, 30, 40)); // slot 1 → id 21
    const held = old.takeHeld();

    const sink2 = new FakeSink();
    const fresh = makeChannel();
    fresh.attach(sink2);
    fresh.setCaptureReady(true);
    fresh.send('v1', touch('down', 0, 50, 60)); // id 0
    sink2.writes = [];
    fresh.restoreHeld(held);
    expect(sink2.writes.map((b) => touches(b).map((m) => [m.action, m.id]))).toEqual([
      [[1, 2n], [1, 2n]],
      [[1, 21n], [1, 21n]],
    ]);
    sink2.writes = [];
    expect(fresh.send('v1', touch('up', 0, 50, 60))).toBe('sent');
    expect(touches(sink2.writes[0])[0]).toMatchObject({ action: 1, id: 0n });
    expect(fresh.counters('v1').droppedUnheld).toBe(0);
  });

  it('restoreHeld into ready channel skips an id a current viewer holds and duplicate ids', () => {
    const sink2 = new FakeSink();
    const fresh = makeChannel();
    fresh.attach(sink2);
    fresh.setCaptureReady(true);
    fresh.send('v1', touch('down', 0)); // id 0
    sink2.writes = [];
    const p = (viewerId: string, scrcpyId: bigint) => ({ viewerId, pointerId: 0, scrcpyId, x: 1, y: 1, w: 450, h: 900 });
    fresh.restoreHeld({ pointers: [p('o1', 0n), p('o2', 7n), p('o3', 7n)], lastSize: { w: 450, h: 900 } });
    expect(sink2.writes.map((b) => touches(b)[0].id)).toEqual([7n]);
    expect(fresh.send('v1', touch('move', 0))).toBe('sent');
  });

  it('lastSize follows only events that were written', () => {
    ch = readyChannel(100);
    ch.send('v1', touch('down', 0, 100, 200, 450, 900));
    ch.send('v2', touch('move', 3, 0, 0, 300, 200)); // unheld → dropped
    sink.writableLength = 1000;
    ch.send('v2', { kind: 'scroll', x: 0, y: 0, w: 640, h: 480, hscroll: 0, vscroll: 1 }); // backpressure
    ch.send('v1', touch('move', 0, 0, 0, 800, 600)); // backpressure
    ch.send('v2', touch('down', 1, 0, 0, 1000, 500)); // backpressure
    sink.writes = [];
    ch.releaseViewer('v1');
    const [first, second] = touches(sink.writes[0]);
    expect([first.w, first.h, first.x, first.y]).toEqual([450, 900, 100, 200]);
    expect([second.w, second.h]).toEqual([900, 450]);
  });

  it('takeHeld/restoreHeld moves held pointers to a new channel, released on its first ready', () => {
    const old = readyChannel();
    old.send('v1', touch('down', 0, 10, 20));
    old.send('v2', touch('down', 5, 30, 40)); // slot 1 → id 21
    old.markUnavailable('stopped');
    const held = old.takeHeld();

    // the old channel no longer holds them
    const oldSink = new FakeSink();
    old.attach(oldSink);
    old.setCaptureReady(true);
    expect(oldSink.writes).toHaveLength(0);

    const sink2 = new FakeSink();
    const fresh = makeChannel();
    fresh.restoreHeld(held);
    fresh.attach(sink2);
    expect(sink2.writes).toHaveLength(0);
    fresh.setCaptureReady(true);
    expect(sink2.writes.map((b) => touches(b)[0].id)).toEqual([0n, 21n]);
    expect(fresh.state).toBe('ready');
  });

  it('takeHeld includes releases queued for departed viewers', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 0));
    ch.detach('restart');
    ch.releaseViewer('v1');
    const held = ch.takeHeld();
    const fresh = makeChannel();
    const sink2 = new FakeSink();
    fresh.attach(sink2);
    fresh.setCaptureReady(true);
    fresh.restoreHeld(held);
    expect(sink2.writes).toHaveLength(1);
  });

  it('markUnavailable keeps held pointers and releases them on the next ready', () => {
    ch = readyChannel();
    ch.send('v1', touch('down', 0, 10, 20));
    ch.markUnavailable('no-control-socket');
    expect(ch.state).toBe('unavailable');
    expect(ch.reason).toBe('no-control-socket');
    expect(ch.sendResetVideo()).toBe(false);
    const sink2 = new FakeSink();
    ch.attach(sink2);
    expect(ch.state).toBe('paused');
    ch.setCaptureReady(true);
    expect(touches(sink2.writes[0])[0]).toMatchObject({ action: 1, id: 0n });
    expect(ch.counters('v1').stuckReleases).toBe(1);
  });

  it('detach is a no-op when unavailable', () => {
    ch.detach('restart');
    expect(ch.state).toBe('unavailable');
    expect(ch.reason).toBe('starting');
    expect(changes).toEqual([]);
  });

  it('emits a state change only when state or reason changes', () => {
    ch.attach(sink);
    ch.attach(sink);
    ch.setCaptureReady(false);
    ch.setCaptureReady(true);
    ch.setCaptureReady(true);
    expect(changes).toEqual([
      ['paused', 'starting'],
      ['ready', null],
    ]);
  });

  it('counters for an unknown viewer are zero', () => {
    expect(ch.counters('nobody')).toEqual({
      events: 0,
      rejected: 0,
      droppedPaused: 0,
      droppedUnheld: 0,
      droppedBackpressure: 0,
      droppedPointerLimit: 0,
      stuckReleases: 0,
      firstInputAt: null,
    });
  });

  describe('pointer limit across viewers', () => {
    it('drops a down beyond 10 held pointers and counts it; its move and up are unheld', () => {
      const c = readyChannel();
      for (let i = 0; i < 6; i++) expect(c.send('a', touch('down', i))).toBe('sent');
      for (let i = 0; i < 4; i++) expect(c.send('b', touch('down', i))).toBe('sent');
      const before = sink.writes.length;

      expect(c.send('b', touch('down', 4))).toBe('dropped');
      expect(c.send('c', touch('down', 0))).toBe('dropped');
      expect(c.send('b', touch('move', 4))).toBe('dropped');
      expect(c.send('b', touch('up', 4))).toBe('dropped');

      expect(sink.writes.length).toBe(before);
      expect(c.counters('b').droppedPointerLimit).toBe(1);
      expect(c.counters('c').droppedPointerLimit).toBe(1);
      expect(c.counters('b').droppedUnheld).toBe(2);
    });

    it('a re-down of a pointer already held is not refused at the limit', () => {
      const c = readyChannel();
      for (let i = 0; i < 10; i++) c.send('a', touch('down', i));
      expect(c.send('a', touch('down', 3))).toBe('sent');
      expect(c.counters('a').droppedPointerLimit).toBe(0);
    });

    it('frees a place when a pointer goes up or its viewer leaves', () => {
      const c = readyChannel();
      for (let i = 0; i < 10; i++) c.send('a', touch('down', i));
      c.send('a', touch('up', 0));
      expect(c.send('b', touch('down', 0))).toBe('sent');
      expect(c.send('b', touch('down', 1))).toBe('dropped');
      c.releaseViewer('a');
      expect(c.send('b', touch('down', 1))).toBe('sent');
    });
  });

  it('noteRejected counts rejected events', () => {
    ch.noteRejected('v1');
    ch.noteRejected('v1');
    expect(ch.counters('v1').rejected).toBe(2);
  });

  it('counters returns a snapshot, not live state', () => {
    ch = readyChannel();
    const snap = ch.counters('v1');
    ch.send('v1', touch('move', 0));
    expect(snap.events).toBe(0);
  });
});

describe('ControlChannel held keys', () => {
  const key = (action: 'down' | 'up', keycode: number, metaState = 0): InputEvent =>
    ({ kind: 'key', action, keycode, repeat: 0, metaState });
  const keyUpBuf = (keycode: number, metaState = 0) => serializeKeycode(1, keycode, 0, metaState);

  it('a key held across a pause is released on resume', () => {
    const c = readyChannel();
    c.send('v1', key('down', 59, 1));
    c.detach('restart');
    const s2 = new FakeSink();
    c.attach(s2);
    expect(s2.writes).toHaveLength(0);
    c.setCaptureReady(true);
    expect(c.state).toBe('ready');
    expect(s2.writes).toEqual([keyUpBuf(59, 1)]);
    expect(c.counters('v1').stuckReleases).toBe(1);
    // Released once only.
    c.setCaptureReady(false);
    c.setCaptureReady(true);
    expect(s2.writes).toHaveLength(1);
  });

  it('a viewer leaving releases its keys (now when ready)', () => {
    const c = readyChannel();
    c.send('v1', key('down', 29));
    c.send('v2', key('down', 30));
    sink.writes = [];
    c.releaseViewer('v1');
    expect(sink.writes).toEqual([keyUpBuf(29)]);
  });

  it('a viewer leaving while paused has its keys released on the next ready', () => {
    const c = readyChannel();
    c.send('v1', key('down', 29));
    c.setCaptureReady(false);
    sink.writes = [];
    c.releaseViewer('v1');
    expect(sink.writes).toHaveLength(0);
    c.setCaptureReady(true);
    expect(sink.writes).toEqual([keyUpBuf(29)]);
  });

  it('a key up removes the key; no synthetic up follows', () => {
    const c = readyChannel();
    c.send('v1', key('down', 29));
    c.send('v1', key('up', 29));
    sink.writes = [];
    c.releaseViewer('v1');
    c.setCaptureReady(false);
    c.setCaptureReady(true);
    expect(sink.writes).toHaveLength(0);
  });

  it('a key up is written under backpressure and removes the key; a dropped down is not tracked', () => {
    const c = readyChannel(10);
    c.send('v1', key('down', 29));
    sink.writableLength = 100;
    expect(c.send('v1', key('up', 29))).toBe('sent');
    expect(c.send('v1', key('down', 30))).toBe('dropped');
    sink.writableLength = 0;
    sink.writes = [];
    c.releaseViewer('v1');
    expect(sink.writes).toHaveLength(0);
  });

  it('takeHeld/restoreHeld carries keys to a new channel, released on its ready', () => {
    const c = readyChannel();
    c.send('v1', key('down', 59, 1));
    c.detach('restart');
    const held = c.takeHeld();
    expect(held.keys).toEqual([{ viewerId: 'v1', kind: 'keycode', keycode: 59, metaState: 1 }]);
    const c2 = makeChannel();
    c2.restoreHeld(held);
    const s2 = new FakeSink();
    c2.attach(s2);
    c2.setCaptureReady(true);
    expect(s2.writes).toEqual([keyUpBuf(59, 1)]);
  });

  it('restoreHeld into a ready channel writes key ups at once, skipping keys a current viewer holds', () => {
    const c = readyChannel();
    c.send('v2', key('down', 30));
    sink.writes = [];
    c.restoreHeld({ pointers: [], keys: [{ viewerId: 'v1', keycode: 29, metaState: 0 }, { viewerId: 'v1', keycode: 30, metaState: 0 }], lastSize: null });
    expect(sink.writes).toEqual([keyUpBuf(29)]);
  });

  it('releaseViewer while ready leaves a keycode another viewer still holds', () => {
    const c = readyChannel();
    c.send('v1', key('down', 59));
    c.send('v2', key('down', 59));
    c.send('v1', key('down', 29));
    sink.writes = [];
    c.releaseViewer('v1');
    expect(sink.writes).toEqual([keyUpBuf(29)]);
    // v2's own release (or up) lifts it.
    c.releaseViewer('v2');
    expect(sink.writes).toEqual([keyUpBuf(29), keyUpBuf(59)]);
  });

  const back = (action: 'down' | 'up'): InputEvent => ({ kind: 'back-or-screen-on', action });
  const backUp = serializeBackOrScreenOn(1);

  it('a back-or-screen-on held across a pause is released on resume', () => {
    const c = readyChannel();
    c.send('v1', back('down'));
    c.detach('restart');
    const s2 = new FakeSink();
    c.attach(s2);
    c.setCaptureReady(true);
    expect(s2.writes).toEqual([backUp]);
    expect(c.counters('v1').stuckReleases).toBe(1);
  });

  it('a viewer leaving releases its back-or-screen-on (ready and paused)', () => {
    const c = readyChannel();
    c.send('v1', back('down'));
    sink.writes = [];
    c.releaseViewer('v1');
    expect(sink.writes).toEqual([backUp]);

    c.send('v2', back('down'));
    c.setCaptureReady(false);
    sink.writes = [];
    c.releaseViewer('v2');
    expect(sink.writes).toHaveLength(0);
    c.setCaptureReady(true);
    expect(sink.writes).toEqual([backUp]);
  });

  it('back-or-screen-on up is written under backpressure and clears it; no synthetic up follows', () => {
    const c = readyChannel(10);
    c.send('v1', back('down'));
    sink.writableLength = 100;
    expect(c.send('v1', back('up'))).toBe('sent');
    expect(c.send('v1', back('down'))).toBe('dropped');
    sink.writableLength = 0;
    sink.writes = [];
    c.releaseViewer('v1');
    c.setCaptureReady(false);
    c.setCaptureReady(true);
    expect(sink.writes).toHaveLength(0);
  });

  it('back-or-screen-on and a keycode 4 key are tracked separately; takeHeld carries both', () => {
    const c = readyChannel();
    c.send('v1', back('down'));
    c.send('v1', key('down', 4));
    c.detach('restart');
    const held = c.takeHeld();
    expect(held.keys).toHaveLength(2);
    const c2 = makeChannel();
    c2.restoreHeld(held);
    const s2 = new FakeSink();
    c2.attach(s2);
    c2.setCaptureReady(true);
    expect(s2.writes).toEqual([backUp, keyUpBuf(4)]);
  });

  it('resetCounters zeroes a viewer\'s counters', () => {
    const c = readyChannel();
    c.send('v1', key('down', 29));
    c.resetCounters('v1');
    expect(c.counters('v1').events).toBe(0);
    expect(c.counters('v1').firstInputAt).toBeNull();
  });
});
