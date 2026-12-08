import { describe, it, expect } from 'vitest';
import { MASKED_VALUE } from './secret-masking';
import { maskCapturedUrl, maskSampleBody } from './captured-sample-masking';
import {
  assertNoNewPlaceholder,
  countPlaceholders,
  restoreBody,
  restoreHeaders,
  restoreHeaderValue,
  restoreUrl,
} from './masked-restore';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl';

/** What an agent sees: the body masked with no cut. */
const shown = (body: string) => maskSampleBody(body, Number.POSITIVE_INFINITY) as string;

describe('restoreBody: JSON', () => {
  const original = '{"user":"ann","password":"hunter2","token":"' + JWT + '","items":[1,2]}';

  it('restores a body sent back exactly as displayed', () => {
    expect(restoreBody(shown(original), original)).toBe(original);
  });

  it('keeps an edited field and restores the masked ones around it', () => {
    const edited = JSON.stringify({ ...JSON.parse(shown(original)), user: 'bob' }, null, 2);
    const out = restoreBody(edited, original);
    expect(JSON.parse(out)).toEqual({ user: 'bob', password: 'hunter2', token: JWT, items: [1, 2] });
    expect(out).toContain('\n  "user": "bob"'); // the agent's own formatting is kept
  });

  it('restores a whole secret subtree masked as one placeholder', () => {
    const orig = '{"auth":{"refresh":"r-1","expires":3600},"q":"x"}';
    expect(shown(orig)).toBe(`{"auth":"${MASKED_VALUE}","q":"x"}`);
    const out = restoreBody(`{"auth":"${MASKED_VALUE}","q":"y"}`, orig);
    expect(JSON.parse(out)).toEqual({ auth: { refresh: 'r-1', expires: 3600 }, q: 'y' });
  });

  it('restores a number under a secret key as a number, with every digit', () => {
    const orig = '{"pin":12345678901234567890,"n":1}';
    const out = restoreBody(`{"pin":"${MASKED_VALUE}","n":2}`, orig);
    expect(out).toBe('{"pin":12345678901234567890,"n":2}');
  });

  it('restores by path inside arrays of the same length', () => {
    const orig = `{"devices":[{"id":1,"token":"${JWT}"},{"id":2,"token":"t2-${'a1'.repeat(20)}"}]}`;
    const out = restoreBody(shown(orig).replace('"id":2', '"id":3'), orig);
    expect(JSON.parse(out).devices[0].token).toBe(JWT);
    expect(JSON.parse(out).devices[1]).toEqual({ id: 3, token: `t2-${'a1'.repeat(20)}` });
  });

  it('leaves a placeholder in place when an array on its path changed length', () => {
    const orig = `{"list":[{"token":"${JWT}"},{"token":"x"}]}`;
    const sent = `{"list":[{"token":"${MASKED_VALUE}"}]}`;
    const out = restoreBody(sent, orig);
    expect(out).toBe(sent);
    expect(() => assertNoNewPlaceholder('body', out, orig, '')).toThrow(/masked placeholder/);
  });

  it('leaves a placeholder the original has nothing for', () => {
    const out = restoreBody(`{"newSecret":"${MASKED_VALUE}"}`, '{"a":1}');
    expect(out).toContain(MASKED_VALUE);
  });

  it('accepts a placeholder the original really contained', () => {
    const orig = `{"note":"${MASKED_VALUE}"}`;
    const out = restoreBody(orig, orig);
    expect(() => assertNoNewPlaceholder('body', out, orig, '')).not.toThrow();
  });

  it('does not treat an escaped quote as the end of a string', () => {
    const orig = '{"a":"say \\"hi\\"","password":"p1"}';
    expect(JSON.parse(restoreBody(shown(orig), orig))).toEqual({ a: 'say "hi"', password: 'p1' });
  });
});

describe('restoreBody: form and text', () => {
  it('restores form fields by name and occurrence', () => {
    const orig = 'user=ann&password=hunter2&tag=a&api_key=k1&api_key=k2';
    const sent = `user=bob&password=${MASKED_VALUE}&tag=a&api_key=${MASKED_VALUE}&api_key=${MASKED_VALUE}`;
    expect(restoreBody(sent, orig)).toBe('user=bob&password=hunter2&tag=a&api_key=k1&api_key=k2');
  });

  it('restores free text only when sent back exactly as displayed', () => {
    const orig = `token used: Bearer ${JWT} done`;
    expect(restoreBody(shown(orig), orig)).toBe(orig);
    const edited = shown(orig).replace('done', 'finished');
    expect(restoreBody(edited, orig)).toBe(edited);
    expect(() => assertNoNewPlaceholder('body', edited, orig, '')).toThrow();
  });

  it('passes a body with no placeholder through untouched', () => {
    expect(restoreBody('{"a":1}', '{"password":"x"}')).toBe('{"a":1}');
  });
});

describe('restoreUrl', () => {
  const orig = `https://ann:pw1@api.example.com/v1/${JWT}/items?access_token=tok1&q=shoes&sig=s1&sig=s2`;

  it('restores a URL sent back exactly as displayed', () => {
    expect(restoreUrl(maskCapturedUrl(orig) as string, orig, { sameMethod: true })).toBe(orig);
  });

  it('puts query values back only when every readable query value is unchanged', () => {
    const shown = maskCapturedUrl(orig) as string;
    const kept = new URL(restoreUrl(shown, orig, { sameMethod: true }));
    expect(kept.searchParams.get('access_token')).toBe('tok1');
    expect(kept.searchParams.getAll('sig')).toEqual(['s1', 's2']);
    // Another query value changed: the query is not the original's, so nothing in it goes back.
    const out = new URL(restoreUrl(shown.replace('q=shoes', 'q=hats'), orig, { sameMethod: true }));
    expect(out.searchParams.get('access_token')).toBe(MASKED_VALUE);
    expect(out.searchParams.get('q')).toBe('hats');
    expect(out.username).toBe('ann');
    expect(out.password).toBe('pw1');
    expect(out.pathname).toBe(`/v1/${JWT}/items`);
  });

  it('leaves a placeholder in a query name the original lacks', () => {
    const sent = `https://api.example.com/v1/x?other=${MASKED_VALUE}`;
    const out = restoreUrl(sent, 'https://api.example.com/v1/x?a=1', { sameMethod: true });
    expect(countPlaceholders(out)).toBe(1);
  });
});

describe('headers', () => {
  it('restores an exact masked value and a single edited cookie', () => {
    expect(restoreHeaderValue('Authorization', 'Bearer ********', ['Bearer real'])).toBe('Bearer real');
    expect(restoreHeaderValue('Cookie', 'sid=********; lang=fr', ['sid=s1; lang=en'])).toBe('sid=s1; lang=fr');
  });

  it('reads stored headers as JSON text or pairs and refuses what it cannot restore', () => {
    expect(restoreHeaders({ authorization: 'Bearer ********' }, JSON.stringify({ Authorization: 'Bearer real' }), ''))
      .toEqual({ authorization: 'Bearer real' });
    expect(restoreHeaders({ 'X-Api-Key': MASKED_VALUE }, [['x-api-key', 'k1']], '')).toEqual({ 'X-Api-Key': 'k1' });
    expect(() => restoreHeaders({ 'X-Token': MASKED_VALUE }, '{}', 'hint')).toThrow(/header X-Token .*hint/);
  });

  it('restores a code in a Referer only when the rest of it is unchanged', () => {
    const original = 'https://app.example/cb?code=Sx9kQ2mPz7&state=xyz';
    expect(restoreHeaderValue('Referer', `https://app.example/cb?code=${MASKED_VALUE}&state=other`, [original], { sameMethod: true }))
      .toBe(`https://app.example/cb?code=${MASKED_VALUE}&state=other`);
    expect(restoreHeaders({ referer: `https://app.example/cb?code=${MASKED_VALUE}&state=xyz` }, { Referer: original }, '')).toEqual({ referer: original });
  });
});

describe('countPlaceholders', () => {
  it('counts literal and percent-encoded placeholders', () => {
    expect(countPlaceholders(`a=${MASKED_VALUE}&b=%2a%2A%2A%2A%2A%2A%2A%2A`)).toBe(2);
    expect(countPlaceholders(null)).toBe(0);
  });
});

describe('restoreBody on large originals', () => {
  it('stays fast on megabytes of free text dense with tokens, and on a large JSON body', () => {
    const text = `x Bearer abc eyJa.eyJb. password=p1 `.repeat(90_000); // about 3.2 MB
    let t0 = performance.now();
    const sentText = `short edit with ${MASKED_VALUE}`;
    expect(restoreBody(sentText, text)).toBe(sentText);
    expect(restoreBody(shown(text.slice(0, 50_000)), text.slice(0, 50_000))).toBe(text.slice(0, 50_000));
    expect(performance.now() - t0).toBeLessThan(1000);

    const json = JSON.stringify({ items: Array.from({ length: 40_000 }, (_, i) => ({ id: i, token: JWT, name: `n${i}` })) });
    t0 = performance.now();
    const sentJson = shown(json).replace('"name":"n0"', '"name":"edited"');
    const out = restoreBody(sentJson, json);
    expect(performance.now() - t0).toBeLessThan(3000);
    expect(JSON.parse(out).items[39_999].token).toBe(JWT);
    expect(JSON.parse(out).items[0].name).toBe('edited');
  });
});
