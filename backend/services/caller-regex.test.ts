import { describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  MAX_CALLER_REGEX_LENGTH,
  MAX_CALLER_REGEX_PROGRAM_SIZE,
  MAX_CALLER_REGEX_INSTRUCTIONS,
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
    // (?:) compiles to nothing, so this pattern is at the length cap and nowhere near the instruction cap.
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
    '.{0,40}',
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
  it('does not hand an exempt compile to a caller that uses the default limits', () => {
    const wide = '\\w{1,255}';
    expect(() => cachedCallerRegex(wide, { maxInstructions: Infinity })).not.toThrow();
    expect(() => cachedCallerRegex(wide)).toThrow(CallerRegexError);
  });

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
  for (const c of ['a', 'A', '1', 'x', 'é', '/', '.', ' ', 'k', '\u212A', 's', '\u017F', 'α', '中', '\n']) {
    out.push(c.repeat(n), c.repeat(n - 1) + '!', (c.repeat(39) + '!').repeat(n / 40), (c.repeat(199) + '!').repeat(n / 200));
  }
  out.push('ab1!'.repeat(n / 4), 'a '.repeat(n / 2), 'a\n'.repeat(n / 2), 'aα中K1 '.repeat(667).slice(0, n),
    'https://api.example.com/v1/users/123?x=1'.padEnd(n, 'a'));
  return out;
})();

/** Worst µs per input character over ADVERSARIAL_INPUTS, each input timed as the median of 5 runs. */
function worstMicrosPerChar(test: (s: string) => boolean): number {
  let worst = 0;
  for (const input of ADVERSARIAL_INPUTS) {
    test(input);
    const runs: number[] = [];
    for (let run = 0; run < 5; run++) {
      const start = performance.now();
      test(input);
      runs.push(performance.now() - start);
    }
    runs.sort((x, y) => x - y);
    worst = Math.max(worst, (runs[2] * 1000) / input.length);
  }
  return worst;
}

// MAX_CALLER_REGEX_INSTRUCTIONS keeps every accepted pattern at or under about
// 8 µs per character on re2js. The assertion allows 3x that, so a loaded CI
// machine does not flake; the shapes the cap is meant to stop cost 25 to 140.
const LOOSE_MICROS_PER_CHAR = 24;

const B = (n: number) => '\\B'.repeat(n);

describe('cost per input character', () => {
  // One or more patterns from every shape that got past an earlier, estimate-based
  // bound. Each must be refused, or accepted and fast on adversarial input.
  it.each([
    // zero-width assertion chains: each assertion is work per thread per character
    '(?:.' + B(23) + '){100}$',
    '(?:.' + B(20) + '){100}',
    '(?:x' + B(20) + '){100}$',
    '(?:.\\b\\B){100}$',
    '(?:.(?:^|$|\\b|\\B)){50}$',
    '.*' + B(98) + '$',
    // optional and nested counted repeats
    '(?:.{0,30}){30}$',
    '(?:\\p{L}{0,30}){30}$',
    '.{0,1000}$',
    '(.?){100}$',
    '(?:(?:(?:a?)?)?){14}$',
    // repeats of unbounded repeats
    '(?:a*){600}$',
    'a*'.repeat(50) + '$',
    '(?:.*?){28}$',
    '(?:x{1,}){27}$',
    // empty alternation branches
    '(|.){112}$',
    '(|.|){111}$',
    '(?:|.){112}$',
    '(|.)'.repeat(111) + '$',
    // case folding (k, K, U+212A; s, S, U+017F)
    '(?i)' + 'k'.repeat(100) + '$',
    '(?i)' + 's'.repeat(100) + '$',
    '(?i)' + '(|k)'.repeat(60) + '$',
    '(?i)[a-z]{112}$',
    // Unicode classes, with and without braces
    '\\pL{112}$',
    '\\PL{112}$',
    '[\\pL\\pN]{112}$',
    '[\\p{Greek}\\p{Han}\\p{Latin}\\p{Cyrillic}]{112}$',
    '(?:\\pL|\\pN|\\pP|\\pS){28}$',
    '(?:\\pL\\b|\\pN\\B){56}$',
    // long counted repeats and literal runs
    '\\w{1,255}$',
    '\\d{200}$',
    '(?P<identifier>\\d){200}',
    '(?i)' + 'a'.repeat(990) + '$',
    // ordinary patterns
    '(a+)+$',
    '(.*)*$',
    '(a|aa)+$',
    '(?:[a-z]+[0-9]*)+$',
    '.{0,40}$',
    '[0-9a-f]{64}$',
    '\\w{1,64}$',
    '(?i)' + 'k'.repeat(90) + '$',
    '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
    '(?i)https?://[a-z0-9.-]+/v[0-9]+/(users|orders)/[^/?#]+(\\?.*)?$',
  ])('%s is refused, or runs within the bound on adversarial input', (pattern) => {
    let re;
    try {
      re = compileCallerRegex(pattern);
    } catch (err) {
      expect(err).toBeInstanceOf(CallerRegexError);
      return;
    }
    expect(worstMicrosPerChar(re.test)).toBeLessThan(LOOSE_MICROS_PER_CHAR);
  });

  it.each([
    '(?:.' + B(23) + '){100}$',
    '(?:.{0,30}){30}$',
    '(?:a*){600}$',
    '(?:\\p{L}{0,30}){30}$',
    '(|.){112}$',
    '(?i)' + 'k'.repeat(100) + '$',
    '\\pL{112}$',
    '.{0,1000}$',
  ])('refuses the costly shape %s', (pattern) => {
    expect(() => compileCallerRegex(pattern)).toThrow(/too costly to match|too complex/);
  });

  it('names the instruction limit when it refuses', () => {
    expect(() => compileCallerRegex('.{0,100}$')).toThrow(
      new RegExp(`too costly to match \\(it compiles to 203 instructions; the limit is ${MAX_CALLER_REGEX_INSTRUCTIONS}`),
    );
  });

  it.each([
    '^api\\d+\\.example\\.com$',
    '[0-9a-f]{64}$',
    '.{0,40}$',
    '\\d{80}$',
    '(?P<identifier>\\d){20}$',
    '(?i)' + 'k'.repeat(90) + '$',
    '\\pL{90}$',
  ])('accepts %s', (pattern) => {
    expect(() => compileCallerRegex(pattern)).not.toThrow();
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

  it('counts \\pL, without braces, as one atom', () => {
    expect(estimatePattern('\\pL')).toEqual({ size: 1 });
    expect(estimatePattern('\\pL')).toEqual(estimatePattern('\\p{L}'));
    expect(estimatePattern('\\PN{50}').size).toBe(50);
  });

  it('counts zero-width assertions as atoms too', () => {
    expect(estimatePattern('^$\\b\\B').size).toBe(4);
    expect(estimatePattern('(?:.' + B(23) + '){100}').size).toBe(2400);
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
