import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { normalizeTunnel } from './ios-tunnel-supervisor';
import { APP_FIXTURE_FIELDS } from './device-check';

/**
 * Contract tests against what a real iPhone returned: an iPhone 13 mini
 * (iPhone14,4) on iOS 26.4.1, through go-ios 1.3.2 on Windows, 2026-12-01,
 * captured by scripts/ios-device-check.ts. The fixtures hold keys and value
 * types only (every value is a placeholder). The unit tests use hand-written
 * outputs; these pin those outputs to reality: every field the code reads
 * must exist, with the type the code expects, in what the device sent.
 *
 * To refresh: run the device check, then copy its fixtures/ folder here.
 */
const DIR = path.join(__dirname, '__fixtures__', 'ios26-device-shapes');
const load = (name: string): any => JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));

/** The placeholder shapeOf writes for each type. */
const STRING = '<string>';
const NUMBER = 0;
const BOOLEAN = false;

describe('real-device output shapes (iOS 26.4.1, go-ios 1.3.2)', () => {
  it('holds no real values', () => {
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(walk);
      if (v && typeof v === 'object') return Object.values(v).forEach(walk);
      expect([STRING, NUMBER, BOOLEAN, null]).toContain(v);
    };
    for (const f of fs.readdirSync(DIR)) walk(load(f));
  });

  // IosDeviceManager.toDeviceInfo
  it('lockdown values have every field device info reads, as strings', () => {
    const v = load('lockdown.json');
    for (const k of ['ProductType', 'ProductVersion', 'BuildVersion', 'DeviceName', 'SerialNumber', 'CPUArchitecture', 'ModelNumber', 'HardwareModel', 'WiFiAddress', 'BluetoothAddress']) {
      expect(v[k], k).toBe(STRING);
    }
  });

  // Not every device reports it (this one did not), so the code must treat it as optional.
  it('PhoneNumber can be absent from lockdown values', () => {
    expect('PhoneNumber' in load('lockdown.json')).toBe(false);
  });

  it('battery values: capacity is a number, charging a boolean', () => {
    const b = load('battery.json');
    expect(b.BatteryCurrentCapacity).toBe(NUMBER);
    expect(b.BatteryIsCharging).toBe(BOOLEAN);
  });

  it('devmode get returns DeveloperModeEnabled as a boolean', () => {
    expect(load('devmode.json').DeveloperModeEnabled).toBe(BOOLEAN);
  });

  // IosDeviceManager.listProcesses
  it('process entries have a numeric Pid and string names', () => {
    const [p] = load('ps.json');
    expect(p).toMatchObject({ Pid: NUMBER, Name: STRING, RealAppName: STRING, IsApplication: BOOLEAN });
  });

  // IosDeviceManager.listApps / getAppInfo
  it('app entries carry the fields the apps API maps', () => {
    const [a] = load('apps.json');
    for (const k of APP_FIXTURE_FIELDS) expect(a[k], k).toBe(STRING);
  });

  // toSyslogEntry
  it('os_trace entries have the fields the log panel maps', () => {
    const [e] = load('ostrace.json');
    expect(e).toMatchObject({ pid: NUMBER, timestamp: STRING, levelName: STRING, message: STRING, filename: STRING, imageName: STRING });
    expect(e.label).toMatchObject({ subsystem: STRING, category: STRING });
  });

  // IosTunnelSupervisor.listTunnels
  it('tunnel entries parse, including the userspace flag', () => {
    const [raw] = load('tunnels.json');
    const t = normalizeTunnel({ ...raw, udid: 'U1', userspaceTun: true });
    expect(t).toMatchObject({ udid: 'U1', address: STRING, userspace: true });
    expect(typeof raw.rsdPort).toBe('number');
    expect(typeof raw.userspaceTunPort).toBe('number');
  });

  it('list and crash ls return string arrays; version a string', () => {
    expect(load('list.json').deviceList).toEqual([STRING]);
    expect(load('crash-ls.json').every((f: unknown) => f === STRING)).toBe(true);
    expect(load('version.json').version).toBe(STRING);
  });
});
