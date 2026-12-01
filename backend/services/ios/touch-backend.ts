/** What DarkRide needs to drive a phone's touch screen and hardware buttons. WdaClient already satisfies it. */
export interface TouchBackend {
  tap(x: number, y: number): Promise<void>;
  swipe(fromX: number, fromY: number, toX: number, toY: number, durationSec?: number): Promise<void>;
  longPress(x: number, y: number, durationSec?: number): Promise<void>;
  /** WebDriverAgent's names: home, volumeUp, volumeDown. */
  pressButton(name: string): Promise<void>;
}

/** A touch backend that can say whether it can drive a given device right now. */
export interface ProbedTouchBackend extends TouchBackend {
  isAvailable(udid: string): Promise<boolean>;
}

/**
 * `wda`: always WebDriverAgent (today's behaviour). `hid`: only the HID backend, failing when it
 * cannot run. `auto`: HID when it is available for the device, otherwise WebDriverAgent.
 */
export type TouchMode = 'wda' | 'hid' | 'auto';

export function parseTouchMode(value: string | null | undefined): TouchMode {
  const v = value?.trim().toLowerCase();
  return v === 'hid' || v === 'auto' ? v : 'wda';
}
