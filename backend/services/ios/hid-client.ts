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
