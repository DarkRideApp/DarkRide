import { lookup } from 'dns';
import { promisify } from 'util';
import { isIP } from 'net';
import { isPrivateIp, normaliseIp } from './validators';

const dnsLookup = promisify(lookup);

/**
 * Does `hostname` resolve to a private or internal address? A DNS failure
 * answers false, so the request fails naturally when it is sent.
 */
export async function isPrivateHost(hostname: string): Promise<boolean> {
  // URL.hostname keeps IPv6 brackets ("[::1]"), which DNS cannot resolve; check an IP literal directly.
  const literal = normaliseIp(hostname);
  if (isIP(literal)) return isPrivateIp(literal);
  try {
    const { address } = await dnsLookup(hostname);
    return isPrivateIp(address);
  } catch {
    return false;
  }
}
