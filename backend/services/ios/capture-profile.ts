import { createHash } from 'crypto';

/**
 * The configuration profile (.mobileconfig) that sets an iPhone up for HTTPS
 * capture in one install, with nothing to scan:
 *
 * - the mitmproxy CA, as a root certificate payload (com.apple.security.root).
 *   iOS still asks for one tap to fully trust it (Settings > General > About >
 *   Certificate Trust Settings); Apple allows no way around that on a phone
 *   that is not supervised.
 * - the phone's WireGuard tunnel to DarkRide, as a VPN payload for the
 *   WireGuard app (com.apple.vpn.managed, VPNSubType com.wireguard.ios, the
 *   tunnel in VendorConfig.WgQuickConfig): wireguard-apple MOBILECONFIG.md.
 *   Connect On Demand is on, with one rule, Connect, so the tunnel is always
 *   up and comes back by itself after a reboot or a dropped network
 *   (OnDemandEnabled and OnDemandRules in the VPN dictionary: Apple's
 *   VPN.VPN reference).
 *
 * The profile holds the tunnel's private key: treat it as a secret.
 *
 * Identifiers and UUIDs are derived from the device's UDID, so pushing the
 * profile again replaces the one installed instead of adding a second.
 */

export interface CaptureProfileInput {
  udid: string;
  /** wg-quick config for the phone ([Interface] + [Peer]). */
  wgQuickConfig: string;
  /** host:port of DarkRide's WireGuard listener for this phone. */
  endpoint: string;
  /** The mitmproxy CA certificate, PEM. */
  caPem: string;
}

/** Shared by every capture profile DarkRide pushes; `ios profile list` finds it by this prefix. */
export const PROFILE_ID_PREFIX = 'app.darkride.capture';

const shortId = (udid: string): string => createHash('sha256').update(udid).digest('hex').slice(0, 12);

export function captureProfileIdentifier(udid: string): string {
  return `${PROFILE_ID_PREFIX}.${shortId(udid)}`;
}

/** A stable UUID (version 4 layout) for one payload of one device's profile. */
export function stableUuid(udid: string, role: string): string {
  const h = createHash('sha256').update(`${udid}:${role}`).digest();
  h[6] = (h[6] & 0x0f) | 0x40;
  h[8] = (h[8] & 0x3f) | 0x80;
  const hex = h.subarray(0, 16).toString('hex').toUpperCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** The DER bytes of the first certificate in a PEM string. */
export function pemToDer(pem: string): Buffer {
  const m = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(pem);
  if (!m) throw new Error('No certificate found in the CA file');
  return Buffer.from(m[1].replace(/\s+/g, ''), 'base64');
}

type PlistValue = string | number | boolean | Buffer | PlistValue[] | { [key: string]: PlistValue };

const escapeXml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function plistValue(v: PlistValue, indent: string): string {
  const next = `${indent}\t`;
  if (Buffer.isBuffer(v)) {
    const lines = v.toString('base64').match(/.{1,68}/g) ?? [];
    return `${indent}<data>\n${lines.map((l) => `${next}${l}`).join('\n')}\n${indent}</data>`;
  }
  if (typeof v === 'string') return `${indent}<string>${escapeXml(v)}</string>`;
  if (typeof v === 'boolean') return `${indent}<${v}/>`;
  if (typeof v === 'number') {
    if (!Number.isInteger(v)) throw new Error(`plist integers only: ${v}`);
    return `${indent}<integer>${v}</integer>`;
  }
  if (Array.isArray(v)) {
    return v.length === 0 ? `${indent}<array/>` : `${indent}<array>\n${v.map((x) => plistValue(x, next)).join('\n')}\n${indent}</array>`;
  }
  const entries = Object.entries(v);
  if (entries.length === 0) return `${indent}<dict/>`;
  return `${indent}<dict>\n${entries.map(([k, x]) => `${next}<key>${escapeXml(k)}</key>\n${plistValue(x, next)}`).join('\n')}\n${indent}</dict>`;
}

export function toPlistXml(root: PlistValue): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    plistValue(root, ''),
    '</plist>',
    '',
  ].join('\n');
}

export function buildCaptureProfile(input: CaptureProfileInput): string {
  const id = captureProfileIdentifier(input.udid);
  const caPayload = {
    PayloadType: 'com.apple.security.root',
    PayloadVersion: 1,
    PayloadIdentifier: `${id}.ca`,
    PayloadUUID: stableUuid(input.udid, 'ca'),
    PayloadDisplayName: 'DarkRide capture certificate',
    PayloadCertificateFileName: 'darkride-mitmproxy-ca.cer',
    PayloadContent: pemToDer(input.caPem),
  };
  const vpnPayload = {
    PayloadType: 'com.apple.vpn.managed',
    PayloadVersion: 1,
    PayloadIdentifier: `${id}.vpn`,
    PayloadUUID: stableUuid(input.udid, 'vpn'),
    PayloadDisplayName: 'VPN',
    UserDefinedName: 'DarkRide capture',
    VPNType: 'VPN',
    VPNSubType: 'com.wireguard.ios',
    VendorConfig: { WgQuickConfig: input.wgQuickConfig },
    VPN: {
      RemoteAddress: input.endpoint,
      AuthenticationMethod: 'Password',
      OnDemandEnabled: 1,
      OnDemandRules: [{ Action: 'Connect' }],
    },
  };
  return toPlistXml({
    PayloadType: 'Configuration',
    PayloadVersion: 1,
    PayloadIdentifier: id,
    PayloadUUID: stableUuid(input.udid, 'profile'),
    PayloadDisplayName: 'DarkRide capture',
    PayloadDescription: 'Routes this iPhone through DarkRide so its HTTPS traffic can be captured, and installs the certificate DarkRide decrypts it with.',
    PayloadOrganization: 'DarkRide',
    PayloadRemovalDisallowed: false,
    PayloadContent: [caPayload, vpnPayload],
  });
}
