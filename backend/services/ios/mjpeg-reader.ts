/**
 * Incremental reader for a multipart MJPEG HTTP body, as served by
 * `ios screenshot --stream` (go-ios v1.3.2, ios/instruments/screenshot.go):
 *
 *   --BoundaryString\r\n
 *   Content-type: image/jpg\r\n
 *   Content-Length: <n>\r\n
 *   \r\n
 *   <n bytes of JPEG>\r\n\r\n
 *
 * Frames are cut by Content-Length, so a JPEG that happens to contain the
 * boundary text is still read whole. Chunks can split anywhere.
 */
export class MjpegReader {
  private buf: Buffer = Buffer.alloc(0);
  /** Bytes still owed to the frame being read; null while reading headers. */
  private pending: number | null = null;

  /** Guards against a corrupt stream growing the buffer without bound. */
  static readonly MAX_FRAME_BYTES = 32 * 1024 * 1024;

  /** Feed a chunk; returns the frames it completed, in order. Throws on a malformed stream. */
  push(chunk: Buffer): Buffer[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames: Buffer[] = [];
    for (;;) {
      if (this.pending === null) {
        const headerEnd = this.buf.indexOf('\r\n\r\n');
        if (headerEnd === -1) {
          if (this.buf.length > 64 * 1024) throw new Error('MJPEG stream: no part header within 64 KiB');
          break;
        }
        const header = this.buf.subarray(0, headerEnd).toString('latin1');
        this.buf = this.buf.subarray(headerEnd + 4);
        // The previous frame's trailing \r\n\r\n reads as an empty header block: skip it.
        if (header.trim() === '') continue;
        const m = /content-length:\s*(\d+)/i.exec(header);
        if (!m) throw new Error('MJPEG stream: part without Content-Length');
        const length = Number(m[1]);
        if (length > MjpegReader.MAX_FRAME_BYTES) throw new Error(`MJPEG stream: frame of ${length} bytes is too large`);
        this.pending = length;
      }
      if (this.buf.length < this.pending) break;
      frames.push(Buffer.from(this.buf.subarray(0, this.pending)));
      this.buf = this.buf.subarray(this.pending);
      this.pending = null;
    }
    return frames;
  }
}
