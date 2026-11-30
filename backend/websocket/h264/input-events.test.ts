import { describe, it, expect } from 'vitest';
import {
  validateInputEvent,
  MAX_EVENTS_PER_MESSAGE,
  MAX_TEXT_BYTES,
  MAX_CLIPBOARD_BYTES,
} from './input-events';
import { serializeTouch, serializeScroll, serializeKeycode } from './scrcpy-control';

const touch = (over: Record<string, unknown> = {}) => ({
  kind: 'touch', action: 'down', pointerId: 0, x: 10, y: 20, w: 100, h: 200, pressure: 0.5, ...over,
});
const scroll = (over: Record<string, unknown> = {}) => ({
  kind: 'scroll', x: 10, y: 20, w: 100, h: 200, hscroll: 0, vscroll: 1, ...over,
});
const key = (over: Record<string, unknown> = {}) => ({
  kind: 'key', action: 'down', keycode: 29, repeat: 0, metaState: 0, ...over,
});

describe('validateInputEvent constants', () => {
  it('exports the documented limits', () => {
    expect(MAX_EVENTS_PER_MESSAGE).toBe(64);
    expect(MAX_TEXT_BYTES).toBe(300);
    expect(MAX_CLIPBOARD_BYTES).toBe(65536);
  });
});

describe('validateInputEvent rejects', () => {
  const rejects: Array<[string, unknown]> = [
    ['null', null],
    ['undefined', undefined],
    ['string', 'touch'],
    ['number', 5],
    ['array', []],
    ['missing kind', {}],
    ['unknown kind', { kind: 'swipe' }],
    ['touch bad action', touch({ action: 'press' })],
    ['pointerId 10', touch({ pointerId: 10 })],
    ['pointerId -1', touch({ pointerId: -1 })],
    ['pointerId 1.5', touch({ pointerId: 1.5 })],
    ['x NaN', touch({ x: NaN })],
    ['x Infinity', touch({ x: Infinity })],
    ['y -Infinity', touch({ y: -Infinity })],
    ['x string', touch({ x: '5' })],
    ['y string', touch({ y: '5' })],
    ['x non-integer', touch({ x: 1.5 })],
    ['y non-integer', touch({ y: 2.25 })],
    ['w 0', touch({ w: 0 })],
    ['h 0', touch({ h: 0 })],
    ['w 65536', touch({ w: 65536 })],
    ['h 65536', touch({ h: 65536 })],
    ['w non-integer', touch({ w: 10.5 })],
    ['h non-integer', touch({ h: 10.5 })],
    ['w NaN', touch({ w: NaN })],
    ['pressure -0.1', touch({ pressure: -0.1 })],
    ['pressure 1.1', touch({ pressure: 1.1 })],
    ['pressure NaN', touch({ pressure: NaN })],
    ['pressure string', touch({ pressure: '1' })],
    ['pressure null', touch({ pressure: null })],
    ['scroll x NaN', scroll({ x: NaN })],
    ['scroll w 0', scroll({ w: 0 })],
    ['hscroll 16.5', scroll({ hscroll: 16.5 })],
    ['hscroll NaN', scroll({ hscroll: NaN })],
    ['vscroll -16.5', scroll({ vscroll: -16.5 })],
    ['vscroll Infinity', scroll({ vscroll: Infinity })],
    ['vscroll string', scroll({ vscroll: '1' })],
    ['key bad action', key({ action: 'move' })],
    ['keycode 401', key({ keycode: 401 })],
    ['keycode -1', key({ keycode: -1 })],
    ['keycode non-integer', key({ keycode: 4.5 })],
    ['keycode NaN', key({ keycode: NaN })],
    ['repeat 1001', key({ repeat: 1001 })],
    ['repeat -1', key({ repeat: -1 })],
    ['repeat non-integer', key({ repeat: 0.5 })],
    ['metaState 2^31', key({ metaState: 2 ** 31 })],
    ['metaState -2^31-1', key({ metaState: -(2 ** 31) - 1 })],
    ['metaState non-integer', key({ metaState: 1.5 })],
    ['metaState NaN', key({ metaState: NaN })],
    ['text empty', { kind: 'text', text: '' }],
    ['text not string', { kind: 'text', text: 5 }],
    ['text 301 bytes', { kind: 'text', text: 'a'.repeat(301) }],
    ['text 101 x 3-byte chars (303 bytes)', { kind: 'text', text: '€'.repeat(101) }],
    ['clipboard empty', { kind: 'clipboard', text: '', paste: false }],
    ['clipboard 65537 bytes', { kind: 'clipboard', text: 'a'.repeat(65537), paste: false }],
    ['clipboard multibyte over limit', { kind: 'clipboard', text: '€'.repeat(21846), paste: true }],
    ['clipboard paste not boolean', { kind: 'clipboard', text: 'x', paste: 'yes' }],
    ['clipboard text not string', { kind: 'clipboard', text: 1, paste: true }],
    ['back-or-screen-on bad action', { kind: 'back-or-screen-on', action: 'move' }],
  ];

  it.each(rejects)('%s', (_name, input) => {
    const r = validateInputEvent(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(typeof r.reason).toBe('string');
  });

  it('never throws on hostile objects', () => {
    const hostile = new Proxy({}, { get() { throw new Error('boom'); }, has() { throw new Error('boom'); } });
    expect(() => validateInputEvent(hostile)).not.toThrow();
    expect(validateInputEvent(hostile).ok).toBe(false);
    const getter = { get kind(): string { throw new Error('boom'); } };
    expect(validateInputEvent(getter).ok).toBe(false);
  });
});

describe('validateInputEvent accepts', () => {
  it('touch', () => {
    expect(validateInputEvent(touch())).toEqual({
      ok: true,
      event: { kind: 'touch', action: 'down', pointerId: 0, x: 10, y: 20, w: 100, h: 200, pressure: 0.5 },
    });
  });

  it('scroll with float values', () => {
    expect(validateInputEvent(scroll({ hscroll: -0.5, vscroll: 16 }))).toEqual({
      ok: true,
      event: { kind: 'scroll', x: 10, y: 20, w: 100, h: 200, hscroll: -0.5, vscroll: 16 },
    });
  });

  it('key', () => {
    expect(validateInputEvent(key({ action: 'up', keycode: 400, repeat: 1000, metaState: -(2 ** 31) }))).toEqual({
      ok: true,
      event: { kind: 'key', action: 'up', keycode: 400, repeat: 1000, metaState: -(2 ** 31) },
    });
  });

  it('text at exactly 300 bytes', () => {
    const text = '€'.repeat(100);
    expect(validateInputEvent({ kind: 'text', text })).toEqual({ ok: true, event: { kind: 'text', text } });
  });

  it('clipboard at exactly 65536 bytes', () => {
    const text = 'a'.repeat(65536);
    expect(validateInputEvent({ kind: 'clipboard', text, paste: true })).toEqual({
      ok: true,
      event: { kind: 'clipboard', text, paste: true },
    });
  });

  it('back-or-screen-on', () => {
    expect(validateInputEvent({ kind: 'back-or-screen-on', action: 'up' })).toEqual({
      ok: true,
      event: { kind: 'back-or-screen-on', action: 'up' },
    });
  });

  it('clamps x beyond width to w-1', () => {
    const r = validateInputEvent(touch({ x: 500, w: 450 }));
    expect(r.ok && r.event.kind === 'touch' && r.event.x).toBe(449);
  });

  it('clamps negative y to 0', () => {
    const r = validateInputEvent(touch({ y: -3 }));
    expect(r.ok && r.event.kind === 'touch' && r.event.y).toBe(0);
  });

  it('clamps huge integers into range (never exceeds int32)', () => {
    const r = validateInputEvent(touch({ x: 1e300, y: -1e300, w: 65535, h: 65535 }));
    expect(r).toMatchObject({ ok: true, event: { x: 65534, y: 0 } });
  });

  it('clamps scroll coordinates too', () => {
    const r = validateInputEvent(scroll({ x: 999, y: -1, w: 10, h: 10 }));
    expect(r).toMatchObject({ ok: true, event: { x: 9, y: 0 } });
  });

  it.each([
    ['down', 1], ['move', 1], ['up', 0], ['cancel', 0],
  ])('pressure omitted on %s defaults to %d', (action, expected) => {
    const input = touch({ action });
    delete (input as Record<string, unknown>).pressure;
    const r = validateInputEvent(input);
    expect(r.ok && r.event.kind === 'touch' && r.event.pressure).toBe(expected);
  });

  it('accepts pressure bounds 0 and 1', () => {
    expect(validateInputEvent(touch({ pressure: 0 })).ok).toBe(true);
    expect(validateInputEvent(touch({ pressure: 1 })).ok).toBe(true);
  });

  it('accepts pointerId 9', () => {
    expect(validateInputEvent(touch({ pointerId: 9 })).ok).toBe(true);
  });

  it('strips unknown properties', () => {
    const r = validateInputEvent({ ...touch(), evil: 'x', __proto__: { polluted: 1 } });
    expect(r.ok && Object.keys(r.event).sort()).toEqual(
      ['action', 'h', 'kind', 'pointerId', 'pressure', 'w', 'x', 'y'],
    );
  });
});

describe('accepted extremes survive the scrcpy serializers', () => {
  it('touch/scroll/key at limits do not throw', () => {
    const t = validateInputEvent(touch({ x: 1e300, y: -1e300, w: 65535, h: 1, pressure: 1 }));
    const s = validateInputEvent(scroll({ x: 1e300, y: 1e300, w: 1, h: 65535, hscroll: -16, vscroll: 16 }));
    const k = validateInputEvent(key({ keycode: 400, repeat: 1000, metaState: 2 ** 31 - 1 }));
    expect(t.ok && s.ok && k.ok).toBe(true);
    if (t.ok && t.event.kind === 'touch') {
      const e = t.event;
      expect(() => serializeTouch(0, BigInt(e.pointerId), e.x, e.y, e.w, e.h, e.pressure)).not.toThrow();
    }
    if (s.ok && s.event.kind === 'scroll') {
      const e = s.event;
      expect(() => serializeScroll(e.x, e.y, e.w, e.h, e.hscroll, e.vscroll)).not.toThrow();
    }
    if (k.ok && k.event.kind === 'key') {
      const e = k.event;
      expect(() => serializeKeycode(0, e.keycode, e.repeat, e.metaState)).not.toThrow();
    }
  });
});
