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
    expect(await t.status('U1')).toEqual({
      enabled: true,
      port: TUNNEL_PORT_MIN,
      endpoint: `192.168.1.10:${TUNNEL_PORT_MIN}`,
      currentEndpoint: `192.168.1.10:${TUNNEL_PORT_MIN}`,
      endpointChanged: false,
      pushedAt: '2026-12-02T12:00:00.000Z',
      profileInstalled: true,
      wireguardAppInstalled: true,
      passthroughRunning: true,
      capturing: false,
      lastTrafficAt: '2026-12-02T12:05:00.000Z',
    });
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

  it('restores every set-up phone\'s pass-through after a restart', async () => {
    await make().enable('U1');
    await make().enable('U2');
    proxy.enablePassthrough.mockClear();
    proxy.enablePassthrough.mockRejectedValueOnce(new Error('port busy'));
    await make().restore();
    expect(proxy.enablePassthrough.mock.calls).toEqual([['U1', TUNNEL_PORT_MIN], ['U2', TUNNEL_PORT_MIN + 1]]);
  });

  it('disables: stops the pass-through, frees the port and removes the profile, or says to remove it by hand', async () => {
    const t = make();
    await t.enable('U1');
    expect(await t.disable('U1')).toEqual({ profileRemoved: true });
    expect(proxy.disablePassthrough).toHaveBeenCalledWith('U1');
    expect(device.removeProfile).toHaveBeenCalledWith('U1', captureProfileIdentifier('U1'));
    expect(t.isEnabled('U1')).toBe(false);
    await t.enable('U1');
    device.removeProfile.mockRejectedValueOnce(new Error('removal not allowed'));
    expect(await t.disable('U1')).toEqual({ profileRemoved: false, detail: 'removal not allowed' });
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
});
