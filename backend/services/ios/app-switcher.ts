import { SWIPE_MAX_SEC, type ScreenSize } from './live-gesture';

export interface SwipeGesture {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  durationSec: number;
}

/**
 * The iPhone has no app switcher button, only a gesture: drag up from the
 * bottom edge and stop about halfway. A quick flick goes home instead, so this
 * drag is slow, and it starts inside hid-touch.ts's EDGE_ZONE (3%) so the
 * system sees it come in over the bottom edge rather than as a scroll.
 *
 * These are the numbers to tune if a device lands on the Home Screen instead
 * of the switcher: lower APP_SWITCHER_END to go further up, or raise
 * APP_SWITCHER_SEC. The duration stops at SWIPE_MAX_SEC because
 * WebDriverAgent reads a longer one as a press before the drag.
 */
export const APP_SWITCHER_START = 0.995;
export const APP_SWITCHER_END = 0.5;
export const APP_SWITCHER_SEC = SWIPE_MAX_SEC;

/**
 * The drag that opens the app switcher, in the caller's own screen space
 * (WebDriverAgent's points or screenshot pixels): coordinates are fractions
 * of `size`, so either one works.
 */
export function appSwitcherGesture(size: ScreenSize): SwipeGesture {
  if (!(size.width > 0 && size.height > 0)) throw new Error('The screen size is unknown');
  const x = size.width / 2;
  return {
    fromX: x,
    fromY: size.height * APP_SWITCHER_START,
    toX: x,
    toY: size.height * APP_SWITCHER_END,
    durationSec: APP_SWITCHER_SEC,
  };
}
