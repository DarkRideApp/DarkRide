import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import { MitmproxyManager } from './mitmproxy-manager';
import { ProxyRotator } from './proxy-rotator';
import type { ChildProcess } from 'child_process';

// Mock child_process.spawn with EventEmitter-based child that emits 'exit' on kill
const mockKill = vi.fn();
const mockChildren: EventEmitter[] = [];

function createMockChild(): ChildProcess {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 12345;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn((signal?: string) => {
    mockKill(signal);
    // Simulate async process exit
    process.nextTick(() => child.emit('exit', null, signal));
  });
  // Emit the READY sentinel on stdout so startCapture's readiness promise resolves
  process.nextTick(() => {
    child.stdout.emit('data', Buffer.from('[DarkRide] READY\n'));
  });
  mockChildren.push(child);
  return child as ChildProcess;
}

vi.mock('child_process', () => ({
  spawn: vi.fn(() => createMockChild()),
  exec: vi.fn(),
  execFile: vi.fn(),
  execSync: vi.fn(),
}));

vi.mock('../logs', () => ({
  createLoggers: () => ({ log: vi.fn(), error: vi.fn() }),
}));

const mockEnsureConfigs = vi.fn();

const mockGetDeviceLanIp = vi.fn().mockResolvedValue(undefined);

vi.mock('./wireguard-config', () => ({
  ensureConfigs: (...args: any[]) => mockEnsureConfigs(...args),
  getDeviceLanIp: (...args: any[]) => mockGetDeviceLanIp(...args),
}));

const mockSocksInstances: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; getPort: ReturnType<typeof vi.fn> }> = [];

vi.mock('./socks-proxy-server', () => ({
  SocksProxyServer: vi.fn().mockImplementation(() => {
    const instance = {
      start: vi.fn().mockResolvedValue(19876),
      stop: vi.fn(),
      getPort: vi.fn().mockReturnValue(19876),
      testConnection: vi.fn().mockResolvedValue('1.2.3.4'),
    };
    mockSocksInstances.push(instance);
    return instance;
  }),
}));

describe('MitmproxyManager', () => {
  let manager: MitmproxyManager;
  let proxyRotator: ProxyRotator;
  let spawnMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockSocksInstances.length = 0;
    mockChildren.length = 0;

    mockEnsureConfigs.mockReturnValue({
      serverConfigPath: './data/wireguard/device-1.json',
      clientPrivateKey: 'mock-client-privkey',
      serverPublicKey: 'mock-server-pubkey',
      clientAddress: '10.0.0.2/32',
      serverEndpoint: '192.168.1.100:51820',
    });

    const cp = await import('child_process');
    spawnMock = cp.spawn as unknown as ReturnType<typeof vi.fn>;

    proxyRotator = {
      getNextProxy: vi.fn().mockReturnValue(null),
    } as unknown as ProxyRotator;

    manager = new MitmproxyManager(
      proxyRotator,
      'http://localhost:3000/v1/traffic/ingest',
      'python/mitmproxy_bridge.py',
    );
  });

  afterEach(() => {
    // Don't use vi.restoreAllMocks() — it resets vi.mock() factory implementations
  });

  describe('startCapture', () => {
    it("threads the device's resolved LAN IP into ensureConfigs", async () => {
      // The whole point of resolving it: ensureConfigs uses it to pick a
      // WireGuard endpoint on the phone's own subnet. Passing it through is the
      // difference between a reachable endpoint and the VPN address that made
      // the tunnel come up and move zero bytes.
      mockGetDeviceLanIp.mockResolvedValueOnce('192.168.1.196');

      await manager.startCapture('device-lan');

      expect(mockGetDeviceLanIp).toHaveBeenCalledWith('device-lan');
      expect(mockEnsureConfigs).toHaveBeenCalledWith('device-lan', 51820, '192.168.1.196');
    });

    it('still starts capture when the device LAN IP cannot be resolved', async () => {
      mockGetDeviceLanIp.mockRejectedValueOnce(new Error('device offline'));

      await expect(manager.startCapture('device-nolan')).resolves.toBeDefined();
      expect(mockEnsureConfigs).toHaveBeenCalledWith('device-nolan', 51820, undefined);
    });

    it('calls ensureConfigs and spawns mitmdump with @port suffix', async () => {
      await manager.startCapture('device-1');

      expect(mockEnsureConfigs).toHaveBeenCalledWith('device-1', 51820, undefined);
      // The branch resolves mitmdump through resolveVenvBin() (so the venv
      // copy wins over any host install), so the command is an absolute
      // path ending in mitmdump rather than the bare 'mitmdump' name.
      expect(spawnMock).toHaveBeenCalledWith(
        // .exe on Windows venvs, extensionless on POSIX.
        expect.stringMatching(/mitmdump(\.exe)?$/),
        expect.arrayContaining([
          '--mode', 'wireguard:./data/wireguard/device-1.json@51820',
          '-s', expect.stringContaining('mitmproxy_bridge.py'),
          '--set', 'node_webhook=http://localhost:3000/v1/traffic/ingest',
        ]),
        expect.any(Object),
      );
    });

    it('returns WireGuardTunnelInfo', async () => {
      const result = await manager.startCapture('device-1');

      expect(result).toEqual({
        clientPrivateKey: 'mock-client-privkey',
        serverPublicKey: 'mock-server-pubkey',
        clientAddress: '10.0.0.2/32',
        serverEndpoint: '192.168.1.100:51820',
      });
    });

    it('returns undefined when capture already running', async () => {
      await manager.startCapture('device-1');
      const result = await manager.startCapture('device-1');

      expect(result).toBeUndefined();
    });

    it('uses custom wgPort when provided', async () => {
      await manager.startCapture('device-1', { wgPort: 9999 });

      expect(mockEnsureConfigs).toHaveBeenCalledWith('device-1', 9999, undefined);
      const args = spawnMock.mock.calls[0][1] as string[];
      const modeIdx = args.indexOf('--mode');
      expect(args[modeIdx + 1]).toBe('wireguard:./data/wireguard/device-1.json@9999');
    });

    it('passes device_id and session_id as --set flags', async () => {
      await manager.startCapture('device-1', {
        deviceId: 'device-1',
        sessionId: 42,
      });

      const args = spawnMock.mock.calls[0][1] as string[];
      const deviceIdIdx = args.indexOf('device_id=device-1');
      expect(deviceIdIdx).toBeGreaterThan(-1);
      expect(args[deviceIdIdx - 1]).toBe('--set');

      const sessionIdIdx = args.indexOf('session_id=42');
      expect(sessionIdIdx).toBeGreaterThan(-1);
      expect(args[sessionIdIdx - 1]).toBe('--set');
    });

    it('does not pass device_id/session_id when not provided', async () => {
      await manager.startCapture('device-1');

      const args = spawnMock.mock.calls[0][1] as string[];
      expect(args.join(' ')).not.toContain('device_id=');
      expect(args.join(' ')).not.toContain('session_id=');
    });

    it('sets PYTHONUNBUFFERED=1 in spawn env', async () => {
      await manager.startCapture('device-1');

      const spawnOpts = spawnMock.mock.calls[0][2];
      expect(spawnOpts.env.PYTHONUNBUFFERED).toBe('1');
    });

    it('does not spawn a second process for the same device', async () => {
      await manager.startCapture('device-1');
      await manager.startCapture('device-1');

      expect(spawnMock).toHaveBeenCalledTimes(1);
    });

    it('starts local SOCKS5 bridge for socks5Proxy option', async () => {
      await manager.startCapture('device-1', {
        socks5Proxy: {
          host: 'us.socks.nordhold.net',
          port: 1080,
          username: 'user',
          password: 'pass',
        },
      });

      // Verify a SocksProxyServer was created and started
      expect(mockSocksInstances).toHaveLength(1);
      expect(mockSocksInstances[0].start).toHaveBeenCalled();

      // Verify mitmproxy gets the local bridge as upstream proxy
      const args = spawnMock.mock.calls[0][1] as string[];
      expect(args).toContain('upstream_proxy_url=http://127.0.0.1:19876');
    });
  });

  describe('stopCapture', () => {
    it('kills the process for the device', async () => {
      await manager.startCapture('device-1');
      await manager.stopCapture('device-1');

      expect(mockKill).toHaveBeenCalledWith('SIGINT');
    });

    it('does nothing if no capture is running', async () => {
      await manager.stopCapture('device-1');
      expect(mockKill).not.toHaveBeenCalled();
    });

    it('stops socks proxy server on stop', async () => {
      await manager.startCapture('device-1', {
        socks5Proxy: {
          host: 'us.socks.nordhold.net',
          port: 1080,
          username: 'user',
          password: 'pass',
        },
      });

      await manager.stopCapture('device-1');

      expect(mockSocksInstances[0].stop).toHaveBeenCalled();
    });
  });

  describe('isCapturing', () => {
    it('returns true when capture is active', async () => {
      await manager.startCapture('device-1');
      expect(manager.isCapturing('device-1')).toBe(true);
    });

    it('returns false when no capture is active', () => {
      expect(manager.isCapturing('device-1')).toBe(false);
    });

    it('returns false after stopCapture', async () => {
      await manager.startCapture('device-1');
      await manager.stopCapture('device-1');
      expect(manager.isCapturing('device-1')).toBe(false);
    });
  });

  describe('stopAll', () => {
    it('stops all active captures', async () => {
      await manager.startCapture('device-1');
      await manager.startCapture('device-2');
      manager.stopAll();

      // stopAll is fire-and-forget, but kill should be called synchronously
      expect(mockKill).toHaveBeenCalledTimes(2);
      expect(manager.isCapturing('device-1')).toBe(false);
      expect(manager.isCapturing('device-2')).toBe(false);
    });
  });

  describe('always-on tunnels (pass-through between captures)', () => {
    const argsOf = (i: number): string[] => spawnMock.mock.calls[i][1];
    const isPassthrough = (args: string[]) => args.some((a) => a.endsWith('mitm_passthrough.py'));
    const tick = () => new Promise((r) => setTimeout(r, 0));

    it('runs a pass-through mitmdump on the pinned port that forwards everything and records nothing', async () => {
      await manager.enablePassthrough('iphone', 51821);
      expect(spawnMock).toHaveBeenCalledTimes(1);
      const args = argsOf(0);
      expect(isPassthrough(args)).toBe(true);
      expect(args).toContain('wireguard:./data/wireguard/device-1.json@51821');
      expect(args.join(' ')).toContain('--ignore-hosts .*');
      expect(args).not.toContain('python/mitmproxy_bridge.py');
      expect(manager.isPassthroughRunning('iphone')).toBe(true);
      expect(manager.isCapturing('iphone')).toBe(false);
    });

    it('swaps pass-through for recording on the same port, and back when the capture stops', async () => {
      await manager.enablePassthrough('iphone', 51821);
      await manager.startCapture('iphone', { wgPort: 51820 });
      // The pass-through was stopped before recording bound the port.
      expect((mockChildren[0] as any).kill).toHaveBeenCalledWith('SIGINT');
      expect(argsOf(1)).toContain('wireguard:./data/wireguard/device-1.json@51821');
      expect(isPassthrough(argsOf(1))).toBe(false);
      expect(manager.isPassthroughRunning('iphone')).toBe(false);
      expect(manager.isCapturing('iphone')).toBe(true);

      await manager.stopCapture('iphone');
      expect(spawnMock).toHaveBeenCalledTimes(3);
      expect(isPassthrough(argsOf(2))).toBe(true);
      expect(manager.isPassthroughRunning('iphone')).toBe(true);
    });

    // Review: stopCapture waited for the new pass-through's READY (up to 30 s), holding the session busy.
    it('finishes stopping a capture without waiting for the pass-through to be ready', async () => {
      await manager.enablePassthrough('iphone', 51821);
      await manager.startCapture('iphone');
      spawnMock.mockImplementationOnce(() => {
        const c = createMockChild() as any;
        c.stdout.emit = vi.fn(); // never READY
        return c;
      });
      const stopped = manager.stopCapture('iphone').then(() => 'stopped');
      const late = new Promise((r) => setTimeout(() => r('still waiting'), 200));
      expect(await Promise.race([stopped, late])).toBe('stopped');
      expect(manager.isPassthroughRunning('iphone')).toBe(true);
    });

    // Review: after SIGKILL the next mitmdump was spawned at once, before the old one had freed the UDP port.
    it('waits for a killed pass-through to exit before recording binds its port', async () => {
      await manager.enablePassthrough('iphone', 51821);
      const old = mockChildren[0] as any;
      old.kill = vi.fn((sig: string) => {
        if (sig === 'SIGKILL') setTimeout(() => old.emit('exit', null, 'SIGKILL'), 300);
      });
      const started = Date.now();
      await manager.startCapture('iphone');
      const exitedAt = Date.now() - started;
      expect(old.kill).toHaveBeenCalledWith('SIGKILL');
      expect(exitedAt).toBeGreaterThanOrEqual(3250);
      expect(spawnMock).toHaveBeenCalledTimes(2);
    }, 10_000);

    it('goes back to pass-through when recording fails to start', async () => {
      await manager.enablePassthrough('iphone', 51821);
      mockEnsureConfigs.mockImplementationOnce(() => { throw new Error('config broke'); });
      await expect(manager.startCapture('iphone')).rejects.toThrow(/config broke/);
      await tick();
      expect(manager.isPassthroughRunning('iphone')).toBe(true);
    });

    it('goes back to pass-through when the recording process crashes', async () => {
      await manager.enablePassthrough('iphone', 51821);
      await manager.startCapture('iphone');
      mockChildren[1].emit('exit', 1, null);
      await tick();
      expect(manager.isCapturing('iphone')).toBe(false);
      expect(manager.isPassthroughRunning('iphone')).toBe(true);
    });

    it('does not bounce through pass-through on a restart', async () => {
      await manager.enablePassthrough('iphone', 51821);
      await manager.startCapture('iphone');
      await manager.restartCapture('iphone');
      const kinds = spawnMock.mock.calls.map((c) => (isPassthrough(c[1]) ? 'pass' : 'rec'));
      expect(kinds).toEqual(['pass', 'rec', 'rec']);
    });

    it('stops for good once disabled, and leaves Android captures exactly as they were', async () => {
      await manager.enablePassthrough('iphone', 51821);
      await manager.disablePassthrough('iphone');
      expect(manager.isPassthroughRunning('iphone')).toBe(false);
      await manager.startCapture('pixel');
      await manager.stopCapture('pixel');
      const pixelArgs = argsOf(1);
      expect(pixelArgs).toContain('wireguard:./data/wireguard/device-1.json@51820');
      expect(pixelArgs[pixelArgs.indexOf('-s') + 1]).toMatch(/mitmproxy_bridge\.py$/);
      expect(spawnMock).toHaveBeenCalledTimes(2); // no pass-through after an Android capture
    });

    it('records when the tunnel carries traffic and lets a capture wait for it', async () => {
      await manager.enablePassthrough('iphone', 51821);
      const since = Date.now() - 1;
      const waiting = manager.waitForClient('iphone', since, 1000);
      (mockChildren[0] as any).stdout.emit('data', Buffer.from('[12:00:00.000] [DarkRide] CLIENT\n'));
      expect(await waiting).toBe(true);
      expect(manager.lastClientActivity('iphone')).toBeGreaterThan(since);
      expect(await manager.waitForClient('iphone', Date.now() + 1000, 20)).toBe(false);
    });

    it('ignores a CLIENT line from the process being swapped out', async () => {
      await manager.enablePassthrough('iphone', 51821);
      const old = mockChildren[0] as any;
      await manager.startCapture('iphone');
      // The stopped pass-through accepted one last connection on its way out.
      old.stdout.emit('data', Buffer.from('[DarkRide] CLIENT\n'));
      expect(manager.lastClientActivity('iphone')).toBeUndefined();
      (mockChildren[1] as any).stdout.emit('data', Buffer.from('[DarkRide] CLIENT\n'));
      expect(manager.lastClientActivity('iphone')).toBeDefined();
    });

    it('awaitTunnel resolves when the phone reconnects after the swap, and at once for other devices', async () => {
      await manager.enablePassthrough('iphone', 51821);
      await manager.startCapture('iphone');
      let back: boolean | undefined;
      void manager.awaitTunnel('iphone').then((v) => { back = v; });
      await tick();
      expect(back).toBeUndefined();
      (mockChildren[1] as any).stdout.emit('data', Buffer.from('[DarkRide] CLIENT\n'));
      await tick();
      expect(back).toBe(true);
      expect(await manager.awaitTunnel('pixel')).toBe(true);
    });

    it('a reserved port is used by a capture before its pass-through has started', async () => {
      manager.reservePassthrough('iphone', 51830);
      await manager.startCapture('iphone');
      expect(argsOf(0)).toContain('wireguard:./data/wireguard/device-1.json@51830');
    });

    it('restarts a pass-through that dies on its own, with backoff', async () => {
      vi.useFakeTimers();
      try {
        await manager.enablePassthrough('iphone', 51821);
        mockChildren[0].emit('exit', 1, null);
        expect(manager.isPassthroughRunning('iphone')).toBe(false);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(spawnMock).toHaveBeenCalledTimes(2);
        expect(manager.isPassthroughRunning('iphone')).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not bring pass-through back when captures stop during shutdown', async () => {
      await manager.enablePassthrough('iphone', 51821);
      await manager.startCapture('iphone');
      manager.beginShutdown();
      await manager.stopCapture('iphone');
      expect(manager.isPassthroughRunning('iphone')).toBe(false);
      expect(spawnMock).toHaveBeenCalledTimes(2);
    });

    it('stopAll stops pass-through and does not restart it', async () => {
      await manager.enablePassthrough('iphone', 51821);
      manager.stopAll();
      await tick();
      expect(manager.isPassthroughRunning('iphone')).toBe(false);
      expect(spawnMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('bridge secret (capture addon callbacks)', () => {
    const TOKEN_ENV = 'DARKRIDE_BRIDGE_TOKEN';
    const spawned = (i: number) => ({
      args: spawnMock.mock.calls[i][1] as string[],
      env: (spawnMock.mock.calls[i][2] as { env: NodeJS.ProcessEnv }).env,
    });

    it('a WireGuard capture gets the secret in its environment and never in argv', async () => {
      await manager.startCapture('device-1');
      const { args, env } = spawned(0);
      expect(env[TOKEN_ENV]).toMatch(/^[0-9a-f]{64}$/);
      expect(args.join(' ')).not.toContain(env[TOKEN_ENV]!);
      expect(env.PYTHONUNBUFFERED).toBe('1');
    });

    it('an emulator (HTTP proxy) capture gets the same secret in its environment and never in argv', async () => {
      await manager.startCapture('device-1');
      await manager.startHttpProxyCapture('emulator-5554');
      const wg = spawned(0);
      const http = spawned(1);
      expect(http.args).toContain('--listen-port');
      expect(http.env[TOKEN_ENV]).toMatch(/^[0-9a-f]{64}$/);
      expect(http.env[TOKEN_ENV]).toBe(wg.env[TOKEN_ENV]);
      expect(http.args.join(' ')).not.toContain(http.env[TOKEN_ENV]!);
      await manager.stopCapture('emulator-5554');
    });

    it('replaces any DARKRIDE_BRIDGE_TOKEN inherited from the parent environment', async () => {
      const before = process.env[TOKEN_ENV];
      process.env[TOKEN_ENV] = 'inherited-not-the-secret';
      try {
        await manager.startCapture('device-1');
        expect(spawned(0).env[TOKEN_ENV]).toMatch(/^[0-9a-f]{64}$/);
      } finally {
        if (before === undefined) delete process.env[TOKEN_ENV];
        else process.env[TOKEN_ENV] = before;
      }
    });

    it('never writes the secret into process.env, so other children do not inherit it', async () => {
      const before = process.env[TOKEN_ENV];
      await manager.startCapture('device-1');
      expect(process.env[TOKEN_ENV]).toBe(before);
      expect(Object.values(process.env)).not.toContain(spawned(0).env[TOKEN_ENV]);
    });

    it('the pass-through tunnel, which makes no callbacks, does not get the secret', async () => {
      const before = process.env[TOKEN_ENV];
      delete process.env[TOKEN_ENV];
      try {
        await manager.enablePassthrough('iphone', 51821);
        expect(spawned(0).args.some((a) => a.endsWith('mitm_passthrough.py'))).toBe(true);
        expect(spawned(0).env[TOKEN_ENV]).toBeUndefined();
      } finally {
        if (before !== undefined) process.env[TOKEN_ENV] = before;
      }
      manager.stopAll();
      await new Promise((r) => setTimeout(r, 0));
    });
  });
});
