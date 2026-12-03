import { describe, it, expect, vi } from 'vitest';
import { HidTouch, hidButtonName, swipeEdge } from './hid-touch';

const session = () => ({
  tap: vi.fn().mockResolvedValue(undefined),
  swipe: vi.fn().mockResolvedValue(undefined),
  press: vi.fn().mockResolvedValue(undefined),
  button: vi.fn().mockResolvedValue(undefined),
});

describe('swipeEdge', () => {
  it('starts system gestures from the edge a swipe comes in over', () => {
    expect(swipeEdge(0.5, 0.995, 0.5, 0.4)).toBe('bottom'); // go home
    expect(swipeEdge(0.5, 0.0, 0.5, 0.5)).toBe('top'); // notifications
    expect(swipeEdge(0.0, 0.5, 0.6, 0.5)).toBe('left'); // back
    expect(swipeEdge(1.0, 0.5, 0.4, 0.5)).toBe('right');
  });

  it('is none away from the edges or when moving towards the edge', () => {
    expect(swipeEdge(0.5, 0.8, 0.5, 0.2)).toBe('none'); // a scroll
    expect(swipeEdge(0.5, 0.99, 0.5, 1.0)).toBe('none'); // outward
    expect(swipeEdge(0.5, 0.5, 0.5, 0.5)).toBe('none');
  });

  it('picks the nearer edge in a corner', () => {
    expect(swipeEdge(0.02, 0.999, 0.5, 0.5)).toBe('bottom');
  });
});

describe('hidButtonName', () => {
  it("maps WebDriverAgent's names to go-ios's", () => {
    expect(hidButtonName('home')).toBe('home');
    expect(hidButtonName('volumeUp')).toBe('volumeup');
    expect(hidButtonName('volumeDown')).toBe('volumedown');
    expect(hidButtonName('lock')).toBe('lock');
    expect(hidButtonName('power')).toBe('lock');
    expect(hidButtonName('Camera Control')).toBe('cameracontrol');
  });
});

describe('HidTouch', () => {
  // An iPhone 13 mini: 375x812 pt, 1125x2436 px.
  it('normalizes by the screen space the caller measured in', async () => {
    const s = session();
    await new HidTouch(s, async () => ({ width: 375, height: 812 })).tap(187.5, 203);
    expect(s.tap).toHaveBeenCalledWith(0.5, 0.25);
    const p = session();
    await new HidTouch(p, async () => ({ width: 1125, height: 2436 })).tap(562.5, 609);
    expect(p.tap).toHaveBeenCalledWith(0.5, 0.25);
  });

  it('clamps points off the screen to its edge', async () => {
    const s = session();
    await new HidTouch(s, async () => ({ width: 100, height: 200 })).tap(-5, 250);
    expect(s.tap).toHaveBeenCalledWith(0, 1);
  });

  it('sends a swipe up from the bottom row as an edge gesture, in milliseconds', async () => {
    const s = session();
    await new HidTouch(s, async () => ({ width: 375, height: 812 })).swipe(187.5, 811, 187.5, 400, 0.25);
    const [fx, fy, tx, ty, ms, edge] = s.swipe.mock.calls[0];
    expect([fx, tx, ms, edge]).toEqual([0.5, 0.5, 250, 'bottom']);
    expect(fy).toBeCloseTo(811 / 812);
    expect(ty).toBeCloseTo(400 / 812);
  });

  it('holds a long press for its duration and maps button names', async () => {
    const s = session();
    const t = new HidTouch(s, async () => ({ width: 100, height: 100 }));
    await t.longPress(10, 20, 1.5);
    await t.pressButton('volumeUp');
    expect(s.press).toHaveBeenCalledWith(0.1, 0.2, 1500);
    expect(s.button).toHaveBeenCalledWith('volumeup');
  });

  it('refuses to guess without a screen size', async () => {
    const s = session();
    await expect(new HidTouch(s, async () => ({ width: 0, height: 0 })).tap(1, 1)).rejects.toThrow(/screen size/);
    expect(s.tap).not.toHaveBeenCalled();
  });
});
