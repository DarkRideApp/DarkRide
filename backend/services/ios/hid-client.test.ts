import { describe, it, expect } from 'vitest';
import { HidClient, HidUnavailableError } from './hid-client';
import { parseTouchMode } from './touch-backend';

describe('parseTouchMode', () => {
  it('defaults to wda for anything unrecognised', () => {
    expect(parseTouchMode(undefined)).toBe('wda');
    expect(parseTouchMode(null)).toBe('wda');
    expect(parseTouchMode('')).toBe('wda');
    expect(parseTouchMode('bogus')).toBe('wda');
  });

  it('accepts hid and auto, ignoring case and spaces', () => {
    expect(parseTouchMode('hid')).toBe('hid');
    expect(parseTouchMode(' AUTO ')).toBe('auto');
    expect(parseTouchMode('wda')).toBe('wda');
  });
});

describe('HidClient (placeholder until go-ios ships touch)', () => {
  const hid = new HidClient();

  it('is never available', async () => {
    expect(await hid.isAvailable('any-udid')).toBe(false);
  });

  it('refuses every input call with HidUnavailableError', async () => {
    await expect(hid.tap(1, 2)).rejects.toBeInstanceOf(HidUnavailableError);
    await expect(hid.swipe(1, 2, 3, 4)).rejects.toBeInstanceOf(HidUnavailableError);
    await expect(hid.longPress(1, 2)).rejects.toBeInstanceOf(HidUnavailableError);
    await expect(hid.pressButton('home')).rejects.toBeInstanceOf(HidUnavailableError);
  });
});
