import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import {
  MAX_CALLER_REGEX_LENGTH,
  MAX_CALLER_REGEX_PROGRAM_SIZE,
  estimateProgramSize,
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
    expect(() => compileCallerRegex('a'.repeat(MAX_CALLER_REGEX_LENGTH))).not.toThrow();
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
    '\\w{1,255}',
    '.{0,1000}',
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
