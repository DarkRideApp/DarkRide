import { describe, it, expect } from 'vitest';
import { isPrivateHost } from './private-host';

describe('isPrivateHost', () => {
  it.each(['127.0.0.1', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '10.1.2.3', 'localhost'])(
    'refuses %s, as URL.hostname gives it',
    async (h) => expect(await isPrivateHost(h)).toBe(true),
  );

  it('accepts a public IP literal without a DNS lookup', async () => {
    expect(await isPrivateHost('93.184.216.34')).toBe(false);
    expect(await isPrivateHost('[2001:4860:4860::8888]')).toBe(false);
  });

  it('answers false for a name that does not resolve, so the request fails on its own', async () => {
    expect(await isPrivateHost('no-such-host.invalid')).toBe(false);
  });

  it('checks the URL form of a bracketed IPv6 redirect target', async () => {
    expect(await isPrivateHost(new URL('http://[::1]:8080/x').hostname)).toBe(true);
  });
});
