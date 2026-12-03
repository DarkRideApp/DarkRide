import { describe, it, expect, vi } from 'vitest';
import { runDeviceCheck, redact, missingKeys, formatReport, tableCell, shapeOf, type CheckIo } from './device-check';
import { GoIosError } from './go-ios-errors';

const UDID = '00008110-001122334455667A';
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]),
  Buffer.from([0, 0, 0x04, 0x9b, 0, 0, 0x0a, 0x50]), // 1179 x 2640
]);

function mjpegBody(frames: number): ReadableStream<Uint8Array> {
  const part = (n: number) => Buffer.concat([
    Buffer.from(`--BoundaryString\r\nContent-type: image/jpg\r\nContent-Length: ${n}\r\n\r\n`), Buffer.alloc(n, 1), Buffer.from('\r\n\r\n'),
  ]);
  return new ReadableStream({
    start(c) {
      for (let i = 0; i < frames; i++) c.enqueue(new Uint8Array(part(2048)));
      c.close();
    },
  });
}

function fakeIo(tunnels: unknown = [{ Udid: UDID, Address: 'fd00::1', RsdPort: 58783, UserspaceTUN: true, UserspaceTUNPort: 60106 }]) {
  const files = new Map<string, string | Buffer>();
  let t = 0;
  const io: CheckIo = {
    writeFile: (rel, data) => { files.set(rel, data); },
    now: () => (t += 10),
    sleep: async () => {},
    fetchJson: vi.fn(async () => tunnels),
    fetch: (async () => new Response(mjpegBody(4), { status: 200 })) as unknown as typeof fetch,
  };
  return { io, files };
}

function fakeClient(over: Record<string, any> = {}) {
  const runs: Record<string, { stdout: string }> = {
    version: { stdout: '{"version":"1.3.2"}' },
    'devmode get': { stdout: '{"DeveloperModeEnabled":true}' },
  };
  return {
    agentHost: '127.0.0.1',
    agentPort: 60105,
    run: vi.fn(async (args: string[]) => {
      const r = runs[args.join(' ')];
      if (!r) throw new Error(`unexpected run ${args.join(' ')}`);
      return { ...r, stderr: '', logs: [], exitCode: 0 };
    }),
    listUdids: vi.fn(async () => [UDID]),
    lockdownValues: vi.fn(async () => ({
      ProductType: 'iPhone15,2', ProductVersion: '17.5.1', DeviceName: "Alex's iPhone", BuildVersion: '21F90',
      SerialNumber: 'F2LXYZ123', PhoneNumber: '+44 7700 900000', WiFiAddress: 'aa:bb:cc:dd:ee:ff', UniqueDeviceID: UDID,
    })),
    batteryValues: vi.fn(async () => ({ BatteryCurrentCapacity: 81, BatteryIsCharging: true })),
    mountDeveloperImage: vi.fn(async () => {}),
    listMountedImages: vi.fn(async () => ['ab12']),
    waitForRsdServices: vi.fn(async () => true),
    listApps: vi.fn(async () => [{ CFBundleIdentifier: 'com.example', CFBundleShortVersionString: '1.0', CFBundleVersion: '7' }]),
    processes: vi.fn(async () => [{ Pid: 1, Name: 'launchd', RealAppName: '/sbin/launchd', IsApplication: false }]),
    launch: vi.fn(async () => 4321),
    kill: vi.fn(async () => true),
    screenshot: vi.fn(async () => PNG),
    listCrashReports: vi.fn(async () => ['JetsamEvent.ips']),
    start: vi.fn(async () => ({ pid: 1, kill: vi.fn(), exited: new Promise(() => {}) })),
    streamOsTrace: vi.fn(async (_u: string, o: { onEntry: (e: any) => void }) => {
      o.onEntry({ pid: 9, timestamp: 't', levelName: 'Info', message: 'hi', filename: '/usr/libexec/x' });
      return { pid: 1, kill: vi.fn(), exited: Promise.resolve({ code: null, signal: 'SIGTERM' }) };
    }),
    ...over,
  } as any;
}

describe('device check', () => {
  it('passes every step against outputs in the shapes the code expects', async () => {
    const { io, files } = fakeIo();
    const steps = await runDeviceCheck(fakeClient(), io);
    expect(steps.filter((s) => !s.ok)).toEqual([]);
    expect(steps.map((s) => s.name)).toContain('screenshot');
    expect(steps.find((s) => s.name === 'screenshot')!.detail).toContain('1179x2640');
    expect([...files.keys()]).toEqual(expect.arrayContaining([
      'raw/lockdown.json', 'raw/battery.json', 'raw/tunnels.json', 'raw/ps.json', 'raw/ostrace.json', 'raw/screenshot.png',
      'fixtures/lockdown.json', 'fixtures/battery.json', 'fixtures/tunnels.json', 'fixtures/ps.json', 'fixtures/ostrace.json',
    ]));
  });

  // fixtures/ is what may end up in the (public) repo: it must carry the
  // shape the code depends on and nothing from the phone.
  it('writes fixtures that keep every key and no value', async () => {
    const { io, files } = fakeIo();
    await runDeviceCheck(fakeClient(), io);
    const lockdown = JSON.parse(String(files.get('fixtures/lockdown.json')));
    expect(Object.keys(lockdown)).toEqual(expect.arrayContaining(['ProductType', 'ProductVersion', 'SerialNumber', 'PhoneNumber']));
    expect(new Set(Object.values(lockdown))).toEqual(new Set(['<string>']));
    expect(JSON.parse(String(files.get('fixtures/battery.json')))).toEqual({ BatteryCurrentCapacity: 0, BatteryIsCharging: false });
    expect(JSON.parse(String(files.get('fixtures/version.json')))).toEqual({ version: '<string>' });
    const fixtureText = [...files.entries()].filter(([k]) => k.startsWith('fixtures/')).map(([, v]) => String(v)).join('\n');
    for (const value of ['iPhone15,2', '17.5.1', 'com.example', 'launchd', 'hi']) expect(fixtureText).not.toContain(value);
    expect([...files.keys()].filter((k) => k.endsWith('.png'))).toEqual(['raw/screenshot.png']);
  });

  // The repo is public and these files are meant to become fixtures.
  it('redacts identifiers in every saved file', async () => {
    const { io, files } = fakeIo();
    await runDeviceCheck(fakeClient(), io);
    const text = [...files.entries()].filter(([k]) => !k.endsWith('.png')).map(([, v]) => String(v)).join('\n');
    for (const secret of [UDID, 'F2LXYZ123', '+44 7700 900000', 'aa:bb:cc:dd:ee:ff', "Alex's iPhone"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('iPhone15,2');
  });

  it('flags an output that lacks a key the manager reads', async () => {
    const { io } = fakeIo();
    const client = fakeClient({ batteryValues: vi.fn(async () => ({ BatteryLevel: 80 })) });
    const steps = await runDeviceCheck(client, io);
    const battery = steps.find((s) => s.name === 'battery')!;
    expect(battery.ok).toBe(false);
    expect(battery.detail).toContain('BatteryCurrentCapacity');
  });

  it('flags tunnel JSON whose field names do not parse', async () => {
    const { io } = fakeIo([{ Udid: UDID, addr: 'x' }]);
    const steps = await runDeviceCheck(fakeClient(), io);
    expect(steps.find((s) => s.name.startsWith('tunnel'))).toMatchObject({ ok: false });
  });

  it('skips the tunnel step below iOS 17.4', async () => {
    const { io } = fakeIo();
    const client = fakeClient({ lockdownValues: vi.fn(async () => ({ ProductType: 'iPhone12,1', ProductVersion: '17.2', DeviceName: 'x', BuildVersion: 'y' })) });
    const steps = await runDeviceCheck(client, io);
    expect(steps.find((s) => s.name.startsWith('tunnel'))).toMatchObject({ ok: true, skipped: true });
    expect(io.fetchJson).not.toHaveBeenCalled();
  });

  it('stops after discovery when no device is attached, with what to do', async () => {
    const { io } = fakeIo();
    const steps = await runDeviceCheck(fakeClient({ listUdids: vi.fn(async () => []) }), io);
    expect(steps).toHaveLength(2);
    expect(steps[1]).toMatchObject({ ok: false });
    expect(steps[1].detail).toMatch(/Trust/);
  });

  it('stops after lockdown when the device is not paired, with the remedy', async () => {
    const { io } = fakeIo();
    const client = fakeClient({ lockdownValues: vi.fn(async () => { throw new GoIosError('could not retrieve PairRecord', 'NOT_PAIRED'); }) });
    const steps = await runDeviceCheck(client, io);
    expect(steps).toHaveLength(3);
    expect(steps[2].detail).toMatch(/NOT_PAIRED.*Trust This Computer/);
  });

  it('with --pair, pairs an unpaired device and carries on', async () => {
    const { io } = fakeIo();
    const values = { ProductType: 'iPhone15,2', ProductVersion: '17.5.1', DeviceName: 'x', BuildVersion: 'y' };
    const client = fakeClient({
      lockdownValues: vi.fn()
        .mockRejectedValueOnce(new GoIosError('failed to start new lockdown session: InvalidHostID', 'NOT_PAIRED'))
        .mockResolvedValue(values),
      pair: vi.fn(async () => {}),
    });
    const steps = await runDeviceCheck(client, io, { pair: true });
    expect(client.pair).toHaveBeenCalledWith(UDID);
    expect(steps.find((s) => s.name.startsWith('lockdown'))).toMatchObject({ ok: true });
    expect(steps.length).toBeGreaterThan(3);
  });

  it('without --pair, says how to pair and does not pair', async () => {
    const { io } = fakeIo();
    const client = fakeClient({
      lockdownValues: vi.fn(async () => { throw new GoIosError('InvalidHostID', 'NOT_PAIRED'); }),
      pair: vi.fn(),
    });
    const steps = await runDeviceCheck(client, io);
    expect(client.pair).not.toHaveBeenCalled();
    expect(steps.at(-1)!.detail).toMatch(/Rerun with --pair/);
  });

  it('only mounts the developer image when asked to', async () => {
    const unmounted = (c: any) => { c.listMountedImages = vi.fn(async () => []); return c; };
    const a = unmounted(fakeClient());
    const steps = await runDeviceCheck(a, fakeIo().io);
    expect(steps.find((s) => s.name === 'developer image')).toMatchObject({ ok: false });
    expect(a.mountDeveloperImage).not.toHaveBeenCalled();

    const b = unmounted(fakeClient());
    const steps2 = await runDeviceCheck(b, fakeIo().io, { mount: true, imageDir: '/tmp/img' });
    expect(steps2.find((s) => s.name === 'developer image')).toMatchObject({ ok: true, detail: 'mounted now' });
    expect(b.mountDeveloperImage).toHaveBeenCalledWith(UDID, '/tmp/img');
  });

  it('measures the fast screen stream and stops go-ios afterwards', async () => {
    const { io, files } = fakeIo();
    const client = fakeClient();
    const steps = await runDeviceCheck(client, io, { streamPort: 9555 });
    const s = steps.find((x) => x.name.startsWith('fast screen stream'))!;
    expect(s.ok).toBe(true);
    expect(s.detail).toMatch(/fps over 4 frames, ~2 KiB per frame/);
    expect(client.start).toHaveBeenCalledWith(['screenshot', '--stream', '--port=9555'], expect.objectContaining({ udid: UDID }));
    const proc = await client.start.mock.results[0].value;
    expect(proc.kill).toHaveBeenCalled();
    expect(JSON.parse(String(files.get('fixtures/stream.json')))).toMatchObject({ frames: 0 });
  });

  it('does not hang on a stream that sends nothing', async () => {
    const { io } = fakeIo();
    io.fetch = (async (_u: string, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(c) { init?.signal?.addEventListener('abort', () => c.error(new Error('aborted'))); },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    const steps = await runDeviceCheck(fakeClient(), io, { streamMs: 10 });
    expect(steps.find((x) => x.name.startsWith('fast screen stream'))).toMatchObject({ ok: false, detail: 'only 0 frame(s) in 0.01s' });
  }, 10_000);

  it('says what go-ios logged when the stream server never answers', async () => {
    const { io } = fakeIo();
    io.fetch = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    const client = fakeClient({
      start: vi.fn(async (_args: string[], o: { onLog?: (l: any) => void }) => {
        o.onLog?.({ level: 'WARN', msg: "go-ios agent is not running. You might need to start it", attrs: {}, raw: '' });
        o.onLog?.({ level: 'ERROR', msg: 'failed starting mjpeg', attrs: { err: 'listen tcp 0.0.0.0:9599: bind: An attempt was made to access a socket in a way forbidden' }, raw: '' });
        return { pid: 1, kill: vi.fn(), exited: Promise.resolve({ code: 1, signal: null, error: new GoIosError('failed starting mjpeg', 'UNKNOWN', 1) }) };
      }),
    });
    const steps = await runDeviceCheck(client, io);
    const s = steps.find((x) => x.name.startsWith('fast screen stream'))!;
    expect(s.ok).toBe(false);
    expect(s.detail).toMatch(/go-ios failed starting mjpeg/);
    expect(s.detail).toMatch(/ERROR failed starting mjpeg: listen tcp 0\.0\.0\.0:9599/);
    expect(s.detail).not.toMatch(/agent is not running/);
  });

  it('gives up on a server that accepts but never sends headers, and says so', async () => {
    const { io } = fakeIo();
    io.fetch = ((_u: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { cause: init.signal!.reason })));
    })) as unknown as typeof fetch;
    const started = Date.now();
    const steps = await runDeviceCheck(fakeClient(), io, { streamConnectMs: 300 });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(steps.find((x) => x.name.startsWith('fast screen stream'))!.detail).toMatch(/no response headers within/);
  });

  it('reports the socket error behind a failed connection', async () => {
    const { io } = fakeIo();
    io.fetch = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:9599'), { code: 'ECONNREFUSED' }) }); }) as unknown as typeof fetch;
    const steps = await runDeviceCheck(fakeClient(), io, { streamConnectMs: 300 });
    expect(steps.find((x) => x.name.startsWith('fast screen stream'))!.detail).toMatch(/last attempt: fetch failed: ECONNREFUSED/);
  });

  it('fails the stream step when the server never answers, and still stops go-ios', async () => {
    const { io } = fakeIo();
    io.fetch = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    const client = fakeClient();
    const steps = await runDeviceCheck(client, io, { streamConnectMs: 300 });
    expect(steps.find((x) => x.name.startsWith('fast screen stream'))).toMatchObject({ ok: false });
    expect((await client.start.mock.results[0].value).kill).toHaveBeenCalled();
  });

  it('fails the launch step when go-ios reports no pid', async () => {
    const { io } = fakeIo();
    const steps = await runDeviceCheck(fakeClient({ launch: vi.fn(async () => null) }), io);
    expect(steps.find((s) => s.name.startsWith('launch'))!.ok).toBe(false);
  });
});

describe('helpers', () => {
  // Seen in a real run: an app's plist is keyed by its network-exception
  // domains and entitlement names, which say which apps are installed.
  it('shapeOf collapses keys that are data (domains, entitlements) and keeps field names', () => {
    expect(shapeOf({
      NSAppTransportSecurity: { NSExceptionDomains: { 'img.example-cdn.com': { NSIncludesSubdomains: true } } },
      Entitlements: { 'com.apple.developer.team-identifier': 'X', 'application-identifier': 'Y' },
      CFBundleVersion: '7',
    })).toEqual({
      NSAppTransportSecurity: { NSExceptionDomains: { '<key>': { NSIncludesSubdomains: false } } },
      Entitlements: { '<key>': '<string>' },
      CFBundleVersion: '<string>',
    });
  });

  it('shapeOf with a field list keeps only those fields', () => {
    expect(shapeOf([{ CFBundleIdentifier: 'a', Firebase: true, UniversalLinksUrl: 'u' }], ['CFBundleIdentifier']))
      .toEqual([{ CFBundleIdentifier: '<string>' }]);
  });

  it('the apps fixture holds only the fields DarkRide reads', async () => {
    const { io, files } = fakeIo();
    const client = fakeClient({
      listApps: vi.fn(async () => [{
        CFBundleIdentifier: 'com.bank.app', CFBundleShortVersionString: '1', CFBundleVersion: '2',
        NSAppTransportSecurity: { NSExceptionDomains: { 'gw.bank.example': {} } }, FirebaseAppDelegateProxyEnabled: false,
      }]),
    });
    await runDeviceCheck(client, io);
    const text = String(files.get('fixtures/apps.json'));
    expect(JSON.parse(text)).toEqual([{ CFBundleIdentifier: '<string>', CFBundleShortVersionString: '<string>', CFBundleVersion: '<string>' }]);
    expect(text).not.toMatch(/bank|Firebase|NSAppTransport/);
  });

  it('shapeOf keeps keys and types, trims arrays to three, and drops values', () => {
    expect(shapeOf({ a: 'x', b: 2, c: true, d: null, e: [{ f: 'y' }, 1, 2, 3, 4] }))
      .toEqual({ a: '<string>', b: 0, c: false, d: null, e: [{ f: '<string>' }, 0, 0] });
  });

  it('redact replaces sensitive keys recursively and the udid anywhere', () => {
    expect(redact({ a: { SerialNumber: 'x', path: `/var/${UDID}/y` }, list: [{ PhoneNumber: '1' }] }, UDID))
      .toEqual({ a: { SerialNumber: '<redacted>', path: '/var/<udid>/y' }, list: [{ PhoneNumber: '<redacted>' }] });
  });

  it('missingKeys lists absent keys, and all of them for a non-object', () => {
    expect(missingKeys({ a: 1 }, ['a', 'b'])).toEqual(['b']);
    expect(missingKeys(null, ['a'])).toEqual(['a']);
  });

  it('formatReport tallies pass, fail and skip', () => {
    const r = formatReport([
      { name: 'a', ok: true, ms: 1, detail: 'x|y', files: [] },
      { name: 'b', ok: false, ms: 2, detail: 'bad', files: [] },
      { name: 'c', ok: true, skipped: true, ms: 0, detail: 'n/a', files: [] },
    ], { date: 'd', goIos: '1.3.2', host: 'linux' });
    expect(r).toContain('1 passed, 1 failed, 1 skipped.');
    expect(r).toContain('x\\|y');
  });

  // A detail ending in a backslash (a Windows path) used to escape the cell's closing pipe and shift the columns.
  it('formatReport keeps each step on one row with four cells, whatever the detail holds', () => {
    const details = ['C:\\Users\\x\\', 'a\\|b', 'line one\nline two', 'x|y'];
    const r = formatReport(details.map((detail, i) => ({ name: `s${i}`, ok: true, ms: 1, detail, files: [] })), { date: 'd', goIos: 'v', host: 'h' });
    const rows = r.split('\n').filter((l) => /^\| s\d /.test(l));
    expect(rows).toHaveLength(details.length);
    for (const row of rows) {
      // Column separators are the pipes with an even number of backslashes before them: five for four cells.
      expect(row.match(/(?:^|[^\\])(?:\\\\)*\|/g)).toHaveLength(5);
    }
    expect(tableCell('C:\\dir\\')).toBe('C:\\\\dir\\\\');
    expect(tableCell('a|b\r\nc')).toBe('a\\|b c');
  });
});

describe('device check on iOS 27: pinned image and touch over HID', () => {
  const ios27 = () => ({
    ProductType: 'iPhone14,4', ProductVersion: '27.2.1', DeviceName: 'Phone', BuildVersion: '24B156', SerialNumber: 'X',
  });
  const pinnedImage = vi.fn(async () => '/pinned/ddi-27B52/Restore');
  const hidSession = () => ({
    tap: vi.fn(async () => {}), swipe: vi.fn(async () => {}), press: vi.fn(async () => {}), button: vi.fn(async () => {}),
  });
  const hidWith = (session: ReturnType<typeof hidSession> | Error) => ({
    session: vi.fn(async () => { if (session instanceof Error) throw session; return session; }),
    close: vi.fn(),
    closeAll: vi.fn(),
  });
  const stepNamed = (steps: Awaited<ReturnType<typeof runDeviceCheck>>, prefix: string) => steps.find((x) => x.name.startsWith(prefix))!;

  it('--mount mounts the pinned Xcode 27 image through go-ios, as the server does', async () => {
    const client = fakeClient({
      lockdownValues: vi.fn(async () => ios27()),
      listMountedImages: vi.fn(async () => []),
      mountDeveloperImageAt: vi.fn(async () => 'mounted'),
    });
    const refreshTunnel = vi.fn(async () => {});
    const steps = await runDeviceCheck(client, fakeIo().io, { udid: UDID, mount: true, imageDir: '/imgs', pinnedImage, refreshTunnel });
    expect(stepNamed(steps, 'developer image').ok).toBe(true);
    expect(stepNamed(steps, 'developer image').detail).toMatch(/^mounted the Xcode 27B52 image; its services ready after \d+ ms$/);
    expect(client.waitForRsdServices).toHaveBeenCalledWith(UDID, ['com.apple.instruments.dtservicehub']);
    expect(client.mountDeveloperImageAt).toHaveBeenCalledWith(UDID, '/pinned/ddi-27B52/Restore');
    expect(client.mountDeveloperImage).not.toHaveBeenCalled();
    expect(refreshTunnel).toHaveBeenCalledWith(UDID);
  });

  it('--remount swaps a mounted image for the pinned one, and fails if go-ios keeps the old one', async () => {
    const client = fakeClient({
      lockdownValues: vi.fn(async () => ios27()),
      unmountDeveloperImage: vi.fn(async () => {}),
      mountDeveloperImageAt: vi.fn(async () => 'mounted'),
    });
    let steps = await runDeviceCheck(client, fakeIo().io, { udid: UDID, remount: true, pinnedImage });
    expect(stepNamed(steps, 'developer image').detail).toMatch(/^replaced with the Xcode 27B52 image/);
    expect(client.unmountDeveloperImage).toHaveBeenCalled();
    client.mountDeveloperImageAt.mockResolvedValue('already-mounted');
    steps = await runDeviceCheck(client, fakeIo().io, { udid: UDID, remount: true, pinnedImage });
    expect(stepNamed(steps, 'developer image')).toMatchObject({ ok: false });
    expect(stepNamed(steps, 'developer image').detail).toMatch(/restart the phone/);
  });

  it('fails the image step when the services never appear after the swap', async () => {
    const client = fakeClient({
      lockdownValues: vi.fn(async () => ios27()),
      unmountDeveloperImage: vi.fn(async () => {}),
      mountDeveloperImageAt: vi.fn(async () => 'mounted'),
      waitForRsdServices: vi.fn(async () => false),
    });
    const steps = await runDeviceCheck(client, fakeIo().io, { udid: UDID, remount: true, pinnedImage });
    expect(stepNamed(steps, 'developer image')).toMatchObject({ ok: false });
    expect(stepNamed(steps, 'developer image').detail).toMatch(/dtservicehub did not appear/);
  });

  it('leaves older iOS on go-ios\'s own image', async () => {
    const client = fakeClient({ listMountedImages: vi.fn(async () => []), mountDeveloperImageAt: vi.fn() });
    await runDeviceCheck(client, fakeIo().io, { udid: UDID, mount: true, imageDir: '/imgs', pinnedImage });
    expect(client.mountDeveloperImage).toHaveBeenCalledWith(UDID, '/imgs');
    expect(client.mountDeveloperImageAt).not.toHaveBeenCalled();
  });

  it('--hid swipes home from Settings and passes when the screen changed', async () => {
    const shots = [Buffer.concat([PNG, Buffer.from('settings')]), Buffer.concat([PNG, Buffer.from('home')])];
    const client = fakeClient({ lockdownValues: vi.fn(async () => ios27()), screenshot: vi.fn(async () => shots.shift() ?? PNG) });
    const session = hidSession();
    const hid = hidWith(session);
    const { io, files } = fakeIo();
    const steps = await runDeviceCheck(client, io, { udid: UDID, hid });
    const s = stepNamed(steps, 'touch over HID');
    expect(s.ok).toBe(true);
    expect(s.detail).toMatch(/screen changed/);
    expect(session.swipe).toHaveBeenCalledWith(0.5, 0.995, 0.5, 0.45, 300, 'bottom');
    expect(session.button).toHaveBeenCalledWith('home');
    expect(hid.close).toHaveBeenCalledWith(UDID);
    expect(files.has('raw/hid-before.png')).toBe(true);
  });

  it('--hid fails when the screen did not change (display asleep)', async () => {
    const client = fakeClient({ lockdownValues: vi.fn(async () => ios27()) });
    const steps = await runDeviceCheck(client, fakeIo().io, { udid: UDID, hid: hidWith(hidSession()) });
    expect(stepNamed(steps, 'touch over HID')).toMatchObject({ ok: false });
    expect(stepNamed(steps, 'touch over HID').detail).toMatch(/asleep/);
  });

  it('--hid reports why the helper could not start', async () => {
    const client = fakeClient({ lockdownValues: vi.fn(async () => ios27()) });
    const steps = await runDeviceCheck(client, fakeIo().io, { udid: UDID, hid: hidWith(new Error('the device does not offer com.apple.coredevice.hid.indigo')) });
    expect(stepNamed(steps, 'touch over HID').detail).toMatch(/hid\.indigo/);
  });

  it('--hid is skipped below iOS 27', async () => {
    const hid = hidWith(hidSession());
    const steps = await runDeviceCheck(fakeClient(), fakeIo().io, { udid: UDID, hid });
    expect(stepNamed(steps, 'touch over HID')).toMatchObject({ ok: true });
    expect(stepNamed(steps, 'touch over HID').detail).toMatch(/skipped/);
    expect(hid.session).not.toHaveBeenCalled();
  });
});
