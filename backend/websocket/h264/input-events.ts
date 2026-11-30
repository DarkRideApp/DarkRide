/**
 * Validation of untrusted JSON input events from a native client, before they
 * become scrcpy control messages (see scrcpy-control.ts).
 *
 * Every accepted event is rebuilt from validated fields only (unknown
 * properties are dropped) and is guaranteed to hold finite, in-range numbers,
 * so the downstream serializers cannot throw on it:
 *  - x/y are integers clamped into [0, w-1] x [0, h-1]; w/h are 1..65535
 *  - pressure is finite in [0, 1]; scroll values are finite in [-16, 16]
 *  - text/clipboard limits count UTF-8 bytes
 */

export type InputEvent =
  | { kind: 'touch'; action: 'down' | 'up' | 'move' | 'cancel'; pointerId: number; x: number; y: number; w: number; h: number; pressure: number }
  | { kind: 'scroll'; x: number; y: number; w: number; h: number; hscroll: number; vscroll: number }
  | { kind: 'key'; action: 'down' | 'up'; keycode: number; repeat: number; metaState: number }
  | { kind: 'text'; text: string }
  | { kind: 'clipboard'; text: string; paste: boolean }
  | { kind: 'back-or-screen-on'; action: 'down' | 'up' };

export type ValidationResult = { ok: true; event: InputEvent } | { ok: false; reason: string };

export const MAX_EVENTS_PER_MESSAGE = 64;
export const MAX_TEXT_BYTES = 300;
export const MAX_CLIPBOARD_BYTES = 65536;

const MAX_POINTER_ID = 9;
const MAX_DIMENSION = 65535;
const MAX_KEYCODE = 400;
const MAX_REPEAT = 1000;
const MAX_SCROLL = 16;
const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;

type Fields = Record<string, unknown>;
type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

function intInRange(f: Fields, name: string, min: number, max: number): Parsed<number> {
  const v = f[name];
  if (typeof v !== 'number' || !Number.isInteger(v)) return fail(`${name} must be an integer`);
  if (v < min || v > max) return fail(`${name} out of range ${min}..${max}`);
  return { ok: true, value: v + 0 }; // + 0 normalises -0
}

function numInRange(f: Fields, name: string, min: number, max: number): Parsed<number> {
  const v = f[name];
  if (typeof v !== 'number' || !Number.isFinite(v)) return fail(`${name} must be a finite number`);
  if (v < min || v > max) return fail(`${name} out of range ${min}..${max}`);
  return { ok: true, value: v + 0 };
}

function oneOf<T extends string>(f: Fields, name: string, allowed: readonly T[]): Parsed<T> {
  const v = f[name];
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    return fail(`${name} must be one of ${allowed.join('|')}`);
  }
  return { ok: true, value: v as T };
}

function boundedText(f: Fields, name: string, maxBytes: number): Parsed<string> {
  const v = f[name];
  if (typeof v !== 'string') return fail(`${name} must be a string`);
  const bytes = Buffer.byteLength(v, 'utf8');
  if (bytes < 1 || bytes > maxBytes) return fail(`${name} must be 1..${maxBytes} UTF-8 bytes`);
  return { ok: true, value: v };
}

/** Integer x/y (any magnitude) clamped into the w x h frame; w/h validated first. */
function parsePoint(f: Fields): Parsed<{ x: number; y: number; w: number; h: number }> {
  const w = intInRange(f, 'w', 1, MAX_DIMENSION);
  if (!w.ok) return w;
  const h = intInRange(f, 'h', 1, MAX_DIMENSION);
  if (!h.ok) return h;
  const xv = f.x;
  const yv = f.y;
  if (typeof xv !== 'number' || !Number.isInteger(xv)) return fail('x must be an integer');
  if (typeof yv !== 'number' || !Number.isInteger(yv)) return fail('y must be an integer');
  const x = Math.min(Math.max(xv, 0), w.value - 1) + 0;
  const y = Math.min(Math.max(yv, 0), h.value - 1) + 0;
  return { ok: true, value: { x, y, w: w.value, h: h.value } };
}

const TOUCH_ACTIONS = ['down', 'up', 'move', 'cancel'] as const;
const KEY_ACTIONS = ['down', 'up'] as const;

function parse(f: Fields): ValidationResult {
  switch (f.kind) {
    case 'touch': {
      const action = oneOf(f, 'action', TOUCH_ACTIONS);
      if (!action.ok) return action;
      const pointerId = intInRange(f, 'pointerId', 0, MAX_POINTER_ID);
      if (!pointerId.ok) return pointerId;
      const p = parsePoint(f);
      if (!p.ok) return p;
      let pressure: number;
      if (f.pressure === undefined) {
        pressure = action.value === 'down' || action.value === 'move' ? 1 : 0;
      } else {
        const pr = numInRange(f, 'pressure', 0, 1);
        if (!pr.ok) return pr;
        pressure = pr.value;
      }
      return { ok: true, event: { kind: 'touch', action: action.value, pointerId: pointerId.value, ...p.value, pressure } };
    }
    case 'scroll': {
      const p = parsePoint(f);
      if (!p.ok) return p;
      const hscroll = numInRange(f, 'hscroll', -MAX_SCROLL, MAX_SCROLL);
      if (!hscroll.ok) return hscroll;
      const vscroll = numInRange(f, 'vscroll', -MAX_SCROLL, MAX_SCROLL);
      if (!vscroll.ok) return vscroll;
      return { ok: true, event: { kind: 'scroll', ...p.value, hscroll: hscroll.value, vscroll: vscroll.value } };
    }
    case 'key': {
      const action = oneOf(f, 'action', KEY_ACTIONS);
      if (!action.ok) return action;
      const keycode = intInRange(f, 'keycode', 0, MAX_KEYCODE);
      if (!keycode.ok) return keycode;
      const repeat = intInRange(f, 'repeat', 0, MAX_REPEAT);
      if (!repeat.ok) return repeat;
      const metaState = intInRange(f, 'metaState', INT32_MIN, INT32_MAX);
      if (!metaState.ok) return metaState;
      return { ok: true, event: { kind: 'key', action: action.value, keycode: keycode.value, repeat: repeat.value, metaState: metaState.value } };
    }
    case 'text': {
      const text = boundedText(f, 'text', MAX_TEXT_BYTES);
      if (!text.ok) return text;
      return { ok: true, event: { kind: 'text', text: text.value } };
    }
    case 'clipboard': {
      const text = boundedText(f, 'text', MAX_CLIPBOARD_BYTES);
      if (!text.ok) return text;
      if (typeof f.paste !== 'boolean') return fail('paste must be a boolean');
      return { ok: true, event: { kind: 'clipboard', text: text.value, paste: f.paste } };
    }
    case 'back-or-screen-on': {
      const action = oneOf(f, 'action', KEY_ACTIONS);
      if (!action.ok) return action;
      return { ok: true, event: { kind: 'back-or-screen-on', action: action.value } };
    }
    default:
      return fail('unknown event kind');
  }
}

/** Validates one untrusted event. Never throws. */
export function validateInputEvent(raw: unknown): ValidationResult {
  try {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return fail('event must be an object');
    return parse(raw as Fields);
  } catch {
    return fail('malformed event');
  }
}
