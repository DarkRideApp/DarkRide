import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { writeFileSync } from 'fs';
import { GoIosClient, parseJsonOutput, type SpawnFn, type SpawnedProcess } from './go-ios-client';
import { GoIosError, classifyError, parseLogLines } from './go-ios-errors';

// Captured verbatim from go-ios v1.3.2 `ios.exe` on Windows 2026-11-30.
const AGENT_WARN = '{"time":"2026-11-30T10:41:32.3778023Z","level":"WARN","msg":"go-ios agent is not running. You might need to start it with \'ios tunnel start\' for ios17+. Use ENABLE_GO_IOS_AGENT=user for userspace tunnel or ENABLE_GO_IOS_AGENT=kernel for kernel tunnel for the experimental daemon mode."}\n';
const NO_DEVICE_ERR = '{"time":"2026-11-30T10:41:36.475527Z","level":"ERROR","msg":"Device not found: ","err":"no iOS devices are attached to this host"}\n';
const TUNNEL_LS_ERR = '{"time":"2026-11-30T10:41:35.4580012Z","level":"ERROR","msg":"failed to get tunnel infos","err":"TunnelInfoForDevice: failed to get tunnel info: Get \\"http://127.0.0.1:60105/tunnels\\": dial tcp 127.0.0.1:60105: connectex: No connection could be made because the target machine actively refused it."}\n';

interface Script {
  stdout?: string;
  stderr?: string;
  code?: number;
  /** Called with argv so a script can emulate a command that writes a file. */
  onSpawn?: (args: string[]) => void;
  neverExit?: boolean;
  spawnError?: NodeJS.ErrnoException;
}

interface Call { file: string; args: string[]; env: NodeJS.ProcessEnv; cwd?: string }

function fakeSpawn(script: Script | ((args: string[]) => Script)): { spawn: SpawnFn; calls: Call[]; killed: () => boolean } {
  const calls: Call[] = [];
  let killed = false;
  const spawn: SpawnFn = (file, args, options) => {
    calls.push({ file, args, env: options.env, cwd: options.cwd });
    const s = typeof script === 'function' ? script(args) : script;
    const proc = new EventEmitter() as EventEmitter & SpawnedProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.pid = 4242;
    proc.kill = () => { killed = true; setImmediate(() => proc.emit('close', null, 'SIGTERM')); return true; };
    s.onSpawn?.(args);
    setImmediate(() => {
      if (s.spawnError) { proc.emit('error', s.spawnError); return; }
      if (s.stdout) stdout.write(s.stdout);
      if (s.stderr) stderr.write(s.stderr);
      if (!s.neverExit) setImmediate(() => proc.emit('close', s.code ?? 0, null));
    });
    return proc;
  };
  return { spawn, calls, killed: () => killed };
}

const client = (spawn: SpawnFn) => new GoIosClient({ binary: 'ios', spawn, agentPort: 61000 });

describe('log parsing', () => {
  it('parses go-ios JSON log lines', () => {
    const [line] = parseLogLines(NO_DEVICE_ERR);
    expect(line.level).toBe('ERROR');
    expect(line.msg).toBe('Device not found: ');
    expect(line.attrs.err).toBe('no iOS devices are attached to this host');
  });

  it('keeps non-JSON lines as INFO text', () => {
    const [line] = parseLogLines('panic: something odd\n');
    expect(line).toMatchObject({ level: 'INFO', msg: 'panic: something odd' });
  });

  it('classifies the errors users hit', () => {
    expect(classifyError('Device not found: : no iOS devices are attached to this host')).toBe('DEVICE_NOT_FOUND');
    expect(classifyError('Could not connect to usbmuxd socket, is it running?')).toBe('USBMUXD_UNAVAILABLE');
    // Captured from go-ios v1.3.2 on Linux (Ubuntu, usbmuxd installed but not running), 2026-11-30.
    expect(classifyError('failed getting device list: dial unix /var/run/usbmuxd: connect: no such file or directory')).toBe('USBMUXD_UNAVAILABLE');
    expect(classifyError('Could not start service:com.apple.mobile.screenshotr with reason:\'InvalidService\'. Have you mounted the Developer Image?')).toBe('DEV_IMAGE_REQUIRED');
    expect(classifyError('ConnectToServiceTunnelIface: Cannot connect to x, missing tunnel address and RSD port. To start the tunnel, run `ios tunnel start`')).toBe('TUNNEL_REQUIRED');
    expect(classifyError('could not retrieve PairRecord with error: x')).toBe('NOT_PAIRED');
    expect(classifyError('lockdown: InvalidHostID')).toBe('NOT_PAIRED');
    // Verbatim from a real iPhone whose trust had been reset (Windows, go-ios v1.3.2, 2026-12-01).
    expect(classifyError('failed connecting to lockdown: StartSession failed: {EnableSessionSSL:false Request: SessionID: Error:} error: failed to start new lockdown session: InvalidHostID')).toBe('NOT_PAIRED');
    expect(classifyError('Pairing failed: Please accept the PairingDialog on the device and run pairing again!')).toBe('NOT_PAIRED');
    expect(classifyError('Waiting for the user to tap Trust This Computer')).toBe('NOT_PAIRED');
    // A free-account WebDriverAgent whose developer is not trusted yet: the
    // fix is in Settings, not pairing, so it must not read as NOT_PAIRED.
    expect(classifyError('The app could not be launched because the Untrusted Developer has not been trusted')).toBe('DEVELOPER_NOT_TRUSTED');
    expect(classifyError("profile has not been explicitly trusted by the user")).toBe('DEVELOPER_NOT_TRUSTED');
    expect(classifyError('trusted certificate store updated')).toBe('UNKNOWN');
    // go-ios's own tunnel messages name the "untrusted" tunnel service; that is not a developer-trust problem.
    expect(classifyError('could not connect to com.apple.internal.dt.coredevice.untrusted.tunnelservice')).not.toBe('DEVELOPER_NOT_TRUSTED');
    expect(classifyError('something else entirely')).toBe('UNKNOWN');
  });
});

describe('parseJsonOutput', () => {
  it('parses a single JSON document', () => {
    expect(parseJsonOutput<{ a: number }>('{"a":1}\n', 'x')).toEqual({ a: 1 });
  });
  it('falls back to the last line when noise precedes the JSON', () => {
    expect(parseJsonOutput<{ a: number }>('hello\n{"a":2}\n', 'x')).toEqual({ a: 2 });
  });
  it('throws a GoIosError on empty or non-JSON output', () => {
    expect(() => parseJsonOutput('', 'x')).toThrow(GoIosError);
    expect(() => parseJsonOutput('not json', 'x')).toThrow(/did not return JSON/);
  });
});

describe('GoIosClient.run', () => {
  it('ignores the agent WARN on stderr and returns stdout JSON', async () => {
    const { spawn } = fakeSpawn({ stdout: '{"version":"1.3.2"}\n', stderr: AGENT_WARN });
    expect(await client(spawn).version()).toBe('1.3.2');
  });

  it('exports the agent host and port to every command', async () => {
    const { spawn, calls } = fakeSpawn({ stdout: '{"deviceList":[]}\n' });
    await client(spawn).listUdids();
    expect(calls[0].env.GO_IOS_AGENT_PORT).toBe('61000');
    expect(calls[0].env.GO_IOS_AGENT_HOST).toBe('127.0.0.1');
  });

  it('appends --udid after the command arguments', async () => {
    const { spawn, calls } = fakeSpawn({ stdout: '{}\n' });
    await client(spawn).lockdownValues('00008030-AAAA');
    expect(calls[0].args).toEqual(['lockdown', 'get', '--udid=00008030-AAAA']);
  });

  it('returns an empty list when no device is attached (real output)', async () => {
    const { spawn } = fakeSpawn({ stdout: '{"deviceList":[]}\n', stderr: AGENT_WARN });
    expect(await client(spawn).listUdids()).toEqual([]);
  });

  it('lists the UDIDs of attached devices', async () => {
    const { spawn } = fakeSpawn({ stdout: '{"deviceList":["00008030-AAAA","00008110-BBBB"]}\n' });
    expect(await client(spawn).listUdids()).toEqual(['00008030-AAAA', '00008110-BBBB']);
  });

  it('turns an ERROR log + exit 1 into a classified GoIosError (real output)', async () => {
    const { spawn } = fakeSpawn({ stderr: AGENT_WARN + NO_DEVICE_ERR, code: 1 });
    const err = await client(spawn).lockdownValues('x').catch((e) => e);
    expect(err).toBeInstanceOf(GoIosError);
    expect(err.code).toBe('DEVICE_NOT_FOUND');
    expect(err.message).toContain('no iOS devices are attached to this host');
    expect(err.exitCode).toBe(1);
    expect(err.command).toBe('ios lockdown get');
  });

  it('surfaces the tunnel-agent connection failure (real output)', async () => {
    const { spawn } = fakeSpawn({ stderr: AGENT_WARN + TUNNEL_LS_ERR, code: 1 });
    const err = await client(spawn).run(['tunnel', 'ls']).catch((e) => e);
    expect(err.message).toContain('60105');
  });

  it('treats an ERROR log on exit 0 as a failure (image auto behaviour)', async () => {
    const stderr = '{"level":"ERROR","msg":"failed downloading image","err":"no network"}\n';
    const { spawn } = fakeSpawn({ stderr, code: 0 });
    await expect(client(spawn).mountDeveloperImage('u', '/tmp/imgs')).rejects.toThrow(/no network/);
  });

  it('accepts ERROR logs on exit 0 when explicitly tolerated', async () => {
    const stderr = '{"level":"ERROR","msg":"noisy"}\n';
    const { spawn } = fakeSpawn({ stdout: 'ok', stderr, code: 0 });
    const res = await client(spawn).run(['x'], { tolerateErrorLogs: true });
    expect(res.stdout).toBe('ok');
  });

  it('kills a command that exceeds its timeout', async () => {
    const { spawn, killed } = fakeSpawn({ neverExit: true });
    const err = await client(spawn).run(['syslog'], { timeoutMs: 20 }).catch((e) => e);
    expect(err.code).toBe('TIMEOUT');
    expect(killed()).toBe(true);
  });

  // A developer-image mount can run for minutes; server shutdown must be able
  // to kill it rather than leave an orphaned `ios image auto` behind.
  it('kills a running command when its signal aborts', async () => {
    const { spawn, killed } = fakeSpawn({ neverExit: true });
    const ac = new AbortController();
    const pending = client(spawn).run(['image', 'auto'], { signal: ac.signal, timeoutMs: 60_000 }).catch((e) => e);
    await new Promise((r) => setImmediate(r));
    ac.abort();
    const err = await pending;
    expect(err).toBeInstanceOf(GoIosError);
    expect(err.code).toBe('CANCELLED');
    expect(killed()).toBe(true);
  });

  it('does not start a command whose signal is already aborted', async () => {
    const { spawn, calls } = fakeSpawn({ stdout: '{}' });
    const ac = new AbortController();
    ac.abort();
    const err = await client(spawn).run(['image', 'auto'], { signal: ac.signal }).catch((e) => e);
    expect(err.code).toBe('CANCELLED');
    expect(calls).toHaveLength(0);
  });

  it('passes the abort signal through to the developer image mount', async () => {
    const { spawn, killed } = fakeSpawn({ neverExit: true });
    const ac = new AbortController();
    const pending = client(spawn).mountDeveloperImage('U1', '/imgs', ac.signal).catch((e) => e);
    await new Promise((r) => setImmediate(r));
    ac.abort();
    expect((await pending).code).toBe('CANCELLED');
    expect(killed()).toBe(true);
  });

  describe('mounting a given developer image', () => {
    it('mounts by path and unmounts', async () => {
      const { spawn, calls } = fakeSpawn({ stderr: '{"level":"INFO","msg":"success mounting image"}\n', code: 0 });
      const c = client(spawn);
      expect(await c.mountDeveloperImageAt('U1', '/imgs/ddi-27B52/Restore')).toBe('mounted');
      await c.unmountDeveloperImage('U1');
      expect(calls.map((x) => x.args)).toEqual([
        ['image', 'mount', '--path=/imgs/ddi-27B52/Restore', '--udid=U1'],
        ['image', 'unmount', '--udid=U1'],
      ]);
    });

    // go-ios v1.3.2 imagemounter.MountImage: exit 0 with this warning when any image is mounted.
    it('reports that go-ios kept an image already mounted', async () => {
      const stderr = '{"level":"WARN","msg":"there is already a developer image mounted, reboot the device if you want to remove it. aborting.","module":"imagemounter"}\n';
      const { spawn } = fakeSpawn({ stderr, code: 0 });
      expect(await client(spawn).mountDeveloperImageAt('U1', '/imgs')).toBe('already-mounted');
    });
  });

  describe('configuration profiles', () => {
    it('adds, lists and removes profiles', async () => {
      const list = '[{"Identifier":"app.darkride.capture.abc","Manifest":{"Description":"d","IsActive":true},"Metadata":{"PayloadDisplayName":"DarkRide capture"},"Status":"Acknowledged"}]\n';
      const { spawn, calls } = fakeSpawn((args) => ({ stdout: args[1] === 'list' ? list : '', code: 0 }));
      const c = client(spawn);
      await c.addProfile('U1', '/tmp/p.mobileconfig');
      expect(await c.listProfiles('U1')).toEqual([expect.objectContaining({ Identifier: 'app.darkride.capture.abc', Manifest: { Description: 'd', IsActive: true } })]);
      await c.removeProfile('U1', 'app.darkride.capture.abc');
      expect(calls.map((x) => x.args)).toEqual([
        ['profile', 'add', '/tmp/p.mobileconfig', '--udid=U1'],
        ['profile', 'list', '--udid=U1'],
        ['profile', 'remove', 'app.darkride.capture.abc', '--udid=U1'],
      ]);
    });

    it('reads an empty list as no profiles', async () => {
      const { spawn } = fakeSpawn({ stdout: 'null\n', code: 0 });
      expect(await client(spawn).listProfiles('U1')).toEqual([]);
    });
  });

  describe('RSD services', () => {
    it('lists service names from `ios rsd ls`', async () => {
      const { spawn, calls } = fakeSpawn({ stdout: '{"com.apple.instruments.dtservicehub":{"Port":"5"},"com.apple.coredevice.hid.indigo":{"Port":"6"}}\n', code: 0 });
      expect(await client(spawn).listRsdServices('U1')).toEqual(['com.apple.instruments.dtservicehub', 'com.apple.coredevice.hid.indigo']);
      expect(calls[0].args).toEqual(['rsd', 'ls', '--udid=U1']);
    });

    it('waits until every named service is offered', async () => {
      let n = 0;
      const { spawn, calls } = fakeSpawn(() => ({ stdout: ++n < 3 ? '{}\n' : '{"com.apple.instruments.dtservicehub":{}}\n', code: 0 }));
      expect(await client(spawn).waitForRsdServices('U1', ['com.apple.instruments.dtservicehub'], 5_000, 1)).toBe(true);
      expect(calls).toHaveLength(3);
    });

    it('gives up after the timeout, also when the listing keeps failing', async () => {
      const { spawn } = fakeSpawn({ stderr: '{"level":"ERROR","msg":"no tunnel"}\n', code: 1 });
      expect(await client(spawn).waitForRsdServices('U1', ['x'], 20, 1)).toBe(false);
    });
  });

  describe('pair', () => {
    // Verbatim from go-ios v1.3.2 on Windows against a real iPhone, 2026-12-01:
    // the first `ios pair` fails while the Trust dialog is up, the next one after
    // the tap succeeds.
    const PENDING = '{"time":"2026-12-01T11:48:00.6728501Z","level":"ERROR","msg":"Pairing failed","err":"Please accept the PairingDialog on the device and run pairing again!"}\n';
    const PAIRED = '{"time":"2026-12-01T11:48:04.6088655Z","level":"INFO","msg":"Successfully paired <udid>"}\n';
    const noSleep = async () => {};

    it('waits for the user to tap Trust, retrying while the dialog is up', async () => {
      let n = 0;
      const { spawn, calls } = fakeSpawn(() => (++n < 3 ? { stderr: PENDING, code: 1 } : { stderr: PAIRED }));
      await client(spawn).pair('U1', { sleep: noSleep });
      expect(calls.map((c) => c.args)).toEqual([['pair', '--udid=U1'], ['pair', '--udid=U1'], ['pair', '--udid=U1']]);
    });

    it('gives up with a clear message when nobody taps Trust', async () => {
      const { spawn } = fakeSpawn({ stderr: PENDING, code: 1 });
      const err = await client(spawn).pair('U1', { waitMs: 0, sleep: noSleep }).catch((e) => e);
      expect(err).toBeInstanceOf(GoIosError);
      expect(err.code).toBe('NOT_PAIRED');
      expect(err.message).toMatch(/tap "Trust"/);
    });

    it('does not retry other failures', async () => {
      const { spawn, calls } = fakeSpawn({ stderr: NO_DEVICE_ERR, code: 1 });
      const err = await client(spawn).pair('U1', { sleep: noSleep }).catch((e) => e);
      expect(err.code).toBe('DEVICE_NOT_FOUND');
      expect(calls).toHaveLength(1);
    });
  });

  describe('listMountedImages', () => {
    // go-ios v1.3.2 reports the result only as log lines on stderr (main.go listMountedImages).
    const line = (o: object) => JSON.stringify({ time: '2026-12-01T13:09:42Z', level: 'INFO', ...o }) + '\n';

    it('reads image signatures from the log lines, not stdout', async () => {
      const { spawn } = fakeSpawn({ stderr: AGENT_WARN + line({ msg: 'image signature', signature: 'ab12' }) + line({ msg: 'image signature', signature: 'cd34' }) });
      expect(await client(spawn).listMountedImages('U1')).toEqual(['ab12', 'cd34']);
    });

    it('is empty when go-ios logs "none"', async () => {
      const { spawn } = fakeSpawn({ stderr: AGENT_WARN + line({ msg: 'none' }) });
      expect(await client(spawn).listMountedImages('U1')).toEqual([]);
    });
  });

  it('reports a missing binary distinctly', async () => {
    const enoent = Object.assign(new Error('spawn ios ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException;
    const { spawn } = fakeSpawn({ spawnError: enoent });
    const err = await client(spawn).listUdids().catch((e) => e);
    expect(err.code).toBe('BINARY_MISSING');
  });

  it('resolves the binary lazily, once, and retries after a failed download', async () => {
    const { spawn, calls } = fakeSpawn({ stdout: '{"deviceList":[]}\n' });
    let attempts = 0;
    const c = new GoIosClient({
      binary: async () => { attempts++; if (attempts === 1) throw new Error('offline'); return '/data/go-ios/ios'; },
      spawn,
    });
    await expect(c.listUdids()).rejects.toMatchObject({ code: 'BINARY_MISSING' });
    await c.listUdids();
    await c.listUdids();
    expect(attempts).toBe(2);
    expect(calls[0].file).toBe('/data/go-ios/ios');
  });
});

describe('GoIosClient commands', () => {
  it('reads developer-mode state', async () => {
    const { spawn } = fakeSpawn({ stdout: '{"DeveloperModeEnabled":true}\n' });
    expect(await client(spawn).developerModeEnabled('u')).toBe(true);
  });

  it('lists apps as raw plist dictionaries', async () => {
    const apps = [{ CFBundleIdentifier: 'com.example.app', CFBundleName: 'Example', CFBundleShortVersionString: '1.2.3' }];
    const { spawn } = fakeSpawn({ stdout: JSON.stringify(apps) + '\n' });
    expect(await client(spawn).listApps('u')).toEqual(apps);
  });

  it('passes --all and --system for the other app kinds', async () => {
    const { spawn, calls } = fakeSpawn({ stdout: '[]\n' });
    await client(spawn).listApps('u', 'all');
    await client(spawn).listApps('u', 'system');
    expect(calls[0].args).toContain('--all');
    expect(calls[1].args).toContain('--system');
  });

  it('treats a null app list as empty', async () => {
    const { spawn } = fakeSpawn({ stdout: 'null\n' });
    expect(await client(spawn).listApps('u')).toEqual([]);
  });

  it('reads the launched pid from the stderr log, not stdout', async () => {
    const stderr = AGENT_WARN + '{"time":"t","level":"INFO","msg":"Process launched","pid":4711}\n';
    const { spawn, calls } = fakeSpawn({ stderr });
    const pid = await client(spawn).launch('u', 'com.example.app', { args: ['-x'], env: { A: 'b' }, killExisting: true });
    expect(pid).toBe(4711);
    expect(calls[0].args).toEqual(['launch', 'com.example.app', '--kill-existing', '--arg=-x', '--env=A=b', '--udid=u']);
  });

  it('kill returns true on success', async () => {
    const stderr = '{"level":"INFO","msg":"killed","bundleID":"com.example.app","pid":4711}\n';
    const { spawn } = fakeSpawn({ stderr });
    expect(await client(spawn).kill('u', 'com.example.app')).toBe(true);
  });

  it('kill treats "process not found" as a no-op', async () => {
    const stderr = '{"level":"ERROR","msg":"process not found","bundleID":"com.example.app"}\n';
    const { spawn } = fakeSpawn({ stderr, code: 1 });
    expect(await client(spawn).kill('u', 'com.example.app')).toBe(false);
  });

  it('kill still throws for other failures (e.g. app not installed)', async () => {
    const stderr = '{"level":"ERROR","msg":"not installed","bundleID":"com.nope"}\n';
    const { spawn } = fakeSpawn({ stderr, code: 1 });
    await expect(client(spawn).kill('u', 'com.nope')).rejects.toBeInstanceOf(GoIosError);
  });

  it('lists processes', async () => {
    const ps = [{ IsApplication: true, Name: 'Maps', Pid: 99, RealAppName: 'Maps.app', StartDate: '2026-11-30T10:00:00Z' }];
    const { spawn } = fakeSpawn({ stdout: JSON.stringify(ps) });
    expect(await client(spawn).processes('u')).toEqual(ps);
  });

  it('reads the screenshot go-ios wrote to --output', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const { spawn } = fakeSpawn((args) => ({
      onSpawn: () => {
        const out = args.find((a) => a.startsWith('--output='))!.slice('--output='.length);
        writeFileSync(out, png);
      },
    }));
    expect((await client(spawn).screenshot('u')).equals(png)).toBe(true);
  });

  it('lists and downloads crash reports', async () => {
    const { spawn: lsSpawn } = fakeSpawn({ stdout: '{"files":["a.ips","b.ips"],"length":2}\n' });
    expect(await client(lsSpawn).listCrashReports('u')).toEqual(['a.ips', 'b.ips']);

    const { spawn: cpSpawn } = fakeSpawn((args) => ({
      onSpawn: () => {
        const dir = args[args.indexOf('cp') + 2];
        writeFileSync(`${dir}/a.ips`, '{"bug_type":"309"}');
      },
    }));
    expect(await client(cpSpawn).readCrashReport('u', 'a.ips')).toBe('{"bug_type":"309"}');
  });

  it.each(['-h', '--udid=other', 'a\nb'])('refuses a crash report path that go-ios could read as a flag (%j)', async (p) => {
    const { spawn, calls } = fakeSpawn({ stdout: '' });
    await expect(client(spawn).readCrashReport('u', p)).rejects.toThrow(/invalid crash report path/);
    expect(calls).toHaveLength(0);
  });

  it('treats a null crash list as empty', async () => {
    const { spawn } = fakeSpawn({ stdout: '{"files":null,"length":0}\n' });
    expect(await client(spawn).listCrashReports('u')).toEqual([]);
  });
});

describe('GoIosClient.start / streamOsTrace', () => {
  it('delivers os_trace entries line by line and ignores stray non-JSON lines', async () => {
    const entry = { pid: 12, timestamp: '2026-11-30T10:00:00Z', level: 1, levelName: 'Info', threadId: 3, imageName: 'x', imageOffset: 0, filename: '/usr/libexec/foo', message: 'hello', label: { subsystem: 'com.example', category: 'net' } };
    const { spawn } = fakeSpawn({ stdout: `${JSON.stringify(entry)}\nnot-json\n${JSON.stringify({ ...entry, message: 'again' })}\n` });
    const seen: string[] = [];
    const proc = await client(spawn).streamOsTrace('u', { process: 'foo', follow: true, onEntry: (e) => seen.push(e.message) });
    await proc.exited;
    expect(seen).toEqual(['hello', 'again']);
  });

  it('builds the ostrace arguments', async () => {
    const { spawn, calls } = fakeSpawn({});
    const proc = await client(spawn).streamOsTrace('u', { process: 'Maps', levels: 'error,fault', subsystem: 'com.x', follow: true, onEntry: () => {} });
    await proc.exited;
    expect(calls[0].args).toEqual(['ostrace', '--process=Maps', '--level=error,fault', '--subsystem=com.x', '--follow', '--udid=u']);
  });

  it('reports a failed long-running command through exited, never by throwing', async () => {
    const { spawn } = fakeSpawn({ stderr: NO_DEVICE_ERR, code: 1 });
    const proc = await client(spawn).start(['syslog'], { udid: 'u' });
    const result = await proc.exited;
    expect(result.error?.code).toBe('DEVICE_NOT_FOUND');
  });

  it('forwards stderr logs to onLog', async () => {
    const stderr = '{"level":"INFO","msg":"ui run ready","target":"wda"}\n';
    const { spawn } = fakeSpawn({ stderr });
    const seen: string[] = [];
    const proc = await client(spawn).start(['ui', 'run', 'wda'], { onLog: (l) => seen.push(l.msg) });
    await proc.exited;
    expect(seen).toEqual(['ui run ready']);
  });
});
