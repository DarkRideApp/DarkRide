import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import AdmZip from 'adm-zip';
import { resolveGoIosBinary, GO_IOS_ASSETS, GO_IOS_VERSION, releaseUrl } from './go-ios-binary';

function makeZip(entries: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(entries)) zip.addFile(name, Buffer.from(content));
  return zip.toBuffer();
}

function sha(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function fakeFetch(body: Buffer, status = 200) {
  const urls: string[] = [];
  const fn = (async (url: string) => {
    urls.push(String(url));
    return new Response(status === 200 ? body : null, { status });
  }) as unknown as typeof fetch;
  return { fn, urls };
}

describe('resolveGoIosBinary', () => {
  let dir: string;
  const savedOverride = process.env.GO_IOS_PATH;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goios-bin-'));
    delete process.env.GO_IOS_PATH;
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    if (savedOverride === undefined) delete process.env.GO_IOS_PATH; else process.env.GO_IOS_PATH = savedOverride;
  });

  const assetsFor = (zip: Buffer) => ({ win32: { asset: 'go-ios-win.zip', sha256: sha(zip), binaryNames: ['ios.exe'] } });

  it('pins a sha256 for every supported platform', () => {
    for (const platform of ['win32', 'linux', 'darwin']) {
      expect(GO_IOS_ASSETS[platform].sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('downloads, verifies and extracts the binary', async () => {
    const zip = makeZip({ 'ios.exe': 'MZ-fake-binary' });
    const { fn, urls } = fakeFetch(zip);
    const bin = await resolveGoIosBinary({ dir, platform: 'win32', fetchFn: fn, assets: assetsFor(zip) });
    expect(bin).toBe(path.join(dir, GO_IOS_VERSION, 'ios.exe'));
    expect(fs.readFileSync(bin, 'utf8')).toBe('MZ-fake-binary');
    expect(urls).toEqual([releaseUrl(GO_IOS_VERSION, 'go-ios-win.zip')]);
    expect(fs.existsSync(`${bin}.partial`)).toBe(false);
  });

  it('finds the binary even when the zip nests it in a folder', async () => {
    const zip = makeZip({ 'release/ios.exe': 'nested' });
    const bin = await resolveGoIosBinary({ dir, platform: 'win32', fetchFn: fakeFetch(zip).fn, assets: assetsFor(zip) });
    expect(fs.readFileSync(bin, 'utf8')).toBe('nested');
  });

  it('does not download again once installed', async () => {
    const zip = makeZip({ 'ios.exe': 'x' });
    const { fn, urls } = fakeFetch(zip);
    const opts = { dir, platform: 'win32' as const, fetchFn: fn, assets: assetsFor(zip) };
    await resolveGoIosBinary(opts);
    await resolveGoIosBinary(opts);
    expect(urls).toHaveLength(1);
  });

  it('refuses a download whose checksum does not match', async () => {
    const real = makeZip({ 'ios.exe': 'real' });
    const tampered = makeZip({ 'ios.exe': 'evil' });
    await expect(
      resolveGoIosBinary({ dir, platform: 'win32', fetchFn: fakeFetch(tampered).fn, assets: assetsFor(real) }),
    ).rejects.toThrow(/integrity check/);
    expect(fs.existsSync(path.join(dir, GO_IOS_VERSION, 'ios.exe'))).toBe(false);
  });

  it('fails clearly when the archive lacks the binary', async () => {
    const zip = makeZip({ 'readme.txt': 'hi' });
    await expect(
      resolveGoIosBinary({ dir, platform: 'win32', fetchFn: fakeFetch(zip).fn, assets: assetsFor(zip) }),
    ).rejects.toThrow(/did not contain ios\.exe/);
  });

  it('fails clearly on an HTTP error and on a network error', async () => {
    const zip = makeZip({ 'ios.exe': 'x' });
    await expect(
      resolveGoIosBinary({ dir, platform: 'win32', fetchFn: fakeFetch(zip, 404).fn, assets: assetsFor(zip) }),
    ).rejects.toThrow(/HTTP 404/);
    const offline = (async () => { throw new Error('getaddrinfo ENOTFOUND'); }) as unknown as typeof fetch;
    await expect(
      resolveGoIosBinary({ dir, platform: 'win32', fetchFn: offline, assets: assetsFor(zip) }),
    ).rejects.toThrow(/ENOTFOUND/);
  });

  it('honours GO_IOS_PATH without downloading', async () => {
    const custom = path.join(dir, 'my-ios');
    fs.writeFileSync(custom, 'x');
    process.env.GO_IOS_PATH = custom;
    const { fn, urls } = fakeFetch(Buffer.alloc(0));
    expect(await resolveGoIosBinary({ dir, fetchFn: fn })).toBe(custom);
    expect(urls).toHaveLength(0);
  });

  it('rejects a GO_IOS_PATH that does not exist', async () => {
    process.env.GO_IOS_PATH = path.join(dir, 'missing');
    await expect(resolveGoIosBinary({ dir })).rejects.toThrow(/missing file/);
  });

  it('reports an unsupported platform', async () => {
    await expect(resolveGoIosBinary({ dir, platform: 'freebsd' })).rejects.toThrow(/No go-ios build/);
  });
});
