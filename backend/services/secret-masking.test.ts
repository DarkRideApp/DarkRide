import { describe, it, expect } from 'vitest';
import {
  MASKED_VALUE,
  formatCredential,
  formatProxy,
  maskCustomFields,
  maskProxyUrl,
  mayReadSecrets,
  parseCustomFields,
  restoreMaskedCustomFields,
  restoreMaskedProxyUrl,
} from './secret-masking';

describe('mayReadSecrets', () => {
  it('needs a caller whose scopes cover the scope', () => {
    expect(mayReadSecrets(undefined, 'core.credentials:secrets')).toBe(false);
    expect(mayReadSecrets({}, 'core.credentials:secrets')).toBe(false);
    expect(mayReadSecrets({ effectiveScopes: new Set(['core.credentials:read']) }, 'core.credentials:secrets')).toBe(false);
    expect(mayReadSecrets({ effectiveScopes: new Set(['core.credentials:secrets']) }, 'core.credentials:secrets')).toBe(true);
  });

  it('follows the wildcard rules', () => {
    expect(mayReadSecrets({ effectiveScopes: new Set(['core.admin:*']) }, 'core.proxies:secrets')).toBe(true);
    expect(mayReadSecrets({ effectiveScopes: new Set(['core.proxies:*']) }, 'core.proxies:secrets')).toBe(true);
    expect(mayReadSecrets({ effectiveScopes: new Set(['core.credentials:*']) }, 'core.proxies:secrets')).toBe(false);
  });
});

describe('maskProxyUrl', () => {
  it('masks the password and keeps the user name', () => {
    expect(maskProxyUrl('http://bob:pw@proxy.example.com:8080')).toBe('http://bob:****@proxy.example.com:8080/');
  });

  it('returns a URL without a password exactly as given', () => {
    expect(maskProxyUrl('http://proxy.example.com:8080')).toBe('http://proxy.example.com:8080');
    expect(maskProxyUrl('http://bob@proxy.example.com:8080')).toBe('http://bob@proxy.example.com:8080');
    expect(maskProxyUrl('not a url')).toBe('not a url');
  });
});

describe('formatCredential', () => {
  const row = { id: 1, appId: 'a', username: 'u', password: 'pw', customFields: '{"k":"v","n":"2"}' };

  it('masks the password and every custom field value, keeping the names', () => {
    expect(formatCredential(row, false)).toEqual({ ...row, password: MASKED_VALUE, customFields: { k: MASKED_VALUE, n: MASKED_VALUE } });
  });

  it('parses custom fields and keeps raw values when revealed', () => {
    expect(formatCredential(row, true)).toEqual({ ...row, customFields: { k: 'v', n: '2' } });
  });

  it('handles missing and unreadable custom fields', () => {
    expect(formatCredential({ ...row, customFields: null }, false).customFields).toBeNull();
    expect(formatCredential({ ...row, customFields: '{bad' }, false).customFields).toBeNull();
    expect(parseCustomFields('[1,2]')).toBeNull();
    expect(maskCustomFields(null)).toBeNull();
  });
});

describe('formatProxy', () => {
  const row = { id: 1, url: 'http://bob:pw@h:1', username: 'bob', password: 'pw' as string | null, enabled: true };

  it('masks the password field and the URL password', () => {
    expect(formatProxy(row, false)).toEqual({ ...row, url: 'http://bob:****@h:1/', password: MASKED_VALUE });
  });

  it('leaves a missing password null', () => {
    expect(formatProxy({ ...row, password: null }, false).password).toBeNull();
  });

  it('returns the row unchanged when revealed', () => {
    expect(formatProxy(row, true)).toBe(row);
  });
});

describe('restoreMaskedCustomFields', () => {
  it('swaps the mask for the stored value of the same name and keeps everything else as sent', () => {
    expect(restoreMaskedCustomFields(
      { a: MASKED_VALUE, b: 'new', c: MASKED_VALUE },
      { a: 'old-a', b: 'old-b' },
    )).toEqual({ a: 'old-a', b: 'new', c: MASKED_VALUE });
  });

  it('does not read inherited names from the stored object', () => {
    expect(restoreMaskedCustomFields({ toString: MASKED_VALUE }, {})).toEqual({ toString: MASKED_VALUE });
    expect(restoreMaskedCustomFields({ a: MASKED_VALUE }, null)).toEqual({ a: MASKED_VALUE });
  });
});

describe('restoreMaskedProxyUrl', () => {
  const stored = 'http://bob:pw%40x@proxy.example.com:8080';

  it('gives back the stored URL exactly for its masked form', () => {
    expect(restoreMaskedProxyUrl(maskProxyUrl(stored), stored)).toBe(stored);
  });

  it('keeps the stored password under a changed host', () => {
    expect(restoreMaskedProxyUrl('http://bob:****@other.example.com:1', stored)).toBe('http://bob:pw%40x@other.example.com:1/');
  });

  it('takes a new password, a URL without one, or anything unparseable as sent', () => {
    expect(restoreMaskedProxyUrl('http://bob:new@proxy.example.com:8080', stored)).toBe('http://bob:new@proxy.example.com:8080');
    expect(restoreMaskedProxyUrl('http://proxy.example.com:8080', stored)).toBe('http://proxy.example.com:8080');
    expect(restoreMaskedProxyUrl('nonsense', stored)).toBe('nonsense');
  });

  it('stores a literal **** when nothing was stored to restore', () => {
    expect(restoreMaskedProxyUrl('http://bob:****@h:1', 'http://h:1')).toBe('http://bob:****@h:1');
  });
});
