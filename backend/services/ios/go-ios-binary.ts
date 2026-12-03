import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { getDataRoot } from '../../config/paths';
import { createLoggers } from '../../logs';
import { GoIosError } from './go-ios-errors';

const { log } = createLoggers('go-ios-binary');

/**
 * The go-ios release DarkRide is built and tested against. Pinned because the
 * CLI surface changed substantially across 2026 (see docs/specs/
 * 2026-11-30-ios-automation-tooling-research.md). The sha256 values are the
 * `digest` GitHub publishes for each v1.3.2 release asset.
 */
export const GO_IOS_VERSION = '1.3.2';

interface ReleaseAsset {
  asset: string;
  sha256: string;
  /** Names the executable may have inside the zip. The first is also the name it is installed under. */
  binaryNames: string[];
  /**
   * For archives holding one build per CPU (the Linux zip has `ios-amd64` and
   * `ios-arm64`, and no plain `ios`): the entry to extract for each
   * `process.arch`. It is installed under `binaryNames[0]`.
   */
  archBinaries?: Partial<Record<string, string>>;
}

export const GO_IOS_ASSETS: Record<string, ReleaseAsset> = {
  win32: {
    asset: 'go-ios-win.zip',
    sha256: '939c6bcaafed183a92afb9f79cc11b1f935fa6389bfc94d3902e3f52c4dff3fe',
    binaryNames: ['ios.exe'],
  },
  linux: {
    asset: 'go-ios-linux.zip',
    sha256: 'a55fdb4c507391c0548252e01d1deb6ae3c7fd99cfbce842c6f80569cc125604',
    binaryNames: ['ios'],
    // Verified by listing the v1.3.2 archive: it contains only these two.
    archBinaries: { x64: 'ios-amd64', arm64: 'ios-arm64' },
  },
  darwin: {
    asset: 'go-ios-mac.zip',
    sha256: '100f225bfdd039081bcbdaf45029df3e67032673f3e0ca1fa3c050898c230c57',
    binaryNames: ['ios'],
  },
};

export interface GoIosBinaryOptions {
  /** Directory the release is unpacked into. Defaults to `<DATA_ROOT>/go-ios`. */
  dir?: string;
  platform?: NodeJS.Platform;
  /** CPU architecture, for archives with one build per CPU. Defaults to process.arch. */
  arch?: string;
  version?: string;
  fetchFn?: typeof fetch;
  /** Overrides the pinned release (tests). */
  assets?: Record<string, ReleaseAsset>;
}

export function releaseUrl(version: string, asset: string): string {
  return `https://github.com/danielpaulus/go-ios/releases/download/v${version}/${asset}`;
}

/**
 * Locates the go-ios binary, downloading and verifying the pinned release on
 * first use. `GO_IOS_PATH` overrides everything (for air-gapped installs or a
 * different build); a binary found on PATH is deliberately NOT used, since an
 * unrelated or differently-versioned `ios` there would change behaviour.
 */
export async function resolveGoIosBinary(opts: GoIosBinaryOptions = {}): Promise<string> {
  const override = process.env.GO_IOS_PATH;
  if (override) {
    if (!fs.existsSync(override)) {
      throw new GoIosError(`GO_IOS_PATH points at a missing file: ${override}`, 'BINARY_MISSING');
    }
    return override;
  }

  const platform = opts.platform ?? process.platform;
  const version = opts.version ?? GO_IOS_VERSION;
  const release = (opts.assets ?? GO_IOS_ASSETS)[platform];
  if (!release) {
    throw new GoIosError(
      `No go-ios build for platform "${platform}". Install go-ios yourself and set GO_IOS_PATH.`,
      'BINARY_MISSING',
    );
  }
  const arch = opts.arch ?? process.arch;
  let entryNames = release.binaryNames;
  if (release.archBinaries) {
    const name = release.archBinaries[arch];
    if (!name) {
      throw new GoIosError(
        `No go-ios ${platform} build for CPU "${arch}". Install go-ios yourself and set GO_IOS_PATH.`,
        'BINARY_MISSING',
      );
    }
    entryNames = [name];
  }

  const dir = path.join(opts.dir ?? path.join(getDataRoot(), 'go-ios'), version);
  const target = path.join(dir, release.binaryNames[0]);
  if (fs.existsSync(target)) return target;

  fs.mkdirSync(dir, { recursive: true });
  const url = releaseUrl(version, release.asset);
  log(`Downloading go-ios ${version} (${release.asset})`);

  const fetchFn = opts.fetchFn ?? fetch;
  let response: Response;
  try {
    response = await fetchFn(url, { redirect: 'follow' });
  } catch (err: any) {
    throw new GoIosError(`Could not download go-ios from ${url}: ${err?.message ?? err}`, 'BINARY_MISSING');
  }
  if (!response.ok) {
    throw new GoIosError(`Could not download go-ios from ${url}: HTTP ${response.status}`, 'BINARY_MISSING');
  }

  const zipBytes = Buffer.from(await response.arrayBuffer());
  const digest = createHash('sha256').update(zipBytes).digest('hex');
  if (digest !== release.sha256) {
    throw new GoIosError(
      `go-ios download failed its integrity check (sha256 ${digest}, expected ${release.sha256}). Refusing to run it.`,
      'BINARY_MISSING',
    );
  }

  const zip = new AdmZip(zipBytes);
  const entry = zip.getEntries().find((e) => !e.isDirectory && entryNames.includes(path.basename(e.entryName).toLowerCase()));
  if (!entry) {
    const names = zip.getEntries().map((e) => e.entryName).join(', ');
    throw new GoIosError(`go-ios archive did not contain ${entryNames.join(' or ')} (found: ${names})`, 'BINARY_MISSING');
  }

  // Write to a temp name and rename so a crash mid-write never leaves a
  // truncated binary that the existsSync check above would accept.
  const tmp = `${target}.partial`;
  fs.writeFileSync(tmp, entry.getData());
  fs.chmodSync(tmp, 0o755);
  fs.renameSync(tmp, target);
  log(`go-ios ${version} installed at ${target}`);
  return target;
}
