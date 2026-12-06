import { lookup, type LookupAddress, type LookupOptions } from 'dns';
import { promisify } from 'util';
import { isIP, type LookupFunction } from 'net';
import { isPrivateIp, normaliseIp } from './validators';

const dnsLookupAll = promisify((host: string, cb: (err: Error | null, a: LookupAddress[]) => void) =>
  lookup(host, { all: true }, cb),
);

export const PRIVATE_ADDRESS_ERROR = 'Requests to private/internal network addresses are not allowed';

/**
 * Does `hostname` resolve to a private or internal address? Every address the
 * name resolves to is checked, not only the first. A DNS failure answers
 * false, so the request fails naturally when it is sent.
 *
 * This is an early check that gives a clear error. It cannot stop DNS
 * rebinding on its own (the name may resolve differently when the request
 * connects); `guardedLookup` closes that gap for direct connections.
 */
export async function isPrivateHost(hostname: string): Promise<boolean> {
  // URL.hostname keeps IPv6 brackets ("[::1]"), which DNS cannot resolve; check an IP literal directly.
  const literal = normaliseIp(hostname);
  if (isIP(literal)) return isPrivateIp(literal);
  try {
    const addresses = await dnsLookupAll(hostname);
    return addresses.some((a) => isPrivateIp(a.address));
  } catch {
    return false;
  }
}

/** Error from `guardedLookup` when a name resolves to a private address. */
export class PrivateAddressError extends Error {
  readonly code = 'EPRIVATEADDR';
  constructor(readonly hostname: string) {
    super(PRIVATE_ADDRESS_ERROR);
    this.name = 'PrivateAddressError';
  }
}

/**
 * A `lookup` for http(s).request that refuses private addresses at connect
 * time. The socket connects to an address this function checked, so a name
 * that answers a public address to an earlier check and a private one now
 * (DNS rebinding) is refused. Node does not call `lookup` for an IP literal;
 * check literals with `isPrivateHost` before sending.
 */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  const opts: LookupOptions = typeof options === 'object' && options ? options : {};
  lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return callback(err, '', 0);
    if (addresses.length === 0 || addresses.some((a) => isPrivateIp(a.address))) {
      return callback(new PrivateAddressError(hostname) as NodeJS.ErrnoException, '', 0);
    }
    if (opts.all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
};
