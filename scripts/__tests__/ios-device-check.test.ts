import { describe, it, expect } from 'vitest';
import path from 'path';
import { parseArgs } from '../ios-device-check';

describe('ios-device-check parseArgs', () => {
  const now = new Date('2026-11-30T12:00:00.000Z');

  it('defaults to a timestamped output directory and no mount', () => {
    expect(parseArgs([], now, '/data')).toEqual({ mount: false, remount: false, hid: false, pair: false, out: path.join('/data', 'ios-device-check-2026-11-30T12-00-00-000Z') });
  });

  it('reads every option', () => {
    expect(parseArgs(['--udid', 'U1', '--pair', '--mount', '--remount', '--hid', '--out', 'x', '--bundle', 'com.a'], now, '/data'))
      .toEqual({ udid: 'U1', pair: true, mount: true, remount: true, hid: true, out: 'x', bundle: 'com.a' });
  });

  it('rejects a missing value and an unknown flag', () => {
    expect(() => parseArgs(['--udid'], now, '/data')).toThrow(/needs a value/);
    expect(() => parseArgs(['--udid', '--mount'], now, '/data')).toThrow(/needs a value/);
    expect(() => parseArgs(['--nope'], now, '/data')).toThrow(/Unknown argument/);
  });
});
