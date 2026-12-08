import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { clearWebsocketHandlers, getWebsocketHandler } from './handlers';
import { registerLiveStreamEndpoints } from './live-stream';

/**
 * A device id or number from a WebSocket message must never reach a HOST shell.
 * A fake `adb` first on PATH records its argv; a marker file shows whether a
 * host shell ran the injected command. Nothing real is run.
 */

let dir: string;
let marker: string;
let argvLog: string;
const savedPath = process.env.PATH;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-shell-'));
  marker = path.join(dir, 'pwned');
  argvLog = path.join(dir, 'argv.log');
  const fake = path.join(dir, 'adb');
  // Prints each argument on its own line, then a separator, so tests can read argv exactly.
  fs.writeFileSync(fake, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done >> '${argvLog}'\necho '--' >> '${argvLog}'\nexit 0\n`);
  fs.chmodSync(fake, 0o755);
  process.env.PATH = `${dir}${path.delimiter}${savedPath}`;
});

afterAll(() => {
  process.env.PATH = savedPath;
  fs.rmSync(dir, { recursive: true, force: true });
});

const deviceManager = {
  onDeviceOffline: () => {},
  recordInteraction: () => {},
  noteHumanInput: () => {},
  getDeviceStatus: () => undefined,
} as any;

function socket() {
  const sent: any[] = [];
  return { sent, send: (m: string) => sent.push(JSON.parse(m)), readyState: 1 } as any;
}

function calls(): string[][] {
  if (!fs.existsSync(argvLog)) return [];
  // Per-device calls only: registering also starts a boot-time `adb forward --list` / `adb devices` sweep.
  return fs.readFileSync(argvLog, 'utf8').split('--\n').filter(Boolean)
    .map((c) => c.split('\n').filter((l) => l !== ''))
    .filter((argv) => argv[0] === '-s');
}

async function run(action: string, message: Record<string, unknown>) {
  const s = socket();
  await getWebsocketHandler(action)!.handler({ action, ...message }, s);
  // fire-and-forget execs settle within a tick or two
  await new Promise((r) => setTimeout(r, 300));
  return s;
}

beforeEach(async () => {
  clearWebsocketHandlers();
  registerLiveStreamEndpoints(deviceManager);
  await new Promise((r) => setTimeout(r, 300));
  fs.rmSync(marker, { force: true });
  fs.rmSync(argvLog, { force: true });
});

describe('device actions never reach a host shell', () => {
  const hostile = (m: string) => [`x;touch ${m}`, `x$(touch ${m})`, `x\`touch ${m}\``, `x|touch ${m}`, `x&&touch ${m}`];

  it.each(['device-swipe', 'device-nav', 'device-key'])('%s: a hostile deviceId runs nothing', async (action) => {
    for (const deviceId of hostile(marker)) {
      await run(action, { deviceId, startX: 1, startY: 1, endX: 2, endY: 2, button: 'back', key: 'Enter' });
      expect(fs.existsSync(marker)).toBe(false);
    }
    expect(calls()).toEqual([]);
  });

  it('device-swipe: a hostile durationMs becomes a number, and adb gets one argv entry per word', async () => {
    await run('device-swipe', { deviceId: 'emulator-5554', startX: 10, startY: 20, endX: 30, endY: 40, durationMs: `300; touch ${marker}` });
    expect(fs.existsSync(marker)).toBe(false);
    expect(calls()).toEqual([['-s', 'emulator-5554', 'shell', 'input swipe 10 20 30 40 300']]);
  });

  it('device-swipe: coordinates are integers in the device command', async () => {
    await run('device-swipe', { deviceId: 'R58M123ABC', startX: '1;reboot', startY: 2.6, endX: 3, endY: 4, durationMs: 250.4 });
    expect(calls()).toEqual([['-s', 'R58M123ABC', 'shell', 'input swipe 0 3 3 4 250']]);
  });

  it('device-nav and device-key still drive a well-formed device', async () => {
    await run('device-nav', { deviceId: '192.0.2.7:5555', button: 'back' });
    await run('device-key', { deviceId: '192.0.2.7:5555', key: "'" });
    const [nav, key] = calls();
    expect(nav.slice(0, 3)).toEqual(['-s', '192.0.2.7:5555', 'shell']);
    expect(nav[3]).toMatch(/^input keyevent \w+$/);
    // One character, quoted for the device shell.
    expect(key).toEqual(['-s', '192.0.2.7:5555', 'shell', `input text ''\\'''`]);
  });

  it('device-key ignores inherited object keys', async () => {
    await run('device-key', { deviceId: 'emulator-5554', key: 'constructor' });
    expect(calls()).toEqual([]);
  });
});
