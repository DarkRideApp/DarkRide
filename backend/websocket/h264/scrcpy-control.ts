/**
 * scrcpy control protocol — single-byte type prefix per message.
 *
 * RESET_VIDEO instructs the encoder to emit an immediate IDR keyframe on
 * the next frame. The message body is empty; this is the entire wire
 * payload (no length prefix, no fields).
 *
 * Source: scrcpy/server/src/main/java/com/genymobile/scrcpy/control/
 *         ControlMessage.java — TYPE_RESET_VIDEO. Added in v2.7 as ordinal
 *         17; verified unchanged (still 17) through v3.3.4, which is the
 *         version we spawn (see SCRCPY_VERSION in vendor-manager.ts).
 */
export const RESET_VIDEO_BYTE = 0x11;

/**
 * Control message layouts, matching scrcpy v3.3.4 ControlMessageReader.java.
 * All multi-byte integers are big-endian. Pointer/button fields we do not
 * drive (actionButton, buttons) are written as 0.
 */
export const SCRCPY_LAYOUT_VERSION = '3.3.4';

const TYPE_INJECT_KEYCODE = 0;
const TYPE_INJECT_TEXT = 1;
const TYPE_INJECT_TOUCH_EVENT = 2;
const TYPE_INJECT_SCROLL_EVENT = 3;
const TYPE_BACK_OR_SCREEN_ON = 4;
const TYPE_SET_CLIPBOARD = 9;

/** Server rejects INJECT_TEXT payloads longer than this many UTF-8 bytes. */
const INJECT_TEXT_MAX_LENGTH = 300;

/** Unsigned 16-bit fixed point for f in [0, 1]: min(floor(f * 65536), 0xffff). */
function u16fp(f: number): number {
  const v = Math.floor(f * 0x10000);
  return Math.min(Math.max(v, 0), 0xffff);
}

/** Signed 16-bit fixed point for f in [-1, 1]: clamp(trunc(f * 32768), -0x8000, 0x7fff). */
function i16fp(f: number): number {
  const v = Math.trunc(f * 0x8000);
  return Math.min(Math.max(v, -0x8000), 0x7fff);
}

export function serializeKeycode(action: 0 | 1, keycode: number, repeat: number, metaState: number): Buffer {
  const b = Buffer.alloc(14);
  b.writeUInt8(TYPE_INJECT_KEYCODE, 0);
  b.writeUInt8(action, 1);
  b.writeInt32BE(keycode, 2);
  b.writeInt32BE(repeat, 6);
  b.writeInt32BE(metaState, 10);
  return b;
}

/** Throws RangeError when the UTF-8 length is 0 or exceeds 300 bytes. */
export function serializeText(text: string): Buffer {
  const utf8 = Buffer.from(text, 'utf8');
  if (utf8.length === 0 || utf8.length > INJECT_TEXT_MAX_LENGTH) {
    throw new RangeError(`inject text must be 1..${INJECT_TEXT_MAX_LENGTH} UTF-8 bytes, got ${utf8.length}`);
  }
  const b = Buffer.alloc(5 + utf8.length);
  b.writeUInt8(TYPE_INJECT_TEXT, 0);
  b.writeUInt32BE(utf8.length, 1);
  utf8.copy(b, 5);
  return b;
}

/** x, y are in the coordinate space of a w x h screen; pressure is 0..1. */
export function serializeTouch(
  action: 0 | 1 | 2 | 3,
  pointerId: bigint,
  x: number,
  y: number,
  w: number,
  h: number,
  pressure: number,
): Buffer {
  const b = Buffer.alloc(32);
  b.writeUInt8(TYPE_INJECT_TOUCH_EVENT, 0);
  b.writeUInt8(action, 1);
  b.writeBigInt64BE(pointerId, 2);
  b.writeInt32BE(x, 10);
  b.writeInt32BE(y, 14);
  b.writeUInt16BE(w, 18);
  b.writeUInt16BE(h, 20);
  b.writeUInt16BE(u16fp(pressure), 22);
  // actionButton (24..27) and buttons (28..31) stay 0.
  return b;
}

/** hscroll / vscroll are in wheel notches; scrcpy encodes them as notches / 16. */
export function serializeScroll(x: number, y: number, w: number, h: number, hscroll: number, vscroll: number): Buffer {
  const b = Buffer.alloc(21);
  b.writeUInt8(TYPE_INJECT_SCROLL_EVENT, 0);
  b.writeInt32BE(x, 1);
  b.writeInt32BE(y, 5);
  b.writeUInt16BE(w, 9);
  b.writeUInt16BE(h, 11);
  b.writeInt16BE(i16fp(hscroll / 16), 13);
  b.writeInt16BE(i16fp(vscroll / 16), 15);
  // buttons (17..20) stays 0.
  return b;
}

export function serializeBackOrScreenOn(action: 0 | 1): Buffer {
  return Buffer.from([TYPE_BACK_OR_SCREEN_ON, action]);
}

/** Sequence is always 0, so the server sends no acknowledgement. */
export function serializeSetClipboard(text: string, paste: boolean): Buffer {
  const utf8 = Buffer.from(text, 'utf8');
  const b = Buffer.alloc(14 + utf8.length);
  b.writeUInt8(TYPE_SET_CLIPBOARD, 0);
  b.writeBigUInt64BE(0n, 1);
  b.writeUInt8(paste ? 1 : 0, 9);
  b.writeUInt32BE(utf8.length, 10);
  utf8.copy(b, 14);
  return b;
}

export function serializeResetVideo(): Buffer {
  return Buffer.from([RESET_VIDEO_BYTE]);
}
