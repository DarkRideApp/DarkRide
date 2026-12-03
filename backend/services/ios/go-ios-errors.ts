/**
 * Log-line parsing and error classification for the `ios` (go-ios) CLI.
 *
 * Verified against go-ios v1.3.2: command results go to stdout as JSON, while
 * every log line is a JSON object on stderr
 * (`{"time":"…","level":"ERROR","msg":"…","err":"…"}`). A failing command
 * exits 1, but a few (`image auto`, `reboot`, `shutdown`) log an ERROR and
 * still exit 0, so callers must look at the logs as well as the exit code.
 */

export interface GoIosLogLine {
  time?: string;
  /** Upper-cased slog level: TRACE | DEBUG | INFO | WARN | ERROR. */
  level: string;
  msg: string;
  /** Every other attribute on the line (`err`, `pid`, `udid`, …). */
  attrs: Record<string, unknown>;
  raw: string;
}

/** Parse the JSON log lines go-ios writes to stderr. Non-JSON lines are kept as INFO. */
export function parseLogLines(text: string): GoIosLogLine[] {
  const lines: GoIosLogLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    lines.push(parseLogLine(trimmed));
  }
  return lines;
}

export function parseLogLine(raw: string): GoIosLogLine {
  if (raw.startsWith('{')) {
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      const { time, level, msg, ...attrs } = obj;
      return {
        time: typeof time === 'string' ? time : undefined,
        level: typeof level === 'string' ? level.toUpperCase() : 'INFO',
        msg: typeof msg === 'string' ? msg : '',
        attrs,
        raw,
      };
    } catch {
      // fall through to the plain-text form
    }
  }
  return { level: 'INFO', msg: raw, attrs: {}, raw };
}

/** `msg` plus the `err` attribute, the way go-ios's exitIfError prints them. */
export function describeLog(line: GoIosLogLine): string {
  const err = line.attrs.err ?? line.attrs.error;
  return err ? `${line.msg}: ${String(err)}` : line.msg;
}

export type GoIosErrorCode =
  | 'BINARY_MISSING'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'DEVICE_NOT_FOUND'
  | 'USBMUXD_UNAVAILABLE'
  | 'NOT_PAIRED'
  | 'DEVELOPER_NOT_TRUSTED'
  | 'APPLE_ROOT_UNTRUSTED'
  | 'DEVICE_LOCKED'
  | 'DEVELOPER_MODE_OFF'
  | 'DEV_IMAGE_REQUIRED'
  | 'TUNNEL_REQUIRED'
  | 'NOT_FOUND'
  | 'UNKNOWN';

export class GoIosError extends Error {
  constructor(
    message: string,
    public readonly code: GoIosErrorCode,
    public readonly exitCode: number | null = null,
    public readonly command: string = '',
    public readonly logs: GoIosLogLine[] = [],
  ) {
    super(message);
    this.name = 'GoIosError';
  }
}

const CLASSIFIERS: Array<[RegExp, GoIosErrorCode]> = [
  [/no iOS devices are attached|Device not found/i, 'DEVICE_NOT_FOUND'],
  // The Linux form is verbatim from go-ios v1.3.2 with no usbmuxd running.
  [/could not connect to usbmuxd|usbmuxd is not running|USBMuxConnection failed|dial unix \S*usbmuxd|usbmuxd: connect/i, 'USBMUXD_UNAVAILABLE'],
  // Verbatim shape from go-ios v1.3.2 on Windows, 2026-12-01: "MountImage: failed to get signature from Apple:
  // ... gs.apple.com ...: tls: failed to verify certificate: x509: certificate signed by unknown authority".
  [/gs\.apple\.com[\s\S]*certificate signed by unknown authority/i, 'APPLE_ROOT_UNTRUSTED'],
  [/PasswordProtected|device is locked|unlock (the )?device|DeviceLocked/i, 'DEVICE_LOCKED'],
  // Before NOT_PAIRED: an app signed by an untrusted developer (a WebDriverAgent
  // built with a free Apple ID) also says "trust", but the fix is on the device.
  [/untrusted developer|developer (is )?not trusted|has not been explicitly trusted|profile has not been trusted/i, 'DEVELOPER_NOT_TRUSTED'],
  [/could not retrieve PairRecord|not paired|pairing (failed|dialog)|UserDeniedPairing|PairingDialogResponsePending|InvalidHostID|trust this computer/i, 'NOT_PAIRED'],
  [/developer mode/i, 'DEVELOPER_MODE_OFF'],
  [/missing tunnel address|tunnel not running|ios tunnel start|failed to connect to tunnel|ConnectUserSpaceTunnel/i, 'TUNNEL_REQUIRED'],
  [/InvalidService|Have you mounted the Developer Image|dev image installed|developer disk image|not available in RSD|ios image auto/i, 'DEV_IMAGE_REQUIRED'],
  [/process not found|not installed|no running process/i, 'NOT_FOUND'],
];

export function classifyError(message: string): GoIosErrorCode {
  for (const [pattern, code] of CLASSIFIERS) {
    if (pattern.test(message)) return code;
  }
  return 'UNKNOWN';
}

/** Short, actionable text for the codes users can fix themselves. */
export function remedyFor(code: GoIosErrorCode): string | null {
  switch (code) {
    case 'USBMUXD_UNAVAILABLE':
      return 'Apple device support is not reachable. Install the Apple Devices app or iTunes (Windows), run usbmuxd (Linux), and connect the device.';
    case 'DEVICE_NOT_FOUND':
      return 'No iOS device is connected. Plug it in, unlock it and tap Trust.';
    case 'NOT_PAIRED':
      return 'Unlock the device and tap "Trust This Computer", then pair it from the device page.';
    case 'DEVELOPER_NOT_TRUSTED':
      return 'Trust the app\'s developer on the device: Settings → General → VPN & Device Management.';
    case 'APPLE_ROOT_UNTRUSTED':
      return 'This host does not trust Apple Root CA, which Apple\'s signing server uses. On Windows, import it once: '
        + 'download https://www.apple.com/appleca/AppleIncRootCertificate.cer and run `certutil -user -addstore Root AppleIncRootCertificate.cer`. '
        + 'DarkRide adds it for you on Linux. See docs/ios.md.';
    case 'DEVICE_LOCKED':
      return 'Unlock the device and try again.';
    case 'DEVELOPER_MODE_OFF':
      return 'Enable Developer Mode on the device (Settings → Privacy & Security → Developer Mode) and restart it.';
    case 'DEV_IMAGE_REQUIRED':
      return 'The developer disk image is not mounted. Enable Developer Mode, then mount the image from the device page.';
    case 'TUNNEL_REQUIRED':
      return 'iOS 17.4+ needs the go-ios tunnel agent. DarkRide starts it automatically; check the server log if it did not come up.';
    default:
      return null;
  }
}
