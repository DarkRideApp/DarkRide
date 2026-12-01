import type { ProbedTouchBackend } from './touch-backend';

export class HidUnavailableError extends Error {
  constructor(message = 'Touch over HID is not available yet: go-ios has no tap or swipe command in a release.') {
    super(message);
    this.name = 'HidUnavailableError';
  }
}

/**
 * Touch through go-ios's HID service, which needs only a mounted developer image and no signed
 * WebDriverAgent. A placeholder until go-ios ships a touch command: it reports itself unavailable
 * and refuses every call, so `auto` mode keeps using WebDriverAgent.
 *
 * Requirements, checked against go-ios main (ios/hid, 2026-12-01) and iPhoneMirror's docs:
 * - iOS 27 or later. Below 27 the CoreDevice HID services are not in RSD, and iOS 18 and 26
 *   answer CoreDeviceError 9021 (hid.go, digitizer.go). isAvailable must check the version.
 * - A mounted developer disk image: dtuhidd ships in the image, not in the OS.
 * - Prefer the Indigo digitizer (hid.DigitizerSession, what Xcode's remote control uses): it
 *   needs only the image. The universal HID Session also needs a kernel tunnel (admin rights),
 *   which DarkRide does not run; it uses go-ios's userspace tunnel. Unverified on a device.
 * - go-ios v1.3.2 has no ios/hid at all; main has `ios hid button|hinge|muteswitch|orientation`
 *   and no tap/swipe command yet.
 */
export class HidClient implements ProbedTouchBackend {
  async isAvailable(_udid: string): Promise<boolean> {
    return false;
  }

  async tap(_x: number, _y: number): Promise<void> {
    throw new HidUnavailableError();
  }

  async swipe(_fromX: number, _fromY: number, _toX: number, _toY: number, _durationSec?: number): Promise<void> {
    throw new HidUnavailableError();
  }

  async longPress(_x: number, _y: number, _durationSec?: number): Promise<void> {
    throw new HidUnavailableError();
  }

  async pressButton(_name: string): Promise<void> {
    throw new HidUnavailableError();
  }
}
