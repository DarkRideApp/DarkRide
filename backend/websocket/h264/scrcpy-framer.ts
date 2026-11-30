/**
 * Reassembles scrcpy's framed video stream (`send_frame_meta=true`) into whole packets.
 *
 * scrcpy writes each encoder packet as a 12-byte big-endian header followed by
 * the packet (scrcpy `Streamer.writeFrameMeta`):
 *
 *   [0..7]  pts and flags: bit 63 = config packet (SPS/PPS, no pts),
 *           bit 62 = keyframe, low 62 bits = pts in microseconds
 *   [8..11] packet size in bytes
 *   [12..]  the packet: Annex-B H.264, one encoder output buffer
 *
 * The socket cuts this byte stream anywhere. Without the header (`raw_stream=true`)
 * there is no way to know where a frame ends until the next start code arrives,
 * so a frame split across two reads was forwarded cut short.
 */

export interface ScrcpyPacket {
  config: boolean;
  keyFrame: boolean;
  /** Encoder pts in microseconds; 0 for config packets. */
  pts: bigint;
  data: Buffer;
}

const HEADER_BYTES = 12;
const CONFIG_FLAG = 1n << 63n;
const KEY_FRAME_FLAG = 1n << 62n;
const PTS_MASK = KEY_FRAME_FLAG - 1n;

/** Larger than any H.264 frame scrcpy produces at our sizes; a bigger value means the stream is out of step. */
export const MAX_PACKET_SIZE = 16 * 1024 * 1024;

export class ScrcpyVideoFramer {
  private chunks: Buffer[] = [];
  private buffered = 0;

  /** Feed bytes as they arrive; returns the packets they complete, in order. Throws if a header is impossible. */
  push(chunk: Buffer): ScrcpyPacket[] {
    if (chunk.length > 0) {
      this.chunks.push(chunk);
      this.buffered += chunk.length;
    }
    const out: ScrcpyPacket[] = [];
    while (this.buffered >= HEADER_BYTES) {
      const header = this.peek(HEADER_BYTES);
      const size = header.readUInt32BE(8);
      if (size > MAX_PACKET_SIZE) {
        throw new Error(`scrcpy framing: packet size ${size} exceeds ${MAX_PACKET_SIZE}; the stream is out of step`);
      }
      if (this.buffered < HEADER_BYTES + size) break;
      const ptsAndFlags = header.readBigUInt64BE(0);
      this.take(HEADER_BYTES);
      const data = this.take(size);
      const config = (ptsAndFlags & CONFIG_FLAG) !== 0n;
      out.push({
        config,
        keyFrame: !config && (ptsAndFlags & KEY_FRAME_FLAG) !== 0n,
        pts: config ? 0n : ptsAndFlags & PTS_MASK,
        data,
      });
    }
    return out;
  }

  private peek(n: number): Buffer {
    if (this.chunks[0].length >= n) return this.chunks[0].subarray(0, n);
    this.chunks = [Buffer.concat(this.chunks)];
    return this.chunks[0].subarray(0, n);
  }

  private take(n: number): Buffer {
    if (n === 0) return Buffer.alloc(0);
    let out: Buffer;
    if (this.chunks[0].length >= n) {
      out = this.chunks[0].subarray(0, n);
      const rest = this.chunks[0].subarray(n);
      if (rest.length > 0) this.chunks[0] = rest; else this.chunks.shift();
    } else {
      const all = Buffer.concat(this.chunks);
      out = all.subarray(0, n);
      const rest = all.subarray(n);
      this.chunks = rest.length > 0 ? [rest] : [];
    }
    this.buffered -= n;
    return out;
  }
}
