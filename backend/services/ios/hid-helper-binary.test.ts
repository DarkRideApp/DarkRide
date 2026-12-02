import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { GO_TARGETS, HID_HELPER_RELEASE_SHA256, goTarget, helperFileName, helperInstallPath, helperReleaseUrl, resolveHidHelper, HID_HELPER_VERSION } from './hid-helper-binary';

describe('resolveHidHelper', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'hid-')); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('maps Node platforms to the Go builds', () => {
    expect(goTarget('win32', 'x64')).toBe('windows-amd64');
    expect(goTarget('linux', 'arm64')).toBe('linux-arm64');
    expect(goTarget('linux', 'ia32')).toBeNull();
    expect(helperFileName('win32')).toBe('darkride-ios-hid.exe');
    expect(helperReleaseUrl('0.1.0', 'windows-amd64', 'win32'))
      .toBe('https://github.com/DarkRideApp/DarkRide/releases/download/ios-hid-v0.1.0/darkride-ios-hid-windows-amd64.exe');
  });

  it('prefers IOS_HID_HELPER_PATH, and refuses one that is missing', async () => {
    const file = path.join(root, 'h');
    fs.writeFileSync(file, '');
    expect(await resolveHidHelper({ env: { IOS_HID_HELPER_PATH: file }, dataRoot: root })).toBe(file);
    await expect(resolveHidHelper({ env: { IOS_HID_HELPER_PATH: path.join(root, 'nope') }, dataRoot: root }))
      .rejects.toMatchObject({ code: 'HELPER_MISSING' });
  });

  it('finds a local build of this version', async () => {
    const p = helperInstallPath({ dataRoot: root, platform: 'linux', arch: 'x64' })!;
    expect(p).toBe(path.join(root, 'ios-hid', HID_HELPER_VERSION, 'linux-amd64', 'darkride-ios-hid'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '');
    expect(await resolveHidHelper({ env: {}, dataRoot: root, platform: 'linux', arch: 'x64' })).toBe(p);
  });

  it('says how to build it when there is no build and no release', async () => {
    const err = await resolveHidHelper({ env: {}, dataRoot: root, platform: 'linux', arch: 'x64', sha256: {} }).catch((e) => e);
    expect(err.code).toBe('HELPER_MISSING');
    expect(err.message).toMatch(/npm run ios:hid:build/);
  });

  it('downloads a pinned release and checks its hash', async () => {
    const body = Buffer.from('binary');
    const sha = createHash('sha256').update(body).digest('hex');
    const fetchFn = vi.fn(async () => new Response(body));
    const out = await resolveHidHelper({ env: {}, dataRoot: root, platform: 'linux', arch: 'x64', sha256: { 'linux-amd64': sha }, fetchFn: fetchFn as any });
    expect(fs.readFileSync(out, 'utf8')).toBe('binary');
    const bad = vi.fn(async () => new Response('other'));
    fs.rmSync(out);
    await expect(resolveHidHelper({ env: {}, dataRoot: root, platform: 'linux', arch: 'x64', sha256: { 'linux-amd64': sha }, fetchFn: bad as any }))
      .rejects.toThrow(/integrity check/);
    expect(fs.existsSync(out)).toBe(false);
  });

  it('pins a release hash for every build the server can download', () => {
    const targets = Object.values(GO_TARGETS).flatMap((byArch) => Object.values(byArch)).sort();
    expect(Object.keys(HID_HELPER_RELEASE_SHA256).sort()).toEqual(targets);
    for (const sha of Object.values(HID_HELPER_RELEASE_SHA256)) expect(sha).toMatch(/^[0-9a-f]{64}$/);
  });
});
