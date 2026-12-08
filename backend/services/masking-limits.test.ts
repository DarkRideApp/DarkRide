import { describe, it, expect, beforeEach, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '../db/schema';
import { MASKED_VALUE } from './secret-masking';
import { maskCapturedUrl, maskQuerySamples, maskSampleBody } from './captured-sample-masking';
import { maskHeaderObject } from './route-tools/specs/header-masking';
import { hostHeaderRetargets } from './route-tools/specs/intercept';
import { assertSameOrigin, restoreBody, restoreHeaderValue, restoreUrl, sameOrigin } from './masked-restore';
import { AiToolRegistry, type ToolCaller } from './ai-tools';
import { registerAllTools } from './ai-tool-definitions';
import { createTestDb } from '../test-utils/create-test-db';
import { clearEndpoints, getRegisteredEndpoints } from '../api/api-service';
import { maskSettingValue, registerSettingsEndpoints } from '../api/settings';
import { buildRequest, runHandler } from './in-process-route';
import { restoreFromCapture } from '../api/proxied-requests';

/**
 * Limits on the maskers and the restore that undoes them: masking stays
 * linear on hostile input, the document store's headers stay with the server
 * they were set for, origins are compared by scheme, host and port for every
 * scheme, nested and part-header secrets are masked, and build artefacts and
 * trace ids stay readable so a replay still works. Every value is a fake.
 */

vi.mock('./frida-bridge', () => ({ callFridaBridge: vi.fn() }));
vi.mock('./intercept-config-writer', () => ({ syncInterceptConfig: vi.fn() }));
vi.mock('../websocket/index', () => ({ broadcastToAll: vi.fn(), broadcast: vi.fn() }));

const TOKEN = 'fakeTok3nValue0123456789abcdefABCDEF'; // 36 chars, letters and digits
const SHORT_TOKEN = 'Ab3dEf6hIj9kLm2nOp5q'; // 20 chars: under the general token length
const JWT = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJmYWtlIn0.fakesig';
const SECRET = 'fake-secret-99';

function clear(out: unknown, ...secrets: string[]): void {
  const text = typeof out === 'string' ? out : JSON.stringify(out);
  for (const s of secrets) expect(text).not.toContain(s);
}

/** Milliseconds `fn` takes. */
function timed(fn: () => unknown): number {
  const start = performance.now();
  fn();
  return performance.now() - start;
}

const BUDGET_MS = 200;

describe('masking stays linear on hostile input', () => {
  // A JSON string leaf holding `a:"` and then thousands of escaped quotes: every quote used to start a scan to the end.
  const escapedQuotes = (n: number) => `{"note":"a:\\"${'\\\\\\"'.repeat(n)}"}`;

  for (const [label, n] of [['40 KB', 10_000], ['120 KB', 30_000], ['160 KB', 40_000]] as const) {
    it(`a ${label} string leaf of escaped quotes is masked in under ${BUDGET_MS} ms`, () => {
      const body = escapedQuotes(n);
      expect(body.length).toBeGreaterThan(n * 4);
      expect(timed(() => maskSampleBody(body))).toBeLessThan(BUDGET_MS);
    });
  }

  const hostile: Array<[string, () => unknown]> = [
    ['a scalar or object after escaped quotes, under the free-text cap', () =>
      maskSampleBody(JSON.stringify({ note: `n: 1, "${'\\"'.repeat(15_000)}` }))],
    ['JSON pairs in a cut-off body', () => maskSampleBody(`{"x":"${'\\"'.repeat(40_000)}`, 200_000)],
    ['names followed by spaces and no colon', () => maskSampleBody(`{"x": "${'"a"   '.repeat(20_000)}`, 200_000)],
    ['a run of eyJ with no dots, in a leaf', () => maskSampleBody(JSON.stringify({ note: `x: ${'eyJ'.repeat(40_000)}` }))],
    ['a run of eyJ with one dot, in free text', () => maskSampleBody(`eyJa.${'eyJ'.repeat(40_000)}`, 200_000)],
    ['bare names with no value', () => maskSampleBody(`${'abc: '.repeat(30_000)}`, 200_000)],
    ['a long run with no =', () => maskSampleBody(`${'a'.repeat(120_000)} x`, 200_000)],
    ['a header of eyJ runs', () => maskHeaderObject({ 'X-Thing': 'eyJ'.repeat(40_000) })],
    ['an exempt header of eyJ runs', () => maskHeaderObject({ baggage: `eyJa.${'eyJ'.repeat(40_000)}` })],
    ['eyJ runs split by dots', () => maskSampleBody(`${'eyJ.'.repeat(25_000)} ${'eyJa.eyJ'.repeat(12_000)}`, 200_000)],
    ['a path of eyJ runs', () => maskCapturedUrl(`https://api.example.com/${'eyJ'.repeat(40_000)}.x`)],
    ['a cookie restore over a long name', () => restoreHeaderValue('Cookie', `${'a'.repeat(120_000)} sid=${MASKED_VALUE}`, ['sid=1'])],
  ];
  for (const [label, fn] of hostile) {
    it(`${label}: under ${BUDGET_MS} ms`, () => {
      expect(timed(fn)).toBeLessThan(BUDGET_MS);
    });
  }

  it('the linear pass still masks what the patterns masked', () => {
    clear(maskSampleBody(`{"password":"${SECRET}","n":1,"pin":1234,"auth":{"k":"${SECRET}"},"ok":"yes"`), SECRET, '1234');
    clear(maskSampleBody(`it's 5" tall, "password": "${SECRET}"`), SECRET);
    clear(maskSampleBody(JSON.stringify({ note: `login(password: "${SECRET}") and "token":"${SECRET}"` })), SECRET);
    expect(maskSampleBody('{"name":"ann","list":["a","b"],"count":3')).toBe('{"name":"ann","list":["a","b"],"count":3');
  });

  it('a JWT is masked whatever comes before it', () => {
    for (const pre of ['=', ':', '"', ' ', 'x', 'a', '_', '-', '1', '\n', '%3D', '%22', 'Bearer_']) {
      clear(maskSampleBody(`log line ${pre}${JWT} end`), JWT);
      clear(maskSampleBody(JSON.stringify({ msg: `line1${pre}${JWT}` })), JWT);
      clear(maskHeaderObject({ 'X-Foo': `v=1,${pre}${JWT}` }), JWT);
      clear(maskCapturedUrl(`https://api.example.com/x/${encodeURIComponent(pre)}${JWT}/y`), JWT);
    }
    clear(maskSampleBody(`{"msg":"line1\\n${JWT} more`), JWT);
  });

  it('identifiers that contain eyJ are not taken for JWTs', () => {
    for (const text of ['surveyJS.model.v2', 'keyJar.get.set', 'com.monkeyJump.app.Main', 'journeyJson.data.items', 'monkeyJump-1.2.3']) {
      expect(maskSampleBody(`see ${text} here`)).toBe(`see ${text} here`);
      expect(maskHeaderObject({ 'X-Class': text })).toEqual({ 'X-Class': text });
    }
    expect(maskCapturedUrl('https://api.heyJude.example.com/v1/a')).toBe('https://api.heyjude.example.com/v1/a');
  });

  it('a query sample is cut to what can be shown fully masked', () => {
    const pad = 'x '.repeat(32_760);
    for (const off of [0, 5, 14, 40]) {
      const [shown] = maskQuerySamples('q', [`${pad.slice(0, 65_536 - off)}password=hunter2SECRETVALUE end`]) as string[];
      clear(shown, 'hunter2', 'SECRETVALUE');
      expect(shown).toMatch(/\[truncated: showing 4000 of \d+ characters\]$/);
    }
    expect(maskQuerySamples('q', ['short'])).toEqual(['short']);
  });

  it('the part of a long leaf that is shown gets every rule', () => {
    const filler = 'x '.repeat(40_000);
    for (const start of ['password=hunter2 ', 'note "password":"hunter2" ']) {
      const leaf = start + filler;
      expect(leaf.length).toBeGreaterThan(65_536);
      clear(maskSampleBody(JSON.stringify({ log: leaf })), 'hunter2');
      clear(maskQuerySamples('q', [leaf]), 'hunter2');
    }
  });

  it('a leaf over the free-text cap still has JWT and bearer runs masked', () => {
    const big = `${'word '.repeat(20_000)} Bearer ${TOKEN} ${JWT}`;
    clear(maskSampleBody(JSON.stringify({ log: big }), 500_000), TOKEN, JWT);
  });
});

describe('origins are compared by scheme, host and port for every scheme', () => {
  it('two hosts under a non-web scheme are different origins', () => {
    expect(sameOrigin('couchdb://docs.example/db', 'couchdb://other.example/db')).toBe(false);
    expect(sameOrigin('couchdb://docs.example/db', 'couchdb://docs.example/other')).toBe(true);
    expect(sameOrigin('couchdb://docs.example:5984/db', 'couchdb://docs.example:5985/db')).toBe(false);
    expect(sameOrigin('not a url', 'not a url')).toBe(false);
    expect(() => assertSameOrigin('couchdb://other.example/db', 'couchdb://docs.example/db', 'This request')).toThrow(/only sent to the origin/);
  });

  it('a held flow forwarded to another non-web host is a retarget', () => {
    expect(hostHeaderRetargets('couchdb://other.example/x', 'couchdb://docs.example/x', { Host: 'docs.example' }, undefined, { Host: 'docs.example' }))
      .toBe(true);
  });
});

describe('secrets the maskers still missed', () => {
  it('an Authorization header inside a multipart part', () => {
    const body = [
      '--XyZ', 'Content-Disposition: form-data; name="meta"', `Authorization: Bearer ${SECRET}`, '', 'hello',
      '--XyZ--', '',
    ].join('\r\n');
    const out = maskSampleBody(body)!;
    clear(out, SECRET);
    expect(out).toContain(`Authorization: Bearer ${MASKED_VALUE}`);
    expect(out).toContain('Content-Disposition: form-data; name="meta"');
  });

  it('a code inside a sample query value under a plain name', () => {
    clear(maskQuerySamples('next', ['https://app.example.com/cb?code=abc123']), 'abc123');
    expect(maskQuerySamples('page', ['2', 'https://app.example.com/list'])).toEqual(['2', 'https://app.example.com/list']);
  });

  it('a code inside a value encoded twice', () => {
    const url = 'https://app.example.com/login?next=https%253A%252F%252Fapp.example.com%252Fcb%253Fcode%253Dabc123';
    const out = maskCapturedUrl(url) as string;
    clear(out, 'abc123');
    // A secret nested inside a value is put back only when the URL is sent back exactly as shown.
    expect(restoreUrl(out, url, { sameMethod: true })).toBe(url);
  });

  it('the document store URL: fragments and token-shaped path segments', () => {
    clear(maskSettingValue('document_store_url', 'https://docs.example.com/db#token=abc123'), 'abc123');
    const topic = 'k3J9xQ2mV7bN4pL8wR1tY6uZ0aS5dF3gH7jK2lM9nB4';
    expect(topic).toHaveLength(43);
    clear(maskSettingValue('document_store_url', `https://push.example.com/${topic}`), topic);
    expect(maskSettingValue('document_store_url', 'https://docs.example.com/db')).toBe('https://docs.example.com/db');
  });

  it('a shorter random segment after a secret-named segment', () => {
    for (const name of ['reset', 'token', 'verify-email', 'confirm', 'invite', 'magic-link', 'auth']) {
      const url = `https://app.example.com/${name}/${SHORT_TOKEN}`;
      const shown = maskCapturedUrl(url) as string;
      expect(shown).toBe(`https://app.example.com/${name}/${MASKED_VALUE}`);
      expect(restoreUrl(shown, url, { sameMethod: true })).toBe(url);
    }
    // Elsewhere the general rule (32 characters) still applies, so ids stay readable.
    expect(maskCapturedUrl(`https://app.example.com/users/${SHORT_TOKEN}`)).toBe(`https://app.example.com/users/${SHORT_TOKEN}`);
    expect(maskCapturedUrl('https://app.example.com/auth/callback')).toBe('https://app.example.com/auth/callback');
  });
});

describe('values a replay needs stay readable', () => {
  it('trace and request id headers', () => {
    const headers: Record<string, string> = {
      'X-Trace-Id': TOKEN, b3: `${TOKEN}-1`, 'X-B3-TraceId': TOKEN, 'X-B3-ParentSpanId': TOKEN, 'sentry-trace': TOKEN,
      baggage: `sentry-trace_id=${TOKEN}`, 'X-Amzn-RequestId': TOKEN, 'X-Amzn-Trace-Id': `Root=${TOKEN}`,
      'x-amz-content-sha256': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      'X-Correlation-Id': TOKEN, 'X-Cloud-Trace-Context': `${TOKEN}/1`,
    };
    expect(maskHeaderObject(headers)).toEqual(headers);
    // A JWT or bearer credential inside an exempt header is still masked.
    for (const name of ['baggage', 'X-Trace-Id', 'b3', 'X-B3-Anything', 'X-Amzn-RequestId']) {
      clear(maskHeaderObject({ [name]: `userToken=${JWT},auth=Bearer ${TOKEN}` }), JWT, TOKEN);
    }
    expect(maskHeaderObject({ 'X-Other': TOKEN })).toEqual({ 'X-Other': MASKED_VALUE });
  });

  it('asset file names with a content hash, and commit hashes', () => {
    for (const url of [
      'https://cdn.example.com/static/js/main.3f9a1c0b7e2d4a6f8b1c3d5e7f9a0b2c.js',
      'https://cdn.example.com/assets/index-Bx9fK2mQ7vL3pN8rT1wY6zA4cE5hJ0uS.css',
      'https://cdn.example.com/img/logo.3f9a1c0b7e2d4a6f8b1c3d5e7f9a0b2c4d6e8f0a.svg',
      'https://cdn.example.com/fonts/inter.Bx9fK2mQ7vL3pN8rT1wY6zA4cE5hJ0uS.woff2',
      'https://git.example.com/repo/commit/0123456789abcdef0123456789abcdef01234567',
    ]) expect(maskCapturedUrl(url)).toBe(url);
    expect(maskCapturedUrl(`https://cdn.example.com/x/${JWT}.js`)).not.toContain(JWT);
    // Data files, and assets without a hash-shaped name outside a static folder, are not exempt.
    for (const url of [
      `https://api.example.com/static/${TOKEN}.json`,
      `https://api.example.com/api/keys/${TOKEN}.txt`,
      `https://api.example.com/sso/${TOKEN}.html`,
      `https://api.example.com/dl/${TOKEN}.png`,
      'https://api.example.com/dl/0123456789abcdef0123456789abcdef01234567',
    ]) expect(maskCapturedUrl(url)).toContain(MASKED_VALUE);
    expect(maskCapturedUrl(`https://cdn.example.com/assets/${TOKEN}.png`)).toBe(`https://cdn.example.com/assets/${TOKEN}.png`);
    expect(maskCapturedUrl('https://app.example.com/reset/0123456789abcdef0123456789abcdef01234567'))
      .toBe(`https://app.example.com/reset/${MASKED_VALUE}`);
  });

  it('a bare query token is put back by its index among bare tokens', () => {
    const original = `https://api.example.com/feed?${TOKEN}&v=2`;
    const shown = maskCapturedUrl(original) as string;
    expect(shown).toBe(`https://api.example.com/feed?${MASKED_VALUE}&v=2`);
    expect(restoreUrl(shown, original, { sameMethod: true })).toBe(original);
    // Another query value changed: nothing in the query goes back.
    expect(restoreUrl(shown.replace('v=2', 'v=3'), original, { sameMethod: true })).toContain(MASKED_VALUE);
    // Only a bare token that was shown masked is put back.
    expect(restoreUrl(`https://api.example.com/feed?${MASKED_VALUE}&v=2`, 'https://api.example.com/feed?plain&v=2', { sameMethod: true }))
      .toContain(MASKED_VALUE);
  });

  it('path, query and fragment values go back only into the same path; other paths are refused', () => {
    const S20 = 'a1B2c3D4e5F6g7H8i9J0';
    const attempts: Array<[string, string]> = [
      [`https://api.example.com/v1/reset/${S20}`, `https://api.example.com/debug/echo/reset/${MASKED_VALUE}`],
      [`https://api.example.com/v1/users/${TOKEN}/profile`, `https://api.example.com/v1/users/${MASKED_VALUE}/profile/echo`],
      [`https://api.example.com/v1/files/${TOKEN}/download`, `https://api.example.com/log/${MASKED_VALUE}/download`],
      [`https://api.example.com/v1/users/${TOKEN}/profile`, `https://api.example.com/log/msg/${MASKED_VALUE}/x`],
      [`https://api.example.com/cb?${TOKEN}`, `https://api.example.com/api/log?msg=hi&${MASKED_VALUE}`],
      [`https://api.example.com/cb?token=${TOKEN}`, `https://api.example.com/api/echo?token=${MASKED_VALUE}`],
      [`https://api.example.com/cb?a=1&${TOKEN}&b=2`, `https://api.example.com/x?${MASKED_VALUE}`],
      [`https://api.example.com/v1/users/${TOKEN}`, `https://api.example.com/v1/users/?q=${MASKED_VALUE}`],
      [`https://api.example.com/reset/${S20}`, `https://api.example.com/reset/${MASKED_VALUE}/reset/${MASKED_VALUE}`],
      [`https://api.example.com/v1/${TOKEN}/`, `https://api.example.com/echo/${MASKED_VALUE}/`],
      [`https://api.example.com/a/b/${TOKEN}/c`, `https://api.example.com/zzz/${MASKED_VALUE}/c`],
      [`https://api.example.com/a/b/c/${TOKEN}/d`, `https://api.example.com/${MASKED_VALUE}/d`],
      [`https://api.example.com/v1/reset/${TOKEN}/confirm`, `https://api.example.com/v2/api/reset/${MASKED_VALUE}/confirm`],
      // A placeholder only where the source showed one.
      [`https://api.example.com/v1/users/${TOKEN}`, `https://api.example.com/v1/${MASKED_VALUE}/${MASKED_VALUE}`],
    ];
    for (const [original, sent] of attempts) {
      expect(sameOrigin(sent, original)).toBe(true);
      const out = restoreUrl(sent, original, { sameMethod: true });
      expect(out).toContain(MASKED_VALUE);
      clear(out, TOKEN, S20);
    }
    // A URL header is bound the same way.
    clear(restoreHeaderValue('Referer', `https://api.example.com/echo/${MASKED_VALUE}/c`, [`https://api.example.com/a/b/${TOKEN}/c`], { sameMethod: true }), TOKEN);
    // The same path and query as shown get their values back; a changed query parameter (op=view to op=echo) gets none.
    const original = `https://api.example.com/v1/reset/${TOKEN}/confirm?op=view&token=${SECRET}`;
    const shown = maskCapturedUrl(original) as string;
    expect(restoreUrl(shown, original, { sameMethod: true })).toBe(original);
    const echo = restoreUrl(shown.replace('op=view', 'op=echo'), original, { sameMethod: true });
    expect(echo).toContain(`token=${MASKED_VALUE}`);
    clear(echo, SECRET);
    for (const sent of [
      shown.replace('op=view&', ''), shown.replace('?op=view&', '?op=view&x=1&'), `${shown}&extra=1`,
      shown.replace(`op=view&token=${MASKED_VALUE}`, `token=${MASKED_VALUE}&op=view`),
    ]) clear(restoreUrl(sent, original, { sameMethod: true }), SECRET);
  });

  it('readable query values are compared as raw text', () => {
    const original = `https://api.example.com/api?op=view+all&token=${SECRET}`;
    const shown = maskCapturedUrl(original) as string;
    expect(restoreUrl(shown, original, { sameMethod: true })).toBe(original);
    const swapped = restoreUrl(shown.replace('view+all', 'view%2Ball'), original, { sameMethod: true });
    expect(swapped).toContain(`token=${MASKED_VALUE}`);
    clear(swapped, SECRET);
  });

  it('a JSON placeholder goes back only where the original was shown masked', () => {
    const original = JSON.stringify({ password: SECRET, plain: 'hello', redirect: 'https://app.example.com/home', auth: { k: SECRET } });
    const shown = maskSampleBody(original)!;
    expect(restoreBody(shown, original)).toBe(original);
    for (const field of ['plain', 'redirect']) {
      const moved = JSON.stringify({ ...JSON.parse(shown), [field]: MASKED_VALUE, note: 'x' });
      const out = restoreBody(moved, original);
      expect(JSON.parse(out)[field]).toBe(MASKED_VALUE);
      expect(JSON.parse(out).password).toBe(SECRET);
    }
    // An object under a secret name is shown as one placeholder and goes back whole.
    const edited = JSON.stringify({ ...JSON.parse(shown), plain: 'bye' });
    expect(JSON.parse(restoreBody(edited, original)).auth).toEqual({ k: SECRET });
    expect(restoreBody(JSON.stringify({ plain: MASKED_VALUE }), JSON.stringify({ plain: SECRET }))).toBe(`{"plain":"${MASKED_VALUE}"}`);
  });

  it('a code in a Link or Refresh header URL is masked, and goes back only from the exact copy', () => {
    const code = 'fakeCodeValue0123456789abcdefABCDEF'.slice(0, 34);
    const refresh = `0; url=https://app.example.com/cb?code=${code}`;
    const link = `<https://api.example.com/items?page=2&access_token=${SECRET}>; rel="next"`;
    const shown = maskHeaderObject({ Refresh: refresh, Link: link }) as Record<string, string>;
    expect(shown.Refresh).toBe(`0; url=https://app.example.com/cb?code=${MASKED_VALUE}`);
    expect(shown.Link).toBe(`<https://api.example.com/items?page=2&access_token=${MASKED_VALUE}>; rel="next"`);
    expect(maskHeaderObject({ Refresh: '5; url=/home', Link: '</a>; rel="next"' })).toEqual({ Refresh: '5; url=/home', Link: '</a>; rel="next"' });
    expect(restoreHeaderValue('Refresh', shown.Refresh, [refresh])).toBe(refresh);
    expect(restoreHeaderValue('Refresh', shown.Refresh.replace('app.example.com', 'other.example.net'), [refresh])).toContain(MASKED_VALUE);
  });

  it('a path segment with + is not the same as one with a space', () => {
    const original = `https://api.example.com/v1/a+b/${TOKEN}`;
    expect(restoreUrl(`https://api.example.com/v1/a%20b/${MASKED_VALUE}`, original, { sameMethod: true })).toContain(MASKED_VALUE);
    expect(restoreUrl(`https://api.example.com/v1/a+b/${MASKED_VALUE}`, original, { sameMethod: true })).toBe(original);
  });

  it('with no options, only user info is put back', () => {
    const original = `https://u:${SECRET}@api.example.com/v1/reset/${TOKEN}?token=${SECRET}`;
    const out = restoreUrl(maskCapturedUrl(original) as string, original);
    expect(out).toContain(`u:${SECRET}@`);
    expect(out).toContain(`reset/${MASKED_VALUE}?token=${MASKED_VALUE}`);
  });

  it('path, query and fragment values are not put back for another method', () => {
    const original = `https://api.example.com/v1/reset/${TOKEN}?token=${SECRET}`;
    const shown = maskCapturedUrl(original) as string;
    expect(restoreUrl(shown, original, { sameMethod: false })).toContain(MASKED_VALUE);
    expect(restoreUrl(shown, original, { sameMethod: true })).toBe(original);
    // User info is a credential for the host, like a header: kept for the same origin.
    expect(restoreUrl(`https://u:${MASKED_VALUE}@api.example.com/x`, `https://u:${SECRET}@api.example.com/y`, { sameMethod: false }))
      .toBe(`https://u:${SECRET}@api.example.com/x`);
  });

  it('a cookie value is put back only into the cookie of the same name', () => {
    expect(restoreHeaderValue('Cookie', `x=1; sid=${MASKED_VALUE}`, ['sid=fake-cookie-1'])).toBe('x=1; sid=fake-cookie-1');
    expect(restoreHeaderValue('Cookie', `msg=sid=${MASKED_VALUE}`, ['sid=fake-cookie-1'])).toBe(`msg=sid=${MASKED_VALUE}`);
    expect(restoreHeaderValue('Set-Cookie', `sid=${MASKED_VALUE}; Path=/`, ['sid=fake-cookie-1; Path=/; HttpOnly']))
      .toBe('sid=fake-cookie-1; Path=/');
  });

  it('every new URL shape round-trips, as shown and edited', () => {
    for (const url of [
      `https://app.example.com/reset/${SHORT_TOKEN}?lang=en`,
      `https://app.example.com/a/${TOKEN}/b/${JWT}?lang=en`,
      `https://cdn.example.com/static/main.3f9a1c0b7e2d4a6f8b1c3d5e7f9a0b2c.js?lang=en`,
      `https://api.example.com/feed?${TOKEN}&lang=en#token=${SECRET}`,
    ]) {
      const shown = maskCapturedUrl(url) as string;
      expect(restoreUrl(shown, url, { sameMethod: true })).toBe(url);
      // Editing a readable query value keeps path and fragment restores, but nothing in the query goes back.
      const edited = restoreUrl(shown.replace('lang=en', 'lang=fr'), url, { sameMethod: true });
      if (new URL(shown).search.includes(MASKED_VALUE)) expect(edited).toContain(MASKED_VALUE);
      else expect(edited).toBe(url.replace('lang=en', 'lang=fr'));
    }
  });
});

describe('replay from a captured request is bound to its method and path', () => {
  let db: ReturnType<typeof createTestDb>;
  let id: number;
  const original = `https://api.example.com/v1/reset/${TOKEN}?token=${SECRET}`;
  beforeEach(() => {
    db = createTestDb();
    id = Number(db.insert(schema.capturedTraffic).values({
      requestMethod: 'GET', requestUrl: original, requestHeaders: JSON.stringify({ Authorization: `Bearer ${TOKEN}` }),
      responseStatus: 200, type: 'http', capturedAt: new Date(),
    }).run().lastInsertRowid);
  });
  const shown = () => maskCapturedUrl(original) as string;

  it('the same method and path get the values back', () => {
    const out = restoreFromCapture(db as any, { fromTrafficId: id, method: 'GET', url: shown() });
    expect(out).toMatchObject({ ok: true, body: { url: original } });
  });

  it('another method, or another path on the same server, is refused', () => {
    expect(restoreFromCapture(db as any, { fromTrafficId: id, method: 'POST', url: shown() })).toMatchObject({ ok: false, status: 400 });
    const echo = shown().replace('/v1/reset/', '/debug/echo/');
    expect(restoreFromCapture(db as any, { fromTrafficId: id, method: 'GET', url: echo })).toMatchObject({ ok: false, status: 400 });
  });

  it('headers still go back for another path on the same server (replaying with auth)', () => {
    const out = restoreFromCapture(db as any, {
      fromTrafficId: id, method: 'GET', url: 'https://api.example.com/v1/me', headers: { Authorization: `Bearer ${MASKED_VALUE}` },
    });
    expect(out).toMatchObject({ ok: true, body: { headers: { Authorization: `Bearer ${TOKEN}` } } });
  });
});

describe('the document store headers stay with the server they were set for', () => {
  let registry: AiToolRegistry;
  let db: ReturnType<typeof createTestDb>;
  const ADMIN: ToolCaller = { userId: 1, username: 'ui', via: 'session', effectiveScopes: new Set(['core.settings:read', 'core.settings:write']) };
  const URL_KEY = 'document_store_url';
  const HEADERS_KEY = 'document_store_headers';
  const STORED_HEADERS = { Authorization: `Basic ${SECRET}`, 'X-Tenant': 'acme' };

  async function rest(method: string, key: string, body?: unknown) {
    const path = '/v1/settings/:key';
    const ep = getRegisteredEndpoints().find((e) => e.method === method && e.path === path)!;
    const req = buildRequest({ method, path: path.replace(':key', key), params: { key }, query: {}, body, caller: ADMIN });
    return (await runHandler(ep.handler as any, req, 5000, 'test')) as any;
  }
  const stored = (key: string) => db.select().from(schema.settings).all().find((r) => r.key === key)?.value;

  beforeEach(() => {
    clearEndpoints();
    db = createTestDb();
    registry = new AiToolRegistry();
    registerAllTools(registry, db as any, {});
    registerSettingsEndpoints(db as any);
    db.insert(schema.settings).values({ key: URL_KEY, value: `https://sync:${SECRET}@docs.example.com/db` }).run();
    db.insert(schema.settings).values({ key: HEADERS_KEY, value: JSON.stringify(STORED_HEADERS) }).run();
  });

  it('REST: a move to another host is refused unless the headers come with it, in full', async () => {
    const moved = 'https://sync:other-pass@docs.example.net/db';
    const refused = await rest('PUT', URL_KEY, { value: moved });
    expect(refused.status).toBe(400);
    expect(refused.data.error).toMatch(/different server/);
    expect(stored(URL_KEY)).toBe(`https://sync:${SECRET}@docs.example.com/db`);

    const shownHeaders = (await rest('GET', HEADERS_KEY)).data.data.value;
    const masked = await rest('PUT', URL_KEY, { value: moved, headers: shownHeaders });
    expect(masked.status).toBe(400);
    expect(masked.data.error).toMatch(/in full/);
    expect(JSON.parse(stored(HEADERS_KEY)!)).toEqual(STORED_HEADERS);

    const ok = await rest('PUT', URL_KEY, { value: moved, headers: JSON.stringify({ Authorization: 'Basic other-fake' }) });
    expect(ok.status).toBe(200);
    expect(stored(URL_KEY)).toBe(moved);
    expect(JSON.parse(stored(HEADERS_KEY)!)).toEqual({ Authorization: 'Basic other-fake' });
  });

  it('REST: a port or scheme change counts as a move; {} drops the headers', async () => {
    expect((await rest('PUT', URL_KEY, { value: 'https://docs.example.com:8443/db' })).status).toBe(400);
    expect((await rest('PUT', URL_KEY, { value: 'http://docs.example.com/db' })).status).toBe(400);
    expect((await rest('PUT', URL_KEY, { value: 'http://docs.example.com/db', headers: '{}' })).status).toBe(200);
    expect(stored(HEADERS_KEY)).toBeUndefined();
  });

  it('REST: deleting the URL first does not get round the check', async () => {
    expect((await rest('DELETE', URL_KEY)).status).toBe(200);
    expect((await rest('PUT', URL_KEY, { value: 'https://docs.example.net/db' })).status).toBe(400);
    expect(stored(URL_KEY)).toBeUndefined();
  });

  it('REST: the same server keeps the stored headers, masked values included', async () => {
    const shownUrl = (await rest('GET', URL_KEY)).data.data.value;
    const shownHeaders = (await rest('GET', HEADERS_KEY)).data.data.value;
    const res = await rest('PUT', URL_KEY, { value: shownUrl.replace('/db', '/db2'), headers: shownHeaders });
    expect(res.status).toBe(200);
    expect(stored(URL_KEY)).toBe(`https://sync:${SECRET}@docs.example.com/db2`);
    expect(JSON.parse(stored(HEADERS_KEY)!)).toEqual(STORED_HEADERS);
    expect((await rest('PUT', URL_KEY, { value: 'https://docs.example.com/db3' })).status).toBe(200);
  });

  it('update_setting applies the same rule', async () => {
    await expect(registry.executeTool('update_setting', { key: URL_KEY, value: 'https://docs.example.net/db' }))
      .rejects.toThrow(/different server/);
    await expect(registry.executeTool('update_setting', {
      key: URL_KEY, value: 'https://docs.example.net/db', headers: JSON.stringify({ Authorization: `Basic ${MASKED_VALUE}` }),
    })).rejects.toThrow(/in full/);
    await registry.executeTool('update_setting', { key: URL_KEY, value: 'https://docs.example.net/db', headers: '{"X-Tenant":"beta"}' });
    expect(stored(URL_KEY)).toBe('https://docs.example.net/db');
    expect(JSON.parse(stored(HEADERS_KEY)!)).toEqual({ 'X-Tenant': 'beta' });
    await expect(registry.executeTool('update_setting', { key: 'mcp_enabled', value: 'true', headers: '{}' })).rejects.toThrow(/only be sent with/);
  });

  it('a masked password is not put back for another host under a non-web scheme', async () => {
    db.delete(schema.settings).where(eq(schema.settings.key, HEADERS_KEY)).run();
    db.update(schema.settings).set({ value: `couchdb://sync:${SECRET}@docs.example/db` }).where(eq(schema.settings.key, URL_KEY)).run();
    const sent = `couchdb://sync:${MASKED_VALUE}@other.example/db`;
    expect((await rest('PUT', URL_KEY, { value: sent })).status).toBe(400);
    await expect(registry.executeTool('update_setting', { key: URL_KEY, value: sent })).rejects.toThrow(/still contains/);
    expect(stored(URL_KEY)).toBe(`couchdb://sync:${SECRET}@docs.example/db`);
    await registry.executeTool('update_setting', { key: URL_KEY, value: `couchdb://sync:${MASKED_VALUE}@docs.example/db2` });
    expect(stored(URL_KEY)).toBe(`couchdb://sync:${SECRET}@docs.example/db2`);
  });
});
