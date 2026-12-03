import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { getDataRoot } from '../../config/paths';
import { createLoggers } from '../../logs';
import { HidSetupError } from './hid-client';

const { log } = createLoggers('ios-hid-binary');

/**
 * darkride-ios-hid, built from tools/ios-hid. Bump the version whenever the
 * helper's source or its go-ios pin changes, so a stale local build or a
 * cached download is never used for the new protocol.
 */
export const HID_HELPER_VERSION = '0.1.0';

/** Node's platform/arch to Go's GOOS/GOARCH, for the builds the release workflow makes. */
export const GO_TARGETS: Record<string, Record<string, string>> = {
  win32: { x64: 'windows-amd64' },
  linux: { x64: 'linux-amd64', arm64: 'linux-arm64' },
  darwin: { arm64: 'darwin-arm64', x64: 'darwin-amd64' },
};

export function goTarget(platform: string, arch: string): string | null {
  return GO_TARGETS[platform]?.[arch] ?? null;
}

export function helperFileName(platform: string): string {
  return platform === 'win32' ? 'darkride-ios-hid.exe' : 'darkride-ios-hid';
}

/**
 * Release assets: `darkride-ios-hid-<goos>-<goarch>[.exe]` on the DarkRide
 * release `ios-hid-v<version>`, built by .github/workflows/ios-hid-release.yml,
 * with the sums from that release's SHA256SUMS. The builds are reproducible:
 * `npm run ios:hid:build` on linux-amd64 gives the same file, byte for byte.
 * A local build or IOS_HID_HELPER_PATH takes precedence over the download.
 */
export const HID_HELPER_RELEASE_SHA256: Record<string, string> = {
  'windows-amd64': 'a68bdd68c2da559de5716dd149cfaac06b424b118a2dd56c3802368e0b370a17',
  'linux-amd64': '3ff9e395d2e14fdd903f0355dcd372291bda1e9b9d733924f21bf82f333f7830',
  'linux-arm64': '21d85c25825556245b6e9ab74785e04b4cfbb2a2bf1eb57e7b4ccff6165416ac',
  'darwin-arm64': '342a04df16f0a0b4efade2c25b4d76d36cf3a37e7fb3d95c5be9f60141e722cf',
  'darwin-amd64': 'b8b80bd6e67270d56c549bf2759dc7d3365086dadd5ea70be98ce56431c8eeda',
};

export function helperReleaseUrl(version: string, target: string, platform: string): string {
  const ext = platform === 'win32' ? '.exe' : '';
  return `https://github.com/DarkRideApp/DarkRide/releases/download/ios-hid-v${version}/darkride-ios-hid-${target}${ext}`;
}

export interface HidHelperOptions {
  dataRoot?: string;
  platform?: string;
  arch?: string;
  version?: string;
  sha256?: Record<string, string>;
  fetchFn?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

/** Where a local build or a download of this version lives. */
export function helperInstallPath(opts: HidHelperOptions = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const target = goTarget(platform, opts.arch ?? process.arch);
  if (!target) return null;
  return path.join(opts.dataRoot ?? getDataRoot(), 'ios-hid', opts.version ?? HID_HELPER_VERSION, target, helperFileName(platform));
}

/**
 * Find darkride-ios-hid: IOS_HID_HELPER_PATH, then this version's local
 * build or earlier download, then the pinned release (when one exists).
 */
export async function resolveHidHelper(opts: HidHelperOptions = {}): Promise<string> {
  const env = opts.env ?? process.env;
  const override = env.IOS_HID_HELPER_PATH;
  if (override) {
    if (!fs.existsSync(override)) throw new HidSetupError(`IOS_HID_HELPER_PATH points at a missing file: ${override}`, 'HELPER_MISSING');
    return override;
  }
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const version = opts.version ?? HID_HELPER_VERSION;
  const target = goTarget(platform, arch);
  const installed = helperInstallPath({ ...opts, platform, arch, version });
  if (!target || !installed) {
    throw new HidSetupError(`No darkride-ios-hid build for ${platform}/${arch}. Build tools/ios-hid yourself and set IOS_HID_HELPER_PATH.`, 'HELPER_MISSING');
  }
  if (fs.existsSync(installed)) return installed;

  const expected = (opts.sha256 ?? HID_HELPER_RELEASE_SHA256)[target];
  if (!expected) {
    throw new HidSetupError(
      `No darkride-ios-hid ${version} release for ${target}. Run \`npm run ios:hid:build\` (needs Go), or set IOS_HID_HELPER_PATH. Expected at ${installed}.`,
      'HELPER_MISSING',
    );
  }

  const url = helperReleaseUrl(version, target, platform);
  log(`Downloading darkride-ios-hid ${version} (${target})`);
  let res: Response;
  try {
    res = await (opts.fetchFn ?? fetch)(url, { redirect: 'follow' });
  } catch (err: any) {
    throw new HidSetupError(`Could not download ${url}: ${err?.message ?? err}`, 'HELPER_MISSING');
  }
  if (!res.ok) throw new HidSetupError(`Could not download ${url}: HTTP ${res.status}`, 'HELPER_MISSING');
  const bytes = Buffer.from(await res.arrayBuffer());
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (digest !== expected) {
    throw new HidSetupError(`darkride-ios-hid download failed its integrity check (sha256 ${digest}, expected ${expected}). Refusing to run it.`, 'HELPER_MISSING');
  }
  fs.mkdirSync(path.dirname(installed), { recursive: true });
  const tmp = `${installed}.partial`;
  fs.writeFileSync(tmp, bytes);
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, installed);
  return installed;
}
