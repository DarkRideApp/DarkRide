import { describe, it, expect } from 'vitest';
import { APP_SWITCHER_END, APP_SWITCHER_SEC, APP_SWITCHER_START, appSwitcherGesture } from './app-switcher';
import { EDGE_ZONE, swipeEdge } from './hid-touch';
import { SWIPE_MAX_SEC } from './live-gesture';

describe('appSwitcherGesture', () => {
  it('drags up the middle of the screen from the bottom edge to halfway', () => {
    const g = appSwitcherGesture({ width: 393, height: 852 });
    expect(g.fromX).toBe(196.5);
    expect(g.toX).toBe(196.5);
    expect(g.fromY).toBeCloseTo(852 * 0.995, 6);
    expect(g.toY).toBeCloseTo(426, 6);
  });

  it('scales to any screen space, points or pixels', () => {
    const pts = appSwitcherGesture({ width: 375, height: 812 });
    const px = appSwitcherGesture({ width: 1125, height: 2436 });
    expect(px.fromY / 2436).toBeCloseTo(pts.fromY / 812, 9);
    expect(px.toY / 2436).toBeCloseTo(pts.toY / 812, 9);
    expect(px.fromX / 1125).toBeCloseTo(0.5, 9);
  });

  // The two things that decide Home vs. app switcher: the drag must come in
  // over the bottom edge, and it must be slow. A drag that stops short of the
  // edge zone scrolls the app; a fast one goes home.
  it('is a bottom-edge swipe to HID, and slower than a flick', () => {
    const g = appSwitcherGesture({ width: 1125, height: 2436 });
    expect(1 - APP_SWITCHER_START).toBeLessThanOrEqual(EDGE_ZONE);
    expect(swipeEdge(g.fromX / 1125, g.fromY / 2436, g.toX / 1125, g.toY / 2436)).toBe('bottom');
    expect(g.durationSec).toBe(APP_SWITCHER_SEC);
    expect(g.durationSec).toBeGreaterThan(0.3); // device-check's swipe home takes 0.3 s
    expect(g.durationSec).toBeLessThanOrEqual(SWIPE_MAX_SEC); // WebDriverAgent reads more as a press first
  });

  it('stops in the upper-middle of the screen, not at the top', () => {
    expect(APP_SWITCHER_END).toBeGreaterThan(0.2);
    expect(APP_SWITCHER_END).toBeLessThan(0.7);
  });

  it('refuses an unknown screen size', () => {
    expect(() => appSwitcherGesture({ width: 0, height: 0 })).toThrow(/screen size/);
    expect(() => appSwitcherGesture({ width: 393, height: Number.NaN })).toThrow(/screen size/);
  });
});
