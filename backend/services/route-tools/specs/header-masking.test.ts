import { describe, it, expect } from 'vitest';
import { MASKED_VALUE as M } from '../../secret-masking';
import { UNREADABLE_HEADERS, isSecretHeader, maskHeaderObject, maskHeaderValue } from './header-masking';

describe('header masking', () => {
  it.each(['Authorization', 'proxy-authorization', 'Cookie', 'Set-Cookie', 'X-Api-Key', 'X-Auth-Token', 'X-Session-Id', 'X-Signature', 'X-Firebase-AppCheck', 'X-Password'])(
    'treats %s as secret',
    (h) => expect(isSecretHeader(h)).toBe(true),
  );
  it.each(['Content-Type', 'User-Agent', 'WWW-Authenticate', 'Proxy-Authenticate', 'Accept', 'Access-Control-Allow-Credentials'])('leaves %s readable', (h) =>
    expect(isSecretHeader(h)).toBe(false),
  );

  it('shows the CORS credentials flag as sent', () => {
    expect(maskHeaderValue('access-control-allow-credentials', 'true')).toBe('true');
    expect(maskHeaderObject({ 'Access-Control-Allow-Credentials': 'true', 'X-Credential': 'c1' })).toEqual({
      'Access-Control-Allow-Credentials': 'true',
      'X-Credential': M,
    });
  });

  it('keeps the auth scheme and drops the credential', () => {
    expect(maskHeaderValue('Authorization', 'Bearer abc.def.ghi')).toBe(`Bearer ${M}`);
    expect(maskHeaderValue('X-Auth', 'Token xyz')).toBe(`Token ${M}`);
    expect(maskHeaderValue('Authorization', 'abc')).toBe(M);
  });

  it('keeps cookie names and attributes, never values', () => {
    expect(maskHeaderValue('Cookie', 'a=1; b=2')).toBe(`a=${M}; b=${M}`);
    expect(maskHeaderValue('Set-Cookie', 'sid=s3cret; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT, b=2')).toBe(
      `sid=${M}; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT, b=${M}`,
    );
    expect(maskHeaderValue('Set-Cookie', ['x=1; HttpOnly', 'y=2'])).toEqual([`x=${M}; HttpOnly`, `y=${M}`]);
  });

  it('never returns a non-string secret value', () => {
    expect(maskHeaderValue('Authorization', { a: 1 })).toBe(M);
    expect(maskHeaderValue('Cookie', [1, 'a=1'])).toEqual([M, `a=${M}`]);
  });

  it('masks a whole header object and passes non-objects through', () => {
    expect(maskHeaderObject({ Authorization: 'Basic dXNlcjpwYXNz', Accept: '*/*' })).toEqual({ Authorization: `Basic ${M}`, Accept: '*/*' });
    expect(maskHeaderObject(undefined)).toBeUndefined();
  });

  it('masks headers stored as a JSON string or as pairs, and never returns an unreadable string raw', () => {
    expect(maskHeaderObject('{"Authorization":"Bearer abc"}')).toEqual({ Authorization: `Bearer ${M}` });
    expect(maskHeaderObject([['Cookie', 'a=1'], ['Accept', '*/*']])).toEqual([['Cookie', `a=${M}`], ['Accept', '*/*']]);
    expect(maskHeaderObject('Authorization: Bearer abc')).toBe(UNREADABLE_HEADERS);
    expect(maskHeaderObject(42)).toBe(UNREADABLE_HEADERS);
    expect(maskHeaderObject([1, 2])).toBe(UNREADABLE_HEADERS);
  });

  it('never leaks the secret text in any form', () => {
    const secret = 'sk_live_51Habcdefghijkl';
    const out = JSON.stringify(maskHeaderObject({ 'X-Api-Key': secret, Cookie: `k=${secret}`, Authorization: `Bearer ${secret}` }));
    expect(out).not.toContain(secret);
  });
});

describe('headers that carry a URL', () => {
  it('masks a code in an absolute or relative Location, and in a Referer', () => {
    expect(maskHeaderValue('Location', 'https://app.example/cb?code=Sx9kQ2mPz7&state=xyz')).toBe(`https://app.example/cb?code=${M}&state=xyz`);
    expect(maskHeaderValue('location', '/cb?code=Sx9kQ2mPz7&state=xyz')).toBe(`/cb?code=${M}&state=xyz`);
    expect(maskHeaderValue('Referer', 'https://app.example/cb?code=Sx9kQ2mPz7')).toBe(`https://app.example/cb?code=${M}`);
    expect(maskHeaderValue('Content-Location', ['https://a.example/x?access_token=t1'])).toEqual([`https://a.example/x?access_token=${M}`]);
  });

  it('leaves a URL header with nothing secret exactly as it was', () => {
    expect(maskHeaderValue('Location', 'https://app.example')).toBe('https://app.example');
    expect(maskHeaderValue('Referer', '/home?lang=en')).toBe('/home?lang=en');
    expect(isSecretHeader('Location')).toBe(false);
  });
});
