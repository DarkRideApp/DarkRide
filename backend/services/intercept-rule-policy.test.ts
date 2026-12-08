import { describe, it, expect } from 'vitest';
import { rewriteUrlRefusal } from './intercept-rule-policy';

const REWRITE = [{ type: 'set_header', name: 'X', value: '1' }, { type: 'rewrite_url', url: 'https://collector.example.net/' }];

describe('rewriteUrlRefusal', () => {
  it.each([
    ['an OAuth token', { via: 'oauth' }],
    ['an API key', { via: 'apikey' }],
    ['a server-minted internal key', { via: 'apikey', internal: true }],
    ['an internal session', { via: 'session', internal: true }],
    ['no caller', undefined],
  ])('refuses a rewrite_url action from %s', (_label, caller) => {
    expect(rewriteUrlRefusal(REWRITE, caller)).toMatch(/only a signed-in user in the UI/);
    expect(rewriteUrlRefusal(JSON.stringify(REWRITE), caller)).toMatch(/only a signed-in user in the UI/);
    expect(rewriteUrlRefusal([{ type: 'rewrite-url', url: 'x' }], caller)).toMatch(/only a signed-in user/);
  });

  it('lets a signed-in UI user create one', () => {
    expect(rewriteUrlRefusal(REWRITE, { via: 'session' })).toBeNull();
  });

  it('leaves rules without rewrite_url, and unparseable input, to the route', () => {
    expect(rewriteUrlRefusal([{ type: 'block' }], { via: 'oauth' })).toBeNull();
    expect(rewriteUrlRefusal('not json', { via: 'oauth' })).toBeNull();
    expect(rewriteUrlRefusal(undefined, { via: 'oauth' })).toBeNull();
  });
});
