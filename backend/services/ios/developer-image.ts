import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { createLoggers } from '../../logs';
import { GoIosError } from './go-ios-errors';

const { log } = createLoggers('ios-developer-image');

/**
 * The developer disk image DarkRide mounts on iOS 27 and later.
 *
 * go-ios `image auto` (v1.3.2 and main at ce32dae) always mounts one pinned
 * image, ddi-17E5179g, from the Xcode 26.4 era, whatever iOS the phone runs.
 * That image lacks the CoreDevice HID services, so touch over HID fails with
 * "service 'com.apple.coredevice.hid.indigo' is not available in RSD". Xcode
 * 27's image provides them: on an iPhone 13 mini on iOS 27.2.1 the RSD list
 * went from 76 to 85 services, including hid.indigo (2026-12-02).
 *
 * The files come from doronz88/DeveloperDiskImage (MIT), a public mirror of
 * the images Xcode ships, pinned by commit and checked by sha256. This is the
 * personalized layout, which go-ios v1.3.2's `image mount --path` takes:
 * Apple signs it per device on every mount, so the files themselves are the
 * same for every phone.
 */
export const XCODE27_IMAGE = {
  build: '27B52',
  repo: 'doronz88/DeveloperDiskImage',
  commit: 'dcec53989fa57695c2b3d3e11c2585f4735b2fef',
  dir: 'PersonalizedImages/Xcode_iOS_DDI_Personalized',
  files: [
    { name: 'BuildManifest.plist', size: 800_656, sha256: '3c4eee2be4a0a853044dc32dbbd62699302b1dfd317aaf4f1cf36368b7639bb0' },
    { name: 'Image.dmg', size: 17_084_416, sha256: '0de55b0ccde9d5790c9c9f4e1a413225443fce7ea75acb503aca11e7d8156646' },
    { name: 'Image.dmg.trustcache', size: 1_851, sha256: 'f0fb56da2829f69b8aae113584349635738e68d77c82a726ed72040890f16bf4' },
  ],
} as const;

/**
 * The developer image's instruments service (process list, launch, screenshots):
 * what to wait for after a mount before using the image.
 */
export const INSTRUMENTS_SERVICE = 'com.apple.instruments.dtservicehub';

/** The first iOS major version that needs the pinned image (for touch over HID). */
export const PINNED_IMAGE_MIN_IOS = 27;

export function iosMajor(version: string | null | undefined): number | null {
  const m = /^(\d+)/.exec(version ?? '');
  return m ? Number(m[1]) : null;
}

/** Whether DarkRide mounts the pinned image instead of letting go-ios pick one. */
export function usesPinnedImage(version: string | null | undefined): boolean {
  const major = iosMajor(version);
  return major !== null && major >= PINNED_IMAGE_MIN_IOS;
}

export function imageFileUrl(name: string): string {
  return `https://raw.githubusercontent.com/${XCODE27_IMAGE.repo}/${XCODE27_IMAGE.commit}/${XCODE27_IMAGE.dir}/${name}`;
}

const sha256File = (file: string): string => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/**
 * The pinned image's `Restore` directory under `baseDir`, downloading and
 * verifying any file that is missing or wrong. Keep `baseDir` apart from the
 * folder `image auto` uses: go-ios picks any image it finds there by layout.
 */
export async function ensurePinnedImage(baseDir: string, fetchFn: typeof fetch = fetch): Promise<string> {
  const restore = path.join(baseDir, `ddi-${XCODE27_IMAGE.build}`, 'Restore');
  fs.mkdirSync(restore, { recursive: true });
  for (const f of XCODE27_IMAGE.files) {
    const target = path.join(restore, f.name);
    if (fs.existsSync(target) && fs.statSync(target).size === f.size && sha256File(target) === f.sha256) continue;

    const url = imageFileUrl(f.name);
    log(`Downloading the Xcode ${XCODE27_IMAGE.build} developer image: ${f.name}`);
    let res: Response;
    try {
      res = await fetchFn(url, { redirect: 'follow' });
    } catch (err: any) {
      throw new GoIosError(`Could not download ${url}: ${err?.message ?? err}`, 'DEV_IMAGE_REQUIRED');
    }
    if (!res.ok) throw new GoIosError(`Could not download ${url}: HTTP ${res.status}`, 'DEV_IMAGE_REQUIRED');
    const bytes = Buffer.from(await res.arrayBuffer());
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== f.sha256) {
      throw new GoIosError(
        `The developer image file ${f.name} failed its integrity check (sha256 ${digest}, expected ${f.sha256}). Refusing to mount it.`,
        'DEV_IMAGE_REQUIRED',
      );
    }
    const tmp = `${target}.partial`;
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, target);
  }
  return restore;
}
