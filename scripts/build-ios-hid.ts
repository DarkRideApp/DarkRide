/**
 * Builds darkride-ios-hid (tools/ios-hid), the touch-over-HID helper for
 * iPhones on iOS 27+, for this machine, into the data root where the server
 * looks for it:
 *
 *   npm run ios:hid:build
 *
 * Needs Go. tools/ios-hid/go.mod asks for Go 1.26; an older `go` downloads
 * that toolchain by itself (GOTOOLCHAIN=auto, the default). The build is
 * static and reproducible: CGO off, -trimpath, no VCS stamp.
 */
import { execFileSync } from 'child_process';
import path from 'path';
import { HID_HELPER_VERSION, goTarget, helperInstallPath } from '../backend/services/ios/hid-helper-binary';

const target = goTarget(process.platform, process.arch);
const out = helperInstallPath();
if (!target || !out) {
  process.stderr.write(`No darkride-ios-hid target for ${process.platform}/${process.arch}.\n`);
  process.exit(1);
}
const [goos, goarch] = target.split('-');
const src = path.join(__dirname, '..', 'tools', 'ios-hid');

process.stdout.write(`Building darkride-ios-hid ${HID_HELPER_VERSION} for ${target}\n`);
execFileSync('go', [
  'build', '-trimpath', '-buildvcs=false',
  '-ldflags', `-s -w -X main.Version=${HID_HELPER_VERSION}`,
  '-o', out, '.',
], {
  cwd: src,
  stdio: 'inherit',
  env: { ...process.env, CGO_ENABLED: '0', GOOS: goos, GOARCH: goarch, GOTOOLCHAIN: process.env.GOTOOLCHAIN ?? 'auto' },
});
process.stdout.write(`Built ${out}\n`);
