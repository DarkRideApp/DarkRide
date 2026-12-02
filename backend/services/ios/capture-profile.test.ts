import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { buildCaptureProfile, captureProfileIdentifier, pemToDer, stableUuid, toPlistXml } from './capture-profile';

// A throwaway self-signed certificate, for the payload only.
const CA_PEM = `-----BEGIN CERTIFICATE-----
MIIBszCCAVmgAwIBAgIUFakeFakeFakeFakeFakeFakeFakeFakeMAoGCCqGSM49BAMC
-----END CERTIFICATE-----
`;
const WG = '[Interface]\nPrivateKey = cHJpdmF0ZQ==\nAddress = 10.0.0.2/32\n\n[Peer]\nPublicKey = cHVibGlj\nEndpoint = 192.168.1.10:51821\nAllowedIPs = 0.0.0.0/0';

/** Parse plist XML into JS values: enough of the format to check what the builder writes. */
function parsePlist(xml: string): any {
  const tokens = xml.replace(/<\?xml[^>]*\?>|<!DOCTYPE[^>]*>/g, '').match(/<[^>]+>|[^<]+/g)!.filter((t) => t.trim() !== '');
  let i = 0;
  const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const value = (): any => {
    const t = tokens[i++];
    if (t === '<true/>') return true;
    if (t === '<false/>') return false;
    if (t === '<array/>') return [];
    if (t === '<dict/>') return {};
    const tag = /^<(\w+)>$/.exec(t)![1];
    if (tag === 'dict') {
      const out: Record<string, any> = {};
      while (tokens[i] !== '</dict>') {
        i++; // <key>
        const k = unescape(tokens[i++]);
        i++; // </key>
        out[k] = value();
      }
      i++;
      return out;
    }
    if (tag === 'array') {
      const out: any[] = [];
      while (tokens[i] !== '</array>') out.push(value());
      i++;
      return out;
    }
    const text = tokens[i] === `</${tag}>` ? '' : tokens[i++];
    i++; // closing tag
    if (tag === 'string') return unescape(text);
    if (tag === 'integer') return Number(text);
    if (tag === 'data') return Buffer.from(text.replace(/\s+/g, ''), 'base64');
    throw new Error(`unexpected <${tag}>`);
  };
  i = tokens.indexOf('<plist version="1.0">') + 1;
  return value();
}

describe('buildCaptureProfile', () => {
  const xml = buildCaptureProfile({ udid: '00008110-AAAA', wgQuickConfig: WG, endpoint: '192.168.1.10:51821', caPem: CA_PEM });
  const p = parsePlist(xml);

  it('is one Configuration profile holding the CA and the WireGuard tunnel', () => {
    expect(p).toMatchObject({ PayloadType: 'Configuration', PayloadVersion: 1, PayloadIdentifier: captureProfileIdentifier('00008110-AAAA') });
    expect(p.PayloadContent.map((x: any) => x.PayloadType)).toEqual(['com.apple.security.root', 'com.apple.vpn.managed']);
  });

  it('carries the CA as DER bytes', () => {
    expect(p.PayloadContent[0].PayloadContent.equals(pemToDer(CA_PEM))).toBe(true);
  });

  // wireguard-apple MOBILECONFIG.md, and Apple's VPN.VPN reference for the on-demand keys.
  it('gives the WireGuard app its tunnel, always connected on demand', () => {
    const vpn = p.PayloadContent[1];
    expect(vpn).toMatchObject({
      VPNType: 'VPN',
      VPNSubType: 'com.wireguard.ios',
      VendorConfig: { WgQuickConfig: WG },
      VPN: { RemoteAddress: '192.168.1.10:51821', AuthenticationMethod: 'Password', OnDemandEnabled: 1, OnDemandRules: [{ Action: 'Connect' }] },
    });
  });

  it('is stable per device, so a re-push replaces the installed profile', () => {
    const again = buildCaptureProfile({ udid: '00008110-AAAA', wgQuickConfig: WG, endpoint: '192.168.1.10:51821', caPem: CA_PEM });
    expect(again).toBe(xml);
    const other = parsePlist(buildCaptureProfile({ udid: '00008110-BBBB', wgQuickConfig: WG, endpoint: 'x:1', caPem: CA_PEM }));
    expect(other.PayloadIdentifier).not.toBe(p.PayloadIdentifier);
    expect(other.PayloadUUID).not.toBe(p.PayloadUUID);
  });

  it('makes well-formed version 4 UUIDs, distinct per payload', () => {
    const ids = [p.PayloadUUID, ...p.PayloadContent.map((x: any) => x.PayloadUUID)];
    for (const u of ids) expect(u).toMatch(/^[0-9A-F]{8}-[0-9A-F]{4}-4[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
    expect(new Set(ids).size).toBe(3);
    expect(stableUuid('u', 'ca')).toBe(stableUuid('u', 'ca'));
  });

  it('escapes XML in strings', () => {
    expect(parsePlist(toPlistXml({ a: 'x < y & z' })).a).toBe('x < y & z');
  });

  it('refuses a CA file without a certificate', () => {
    expect(() => buildCaptureProfile({ udid: 'u', wgQuickConfig: WG, endpoint: 'e', caPem: 'nope' })).toThrow(/No certificate/);
  });

  // An independent parser: Python's plistlib reads what iOS reads. Skipped where python3 is missing.
  const python = (() => { try { execFileSync('python3', ['--version']); return true; } catch { return false; } })();
  it.skipIf(!python)('parses with Python plistlib', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mc-')), 'p.mobileconfig');
    fs.writeFileSync(file, xml);
    const out = execFileSync('python3', ['-I', '-c', 'import plistlib,sys,json; p=plistlib.load(open(sys.argv[1],"rb")); print(json.dumps([x["PayloadType"] for x in p["PayloadContent"]] + [p["PayloadContent"][1]["VPN"]["OnDemandEnabled"]]))', file]).toString();
    expect(JSON.parse(out)).toEqual(['com.apple.security.root', 'com.apple.vpn.managed', 1]);
  });
});
