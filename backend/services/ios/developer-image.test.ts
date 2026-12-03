import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { XCODE27_IMAGE, ensurePinnedImage, imageFileUrl, iosMajor, usesPinnedImage } from './developer-image';

describe('which image a device gets', () => {
  it('pins the Xcode 27 image from iOS 27 on, and leaves older devices to go-ios', () => {
    expect(usesPinnedImage('27.2.1')).toBe(true);
    expect(usesPinnedImage('28.0')).toBe(true);
    expect(usesPinnedImage('26.4.1')).toBe(false);
    expect(usesPinnedImage('17.4')).toBe(false);
    expect(usesPinnedImage(null)).toBe(false);
    expect(iosMajor('27.2.1')).toBe(27);
    expect(iosMajor('x')).toBeNull();
  });

  it('pins the mirror by commit, never a branch', () => {
    expect(XCODE27_IMAGE.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(imageFileUrl('Image.dmg')).toBe(
      `https://raw.githubusercontent.com/doronz88/DeveloperDiskImage/${XCODE27_IMAGE.commit}/PersonalizedImages/Xcode_iOS_DDI_Personalized/Image.dmg`,
    );
    for (const f of XCODE27_IMAGE.files) expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('ensurePinnedImage', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ddi-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Small stand-in files with their hashes, in place of the 17 MB image.
  const fakeFiles = XCODE27_IMAGE.files.map((f) => ({ name: f.name, body: Buffer.from(`fake ${f.name}`) }));
  const withFakePins = () => {
    const saved = XCODE27_IMAGE.files.map((f) => ({ ...f }));
    (XCODE27_IMAGE as any).files = fakeFiles.map((f) => ({
      name: f.name, size: f.body.length, sha256: createHash('sha256').update(f.body).digest('hex'),
    }));
    return () => { (XCODE27_IMAGE as any).files = saved; };
  };
  const fetchOk = () => vi.fn(async (url: string) => {
    const f = fakeFiles.find((x) => url.endsWith(`/${x.name}`))!;
    return new Response(f.body);
  });

  it('downloads each file into Restore once, then reuses it', async () => {
    const restore = withFakePins();
    try {
      const fetchFn = fetchOk();
      const out = await ensurePinnedImage(dir, fetchFn as any);
      expect(out).toBe(path.join(dir, `ddi-${XCODE27_IMAGE.build}`, 'Restore'));
      expect(fs.readdirSync(out).sort()).toEqual(fakeFiles.map((f) => f.name).sort());
      expect(fetchFn).toHaveBeenCalledTimes(3);
      await ensurePinnedImage(dir, fetchFn as any);
      expect(fetchFn).toHaveBeenCalledTimes(3);
    } finally { restore(); }
  });

  it('replaces a corrupted file', async () => {
    const restore = withFakePins();
    try {
      const fetchFn = fetchOk();
      const out = await ensurePinnedImage(dir, fetchFn as any);
      fs.writeFileSync(path.join(out, 'Image.dmg'), 'xxxxxxxxxxxxxx');
      await ensurePinnedImage(dir, fetchFn as any);
      expect(fetchFn).toHaveBeenCalledTimes(4);
      expect(fs.readFileSync(path.join(out, 'Image.dmg'), 'utf8')).toBe('fake Image.dmg');
    } finally { restore(); }
  });

  it('refuses a download whose hash does not match, leaving nothing behind', async () => {
    const restore = withFakePins();
    try {
      const fetchFn = vi.fn(async () => new Response('tampered'));
      await expect(ensurePinnedImage(dir, fetchFn as any)).rejects.toThrow(/integrity check/);
      const out = path.join(dir, `ddi-${XCODE27_IMAGE.build}`, 'Restore');
      expect(fs.readdirSync(out)).toEqual([]);
    } finally { restore(); }
  });
});
