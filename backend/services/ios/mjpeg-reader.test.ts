import { describe, it, expect } from 'vitest';
import { MjpegReader } from './mjpeg-reader';

// Byte-for-byte the framing go-ios v1.3.2 writes (ios/instruments/screenshot.go).
const part = (jpeg: Buffer): Buffer => Buffer.concat([
  Buffer.from(`--BoundaryString\r\nContent-type: image/jpg\r\nContent-Length: ${jpeg.length}\r\n\r\n`),
  jpeg,
  Buffer.from('\r\n\r\n'),
]);

const jpeg = (n: number, fill: number): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(n, fill), Buffer.from([0xff, 0xd9])]);

describe('MjpegReader', () => {
  it('reads consecutive frames from one chunk', () => {
    const a = jpeg(10, 1);
    const b = jpeg(20, 2);
    expect(new MjpegReader().push(Buffer.concat([part(a), part(b)]))).toEqual([a, b]);
  });

  it('reassembles frames split at every possible byte', () => {
    const a = jpeg(30, 3);
    const b = jpeg(5, 4);
    const all = Buffer.concat([part(a), part(b)]);
    for (let cut = 1; cut < all.length; cut++) {
      const r = new MjpegReader();
      const frames = [...r.push(all.subarray(0, cut)), ...r.push(all.subarray(cut))];
      expect(frames).toEqual([a, b]);
    }
  });

  it('delivers a frame byte by byte', () => {
    const a = jpeg(8, 5);
    const r = new MjpegReader();
    const frames: Buffer[] = [];
    for (const byte of part(a)) frames.push(...r.push(Buffer.from([byte])));
    expect(frames).toEqual([a]);
  });

  // Content-Length, not the boundary, ends a frame.
  it('keeps a frame whole when its bytes contain the boundary or a blank line', () => {
    const tricky = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from('\r\n\r\n--BoundaryString\r\n'), Buffer.from([0xff, 0xd9])]);
    expect(new MjpegReader().push(Buffer.concat([part(tricky), part(jpeg(3, 6))]))).toEqual([tricky, jpeg(3, 6)]);
  });

  it('accepts any header case', () => {
    const a = jpeg(4, 7);
    const raw = Buffer.concat([Buffer.from(`--x\r\ncontent-LENGTH: ${a.length}\r\n\r\n`), a, Buffer.from('\r\n\r\n')]);
    expect(new MjpegReader().push(raw)).toEqual([a]);
  });

  it('rejects a part without Content-Length, an oversized frame, and runaway headers', () => {
    expect(() => new MjpegReader().push(Buffer.from('--x\r\nContent-type: image/jpg\r\n\r\n'))).toThrow(/Content-Length/);
    expect(() => new MjpegReader().push(Buffer.from(`--x\r\nContent-Length: ${MjpegReader.MAX_FRAME_BYTES + 1}\r\n\r\n`))).toThrow(/too large/);
    expect(() => new MjpegReader().push(Buffer.alloc(70 * 1024, 0x41))).toThrow(/64 KiB/);
  });
});
