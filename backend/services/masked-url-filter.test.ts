import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { MASKED_VALUE } from './secret-masking';
import { likeMatcher, scanMaskedUrls, MASKED_SCAN_BATCH } from './masked-url-filter';

describe('likeMatcher', () => {
  const sqlite = new Database(':memory:');
  const stmt = sqlite.prepare('SELECT ? LIKE ? AS m');
  const texts = [
    'https://api.example.com/v1/items?page=1',
    'HTTPS://API.EXAMPLE.COM/V1/Items',
    'https://cdn.example.com/a_b.png',
    'line1\nline2',
    '',
    'café/ÉTÉ',
    `https://api.example.com/v1/me?access_token=${MASKED_VALUE}&lang=en`,
  ];
  const patterns = [
    '%', '%example%', '%EXAMPLE.com%', 'https://api.%', '%/v1/items', '%a_b%', '%a\\_b%', '_ttps%', 'line1_line2',
    '%.*%', '%[a]%', '%(%', `%access_token=${MASKED_VALUE}%`, '%access_token=________&%', 'café%', '%été', '', 'x',
  ];

  it('agrees with SQLite LIKE', () => {
    for (const t of texts) {
      for (const p of patterns) {
        const want = (stmt.get(t, p) as { m: number }).m === 1;
        expect(likeMatcher(p)(t), `${JSON.stringify(t)} LIKE ${JSON.stringify(p)}`).toBe(want);
      }
    }
  });

  it('stays fast on a pattern that would backtrack', () => {
    const m = likeMatcher('%a%a%a%a%a%a%a%a%a%a%b');
    const start = Date.now();
    expect(m('a'.repeat(5000))).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});

describe('scanMaskedUrls', () => {
  it('reads in batches, newest first, until enough rows match', async () => {
    const rows = Array.from({ length: MASKED_SCAN_BATCH * 2 + 5 }, (_, i) => ({
      id: i + 1,
      requestUrl: `https://api.example.com/v1/items/${i + 1}`,
    })).reverse();
    const calls: (number | undefined)[] = [];
    const fetch = (beforeId: number | undefined, size: number) => {
      calls.push(beforeId);
      return rows.filter((r) => beforeId === undefined || r.id < beforeId).slice(0, size);
    };
    const hits = await scanMaskedUrls(fetch, [likeMatcher('%/items/1_')], 3);
    expect(hits.map((h) => h.id)).toEqual([19, 18, 17]);
    expect(calls).toHaveLength(2);
  });
});
