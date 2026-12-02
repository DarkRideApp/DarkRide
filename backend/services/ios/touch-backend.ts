/** What DarkRide needs to drive a phone's touch screen and hardware buttons. WdaClient already satisfies it. */
export interface TouchBackend {
  tap(x: number, y: number): Promise<void>;
  swipe(fromX: number, fromY: number, toX: number, toY: number, durationSec?: number): Promise<void>;
  longPress(x: number, y: number, durationSec?: number): Promise<void>;
  /** WebDriverAgent's names: home, volumeUp, volumeDown. */
  pressButton(name: string): Promise<void>;
}

/**
 * The `ios_touch_backend` setting. `wda`: always WebDriverAgent (the default). `hid`: only touch
 * over HID (iOS 27+, see hid-client.ts), failing with the reason when it cannot run. `auto`: HID
 * when it works for the device, otherwise WebDriverAgent. Typing and the UI tree always need
 * WebDriverAgent.
 */
export type TouchMode = 'wda' | 'hid' | 'auto';

export function parseTouchMode(value: string | null | undefined): TouchMode {
  const v = value?.trim().toLowerCase();
  return v === 'hid' || v === 'auto' ? v : 'wda';
}
