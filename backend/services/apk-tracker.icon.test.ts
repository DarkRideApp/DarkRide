import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * The icon backfill puts a device serial and a package name into an adb call.
 * Neither may reach a host shell: record every child_process call and check it.
 */

const calls: { fn: string; cmd: string; args?: string[] }[] = [];

vi.mock('child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('child_process')>();
  const record = (fn: string) => vi.fn((cmd: string, ...rest: any[]) => {
    const args = Array.isArray(rest[0]) ? rest[0] : undefined;
    calls.push({ fn, cmd, args });
    const cb = rest.find((r) => typeof r === 'function');
    cb?.(null, { stdout: Buffer.alloc(200, 1), stderr: '' });
  });
  return { ...original, exec: record('exec'), execFile: record('execFile') };
});

vi.mock('./device-manager', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./device-manager')>()),
  adbShell: vi.fn(async () => 'PNG-bytes-look-fine'),
  adbPull: vi.fn(),
}));
vi.mock('../logs', () => ({ createLoggers: () => ({ log: vi.fn(), error: vi.fn(), warn: vi.fn() }) }));
vi.mock('../websocket/index', () => ({ broadcastToAll: vi.fn() }));
vi.mock('fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('fs')>();
  const patched = { ...original, existsSync: vi.fn(() => false), mkdirSync: vi.fn(), writeFileSync: vi.fn() };
  return { ...patched, default: patched };
});

import { ApkTracker } from './apk-tracker';

function tracker() {
  return new ApkTracker({} as any, { isOnline: () => true } as any);
}

beforeEach(() => { calls.length = 0; });

describe('APK icon backfill from a device', () => {
  it('never hands a hostile serial or package name to a host shell', async () => {
    await (tracker() as any).saveAppIconIfMissing('x;touch /tmp/pwned', 'com.example.app').catch(() => {});
    await (tracker() as any).saveAppIconIfMissing('emulator-5554', 'com.example;touch /tmp/pwned').catch(() => {});
    expect(calls.filter((c) => c.fn === 'exec')).toEqual([]);
    expect(calls.some((c) => JSON.stringify(c).includes('pwned'))).toBe(false);
  });

  it('dumps the icon with execFile and an argv list for a well-formed device and package', async () => {
    await (tracker() as any).saveAppIconIfMissing('emulator-5554', 'com.example.app').catch(() => {});
    expect(calls).toContainEqual({
      fn: 'execFile', cmd: 'adb', args: ['-s', 'emulator-5554', 'exec-out', 'cmd', 'package', 'dump-icon', 'com.example.app'],
    });
    expect(calls.filter((c) => c.fn === 'exec')).toEqual([]);
  });
});
