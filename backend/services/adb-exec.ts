import { execFile, type ExecFileOptions } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * What a device id may look like: adb serials (`emulator-5554`, `R58M123ABC`,
 * `192.0.2.7:5555`, `[2001:db8::1]:5555`, mDNS `adb-XYZ._adb-tls-connect._tcp`)
 * and iOS UDIDs. Nothing a shell treats specially: no space, quote, `;`, `$`,
 * backtick, `|`, `&`, `<`, `>` or newline, and no leading `-` (adb would read it
 * as a flag).
 */
const DEVICE_SERIAL = /^[A-Za-z0-9[][A-Za-z0-9._:[\]-]{0,127}$/;

export function isDeviceSerial(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_SERIAL.test(value);
}

export function assertDeviceSerial(value: unknown): string {
  if (!isDeviceSerial(value)) throw new Error('Invalid device id');
  return value;
}

type AdbOptions = ExecFileOptions & { encoding?: BufferEncoding | 'buffer' | null };

/**
 * Run `adb -s <deviceId> <args...>` with no host shell. Every argument reaches
 * adb as given, so a caller value can never become a host command.
 */
export async function adb(deviceId: string, args: string[], options: AdbOptions = {}): Promise<{ stdout: string; stderr: string }> {
  // async: a bad id rejects, so `adb(...).catch()` callers never see a synchronous throw.
  return execFileAsync('adb', ['-s', assertDeviceSerial(deviceId), ...args], { encoding: 'utf8', ...options } as any) as any;
}

/**
 * Run one command line in the DEVICE's shell (`adb shell <command>`). The
 * device shell parses `command` exactly as `adb shell "<command>"` would, so it
 * must be built only from constants and values passed through `toInt`.
 */
export function adbShell(deviceId: string, command: string, options: AdbOptions = {}): Promise<{ stdout: string; stderr: string }> {
  return adb(deviceId, ['shell', command], options);
}

/** `adb <args...>` with no device, and no host shell. */
export function adbGlobal(args: string[], options: AdbOptions = {}): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync('adb', args, { encoding: 'utf8', ...options } as any) as any;
}

/**
 * A caller number as an integer in [min, max], or `fallback` when it is
 * missing or not a finite number. Use for anything that reaches a device shell.
 */
export function toInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Android package names: `com.example.app`. */
export function isPackageName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(value) && value.length <= 255;
}

/** Quote one value for the device's POSIX shell: `'it'\''s'`. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}
