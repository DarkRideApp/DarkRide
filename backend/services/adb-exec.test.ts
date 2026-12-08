import { describe, it, expect } from 'vitest';
import { adb, isDeviceSerial, isPackageName, shQuote, toInt } from './adb-exec';

describe('isDeviceSerial', () => {
  it.each([
    'emulator-5554', 'R58M123ABC', '192.0.2.7:5555', 'localhost:5555', '[2001:db8::1]:5555',
    'adb-R58M123ABC-AbCdEf._adb-tls-connect._tcp', '00008030-001A2B3C4D5E6F7A', 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
  ])('accepts %s', (id) => expect(isDeviceSerial(id)).toBe(true));

  it.each([
    'x;id', 'x$(id)', 'x`id`', 'x|id', 'x&&id', 'x id', 'x\nid', "x'id", 'x"id', 'x>f', '-s', '--help', '', 'a'.repeat(129), 5554, null,
  ])('refuses %j', (id) => expect(isDeviceSerial(id)).toBe(false));
});

describe('adb', () => {
  it('refuses a bad id before starting any process', async () => {
    await expect(adb('x;id', ['shell', 'true'])).rejects.toThrow('Invalid device id');
  });
});

describe('toInt', () => {
  it('coerces, clamps and falls back', () => {
    expect(toInt(250.4, 1, 1000, 300)).toBe(250);
    expect(toInt('42', 1, 1000, 300)).toBe(42);
    expect(toInt('300; reboot', 1, 1000, 300)).toBe(300);
    expect(toInt(undefined, 1, 1000, 300)).toBe(300);
    expect(toInt(Infinity, 1, 1000, 300)).toBe(300);
    expect(toInt(1e9, 1, 1000, 300)).toBe(1000);
    expect(toInt(-5, 1, 1000, 300)).toBe(1);
    expect(toInt({ valueOf: () => 7 }, 1, 1000, 300)).toBe(300);
  });
});

describe('shQuote', () => {
  it('quotes for a POSIX shell', () => {
    expect(shQuote('a')).toBe("'a'");
    expect(shQuote("it's")).toBe("'it'\\''s'");
    expect(shQuote('$(id);`x`')).toBe("'$(id);`x`'");
  });
});

describe('isPackageName', () => {
  it('accepts package names and refuses anything else', () => {
    expect(isPackageName('com.example.app')).toBe(true);
    expect(isPackageName('com.example.app_2')).toBe(true);
    for (const bad of ['com.example;id', 'example', 'com.example app', '$(id).x', '.com.x']) expect(isPackageName(bad)).toBe(false);
  });
});
