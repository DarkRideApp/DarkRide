import { BlockList, isIP } from 'net';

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

/** The 16 bytes of an IPv6 address, or null if it is not one. */
function ipv6Bytes(ip: string): number[] | null {
  if (isIP(ip) !== 6) return null;
  let text = ip;
  const v4 = text.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (v4) {
    const o = v4[1].split('.').map(Number);
    text = `${text.slice(0, -v4[1].length)}${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, undefined];
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? [] : tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  if (groups.length !== 8) return null;
  return groups.flatMap((g) => {
    const n = parseInt(g, 16);
    return [n >> 8, n & 255];
  });
}

/**
 * `[::1]` -> `::1`, and an IPv6 address that carries an IPv4 one -> that IPv4
 * address: IPv4-mapped (`::ffff:127.0.0.1`, `::ffff:7f00:1`), IPv4-compatible
 * (`::127.0.0.1`), IPv4-translated (`::ffff:0:127.0.0.1`) and NAT64 (`64:ff9b::7f00:1`).
 */
export function normaliseIp(raw: string): string {
  const ip = raw.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  const b = ipv6Bytes(ip);
  if (!b) return ip;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  const v4 = b.slice(12).join('.');
  if (zero(0, 10) && b[10] === 255 && b[11] === 255) return v4; // ::ffff:0:0/96
  if (zero(0, 8) && b[8] === 255 && b[9] === 255 && zero(10, 12)) return v4; // ::ffff:0:0:0/96 (IPv4-translated)
  if (zero(0, 12) && !zero(12, 15)) return v4; // ::a.b.c.d (but not :: or ::1)
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && zero(4, 12)) return v4; // 64:ff9b::/96
  return ip;
}

/** Every address range that is not ordinary public unicast. */
const NOT_PUBLIC = (() => {
  const list = new BlockList();
  for (const [net, prefix] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
    ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ] as const) list.addSubnet(net, prefix, 'ipv4');
  for (const [net, prefix] of [
    ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
    // Local-use NAT64 (RFC 8215) translates to whatever the local network chooses; documentation (RFC 3849).
    ['64:ff9b:1::', 48], ['2001:db8::', 32],
  ] as const) list.addSubnet(net, prefix, 'ipv6');
  return list;
})();

/**
 * Returns true if the given IP address is private/internal: RFC 1918, loopback,
 * link-local, CGNAT (100.64/10), multicast, reserved, IPv6 ULA, or an IPv6 form
 * of any of those. Used for SSRF protection. Anything that is not an IP is false.
 */
export function isPrivateIp(raw: string): boolean {
  const ip = normaliseIp(raw);
  const family = isIP(ip);
  if (family === 0) return false;
  if (family === 6) {
    // 6to4 (2002::/16) carries an IPv4 address in bytes 2-5; a relay may deliver it there.
    const b = ipv6Bytes(ip);
    if (b && b[0] === 0x20 && b[1] === 0x02 && NOT_PUBLIC.check(b.slice(2, 6).join('.'), 'ipv4')) return true;
  }
  return NOT_PUBLIC.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}
