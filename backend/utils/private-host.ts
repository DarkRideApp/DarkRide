import { lookup } from 'dns';
import { promisify } from 'util';
import { isPrivateIp } from './validators';

const dnsLookup = promisify(lookup);

/**
 * Does `hostname` resolve to a private or internal address? A DNS failure
 * answers false, so the request fails naturally when it is sent.
 */
export async function isPrivateHost(hostname: string): Promise<boolean> {
  try {
    const { address } = await dnsLookup(hostname);
    return isPrivateIp(address);
  } catch {
    return false;
  }
}
