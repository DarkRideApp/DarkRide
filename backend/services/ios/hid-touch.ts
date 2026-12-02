import type { HidEdge, HidSession } from './hid-client';
import type { TouchBackend } from './touch-backend';

export interface ScreenSpace {
  width: number;
  height: number;
}

/**
 * How close to an edge, as a fraction of the screen, a swipe must start to
 * count as coming in over it. A finger dragged from the live view's bottom
 * row lands within a few pixels of the edge; 3% is about 25 pt on a phone.
 */
export const EDGE_ZONE = 0.03;

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * The edge a swipe from (fx, fy) to (tx, ty), normalized, comes onto the
 * screen over: it starts within EDGE_ZONE of that edge and moves away from
 * it. That edge lets the swipe start a system gesture (up from the bottom
 * goes home, down from the top opens Notification Center); without it the
 * swipe would scroll the app instead.
 */
export function swipeEdge(fx: number, fy: number, tx: number, ty: number): HidEdge {
  const candidates: Array<{ edge: HidEdge; dist: number; inward: boolean }> = [
    { edge: 'bottom', dist: 1 - fy, inward: ty < fy },
    { edge: 'top', dist: fy, inward: ty > fy },
    { edge: 'left', dist: fx, inward: tx > fx },
    { edge: 'right', dist: 1 - fx, inward: tx < fx },
  ];
  const hit = candidates
    .filter((c) => c.dist <= EDGE_ZONE && c.inward)
    .sort((a, b) => a.dist - b.dist)[0];
  return hit?.edge ?? 'none';
}

/** WebDriverAgent's button names, which DarkRide's API uses, to go-ios's. Unknown names pass through lowercased. */
const BUTTON_NAMES: Record<string, string> = {
  home: 'home',
  volumeup: 'volumeup',
  volumedown: 'volumedown',
  lock: 'lock',
  power: 'lock',
  sleep: 'lock',
  cameracontrol: 'cameracontrol',
  action: 'action',
};

export function hidButtonName(name: string): string {
  const key = name.replace(/[\s_-]/g, '').toLowerCase();
  return BUTTON_NAMES[key] ?? key;
}

/**
 * Touch over HID behind the same interface as WebDriverAgent. Callers work in
 * the screen space they were given by the device manager (WebDriverAgent's
 * points when it is up, otherwise screenshot pixels); `space` returns that
 * same size, so each coordinate is normalized by what it was measured in.
 *
 * Portrait only: the digitizer takes the display's native portrait axes, and
 * nothing here rotates for a landscape app yet.
 */
export class HidTouch implements TouchBackend {
  constructor(
    private readonly session: HidSession,
    private readonly space: () => Promise<ScreenSpace>,
  ) {}

  private async norm(x: number, y: number): Promise<[number, number]> {
    const { width, height } = await this.space();
    if (!(width > 0 && height > 0)) throw new Error('HID touch: the screen size is unknown');
    return [clamp01(x / width), clamp01(y / height)];
  }

  async tap(x: number, y: number): Promise<void> {
    const [nx, ny] = await this.norm(x, y);
    await this.session.tap(nx, ny);
  }

  async swipe(fromX: number, fromY: number, toX: number, toY: number, durationSec = 0.3): Promise<void> {
    const [fx, fy] = await this.norm(fromX, fromY);
    const [tx, ty] = await this.norm(toX, toY);
    await this.session.swipe(fx, fy, tx, ty, Math.max(0, durationSec) * 1000, swipeEdge(fx, fy, tx, ty));
  }

  async longPress(x: number, y: number, durationSec = 1): Promise<void> {
    const [nx, ny] = await this.norm(x, y);
    await this.session.press(nx, ny, Math.max(0, durationSec) * 1000);
  }

  async pressButton(name: string): Promise<void> {
    await this.session.button(hidButtonName(name));
  }
}
