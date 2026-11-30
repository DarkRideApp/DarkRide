import { describe, it, expect } from 'vitest';
import { ScrcpyVideoFramer, MAX_PACKET_SIZE } from './scrcpy-framer';
import { StreamBroadcaster } from './stream-broadcaster';
import { FrameMsgType, HEADER_SIZE } from './wire-format';

const CONFIG_FLAG = 1n << 63n;
const KEY_FLAG = 1n << 62n;

/** One scrcpy packet as `send_frame_meta=true` writes it: u64 pts-and-flags, u32 size, payload (all big-endian). */
function framed(payload: Buffer, ptsAndFlags: bigint): Buffer {
  const header = Buffer.alloc(12);
  header.writeBigUInt64BE(ptsAndFlags, 0);
  header.writeUInt32BE(payload.length, 8);
  return Buffer.concat([header, payload]);
}

const sc4 = Buffer.from([0x00, 0x00, 0x00, 0x01]);
const nal = (header: number, body: number[]) => Buffer.concat([sc4, Buffer.from([header, ...body])]);

/** Cut `buf` at the given offsets. */
function cut(buf: Buffer, ...at: number[]): Buffer[] {
  const out: Buffer[] = [];
  let prev = 0;
  for (const a of at) { out.push(buf.subarray(prev, a)); prev = a; }
  out.push(buf.subarray(prev));
  return out;
}

describe('ScrcpyVideoFramer', () => {
  it('returns each packet whole, with its flags, however the socket cuts the bytes', () => {
    const config = Buffer.concat([nal(0x67, [0xaa]), nal(0x68, [0xbb])]);
    const idr = nal(0x65, [0x88, 1, 2, 3, 4, 5]);
    const delta = nal(0x41, [0x9a, 6, 7, 8, 9]);
    const bytes = Buffer.concat([
      framed(config, CONFIG_FLAG),
      framed(idr, KEY_FLAG | 1000n),
      framed(delta, 2000n),
    ]);

    for (let a = 1; a < bytes.length - 1; a++) {
      for (const b of [a + 1, a + 7]) {
        if (b >= bytes.length) continue;
        const f = new ScrcpyVideoFramer();
        const packets = cut(bytes, a, b).flatMap((c) => f.push(c));
        expect(packets.map((p) => p.data)).toEqual([config, idr, delta]);
        expect(packets.map((p) => [p.config, p.keyFrame, p.pts])).toEqual([
          [true, false, 0n], [false, true, 1000n], [false, false, 2000n],
        ]);
      }
    }
  });

  it('returns nothing until a packet is complete', () => {
    const f = new ScrcpyVideoFramer();
    const bytes = framed(nal(0x41, [0x9a, 1, 2]), 5n);
    expect(f.push(bytes.subarray(0, 11))).toEqual([]);
    expect(f.push(bytes.subarray(11, bytes.length - 1))).toEqual([]);
    expect(f.push(bytes.subarray(bytes.length - 1))).toHaveLength(1);
  });

  it('passes an empty packet through', () => {
    const f = new ScrcpyVideoFramer();
    const packets = f.push(Buffer.concat([framed(Buffer.alloc(0), 7n), framed(nal(0x41, [0x9a]), 8n)]));
    expect(packets.map((p) => p.data.length)).toEqual([0, 6]);
  });

  it('throws on a size that cannot be a video packet (the stream is out of step)', () => {
    const header = Buffer.alloc(12);
    header.writeUInt32BE(MAX_PACKET_SIZE + 1, 8);
    expect(() => new ScrcpyVideoFramer().push(header)).toThrow(/packet size/);
  });
});

describe('scrcpy framing into the broadcaster', () => {
  function viewer() {
    const sent: Buffer[] = [];
    return { sent, ws: { bufferedAmount: 0, readyState: 1, send: (b: Buffer) => sent.push(b) } };
  }

  it('delivers a delta frame whole when the socket splits it mid-NAL', () => {
    // Regression: with raw_stream=true the host parsed NALs per socket read, so a frame split across two reads went
    // out cut short and its tail was thrown away; the decoder smeared until the next keyframe.
    const config = Buffer.concat([nal(0x67, [0xaa]), nal(0x68, [0xbb])]);
    const idr = nal(0x65, [0x88, 0x11, 0x22]);
    const deltaBody = Array.from({ length: 300 }, (_, i) => (i % 250) + 1); // no zero bytes: no start code inside
    const delta = nal(0x41, [0x9a, ...deltaBody]);
    const bytes = Buffer.concat([framed(config, CONFIG_FLAG), framed(idr, KEY_FLAG | 1n), framed(delta, 2n)]);

    const bc = new StreamBroadcaster(() => 1000);
    const v = viewer();
    bc.addViewer('v1', v.ws as any);
    const f = new ScrcpyVideoFramer();
    const splitAt = bytes.length - 150; // inside the delta's payload
    for (const chunk of cut(bytes, splitAt)) for (const p of f.push(chunk)) bc.ingest(p.data);

    const deltas = v.sent.filter((m) => m[1] === FrameMsgType.DELTA);
    expect(deltas).toHaveLength(1);
    expect(deltas[0].subarray(HEADER_SIZE)).toEqual(delta);
  });
});
