import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  MAX_CALLER_REGEX_LENGTH,
  MAX_CALLER_REGEX_PROGRAM_SIZE,
  MAX_CALLER_REGEX_WIDTH,
  estimateProgramSize,
  estimatePattern,
  dropCaptureGroups,
  globWidth,
  globProblem,
  translateUnicodeEscapes,
  cachedGlob,
  CallerRegexError,
  compileCallerRegex,
  compileCallerRegexWithFlags,
  callerRegexProblem,
  cachedCallerRegex,
  compileGlob,
} from './caller-regex';

describe('compileCallerRegex', () => {
  it('matches anywhere in the input, like RegExp.test', () => {
    const re = compileCallerRegex('users/\\d+');
    expect(re.test('https://x/v1/users/42?a=1')).toBe(true);
    expect(re.test('https://x/v1/users/me')).toBe(false);
    expect(re.source).toBe('users/\\d+');
  });

  it('runs a catastrophic pattern in linear time', () => {
    const re = compileCallerRegex('(a+)+$');
    const start = performance.now();
    expect(re.test('a'.repeat(100_000) + 'b')).toBe(false);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('honours ignoreCase, multiline and dotAll', () => {
    expect(compileCallerRegex('ABC').test('xabc')).toBe(false);
    expect(compileCallerRegex('ABC', { ignoreCase: true }).test('xabc')).toBe(true);
    expect(compileCallerRegex('^b$').test('a\nb')).toBe(false);
    expect(compileCallerRegex('^b$', { multiline: true }).test('a\nb')).toBe(true);
    expect(compileCallerRegex('a.b').test('a\nb')).toBe(false);
    expect(compileCallerRegex('a.b', { dotAll: true }).test('a\nb')).toBe(true);
  });

  it.each([
    ['lookahead', 'a(?=b)'],
    ['negative lookahead', 'a(?!b)'],
    ['lookbehind', '(?<=a)b'],
    ['backreference', '(a)\\1'],
    ['\\cX', '\\cA'],
    ['[^]', 'a[^]b'],
    ['\\Z', 'a\\Z'],
    ['syntax error', '(['],
  ])('refuses %s with a CallerRegexError that names RE2', (_name, pattern) => {
    expect(() => compileCallerRegex(pattern)).toThrow(CallerRegexError);
    expect(() => compileCallerRegex(pattern)).toThrow(/Invalid regex pattern: .*RE2/);
  });

  it('accepts a pattern at the length cap and refuses one past it', () => {
    // (?:) adds no width, so this pattern is at the length cap and nowhere near the width cap.
    expect(() => compileCallerRegex('(?:)'.repeat(MAX_CALLER_REGEX_LENGTH / 4))).not.toThrow();
    expect(() => compileCallerRegex('a'.repeat(MAX_CALLER_REGEX_LENGTH + 1)))
      .toThrow(new RegExp(`too long \\(${MAX_CALLER_REGEX_LENGTH + 1} characters; the limit is ${MAX_CALLER_REGEX_LENGTH}\\)`));
  });

  it('refuses a counted-repeat bomb quickly, before compiling it', () => {
    const bomb = 'x.{999}'.repeat(100); // 700 characters, ~100k instructions
    const start = performance.now();
    expect(() => compileCallerRegex(bomb)).toThrow(/too complex.*limit is \d+/);
    expect(performance.now() - start).toBeLessThan(50);
  });

  it('refuses nested repeats whose expansion is over the budget', () => {
    const start = performance.now();
    expect(() => compileCallerRegex('((a{30}){30})'.repeat(76))).toThrow(/too complex/);
    expect(() => compileCallerRegex('(.{31}){32}'.repeat(90))).toThrow(/too complex/);
    expect(performance.now() - start).toBeLessThan(50);
  });

  it.each([
    '^api\\d+\\.example\\.com$',
    '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
    '\\w{1,40}',
    '.{0,50}',
    '[0-9a-f]{64}',
    '^/api/v1/users/\\d+/orders/\\d+/items/\\d+$',
    '(?i)https?://[a-z0-9.-]+/v[0-9]+/(users|orders)/[^/?#]+(\\?.*)?$',
  ])('accepts an ordinary pattern well under the program budget: %s', (pattern) => {
    expect(() => compileCallerRegex(pattern)).not.toThrow();
  });

  it('refuses a non-string', () => {
    expect(() => compileCallerRegex(42 as unknown as string)).toThrow(CallerRegexError);
  });
});

describe('compileCallerRegexWithFlags', () => {
  it('maps the JS i, m and s flags and ignores g, y and u', () => {
    expect(compileCallerRegexWithFlags('get', 'gi').test('GET')).toBe(true);
    expect(compileCallerRegexWithFlags('^b', 'm').test('a\nb')).toBe(true);
    expect(compileCallerRegexWithFlags('a.b', 'su').test('a\nb')).toBe(true);
    expect(compileCallerRegexWithFlags('get', 'gu').test('GET')).toBe(false);
  });

  it('refuses the sticky y flag instead of dropping it', () => {
    expect(() => compileCallerRegexWithFlags('get', 'y')).toThrow(/sticky/);
  });
});

describe('callerRegexProblem', () => {
  it('returns null for a good pattern and the message for a bad one', () => {
    expect(callerRegexProblem('^api\\.')).toBeNull();
    expect(callerRegexProblem('a(?=b)')).toMatch(/RE2/);
  });
});

describe('cachedCallerRegex', () => {
  it('returns the same compiled matcher for the same pattern and options', () => {
    expect(cachedCallerRegex('^x$')).toBe(cachedCallerRegex('^x$'));
    expect(cachedCallerRegex('^x$', { ignoreCase: true })).not.toBe(cachedCallerRegex('^x$'));
  });

  it('still throws for a bad pattern', () => {
    expect(() => cachedCallerRegex('a(?=b)')).toThrow(CallerRegexError);
  });
});

describe('compileGlob', () => {
  it('turns * into "anything" and anchors both ends', () => {
    const g = compileGlob('*.example.com')!;
    expect(g.test('api.example.com')).toBe(true);
    expect(g.test('example.com')).toBe(false);
    expect(g.test('api.example.com.evil')).toBe(false);
  });

  it('treats ? as exactly one character and every other character as literal', () => {
    expect(compileGlob('/a(b){c}.d+')!.test('/a(b){c}.d+')).toBe(true);
    expect(compileGlob('/a(b){c}.d+')!.test('/abcXd')).toBe(false);
    expect(compileGlob('/x?y')!.test('/xQy')).toBe(true);
    expect(compileGlob('/x?y')!.test('/xy')).toBe(false);
    expect(compileGlob('?x')!.test('ax')).toBe(true);
    expect(compileGlob('?x')!.test('x')).toBe(false);
  });

  it('refuses character sets, which fnmatch would read differently', () => {
    for (const g of ['/v1/[abc]', '/v1/[!a]/*', 'a]b']) {
      expect(() => compileGlob(g)).toThrow(/character sets/);
    }
  });

  it('applies the length cap', () => {
    expect(() => compileGlob('a'.repeat(MAX_CALLER_REGEX_LENGTH + 1))).toThrow(/too long/);
  });

  it('cachedGlob returns null for a glob that cannot compile', () => {
    expect(cachedGlob('a'.repeat(MAX_CALLER_REGEX_LENGTH + 1))).toBeNull();
    expect(cachedGlob('*.example.com')!.test('a.example.com')).toBe(true);
  });

  it('matches a pathological glob in linear time', () => {
    const start = performance.now();
    expect(compileGlob('*a*a*a*a*a*a*b')!.test('a'.repeat(50_000) + 'c')).toBe(false);
    expect(performance.now() - start).toBeLessThan(200);
  });
});

// Inputs built to keep the most RE2 threads alive: long runs of one character a
// pattern matches, the same run ending in a near miss, and runs broken by a
// character that matches nothing.
const ADVERSARIAL_INPUTS: string[] = (() => {
  const n = 4000;
  const out: string[] = [];
  // U+212A (Kelvin) and U+017F (long s) fold to k and s.
  for (const c of ['a', 'A', '1', 'x', 'é', '/', '.', ' ', 'k', '\u212A', 's', '\u017F']) {
    out.push(c.repeat(n), c.repeat(n - 1) + '!', (c.repeat(39) + '!').repeat(n / 40), (c.repeat(199) + '!').repeat(n / 200));
  }
  out.push('ab1!'.repeat(n / 4), 'https://api.example.com/v1/users/123?x=1'.padEnd(n, 'a'));
  return out;
})();

/** Worst µs per input character over ADVERSARIAL_INPUTS, best of three runs to shed scheduler noise. */
function worstMicrosPerChar(test: (s: string) => boolean): number {
  let best = Infinity;
  for (let run = 0; run < 3; run++) {
    let worst = 0;
    for (const input of ADVERSARIAL_INPUTS) {
      const start = performance.now();
      test(input);
      worst = Math.max(worst, ((performance.now() - start) * 1000) / input.length);
    }
    best = Math.min(best, worst);
  }
  return best;
}

// Target: an accepted pattern runs at about 5 µs per character on re2js. The
// assertion allows 4x that, so a loaded CI machine does not flake; a pattern
// the cap is meant to stop costs 30 to 140 µs per character.
const LOOSE_MICROS_PER_CHAR = 20;

describe('cost per input character', () => {
  it.each([
    // Each passes the program-size cap but costs 30 to 140 µs per character on re2js.
    '(?:.{0,30}){30}$',
    '(?:a*){600}$',
    '(?:\\p{L}{0,30}){30}$',
    '.{0,1000}$',
    '\\w{1,255}$',
    '(.*a){1000}',
    '(.?){1000}',
    '\\p{L}{1000}$',
    '\\d{200}$',
    '(?P<identifier>\\d){200}',
    '.*'.repeat(500) + '$',
    '(?i)' + 'a'.repeat(990) + '$',
    '(?:a|b)' + 'a'.repeat(990) + '$',
    '(?:(?:(?:a+)+)+)+$',
    // An empty alternation branch makes a group optional, like X?.
    '(|.){112}$',
    '(|.|){111}$',
    '(?:|.){112}$',
    '(|.)'.repeat(111) + '$',
    '(?i)' + '(|k)'.repeat(111) + '$',
    // A case-folded letter matches 2 or 3 characters (k, K, U+212A).
    '(?i)' + 'k'.repeat(100) + '$',
    '(?i)' + 's'.repeat(100) + '$',
  ])('refuses the costly pattern %s', (pattern) => {
    expect(() => compileCallerRegex(pattern)).toThrow(CallerRegexError);
  });

  it('names the width limit when it refuses', () => {
    expect(() => compileCallerRegex('(?:.{0,30}){30}$')).toThrow(
      new RegExp(`too costly to match \\(its width is about 1800; the limit is ${MAX_CALLER_REGEX_WIDTH}\\)`),
    );
  });

  it.each([
    '(a+)+$',
    '(.*)*$',
    '(a|aa)+$',
    '(?:[a-z]+[0-9]*)+$',
    '((a+)+)+$',
    '.{0,50}$',
    '(.?){50}$',
    '[0-9a-f]{64}$',
    '\\d{100}$',
    '(?P<identifier>\\d){100}$',
    'a*'.repeat(25) + '$',
    '.*'.repeat(25) + '$',
    '(?i)' + 'a'.repeat(56) + '$',
    '(?i)' + 'k'.repeat(56) + '$',
    '(?i)' + 's'.repeat(56) + '$',
    'a'.repeat(110) + '$',
    '(|.){50}$',
    '(?:\\d{2,3}){20}$',
    '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
    '(?i)https?://[a-z0-9.-]+/v[0-9]+/(users|orders)/[^/?#]+(\\?.*)?$',
  ])('accepts %s and runs it fast on adversarial input', (pattern) => {
    const re = compileCallerRegex(pattern);
    expect(worstMicrosPerChar(re.test)).toBeLessThan(LOOSE_MICROS_PER_CHAR);
  });

  it.each([
    '*'.repeat(1000),
    '*a'.repeat(20) + '*',
    '*' + 'x'.repeat(100),
    '*.example.com',
    '/v1/*/users/*/orders/*',
  ])('accepts the glob %s and runs it fast on adversarial input', (glob) => {
    const g = compileGlob(glob);
    expect(worstMicrosPerChar(g.test)).toBeLessThan(LOOSE_MICROS_PER_CHAR);
  });

  it('cachedGlob reports a refused glob once, and it never matches', () => {
    const onRefused = vi.fn();
    const bad = '*q'.repeat(30) + '-once';
    expect(cachedGlob(bad, onRefused)).toBeNull();
    expect(cachedGlob(bad, onRefused)).toBeNull();
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(onRefused.mock.calls[0][1]).toMatch(/Glob is too costly/);
    expect(globProblem(bad)).toMatch(/Glob is too costly/);
    expect(globProblem('*.example.com')).toBeNull();
  });

  it('collapses a run of * in a glob, as fnmatch does', () => {
    expect(globWidth('*'.repeat(1000))).toBe(4);
    const g = compileGlob('a' + '*'.repeat(998) + 'b');
    expect(g.test('ab')).toBe(true);
    expect(g.test('a-x-b')).toBe(true);
    expect(g.test('a-x-c')).toBe(false);
  });

  it('refuses a glob with too many * runs, in glob terms', () => {
    expect(() => compileGlob('*a'.repeat(30))).toThrow(/Glob is too costly to match.*Each \* adds 4/);
  });

  it('does not charge the anchored text before the first * of a glob', () => {
    expect(globWidth('/' + 'x'.repeat(900))).toBe(0);
    expect(globWidth('/' + 'x'.repeat(900) + '*')).toBe(4);
    expect(() => compileGlob('/' + 'x'.repeat(900) + '*')).not.toThrow();
  });
});

describe('estimatePattern', () => {
  it('does not count group syntax as atoms', () => {
    const plain = estimatePattern('(\\d){200}');
    expect(estimatePattern('(?P<identifier>\\d){200}')).toEqual(plain);
    expect(estimatePattern('(?<identifier>\\d){200}')).toEqual(plain);
    expect(estimatePattern('(?:\\d){200}')).toEqual(plain);
    expect(estimatePattern('(?i:\\d){200}')).toEqual(plain);
    expect(estimatePattern('(?i)\\d')).toEqual(estimatePattern('\\d'));
    expect(estimatePattern('(?i)\\d').size).toBe(1);
  });

  it('accepts a named group under a counted repeat', () => {
    expect(estimateProgramSize('(?P<identifier>\\d){200}')).toBeLessThanOrEqual(MAX_CALLER_REGEX_PROGRAM_SIZE);
    const re = compileCallerRegex('^(?P<identifier>\\d){20}$');
    expect(re.test('1'.repeat(20))).toBe(true);
    expect(re.test('1'.repeat(19))).toBe(false);
  });

  it('counts a group with an empty or zero-width branch like X?', () => {
    expect(estimatePattern('(|.)').width).toBe(2);
    expect(estimatePattern('(.|)').width).toBe(2);
    expect(estimatePattern('(?:a|^)').width).toBe(2);
    expect(estimatePattern('(|.){112}').width).toBe(224);
    expect(estimatePattern('|.').width).toBe(2);
    expect(estimatePattern('(a|b)').width).toBe(2);
    expect(estimatePattern('(ab|c)').width).toBe(3);
  });

  it('counts \\pL, without braces, as one atom', () => {
    expect(estimatePattern('\\pL')).toEqual({ size: 1, width: 1 });
    expect(estimatePattern('\\pL')).toEqual(estimatePattern('\\p{L}'));
    expect(estimatePattern('\\PN{50}').width).toBe(50);
  });

  it('counts a cased letter as 2 when matched case-insensitively, and follows the flag scope', () => {
    expect(estimatePattern('ab').width).toBe(2);
    expect(estimatePattern('ab', true).width).toBe(4);
    expect(estimatePattern('(?i)ab').width).toBe(4);
    expect(estimatePattern('(?i)12').width).toBe(2);
    expect(estimatePattern('(?i:a)b').width).toBe(3);
    expect(estimatePattern('(?i)a(?-i)b').width).toBe(3);
    expect(estimatePattern('(?i)\\Qab\\E').width).toBe(4);
    expect(() => compileCallerRegex('k'.repeat(100), { ignoreCase: true })).toThrow(/too costly/);
  });

  it('multiplies the width of nested repeats, counting * and + as a bounded factor', () => {
    expect(estimatePattern('a').width).toBe(1);
    expect(estimatePattern('\\d{50}').width).toBe(50);
    expect(estimatePattern('.{0,50}').width).toBe(100);
    expect(estimatePattern('a*').width).toBe(4);
    expect(estimatePattern('(?:a*){600}').width).toBe(2400);
    expect(estimatePattern('(?:.{0,30}){30}').width).toBe(1800);
    expect(estimatePattern('^$\\b').width).toBe(0);
  });
});

describe('dropCaptureGroups', () => {
  it('makes every capturing group non-capturing and leaves the rest alone', () => {
    expect(dropCaptureGroups('(a)(?P<n>b)(?<m>c)(?:d)(?i:e)')).toBe('(?:a)(?:b)(?:c)(?:d)(?i:e)');
    expect(dropCaptureGroups('\\(a[(]\\Q(x)\\E')).toBe('\\(a[(]\\Q(x)\\E');
    expect(dropCaptureGroups('[^]()]+')).toBe('[^]()]+');
  });
});

describe('estimateProgramSize', () => {
  it('never estimates above the real program size for ordinary patterns', async () => {
    const { RE2JS } = await import('re2js');
    for (const p of ['abc', 'a{10}', '(ab){5}', '[a-z]{3,8}', '\\p{L}{20}', 'x.{100}y', '(a|b)+c', '\\Qa.b\\E{3}']) {
      expect(estimateProgramSize(p)).toBeLessThanOrEqual(RE2JS.compile(p).programSize());
    }
  });

  it('multiplies nested counted repeats', () => {
    expect(estimateProgramSize('(a{30}){30}')).toBe(900);
    expect(estimateProgramSize('x.{999}'.repeat(100))).toBeGreaterThan(MAX_CALLER_REGEX_PROGRAM_SIZE);
  });
});

describe('translateUnicodeEscapes', () => {
  it('rewrites \\uXXXX and \\u{X} to \\x{X}', () => {
    expect(translateUnicodeEscapes('\\u0041b')).toBe('\\x{0041}b');
    expect(translateUnicodeEscapes('[\\u00e0-\\u00ff]')).toBe('[\\x{00e0}-\\x{00ff}]');
    expect(translateUnicodeEscapes('\\u{1F600}')).toBe('\\x{1F600}');
  });

  it('leaves the text inside \\Q...\\E alone', () => {
    expect(translateUnicodeEscapes('\\Q\\u0041\\E\\u0042')).toBe('\\Q\\u0041\\E\\x{0042}');
    const re = compileCallerRegex('\\Q\\u0041\\E');
    expect(re.test('\\u0041')).toBe(true);
    expect(re.test('A')).toBe(false);
  });

  it('leaves an escaped backslash followed by u alone', () => {
    expect(translateUnicodeEscapes('\\\\u0041')).toBe('\\\\u0041');
  });

  it('lets a \\u pattern compile and match', () => {
    expect(compileCallerRegex('caf\\u00e9').test('café')).toBe(true);
  });
});

// The capture addon matches the same hold globs with Python's fnmatch. Both
// engines must agree on every glob Node accepts, or a flow could be held by one
// and released by the other.
// fnmatch is in the standard library, so any Python 3 will do: DARKRIDE_TEST_PYTHON,
// else the repo's .venv, else python3 on PATH. The table is skipped without one.
function findPython(): string | null {
  const candidates = [process.env.DARKRIDE_TEST_PYTHON, path.resolve('.venv/bin/python'), 'python3'];
  for (const c of candidates) {
    if (!c) continue;
    if (c.includes('/') && !fs.existsSync(c)) continue;
    const r = spawnSync(c, ['-I', '-c', 'import fnmatch'], { encoding: 'utf8' });
    if (r.status === 0) return c;
  }
  return null;
}
const python = findPython();

const GLOB_CASES: Array<[string, string]> = [
  ['*.example.com', 'api.example.com'],
  ['*.example.com', 'example.com'],
  ['*.example.com', 'api.example.com.evil'],
  ['api.example.com', 'apiXexample.com'],
  ['/v1/*', '/v1/users/9'],
  ['/v1/*', '/v2/users'],
  ['/v1/?', '/v1/a'],
  ['/v1/?', '/v1/ab'],
  ['/v1/?', '/v1/'],
  ['?x', 'ax'],
  ['?x', 'x'],
  ['/x?y', '/x?y'],
  ['/a(b){c}.d+', '/a(b){c}.d+'],
  ['/a(b){c}.d+', '/abcXd'],
  ['/a|b', '/a|b'],
  ['/a|b', '/a'],
  ['/^$', '/^$'],
  ['/back\\slash', '/back\\slash'],
  ['/back\\slash', '/backslash'],
  ['*a*a*a*b', 'aaaab'],
  ['*a*a*a*b', 'aaaac'],
  ['/a*', '/a\nb'],
  ['/a?b', '/a\nb'],
  ['', ''],
  ['', 'x'],
  ['/v1/(x)?/*', '/v1/(x)y/z'],
  ['*', ''],
  ['caf\u00e9/*', 'caf\u00e9/menu'],
  ['/\u00e9?', '/\u00e9x'],
];

describe.skipIf(!python)('compileGlob agrees with Python fnmatch', () => {
  it('gives the same answer for every glob in the table', () => {
    const script = 'import sys, json, fnmatch; print(json.dumps([fnmatch.fnmatch(v, g) for g, v in json.loads(sys.stdin.read())]))';
    const r = spawnSync(python!, ['-I', '-c', script], { input: JSON.stringify(GLOB_CASES), encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const expected: boolean[] = JSON.parse(r.stdout);
    const actual = GLOB_CASES.map(([g, v]) => compileGlob(g).test(v));
    const disagreements = GLOB_CASES
      .map(([g, v], i) => ({ g, v, node: actual[i], python: expected[i] }))
      .filter((c) => c.node !== c.python);
    expect(disagreements).toEqual([]);
  });

  it('refuses every glob that fnmatch reads as a character set', () => {
    const script = 'import sys, json, fnmatch; print(json.dumps([fnmatch.translate(g) for g in json.loads(sys.stdin.read())]))';
    const globs = ['/v1/[abc]', '/v1/[!a]/*', '[a-z]*'];
    const r = spawnSync(python!, ['-I', '-c', script], { input: JSON.stringify(globs), encoding: 'utf8' });
    // fnmatch turns each into a regex class, which Node would not mirror, so Node refuses them.
    for (const t of JSON.parse(r.stdout) as string[]) expect(t).toMatch(/\[/);
    for (const g of globs) expect(() => compileGlob(g)).toThrow(/character sets/);
  });
});
