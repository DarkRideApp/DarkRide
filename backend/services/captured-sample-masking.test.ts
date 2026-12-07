import { describe, it, expect } from 'vitest';
import { MASKED_VALUE } from './secret-masking';
import {
  SAMPLE_BODY_MAX_CHARS,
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
