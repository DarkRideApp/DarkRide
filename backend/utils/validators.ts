/**
 * Validates an Android package name. Package names contain only
 * letters, digits, underscores, and dots. Must start with a letter.
 */
export function isValidPackageName(name: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9_.]*$/.test(name);
}

/**
 * Validates a NordVPN country code. 2-12 lowercase letters only.
 * Accommodates both 2-letter ISO codes (e.g. "us") and full country names (e.g. "netherlands").
 */
export function isValidCountryCode(code: string): boolean {
  return /^[a-z]{2,12}$/.test(code);
}

/**
 * Returns true if the given IP address is private/internal (RFC-1918, loopback,
 * link-local, or IPv6 ULA/loopback). Used for SSRF protection.
 */
/** `[::1]` -> `::1`, and an IPv4-mapped IPv6 address (`::ffff:127.0.0.1`, `::ffff:7f00:1`) -> its IPv4 form. */
export function normaliseIp(raw: string): string {
  let ip = raw.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  const mapped = ip.match(/^(?:0{0,4}:){0,5}:?ffff:(.+)$/);
  if (mapped) {
    const rest = mapped[1];
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(rest)) {
      ip = rest;
    } else {
      const hex = rest.split(':');
      if (hex.length === 2 && hex.every((h) => /^[0-9a-f]{1,4}$/.test(h))) {
        const n = ((parseInt(hex[0], 16) << 16) | parseInt(hex[1], 16)) >>> 0;
        ip = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
      }
    }
  }
  return ip;
}

export function isPrivateIp(raw: string): boolean {
  const ip = normaliseIp(raw);
  if (ip === '::') return true;
  if (ip.startsWith('0.')) return true;
  if (ip.startsWith('10.')) return true;
  if (ip.startsWith('172.')) {
    const second = parseInt(ip.split('.')[1], 10);
    if (second >= 16 && second <= 31) return true;
  }
  if (ip.startsWith('192.168.')) return true;
  if (ip.startsWith('127.')) return true;
  if (ip.startsWith('169.254.')) return true;
  if (ip === '0.0.0.0') return true;
  if (ip === '::1') return true;
  if (ip.startsWith('fe80:')) return true;
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
  return false;
}
