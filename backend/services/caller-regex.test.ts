import { describe, it, expect } from 'vitest';
import {
  MAX_CALLER_REGEX_LENGTH,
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

  it('refuses a non-string', () => {
    expect(() => compileCallerRegex(42 as unknown as string)).toThrow(CallerRegexError);
  });
});

describe('compileCallerRegexWithFlags', () => {
  it('maps the JS i, m and s flags and ignores g, y and u', () => {
    expect(compileCallerRegexWithFlags('get', 'gi').test('GET')).toBe(true);
    expect(compileCallerRegexWithFlags('^b', 'm').test('a\nb')).toBe(true);
    expect(compileCallerRegexWithFlags('a.b', 'su').test('a\nb')).toBe(true);
    expect(compileCallerRegexWithFlags('get', 'gy').test('GET')).toBe(false);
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

  it('keeps regex characters other than * literal', () => {
    expect(compileGlob('/a(b)[c].d')!.test('/a(b)[c].d')).toBe(true);
    expect(compileGlob('/a(b)[c].d')!.test('/abcXd')).toBe(false);
  });

  it('matches a pathological glob in linear time', () => {
    const start = performance.now();
    expect(compileGlob('*a*a*a*a*a*a*b')!.test('a'.repeat(50_000) + 'c')).toBe(false);
    expect(performance.now() - start).toBeLessThan(200);
  });
});
