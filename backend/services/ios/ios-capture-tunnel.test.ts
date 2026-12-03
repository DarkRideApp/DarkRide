import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as schema from '../../db/schema';
import { createTestDb } from '../../test-utils/create-test-db';
import type { AppDatabase } from '../../db/index';
import { IosCaptureTunnel, TUNNEL_PORT_MIN, tunnelWgQuickConfig } from './ios-capture-tunnel';
import { captureProfileIdentifier } from './capture-profile';

const CA = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIU\n-----END CERTIFICATE-----\n';
const KEYS = { clientPrivateKey: 'Y2xpZW50', serverPublicKey: 'c2VydmVy', clientAddress: '10.0.0.2/32' };

describe('IosCaptureTunnel', () => {
  let db: AppDatabase;
  let scratch: string;
  let pushed: string[];
  let device: any;
  let proxy: any;
  let hostIp: string;

  const make = () => new IosCaptureTunnel(db, device, proxy, {
    keys: () => KEYS, hostIp: () => hostIp, caPem: () => CA, scratchDir: scratch, now: () => new Date('2026-12-02T12:00:00Z'),
  });

  beforeEach(() => {
    db = createTestDb();
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-'));
    pushed = [];
    hostIp = '192.168.1.10';
    device = {
      addProfile: vi.fn(async (_u: string, file: string) => { pushed.push(fs.readFileSync(file, 'utf8')); }),
      listProfiles: vi.fn(async () => []),
      removeProfile: vi.fn(async () => {}),
      userAppIds: vi.fn(async () => []),
    };
    proxy = {
      reservePassthrough: vi.fn(),
      enablePassthrough: vi.fn(async () => {}),
      disablePassthrough: vi.fn(async () => {}),
      isPassthroughRunning: vi.fn(() => true),
      isCapturing: vi.fn(() => false),
      lastClientActivity: vi.fn(() => undefined),
    };
  });

  it('gives a phone its own port, starts its pass-through and sends the profile', async () => {
    const t = make();
    const r = await t.enable('U1');
    expect(r).toEqual({ port: TUNNEL_PORT_MIN, endpoint: `192.168.1.10:${TUNNEL_PORT_MIN}`, profileIdentifier: captureProfileIdentifier('U1') });
    expect(proxy.enablePassthrough).toHaveBeenCalledWith('U1', TUNNEL_PORT_MIN);
    expect(pushed[0]).toContain('com.wireguard.ios');
    expect(pushed[0]).toContain(`Endpoint = 192.168.1.10:${TUNNEL_PORT_MIN}`);
    expect(t.isEnabled('U1')).toBe(true);
  });

  // The profile carries the tunnel's private key.
  it('deletes the profile file after the push, even when the push fails', async () => {
    await make().enable('U1');
    expect(fs.readdirSync(scratch)).toEqual([]);
    device.addProfile.mockRejectedValueOnce(new Error('device locked'));
    await expect(make().enable('U2')).rejects.toThrow(/device locked/);
    expect(fs.readdirSync(scratch)).toEqual([]);
    expect(make().isEnabled('U2')).toBe(false);
  });

  it('keeps a phone on its port when it is pushed again, and gives the next phone the next port', async () => {
    const t = make();
    await t.enable('U1');
    await t.enable('U2');
    await t.enable('U1');
    expect(proxy.enablePassthrough.mock.calls).toEqual([['U1', TUNNEL_PORT_MIN], ['U2', TUNNEL_PORT_MIN + 1], ['U1', TUNNEL_PORT_MIN]]);
  });

  it('points the phone at the host setting when one is set', async () => {
    db.insert(schema.settings).values({ key: 'ios_capture_host', value: 'darkride.lan' }).run();
    expect((await make().enable('U1')).endpoint).toBe(`darkride.lan:${TUNNEL_PORT_MIN}`);
  });

  it('reports each setup step it can see on the phone', async () => {
    const t = make();
    expect(await t.status('U1')).toMatchObject({ enabled: false, port: null, profileInstalled: false, wireguardAppInstalled: false });
    await t.enable('U1');
    device.listProfiles.mockResolvedValue([{ Identifier: captureProfileIdentifier('U1') }]);
    device.userAppIds.mockResolvedValue(['com.example', 'com.wireguard.ios']);
    proxy.lastClientActivity.mockReturnValue(Date.parse('2026-12-02T12:05:00Z'));
    expect(await t.status('U1', { refresh: true })).toEqual({
      enabled: true,
      port: TUNNEL_PORT_MIN,
      endpoint: `192.168.1.10:${TUNNEL_PORT_MIN}`,
      currentEndpoint: `192.168.1.10:${TUNNEL_PORT_MIN}`,
      endpointChanged: false,
      pushedAt: '2026-12-02T12:00:00.000Z',
      connectedAt: '2026-12-02T12:05:00.000Z',
      profileInstalled: true,
      wireguardAppInstalled: true,
      passthroughRunning: true,
      capturing: false,
      lastTrafficAt: '2026-12-02T12:05:00.000Z',
      certificateName: null, // the test CA is not a parseable certificate
      checkedAt: '2026-12-02T12:00:00.000Z',
    });
  });

  it('reuses what the phone said for a minute, so polling does not run go-ios each time', async () => {
    const t = make();
    await t.status('U1');
    await t.status('U1');
    expect(device.listProfiles).toHaveBeenCalledTimes(1);
    await t.status('U1', { refresh: true });
    expect(device.listProfiles).toHaveBeenCalledTimes(2);
  });

  it('names the certificate the way the phone lists it', async () => {
    const { certificateCommonName } = await import('./ios-capture-tunnel');
    const { execFileSync } = await import('child_process');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-'));
    try {
      execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
        '-subj', '/CN=mitmproxy/O=mitmproxy', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
    } catch {
      return; // no openssl here
    }
    expect(certificateCommonName(fs.readFileSync(path.join(dir, 'c.pem'), 'utf8'))).toBe('mitmproxy');
    expect(certificateCommonName('garbage')).toBeNull();
  });

  it('warns when the machine moved since the profile was pushed', async () => {
    const t = make();
    await t.enable('U1');
    hostIp = '192.168.1.99';
    expect(await t.status('U1')).toMatchObject({ endpointChanged: true, endpoint: `192.168.1.10:${TUNNEL_PORT_MIN}`, currentEndpoint: `192.168.1.99:${TUNNEL_PORT_MIN}` });
  });

  it('reports unknown, not false, when the phone cannot be asked', async () => {
    device.listProfiles.mockRejectedValue(new Error('not paired'));
    device.userAppIds.mockRejectedValue(new Error('not paired'));
    expect(await make().status('U1')).toMatchObject({ profileInstalled: null, wireguardAppInstalled: null });
  });

  it('restores every set-up phone\'s pass-through after a restart, reserving every port first', async () => {
    await make().enable('U1');
    await make().enable('U2');
    proxy.enablePassthrough.mockClear();
    const order: string[] = [];
    proxy.reservePassthrough.mockImplementation((u: string) => order.push(`reserve ${u}`));
    proxy.enablePassthrough.mockImplementation(async (u: string) => {
      order.push(`start ${u}`);
      if (u === 'U1') throw new Error('port busy');
    });
    await make().restore();
    expect(order).toEqual(['reserve U1', 'reserve U2', 'start U1', 'start U2']);
  });

  it('rolls back a first push that fails: no pass-through left holding a port', async () => {
    device.addProfile.mockRejectedValueOnce(new Error('device locked'));
    await expect(make().enable('U1')).rejects.toThrow(/device locked/);
    expect(proxy.disablePassthrough).toHaveBeenCalledWith('U1');
    // A failed re-push keeps a working setup.
    await make().enable('U2');
    device.addProfile.mockRejectedValueOnce(new Error('device locked'));
    await expect(make().enable('U2')).rejects.toThrow();
    expect(proxy.disablePassthrough).not.toHaveBeenCalledWith('U2');
    expect(make().isEnabled('U2')).toBe(true);
  });

  it('disables: removes the profile first, then stops the pass-through and frees the port', async () => {
    const t = make();
    await t.enable('U1');
    device.listProfiles.mockResolvedValue([{ Identifier: captureProfileIdentifier('U1') }]);
    expect(await t.disable('U1')).toEqual({ disabled: true, profileRemoved: true });
    expect(device.removeProfile).toHaveBeenCalledWith('U1', captureProfileIdentifier('U1'));
    expect(proxy.disablePassthrough).toHaveBeenCalledWith('U1');
    expect(t.isEnabled('U1')).toBe(false);
  });

  // Stopping the tunnel with the profile still on the phone would leave it with no internet.
  it('keeps the tunnel up when the profile cannot be removed, unless forced', async () => {
    const t = make();
    await t.enable('U1');
    device.listProfiles.mockResolvedValue([{ Identifier: captureProfileIdentifier('U1') }]);
    device.removeProfile.mockRejectedValue(new Error('removal not allowed'));
    expect(await t.disable('U1')).toEqual({ disabled: false, profileRemoved: false, detail: 'removal not allowed' });
    expect(proxy.disablePassthrough).not.toHaveBeenCalled();
    expect(t.isEnabled('U1')).toBe(true);
    expect(await t.disable('U1', { force: true })).toEqual({ disabled: true, profileRemoved: false, detail: 'removal not allowed' });
    expect(t.isEnabled('U1')).toBe(false);
  });

  it('serves the pushed profile for download, and refuses before setup or before mitmproxy has made its CA', async () => {
    const t = make();
    expect(() => t.profileFor('U1')).toThrow(/not set up/);
    await t.enable('U1');
    expect(t.profileFor('U1')).toBe(pushed[0]);
    const noCa = new IosCaptureTunnel(db, device, proxy, { keys: () => KEYS, hostIp: () => hostIp, caPem: () => null, scratchDir: scratch });
    await expect(noCa.enable('U3')).rejects.toThrow(/certificate does not exist yet/);
  });

  it('writes the same tunnel config the QR code path uses, with the pinned endpoint', () => {
    expect(tunnelWgQuickConfig(KEYS, 'h:1')).toBe([
      '[Interface]', 'PrivateKey = Y2xpZW50', 'Address = 10.0.0.2/32', 'DNS = 1.1.1.1, 8.8.8.8', '',
      '[Peer]', 'PublicKey = c2VydmVy', 'Endpoint = h:1', 'AllowedIPs = 0.0.0.0/0', 'PersistentKeepalive = 25',
    ].join('\n'));
  });

  // Review: two pushes at once both read the records before either saved, got the same port, and one record was lost.
  it('gives two phones pushed at the same time different ports, and keeps both', async () => {
    let release!: () => void;
    device.addProfile.mockImplementationOnce(async () => { await new Promise<void>((r) => { release = r; }); });
    const t = make();
    const a = t.enable('U1');
    const b = t.enable('U2');
    await new Promise((r) => setTimeout(r, 10));
    release();
    expect((await a).port).toBe(TUNNEL_PORT_MIN);
    expect((await b).port).toBe(TUNNEL_PORT_MIN + 1);
    expect(t.isEnabled('U1') && t.isEnabled('U2')).toBe(true);
  });

  // Review: enablePassthrough was outside the rollback, so its port and endless retries outlived a failed first push.
  it('rolls back a first push whose pass-through does not start', async () => {
    proxy.enablePassthrough.mockRejectedValueOnce(new Error('no READY in 30 s'));
    await expect(make().enable('U1')).rejects.toThrow(/no READY/);
    expect(proxy.disablePassthrough).toHaveBeenCalledWith('U1');
    expect(device.addProfile).not.toHaveBeenCalled();
    expect(make().isEnabled('U1')).toBe(false);
  });

  it('turns off a phone whose profile was sent but never installed, without trying to remove it', async () => {
    const t = make();
    await t.enable('U1');
    device.listProfiles.mockResolvedValue([]);
    expect(await t.disable('U1')).toEqual({ disabled: true, profileRemoved: true });
    expect(device.removeProfile).not.toHaveBeenCalled();
  });

  it('still tries the removal when the phone cannot list its profiles', async () => {
    const t = make();
    await t.enable('U1');
    device.listProfiles.mockRejectedValue(new Error('not paired'));
    await t.disable('U1');
    expect(device.removeProfile).toHaveBeenCalled();
  });

  // Review: a hung go-ios plus polling started a new pair of commands on every poll.
  it('shares a phone check that is still running instead of starting another', async () => {
    let release!: (v: unknown[]) => void;
    device.listProfiles.mockImplementation(() => new Promise((r) => { release = r; }));
    const t = make();
    const first = t.status('U1');
    const second = t.status('U1', { refresh: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(device.listProfiles).toHaveBeenCalledTimes(1);
    release([]);
    await Promise.all([first, second]);
  });

  it('still reports status when every port is taken', async () => {
    const taken: Record<string, unknown> = {};
    for (let p = TUNNEL_PORT_MIN; p <= 51899; p++) taken[`D${p}`] = { port: p, endpoint: `h:${p}`, pushedAt: '2026-12-01T00:00:00Z' };
    db.insert(schema.settings).values({ key: 'ios_capture_tunnels', value: JSON.stringify(taken) }).run();
    expect(await make().status('NEW')).toMatchObject({ enabled: false, port: null });
    await expect(make().enable('NEW')).rejects.toThrow(/No free port/);
  });

  it('deletes profile files a crash left behind when it restores', async () => {
    fs.writeFileSync(path.join(scratch, 'app.darkride.capture.abc.mobileconfig'), 'secret');
    fs.writeFileSync(path.join(scratch, 'keep.txt'), 'x');
    await make().restore();
    expect(fs.readdirSync(scratch)).toEqual(['keep.txt']);
  });

  // The one-time "open WireGuard" step stays done once the tunnel has carried traffic, after it goes quiet or the server restarts.
  it('remembers the first traffic after a push', async () => {
    const t = make();
    await t.enable('U1');
    expect((await t.status('U1')).connectedAt).toBeNull();
    proxy.lastClientActivity.mockReturnValue(Date.parse('2026-12-02T12:05:00Z'));
    await t.status('U1');
    await new Promise((r) => setTimeout(r, 0));
    proxy.lastClientActivity.mockReturnValue(undefined);
    expect((await make().status('U1')).connectedAt).toBe('2026-12-02T12:05:00.000Z');
    // A new push starts the step again.
    await t.enable('U1');
    expect((await t.status('U1')).connectedAt).toBeNull();
  });

  it('ignores traffic for a phone that is not set up (a QR-code capture reports it too)', async () => {
    proxy.lastClientActivity.mockReturnValue(Date.parse('2026-12-02T12:05:00Z'));
    expect(await make().status('U1')).toMatchObject({ lastTrafficAt: null, connectedAt: null });
  });
});
