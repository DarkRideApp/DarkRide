import { describe, it, expect } from 'vitest';
import { classifyGesture, GestureTracker, LONG_PRESS_MS, SWIPE_MAX_SEC, SWIPE_MIN_SEC } from './live-gesture';

const POINTS = { width: 393, height: 852 };
const PIXELS = { width: 1170, height: 2532 };

describe('classifyGesture', () => {
  it('a quick click that stays put is a tap where it went down', () => {
    expect(classifyGesture({ x: 100, y: 200, at: 0 }, { x: 103, y: 201, at: 120 }, 60, POINTS)).toEqual({ kind: 'tap', x: 100, y: 200 });
  });

  it('a click held still is a long press for as long as it was held', () => {
    expect(classifyGesture({ x: 100, y: 200, at: 0 }, { x: 100, y: 200, at: 900 }, 0, POINTS))
      .toEqual({ kind: 'longPress', x: 100, y: 200, durationSec: 0.9 });
    expect(classifyGesture({ x: 1, y: 1, at: 0 }, { x: 1, y: 1, at: LONG_PRESS_MS - 1 }, 0, POINTS).kind).toBe('tap');
  });

  it('a drag is a swipe from where it went down to where it came up, timed by the movement', () => {
    expect(classifyGesture({ x: 196, y: 600, at: 0 }, { x: 196, y: 200, at: 2000 }, 350, POINTS))
      .toEqual({ kind: 'swipe', fromX: 196, fromY: 600, toX: 196, toY: 200, durationSec: 0.35 });
  });

  it('keeps the swipe time within bounds', () => {
    expect(classifyGesture({ x: 0, y: 600, at: 0 }, { x: 0, y: 200, at: 20 }, 20, POINTS)).toMatchObject({ durationSec: SWIPE_MIN_SEC });
    expect(classifyGesture({ x: 0, y: 600, at: 0 }, { x: 0, y: 200, at: 9000 }, 9000, POINTS)).toMatchObject({ durationSec: SWIPE_MAX_SEC });
  });

  // Over HID the live view works in screenshot pixels, about 3x the points: the same hand movement must classify the same.
  it('measures the swipe distance against the screen size, whatever the unit', () => {
    expect(classifyGesture({ x: 100, y: 100, at: 0 }, { x: 100, y: 115, at: 100 }, 100, POINTS).kind).toBe('swipe');
    expect(classifyGesture({ x: 300, y: 300, at: 0 }, { x: 300, y: 315, at: 100 }, 100, PIXELS).kind).toBe('tap');
    expect(classifyGesture({ x: 300, y: 300, at: 0 }, { x: 300, y: 345, at: 100 }, 100, PIXELS).kind).toBe('swipe');
  });
});

describe('GestureTracker', () => {
  it('returns nothing until the up, then the gesture', () => {
    const t = new GestureTracker();
    expect(t.feed('down', 196, 700, POINTS, 0)).toBeNull();
    expect(t.feed('move', 196, 500, POINTS, 100)).toBeNull();
    expect(t.feed('move', 196, 300, POINTS, 250)).toBeNull();
    expect(t.active).toBe(true);
    // Held still at the end for a second: the swipe is timed by the movement.
    expect(t.feed('up', 196, 300, POINTS, 1250)).toEqual({ kind: 'swipe', fromX: 196, fromY: 700, toX: 196, toY: 300, durationSec: 0.25 });
    expect(t.active).toBe(false);
  });

  it('ignores an up with no down, and a move before any down', () => {
    const t = new GestureTracker();
    expect(t.feed('move', 1, 1, POINTS, 0)).toBeNull();
    expect(t.feed('up', 1, 1, POINTS, 10)).toBeNull();
  });

  it('a second down starts over from the new point', () => {
    const t = new GestureTracker();
    t.feed('down', 10, 10, POINTS, 0);
    t.feed('down', 200, 400, POINTS, 1000);
    expect(t.feed('up', 200, 400, POINTS, 1050)).toEqual({ kind: 'tap', x: 200, y: 400 });
  });

  it('drops events with no coordinates', () => {
    const t = new GestureTracker();
    expect(t.feed('down', NaN, 1, POINTS, 0)).toBeNull();
    expect(t.active).toBe(false);
  });
});
