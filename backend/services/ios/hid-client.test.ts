import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import type { ChildProcess } from 'child_process';
import { HidClient, HidSetupError, HidUnavailableError } from './hid-client';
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

/**
 * A stand-in for darkride-ios-hid speaking its line protocol
 * (tools/ios-hid/protocol.go): `first` is its first line, then it answers
 * every request with `answer`.
 */
function fakeHelper(opts: {
  first?: object | null;
  answer?: (req: any) => object | null;
  exitAfterFirst?: number;
} = {}) {
  const requests: any[] = [];
  const spawned: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const kills: number[] = [];
  const children: any[] = [];
  const spawn = vi.fn((file: string, args: string[], o: { env: NodeJS.ProcessEnv }) => {
    spawned.push({ file, args, env: o.env });
    const child = new EventEmitter() as ChildProcess & EventEmitter;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdin, stdout, stderr });
    let alive = true;
    const exit = (code: number | null, signal: string | null = null) => {
      if (!alive) return;
      alive = false;
      stdout.end();
      setImmediate(() => child.emit('exit', code, signal));
    };
    (child as any).kill = () => {
      kills.push(spawned.length);
      exit(null, 'SIGTERM');
      return true;
    };
    let buf = '';
    stdin.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        requests.push(req);
        const res = (opts.answer ?? ((r) => ({ id: r.id, ok: true })))(req);
        if (res) stdout.write(`${JSON.stringify(res)}\n`);
      }
    });
    setImmediate(() => {
      if (opts.first === null) return;
      stdout.write(`${JSON.stringify(opts.first ?? { event: 'ready', services: ['com.apple.coredevice.hid.indigo'] })}\n`);
      if (opts.exitAfterFirst !== undefined) exit(opts.exitAfterFirst);
    });
    children.push(child);
    return child;
  });
  return { spawn, requests, spawned, kills, children };
}

const make = (h: ReturnType<typeof fakeHelper>, extra: Partial<ConstructorParameters<typeof HidClient>[0]> = {}) =>
  new HidClient({
    helper: async () => '/bin/darkride-ios-hid',
    env: () => ({ GO_IOS_AGENT_HOST: '127.0.0.1', GO_IOS_AGENT_PORT: '60105' }),
    spawn: h.spawn as any,
    ...extra,
  });

const tick = () => new Promise((r) => setImmediate(r));

describe('HidClient', () => {
  it('starts one helper per device with the agent address, and sends normalized requests', async () => {
    const h = fakeHelper();
    const client = make(h);
    const s = await client.session('U1');
    await s.tap(0.5, 0.25);
    await s.swipe(0.5, 0.99, 0.5, 0.4, 300, 'bottom');
    await s.press(0.1, 0.2, 1000);
    await s.button('home');
    expect(h.spawned).toHaveLength(1);
    expect(h.spawned[0].args).toEqual(['--udid=U1']);
    expect(h.spawned[0].env.GO_IOS_AGENT_PORT).toBe('60105');
    expect(h.requests).toEqual([
      { id: 1, op: 'tap', x: 0.5, y: 0.25 },
      { id: 2, op: 'swipe', x: 0.5, y: 0.99, toX: 0.5, toY: 0.4, ms: 300, edge: 'bottom' },
      { id: 3, op: 'press', x: 0.1, y: 0.2, ms: 1000 },
      { id: 4, op: 'button', name: 'home', ms: 0 },
    ]);
    expect(await client.session('U1')).toBe(s);
    client.closeAll();
  });

  it('shares one start between concurrent callers', async () => {
    const h = fakeHelper();
    const client = make(h);
    const [a, b] = await Promise.all([client.session('U1'), client.session('U1')]);
    expect(a).toBe(b);
    expect(h.spawned).toHaveLength(1);
    client.closeAll();
  });

  it("turns the helper's error line into a HidSetupError with its code and services", async () => {
    const h = fakeHelper({
      first: { event: 'error', code: 'SERVICE_MISSING', error: 'the device does not offer com.apple.coredevice.hid.indigo', services: [] },
      exitAfterFirst: 2,
    });
    const err = await make(h).session('U1').catch((e) => e);
    expect(err).toBeInstanceOf(HidSetupError);
    expect(err).toBeInstanceOf(HidUnavailableError);
    expect(err.code).toBe('SERVICE_MISSING');
    expect(err.message).toMatch(/hid\.indigo/);
  });

  it('reports a missing helper as HELPER_MISSING without spawning', async () => {
    const h = fakeHelper();
    const err = await make(h, { helper: async () => { throw new Error('not built'); } }).session('U1').catch((e) => e);
    expect(err.code).toBe('HELPER_MISSING');
    expect(h.spawn).not.toHaveBeenCalled();
  });

  it('gives up on a helper that never says ready, and kills it', async () => {
    const h = fakeHelper({ first: null });
    const err = await make(h, { readyTimeoutMs: 20 }).session('U1').catch((e) => e);
    expect(err.code).toBe('TIMEOUT');
    expect(h.kills.length).toBeGreaterThan(0);
  });

  it('rejects a request the helper refuses, keeping the session', async () => {
    const h = fakeHelper({ answer: (r) => (r.op === 'tap' && r.x > 0.9 ? { id: r.id, ok: false, error: 'nope' } : { id: r.id, ok: true }) });
    const client = make(h);
    const s = await client.session('U1');
    await expect(s.tap(0.95, 0.5)).rejects.toThrow(/nope/);
    await s.tap(0.5, 0.5);
    expect(await client.session('U1')).toBe(s);
    client.closeAll();
  });

  it('starts a fresh helper after the old one exits (device lost)', async () => {
    const h = fakeHelper();
    const client = make(h);
    const s1 = await client.session('U1');
    h.children[0].kill();
    await tick();
    await tick();
    await expect(s1.tap(0.5, 0.5)).rejects.toThrow(/exited/);
    const s2 = await client.session('U1');
    expect(s2).not.toBe(s1);
    expect(h.spawned).toHaveLength(2);
    client.closeAll();
  });

  it('fails requests in flight when the helper dies', async () => {
    const h = fakeHelper({ answer: () => null });
    const client = make(h);
    const s = await client.session('U1');
    const pending = s.tap(0.5, 0.5).catch((e) => e);
    await tick();
    client.close('U1');
    expect((await pending).message).toMatch(/exited/);
  });

  // The server must survive a tap that races the helper going away.
  it('rejects a request sent after the helper was told to stop, without an unhandled pipe error', async () => {
    const h = fakeHelper();
    const client = make(h);
    const s = await client.session('U1');
    client.close('U1'); // ends stdin; the exit event comes a tick later
    await expect(s.tap(0.5, 0.5)).rejects.toThrow(/stopping|exited|closed/);
    await tick();
    await tick();
  });

  it('kills a helper that finishes starting after closeAll', async () => {
    const h = fakeHelper();
    const client = make(h);
    const pending = client.session('U1').catch((e) => e);
    await Promise.resolve();
    client.closeAll();
    const err = await pending;
    expect(err).toBeInstanceOf(HidUnavailableError);
    expect(h.kills.length).toBe(1);
  });
});
