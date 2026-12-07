import { describe, it, expect } from 'vitest';
import { MASKED_VALUE } from './secret-masking';
import {
  SAMPLE_BODY_MAX_CHARS,
  maskCapturedTraffic,
  maskCapturedUrl,
  maskJsonValue,
  maskQuerySamples,
  maskSampleBody,
  maskSampleHeaders,
  maskStoredSpec,
} from './captured-sample-masking';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlLXZhbHVl';

describe('maskJsonValue', () => {
  it('masks everything under a secret-named key, keeps the rest', () => {
    expect(maskJsonValue({ user: 'ann', accessToken: 'abc', auth: { id: 1, nested: 'x' }, count: 3 })).toEqual({
      user: 'ann',
      accessToken: MASKED_VALUE,
      auth: MASKED_VALUE,
      count: 3,
    });
  });

  it('masks a token-shaped string under any key, but not a UUID', () => {
    const uuid = '123e4567-e89b-12d3-a456-426614174000';
    expect(maskJsonValue({ value: JWT, id: uuid, list: ['Bearer abc.def'] })).toEqual({
      value: MASKED_VALUE,
      id: uuid,
      list: [MASKED_VALUE],
    });
  });

  it('keeps null under a secret key as null', () => {
    expect(maskJsonValue({ token: null })).toEqual({ token: null });
  });
});

describe('maskSampleBody', () => {
  it('masks a JSON body field by field', () => {
    const out = maskSampleBody(JSON.stringify({ username: 'ann', password: 'hunter2', profile: { sessionId: 'x' } }));
    expect(JSON.parse(out!)).toEqual({ username: 'ann', password: MASKED_VALUE, profile: { sessionId: MASKED_VALUE } });
  });

  it('masks secret pairs in a form body', () => {
    expect(maskSampleBody('grant_type=password&username=ann&password=hunter2&client_secret=s3')).toBe(
      `grant_type=password&username=ann&password=${MASKED_VALUE}&client_secret=${MASKED_VALUE}`,
    );
  });

  it('masks token-shaped runs in free text', () => {
    expect(maskSampleBody(`token is ${JWT} ok`)).toBe(`token is ${MASKED_VALUE} ok`);
  });

  it('caps a long body with a note', () => {
    const out = maskSampleBody(JSON.stringify({ text: 'a '.repeat(5000) }))!;
    expect(out.length).toBeLessThan(SAMPLE_BODY_MAX_CHARS + 100);
    expect(out).toContain('[truncated: showing');
  });

  it('passes null through', () => {
    expect(maskSampleBody(null)).toBeNull();
  });
});

describe('maskSampleHeaders', () => {
  it('masks stored JSON headers and keeps names', () => {
    const out = maskSampleHeaders(JSON.stringify({ Authorization: 'Bearer abc', Accept: 'application/json', Cookie: 'sid=1; theme=dark' }));
    expect(out).toEqual({
      Authorization: `Bearer ${MASKED_VALUE}`,
      Accept: 'application/json',
      Cookie: `sid=${MASKED_VALUE}; theme=${MASKED_VALUE}`,
    });
  });
});

describe('maskQuerySamples', () => {
  it('masks every sample of a secret-named param', () => {
    expect(maskQuerySamples('api_key', JSON.stringify(['a', 'b']))).toEqual([MASKED_VALUE, MASKED_VALUE]);
  });

  it('masks token-shaped samples of any param and keeps the rest', () => {
    expect(maskQuerySamples('q', [JWT, 'coasters'])).toEqual([MASKED_VALUE, 'coasters']);
  });

  it('returns [] for unreadable samples', () => {
    expect(maskQuerySamples('q', 'not json')).toEqual([]);
  });
});

describe('maskStoredSpec', () => {
  it('masks examples in a stored spec', () => {
    const spec = JSON.stringify({ type: 'object', properties: { token: { type: 'string', examples: ['abc'] }, name: { type: 'string', examples: ['ann'] } } });
    const out = maskStoredSpec(spec) as any;
    expect(out.properties.token.examples).toEqual([MASKED_VALUE]);
    expect(out.properties.name.examples).toEqual(['ann']);
  });

  it('returns null for an absent or unreadable spec', () => {
    expect(maskStoredSpec(null)).toBeNull();
    expect(maskStoredSpec('{bad')).toBeNull();
  });
});

describe('maskSampleBody on text that is not valid JSON', () => {
  it('masks a secret field in a JSON body that was cut short', () => {
    const cut = '{"username":"ann","password":"hunter2","otp":"123456","note":"keep me","profile":{"name":"An';
    const out = maskSampleBody(cut)!;
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('123456');
    expect(out).toContain('"username":"ann"');
    expect(out).toContain('"note":"keep me"');
    expect(out).toContain(`"password":"${MASKED_VALUE}"`);
  });

  it('masks a secret value cut off before its closing quote', () => {
    const out = maskSampleBody('{"user":"ann","refresh_token":"abcdefgh')!;
    expect(out).not.toContain('abcdefgh');
    expect(out).toContain(`"refresh_token":"${MASKED_VALUE}`);
  });

  it('stays fast on a large body that is not JSON, and counts its full length', () => {
    for (const big of ['aB3'.repeat(400_000), '{"pad":"' + 'x'.repeat(1_200_000)]) {
      const started = Date.now();
      const out = maskSampleBody(big, 2500)!;
      expect(Date.now() - started).toBeLessThan(500);
      expect(out.endsWith(`[truncated: showing 2500 of ${big.length} characters]`)).toBe(true);
    }
  });

  it('masks secret name=value pairs inside free text', () => {
    const out = maskSampleBody('<a href="/cb?code=x&api_key=sk_live_1&page=2">next</a> session=abc123')!;
    expect(out).not.toContain('sk_live_1');
    expect(out).not.toContain('abc123');
    expect(out).toContain('page=2');
  });
});

describe('maskCapturedUrl', () => {
  it('masks secret query values and token-shaped values, keeps the rest', () => {
    const out = maskCapturedUrl(`https://api.example.com/v1/items?page=2&access_token=abc&q=${JWT}&lang=en`) as string;
    expect(out).toBe(`https://api.example.com/v1/items?page=2&access_token=${MASKED_VALUE}&q=${MASKED_VALUE}&lang=en`);
  });

  it('masks user info and a JWT in the path', () => {
    const out = maskCapturedUrl(`https://bob:hunter2@api.example.com/reset/${JWT}/done`) as string;
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('bob');
    expect(out).not.toContain(JWT);
    expect(out).toContain('api.example.com/reset/');
  });

  it('leaves a URL with nothing secret unchanged', () => {
    const url = 'https://api.example.com/v1/users/42?page=1&sort=name';
    expect(maskCapturedUrl(url)).toBe(url);
  });

  it('masks a string that is not a URL as text, and passes non-strings through', () => {
    expect(maskCapturedUrl('not a url token=abc')).toBe(`not a url token=${MASKED_VALUE}`);
    expect(maskCapturedUrl(null)).toBeNull();
  });
});

describe('maskCapturedTraffic', () => {
  const row = {
    id: 7,
    sessionId: 1,
    requestMethod: 'POST',
    requestUrl: 'https://api.example.com/login?apikey=k123',
    requestHeaders: JSON.stringify({ Authorization: 'Bearer secret-abc', Accept: 'application/json' }),
    requestBody: JSON.stringify({ username: 'ann', password: 'hunter2' }),
    responseStatus: 200,
    responseHeaders: JSON.stringify({ 'Set-Cookie': 'sid=s3cr3t; Path=/', 'Content-Type': 'application/json' }),
    responseBody: JSON.stringify({ accessToken: 'tok-xyz', user: { id: 1 } }),
    responseBodyBinary: Buffer.from([1, 2, 3, 4]),
    capturedAt: new Date(0),
    someFutureColumn: 'raw secret',
  };

  it('masks url, headers and bodies, keeps plain fields and drops unknown columns', () => {
    const out = maskCapturedTraffic(row, 2500);
    const text = JSON.stringify(out);
    for (const secret of ['k123', 'secret-abc', 'hunter2', 's3cr3t', 'tok-xyz', 'raw secret']) expect(text).not.toContain(secret);
    expect(out.id).toBe(7);
    expect(out.responseStatus).toBe(200);
    expect((out.requestHeaders as any).Accept).toBe('application/json');
    expect(JSON.parse(out.requestBody as string)).toEqual({ username: 'ann', password: MASKED_VALUE });
    expect(out.responseBodyBinaryBytes).toBe(4);
    expect(out).not.toHaveProperty('responseBodyBinary');
    expect(out).not.toHaveProperty('someFutureColumn');
  });

  it('masks before cutting, with a note when cut', () => {
    const out = maskCapturedTraffic({ ...row, responseBody: JSON.stringify({ token: 'tok-xyz', pad: 'x'.repeat(5000) }) }, 100);
    expect(out.responseBody as string).not.toContain('tok-xyz');
    expect(out.responseBody as string).toMatch(/\[truncated: showing 100 of \d+ characters\]$/);
  });
});

describe('OAuth authorization codes and PKCE verifiers', () => {
  // Short enough that looksLikeToken does not catch them on their own.
  const CODE = 'Sx9kQ2mPz7';
  const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk~x';

  it('masks a code query value in a captured URL, keeps state and a countryCode', () => {
    const out = maskCapturedUrl(`https://app.example/cb?code=${CODE}&state=xyz&countryCode=GB`) as string;
    expect(out).not.toContain(CODE);
    expect(out).toContain(`code=${MASKED_VALUE}`);
    expect(out).toContain('state=xyz');
    expect(out).toContain('countryCode=GB');
  });

  it('masks code and code_verifier in a token-exchange form body', () => {
    const out = maskSampleBody(`grant_type=authorization_code&code=${CODE}&code_verifier=${VERIFIER}&redirect_uri=app%3A%2F%2Fcb`)!;
    expect(out).not.toContain(CODE);
    expect(out).not.toContain(VERIFIER);
    expect(out).toContain('grant_type=authorization_code');
    expect(out).toContain('redirect_uri=app%3A%2F%2Fcb');
  });

  it('masks a code pair in free text, such as a relative redirect', () => {
    const out = maskSampleBody(`Redirecting to /cb?code=${CODE}&state=xyz ...`)!;
    expect(out).not.toContain(CODE);
    expect(out).toContain('state=xyz');
  });

  it('masks samples of a code query parameter, not of countryCode', () => {
    expect(maskQuerySamples('code', [CODE])).toEqual([MASKED_VALUE]);
    expect(maskQuerySamples('countryCode', ['GB'])).toEqual(['GB']);
  });

  it('masks a PKCE verifier and a device code in JSON, keeps an error code readable', () => {
    const out = maskJsonValue({ code_verifier: VERIFIER, codeVerifier: VERIFIER, device_code: CODE, error: { code: 'NOT_FOUND' }, code: 404 });
    expect(JSON.stringify(out)).not.toContain(VERIFIER);
    expect(JSON.stringify(out)).not.toContain(CODE);
    expect(out).toMatchObject({ error: { code: 'NOT_FOUND' }, code: 404 });
  });
});
