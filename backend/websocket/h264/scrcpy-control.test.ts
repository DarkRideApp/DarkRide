import { describe, it, expect } from 'vitest';
import {
  RESET_VIDEO_BYTE,
  SCRCPY_LAYOUT_VERSION,
  serializeKeycode,
  serializeText,
  serializeTouch,
  serializeScroll,
  serializeBackOrScreenOn,
  serializeSetClipboard,
  serializeResetVideo,
} from './scrcpy-control';
import { SCRCPY_VERSION } from '../../services/vendor-manager';

describe('scrcpy control protocol', () => {
  it('RESET_VIDEO type byte is 0x11 (TYPE_RESET_VIDEO = 17, unchanged v2.7 through v3.3.4)', () => {
    expect(RESET_VIDEO_BYTE).toBe(0x11);
    expect(RESET_VIDEO_BYTE).toBe(17);
  });

  it('reset video is 0x11', () => {
    expect(serializeResetVideo().toString('hex')).toBe('11');
  });

  it('layout version matches pinned scrcpy', () => {
    expect(SCRCPY_LAYOUT_VERSION).toBe(SCRCPY_VERSION);
  });

  it('touch down pointer 0 at (100,200) in 450x900, pressure 1', () => {
    expect(serializeTouch(0, 0n, 100, 200, 450, 900, 1).toString('hex')).toBe(
      '02' + '00' + '0000000000000000' + '00000064' + '000000c8' + '01c2' + '0384' + 'ffff' + '00000000' + '00000000',
    );
  });

  it('touch is 32 bytes and carries action and 64-bit pointer id', () => {
    const b = serializeTouch(2, 0x0102030405060708n, 1, 2, 3, 4, 0);
    expect(b.length).toBe(32);
    expect(b[1]).toBe(2);
    expect(b.subarray(2, 10).toString('hex')).toBe('0102030405060708');
    expect(b.readUInt16BE(22)).toBe(0);
  });

  it('pressure 0.5 -> 0x8000', () => {
    expect(serializeTouch(2, 0n, 0, 0, 1, 1, 0.5).readUInt16BE(22)).toBe(0x8000);
  });

  it('pressure is clamped to 0xffff above 1 and floored at 0 below 0', () => {
    expect(serializeTouch(2, 0n, 0, 0, 1, 1, 2).readUInt16BE(22)).toBe(0xffff);
    expect(serializeTouch(2, 0n, 0, 0, 1, 1, -1).readUInt16BE(22)).toBe(0);
  });

  it('keycode BACK(4) down', () => {
    expect(serializeKeycode(0, 4, 0, 0).toString('hex')).toBe('00' + '00' + '00000004' + '00000000' + '00000000');
  });

  it('keycode up with repeat and meta state', () => {
    const b = serializeKeycode(1, 66, 3, 0x1000);
    expect(b.length).toBe(14);
    expect(b.toString('hex')).toBe('00' + '01' + '00000042' + '00000003' + '00001000');
  });

  it('scroll vscroll -1 -> bytes 15..16 = f800', () => {
    const b = serializeScroll(100, 200, 450, 900, 0, -1);
    expect(b.length).toBe(21);
    expect(b.subarray(15, 17).toString('hex')).toBe('f800');
    expect(b.toString('hex')).toBe(
      '03' + '00000064' + '000000c8' + '01c2' + '0384' + '0000' + 'f800' + '00000000',
    );
  });

  it('scroll hscroll 1 -> bytes 13..14 = 0800; extremes clamp to i16 range', () => {
    expect(serializeScroll(0, 0, 1, 1, 1, 0).subarray(13, 15).toString('hex')).toBe('0800');
    expect(serializeScroll(0, 0, 1, 1, 16, 0).readInt16BE(13)).toBe(0x7fff);
    expect(serializeScroll(0, 0, 1, 1, 100, -100).readInt16BE(13)).toBe(0x7fff);
    expect(serializeScroll(0, 0, 1, 1, 100, -100).readInt16BE(15)).toBe(-0x8000);
  });

  it('back-or-screen-on', () => {
    expect(serializeBackOrScreenOn(0).toString('hex')).toBe('0400');
    expect(serializeBackOrScreenOn(1).toString('hex')).toBe('0401');
  });

  it('text counts UTF-8 bytes', () => {
    const ok = serializeText('é'.repeat(150));
    expect(ok.length).toBe(5 + 300);
    expect(ok.readUInt32BE(1)).toBe(300);
    expect(ok[0]).toBe(1);
    expect(() => serializeText('é'.repeat(151))).toThrow(RangeError);
    expect(() => serializeText('')).toThrow(RangeError);
    expect(serializeText('hi').toString('hex')).toBe('01' + '00000002' + '6869');
  });

  it('set clipboard paste=true', () => {
    expect(serializeSetClipboard('hi', true).toString('hex')).toBe(
      '09' + '0000000000000000' + '01' + '00000002' + '6869',
    );
  });

  it('set clipboard paste=false, multibyte length is in bytes', () => {
    const b = serializeSetClipboard('é', false);
    expect(b.toString('hex')).toBe('09' + '0000000000000000' + '00' + '00000002' + 'c3a9');
  });
});
