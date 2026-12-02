/**
 * Checks DarkRide's go-ios integration against a real iPhone, for everything
 * that needs no Apple signing identity: discovery, pairing, device details,
 * battery, Developer Mode, the tunnel agent, the developer image, apps, the
 * process list, app launch/kill, screenshots, the opt-in fast screen stream's
 * frame rate, crash reports and the device log.
 *
 *   npx tsx scripts/ios-device-check.ts [--udid <udid>] [--pair] [--mount] [--remount] [--hid] [--out <dir>] [--bundle <id>]
 *
 * --pair pairs an unpaired device (tap Trust when asked); --mount mounts the
 * developer image if it is missing (on iOS 27+ the pinned Xcode 27 image, as
 * the server does). --remount (iOS 27+) replaces a mounted image with that
 * one. --hid checks touch over HID through darkride-ios-hid (build it first
 * with `npm run ios:hid:build`): it opens Settings and swipes home.
 *
 * Before running: connect the phone by USB, unlock it, tap Trust, and turn on
 * Developer Mode. On Linux, usbmuxd must be running. Stop the DarkRide server
 * first, or this script adopts the tunnel agent the server started.
 *
 * It writes to the output directory (default <data root>/ios-device-check-<timestamp>):
 *   report.md    pass/fail per step
 *   fixtures/    shape-only JSON (keys and types, no values) to build unit tests from
 *   raw/         the real output with identifiers redacted; still personal (apps,
 *                processes, log lines, a screenshot). Never commit it.
 * go-ios's pair records and the developer image stay in the data root, where
 * the server keeps them, not in the output directory.
 */
import { mkdirSync, writeFileSync } from 'fs';
import { platform, release } from 'os';
import path from 'path';
import { GoIosClient, DEFAULT_AGENT_HOST, DEFAULT_AGENT_PORT } from '../backend/services/ios/go-ios-client';
import { resolveGoIosBinary, GO_IOS_VERSION } from '../backend/services/ios/go-ios-binary';
import { IosTunnelSupervisor } from '../backend/services/ios/ios-tunnel-supervisor';
import { runDeviceCheck, formatReport } from '../backend/services/ios/device-check';
import { getDataRoot } from '../backend/config/paths';
import { writeAppleRootCaDir } from '../backend/services/ios/apple-root-ca';
import { ensurePinnedImage } from '../backend/services/ios/developer-image';
import { HidClient } from '../backend/services/ios/hid-client';
import { resolveHidHelper } from '../backend/services/ios/hid-helper-binary';

const USAGE = 'Usage: npx tsx scripts/ios-device-check.ts [--udid <udid>] [--pair] [--mount] [--remount] [--hid] [--out <dir>] [--bundle <id>]';

export interface Args { udid?: string; mount: boolean; remount: boolean; hid: boolean; pair: boolean; out: string; bundle?: string }

export function parseArgs(argv: string[], now: Date, dataRoot: string): Args {
  const args: Args = { mount: false, remount: false, hid: false, pair: false, out: path.join(dataRoot, `ios-device-check-${now.toISOString().replace(/[:.]/g, '-')}`) };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = (): string => {
      const v = argv[++i];
      if (!v || v.startsWith('--')) throw new Error(`${a} needs a value\n${USAGE}`);
      return v;
    };
    if (a === '--udid') args.udid = value();
    else if (a === '--out') args.out = value();
    else if (a === '--bundle') args.bundle = value();
    else if (a === '--mount') args.mount = true;
    else if (a === '--pair') args.pair = true;
    else if (a === '--remount') args.remount = true;
    else if (a === '--hid') args.hid = true;
    else if (a === '--help' || a === '-h') { console.log(USAGE); process.exit(0); }
    else throw new Error(`Unknown argument ${a}\n${USAGE}`);
  }
  return args;
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2), new Date(), getDataRoot());
  const out = path.resolve(args.out);
  mkdirSync(path.join(out, 'raw'), { recursive: true });
  mkdirSync(path.join(out, 'fixtures'), { recursive: true });
  const iosDir = path.join(getDataRoot(), 'ios');

  const client = new GoIosClient({
    binary: () => resolveGoIosBinary(),
    appleCertDir: writeAppleRootCaDir(path.join(getDataRoot(), 'go-ios', 'trust')),
    agentHost: process.env.GO_IOS_AGENT_HOST || DEFAULT_AGENT_HOST,
    agentPort: Number(process.env.GO_IOS_AGENT_PORT) || DEFAULT_AGENT_PORT,
    scratchDir: path.join(out, 'raw'),
  });
  // Same places the server uses: pair records are host keys and must not land in the output.
  const tunnel = new IosTunnelSupervisor(client, { dir: path.join(iosDir, 'tunnel') });
  // Harmless on iOS < 17.4; the check skips the tunnel step there.
  await tunnel.ensureRunning().catch((err) => console.error(`tunnel agent: ${err?.message ?? err}`));
  const hid = args.hid
    ? new HidClient({
      helper: () => resolveHidHelper(),
      env: () => ({ ...process.env, GO_IOS_AGENT_HOST: client.agentHost, GO_IOS_AGENT_PORT: String(client.agentPort) }),
    })
    : undefined;

  try {
    const steps = await runDeviceCheck(client, {
      writeFile: (rel, data) => writeFileSync(path.join(out, rel), data),
      now: () => Date.now(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      fetchJson: async (url) => (await fetch(url, { signal: AbortSignal.timeout(2000) })).json(),
      fetch,
    }, {
      udid: args.udid,
      pair: args.pair,
      mount: args.mount,
      remount: args.remount,
      imageDir: path.join(iosDir, 'devimages'),
      // Same folder the server keeps the pinned image in.
      pinnedImage: () => ensurePinnedImage(path.join(iosDir, 'devimages-pinned')),
      refreshTunnel: (udid) => tunnel.refresh(udid),
      hid,
      launchBundleId: args.bundle,
    });

    const report = formatReport(steps, {
      date: new Date().toISOString(),
      goIos: GO_IOS_VERSION,
      host: `${platform()} ${release()}`,
    });
    writeFileSync(path.join(out, 'report.md'), report);
    // stdout directly: importing the backend logger makes console.log echo every line a second time.
    process.stdout.write(`${report}\nOutput: ${out} (fixtures/ is shape-only; raw/ is personal, never commit it)\n`);
    return steps.some((s) => !s.ok) ? 1 : 0;
  } finally {
    hid?.closeAll();
    await tunnel.stop();
  }
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => { console.error(err?.message ?? err); process.exit(2); });
}
