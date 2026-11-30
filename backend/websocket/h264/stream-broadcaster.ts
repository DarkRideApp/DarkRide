import type { WebSocket } from 'ws';
import { parseNalUnits, NalType, NalUnit } from './nal-parser';
import { encodeFrame, FrameMsgType, MAX_FRAME_ID } from './wire-format';
import {
  decideAction, newViewerState, ViewerState, BackpressureState, FrameKind,
} from './backpressure';

export interface BroadcasterOptions {
  onResetRequested?: (viewerId: string) => void;
  /** Fired when a viewer joins, so the caller can ask the encoder for an
   *  immediate IDR. Without this, a viewer joining a running stream waits up
   *  to a full GOP (i-frame-interval) before its first decodable frame. */
  onKeyframeWanted?: (viewerId: string) => void;
  /** Periodic count of video frames (IDR + non-IDR) ingested from scrcpy —
   *  i.e. the encoder's actual output rate, before any per-viewer drops. */
  onIngestStats?: (info: { fps: number; frames: number }) => void;
}

const INGEST_STATS_INTERVAL_MS = 2000;

interface Viewer {
  ws: WebSocket;
  state: ViewerState;
  hasReceivedKeyframe: boolean;
  /** Per-viewer monotonic frame ID. Allocated for every frame considered for
   *  this viewer (sent or dropped) so a downstream gap detector can observe
   *  drops directly. Wraps at MAX_FRAME_ID. */
  nextFrameId: number;
}

export class StreamBroadcaster {
  private viewers = new Map<string, Viewer>();
  private cachedSps: Buffer | null = null;
  private cachedPps: Buffer | null = null;
  private opts: BroadcasterOptions;
  private now: () => number;
  private ingestFrames = 0;
  private ingestStatsStartMs: number | null = null;

  constructor(now: () => number = () => Date.now(), opts: BroadcasterOptions = {}) {
    this.now = now;
    this.opts = opts;
  }

  addViewer(viewerId: string, ws: WebSocket): void {
    this.viewers.set(viewerId, {
      ws,
      state: newViewerState(),
      hasReceivedKeyframe: false,
      nextFrameId: 1,
    });
    if (this.cachedSps && this.cachedPps) {
      const config = Buffer.concat([
        this.cachedSps,
        this.cachedPps,
      ]);
      this.sendToViewer(viewerId, FrameMsgType.CONFIG, config);
    }
    // Ask the encoder for a fresh IDR so this viewer gets a decodable frame
    // without waiting for the next natural keyframe. Cached config alone is
    // not decodable until a keyframe follows.
    this.opts.onKeyframeWanted?.(viewerId);
  }

  removeViewer(viewerId: string): void {
    this.viewers.delete(viewerId);
  }

  hasViewer(viewerId: string): boolean {
    return this.viewers.has(viewerId);
  }

  reset(): void {
    this.viewers.clear();
    this.cachedSps = null;
    this.cachedPps = null;
  }

  /**
   * Ingest complete Annex-B H.264 from scrcpy: one or more whole NAL units,
   * normally one scrcpy packet (see `ScrcpyVideoFramer`). A NAL must not be
   * split across calls: the last unit in `data` runs to its end.
   *
   * Caches the latest SPS/PPS, broadcasts CONFIG before any KEYFRAME so the
   * decoder is configured first, and then one KEYFRAME / DELTA message per
   * picture per viewer (subject to backpressure). A picture encoded as several
   * slices goes out as one message holding all of them: a slice whose
   * first_mb_in_slice is not 0 continues the picture before it.
   */
  ingest(data: Buffer): void {
    const units = parseNalUnits(data);
    if (units.length === 0) return;

    let pendingSps: NalUnit | null = null;
    let pendingPps: NalUnit | null = null;
    let picture: Buffer[] = [];
    let pictureIsIdr = false;

    const flushPicture = () => {
      if (picture.length === 0) return;
      if (pictureIsIdr) {
        // When SPS+PPS accompany the IDR, emit CONFIG first so viewers
        // receive decoder config before the keyframe in every case.
        if (pendingSps && pendingPps) {
          const config = Buffer.concat([withStartCode(pendingSps.data), withStartCode(pendingPps.data)]);
          this.broadcast(FrameMsgType.CONFIG, config);
        }
        pendingSps = null;
        pendingPps = null;
      }
      this.broadcast(pictureIsIdr ? FrameMsgType.KEYFRAME : FrameMsgType.DELTA, Buffer.concat(picture));
      this.ingestFrames++;
      picture = [];
      pictureIsIdr = false;
    };

    for (const u of units) {
      if (u.type === NalType.IDR || u.type === NalType.NON_IDR) {
        if (startsPicture(u)) flushPicture();
        picture.push(withStartCode(u.data));
        if (u.type === NalType.IDR) pictureIsIdr = true;
        continue;
      }
      flushPicture();
      if (u.type === NalType.SPS) {
        pendingSps = u;
        this.cachedSps = withStartCode(u.data);
      } else if (u.type === NalType.PPS) {
        pendingPps = u;
        this.cachedPps = withStartCode(u.data);
      }
      // Ignore SEI, AUD, etc.
    }
    flushPicture();

    // If SPS+PPS arrived without an IDR in this batch, send config-only so
    // late-joining viewers also get fresh config when SPS/PPS rotate.
    if (pendingSps && pendingPps) {
      const config = Buffer.concat([withStartCode(pendingSps.data), withStartCode(pendingPps.data)]);
      this.broadcast(FrameMsgType.CONFIG, config);
    }

    this.maybeEmitIngestStats();
  }

  /** Emit encoder output rate ~once per interval. Measures scrcpy's actual
   *  frame delivery, independent of viewers or per-viewer backpressure. */
  private maybeEmitIngestStats(): void {
    if (!this.opts.onIngestStats) return;
    const now = this.now();
    if (this.ingestStatsStartMs === null) { this.ingestStatsStartMs = now; return; }
    const elapsed = now - this.ingestStatsStartMs;
    if (elapsed < INGEST_STATS_INTERVAL_MS) return;
    this.opts.onIngestStats({ fps: (this.ingestFrames * 1000) / elapsed, frames: this.ingestFrames });
    this.ingestStatsStartMs = now;
    this.ingestFrames = 0;
  }

  private broadcast(msgType: FrameMsgType, nalData: Buffer): void {
    for (const [viewerId] of this.viewers) {
      this.sendToViewer(viewerId, msgType, nalData);
    }
  }

  private sendToViewer(viewerId: string, msgType: FrameMsgType, nalData: Buffer): void {
    const viewer = this.viewers.get(viewerId);
    if (!viewer || viewer.ws.readyState !== 1) return;

    const kind: FrameKind = msgType === FrameMsgType.CONFIG ? 'config'
      : msgType === FrameMsgType.KEYFRAME ? 'keyframe' : 'delta';

    // Allocate a frameId for every frame considered, regardless of whether we
    // actually send it. A downstream viewer sees the gap between the last sent
    // frameId and the next one, which is how drops here become observable
    // upstream of the WebSocket.
    const frameId = viewer.nextFrameId;
    viewer.nextFrameId = viewer.nextFrameId >= MAX_FRAME_ID ? 1 : viewer.nextFrameId + 1;

    const result = decideAction(viewer.state, kind, this.now(), viewer.ws.bufferedAmount);
    viewer.state = result.next;

    if (result.action === 'reset') {
      this.opts.onResetRequested?.(viewerId);
      return;
    }
    if (result.action === 'drop') return;

    // Don't send delta frames to a viewer that hasn't yet received a keyframe.
    if (kind === 'delta' && !viewer.hasReceivedKeyframe) return;

    const message = encodeFrame(msgType, BigInt(this.now()), frameId, nalData);
    viewer.ws.send(message);
    if (kind === 'keyframe') viewer.hasReceivedKeyframe = true;
  }

  /** All viewers in NORMAL state. Returns false when no viewers (no health data to make a claim). */
  isHealthy(): boolean {
    if (this.viewers.size === 0) return false;
    for (const v of this.viewers.values()) {
      if (v.state.state !== BackpressureState.NORMAL) return false;
    }
    return true;
  }
}

const SC4 = Buffer.from([0x00, 0x00, 0x00, 0x01]);

function withStartCode(nalData: Buffer): Buffer {
  return Buffer.concat([SC4, nalData]);
}

/**
 * Does this slice start a new picture? Its slice header begins with
 * first_mb_in_slice as ue(v), which is 0 exactly when the first bit is 1.
 * A slice too short to tell starts one.
 */
function startsPicture(u: NalUnit): boolean {
  return u.data.length < 2 || (u.data[1] & 0x80) !== 0;
}
