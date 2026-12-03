/**
 * Turns the live view's mouse events on an iPhone into one touch: a tap, a
 * long press or a swipe. Android streams each down/move/up to the device as
 * it happens; neither WebDriverAgent nor the HID helper takes a finger that
 * stays down between requests, so for iOS the whole gesture is sent when the
 * mouse is released, as a straight line from where it went down to where it
 * came up.
 */

export interface GesturePoint {
  x: number;
  y: number;
  /** ms, from Date.now() */
  at: number;
}

export interface ScreenSize {
  width: number;
  height: number;
}

export type LiveGesture =
  | { kind: 'tap'; x: number; y: number }
  | { kind: 'longPress'; x: number; y: number; durationSec: number }
  | { kind: 'swipe'; fromX: number; fromY: number; toX: number; toY: number; durationSec: number };

/**
 * How far the pointer must travel, as a fraction of the screen's shorter
 * side, to count as a swipe. 3% is about 12 pt on a phone: a shaky click
 * stays a tap. A fraction, because the coordinates are WebDriverAgent's
 * points or, over HID, screenshot pixels.
 */
export const SWIPE_MIN_FRACTION = 0.03;
/** Held this long without moving, a click is a long press (iOS opens context menus at about 0.5 s). */
export const LONG_PRESS_MS = 500;
/** A long press is held at most this long. */
export const LONG_PRESS_MAX_SEC = 5;
/**
 * A swipe takes as long as the pointer was moving, within these bounds.
 * Short is a flick; the cap keeps WebDriverAgent, which reads the duration
 * as how long to press before dragging, from turning a slow drag into
 * picking up the item under the finger.
 */
export const SWIPE_MIN_SEC = 0.1;
export const SWIPE_MAX_SEC = 1;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * The touch a gesture adds up to. `movedAt` is when the pointer last moved,
 * so a drag that stops and then waits before the release is timed by the
 * movement, not the wait.
 */
export function classifyGesture(down: GesturePoint, up: GesturePoint, movedAt: number, screen: ScreenSize): LiveGesture {
  const dist = Math.hypot(up.x - down.x, up.y - down.y);
  const minSide = Math.min(screen.width, screen.height);
  if (minSide > 0 && dist >= minSide * SWIPE_MIN_FRACTION) {
    return {
      kind: 'swipe',
      fromX: down.x, fromY: down.y, toX: up.x, toY: up.y,
      durationSec: clamp((Math.max(movedAt, down.at) - down.at) / 1000, SWIPE_MIN_SEC, SWIPE_MAX_SEC),
    };
  }
  const held = up.at - down.at;
  if (held >= LONG_PRESS_MS) {
    return { kind: 'longPress', x: down.x, y: down.y, durationSec: clamp(held / 1000, LONG_PRESS_MS / 1000, LONG_PRESS_MAX_SEC) };
  }
  return { kind: 'tap', x: down.x, y: down.y };
}

/**
 * One device's gesture in progress. A second `down` before the `up`
 * restarts it (the old one was lost, say a mouseup outside the window);
 * an `up` with no `down` is ignored.
 */
export class GestureTracker {
  private down: GesturePoint | null = null;
  private last: GesturePoint | null = null;
  private movedAt = 0;

  /** Feed one event; returns the gesture when it ends with this `up`. */
  feed(eventType: string, x: number, y: number, screen: ScreenSize, now = Date.now()): LiveGesture | null {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    const p = { x, y, at: now };
    if (eventType === 'down') {
      this.down = p;
      this.last = p;
      this.movedAt = now;
      return null;
    }
    if (!this.down) return null;
    if (eventType === 'move') {
      if (this.last && (this.last.x !== x || this.last.y !== y)) this.movedAt = now;
      this.last = p;
      return null;
    }
    if (eventType !== 'up') return null;
    if (this.last && (this.last.x !== x || this.last.y !== y)) this.movedAt = now;
    const gesture = classifyGesture(this.down, p, this.movedAt, screen);
    this.reset();
    return gesture;
  }

  reset(): void {
    this.down = null;
    this.last = null;
    this.movedAt = 0;
  }

  get active(): boolean {
    return this.down !== null;
  }
}
