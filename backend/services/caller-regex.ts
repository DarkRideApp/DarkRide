import { RE2JS } from 're2js';

/**
 * Regular expressions written by a caller (API request, MCP tool argument,
 * stored catalogue pattern, automation script) run on RE2, never on V8's
 * backtracking engine. RE2 matches in time linear in the input, so a pattern
 * such as `(a+)+$` cannot stall the event loop.
 *
 * RE2 has no lookahead, lookbehind or backreferences. A pattern that uses
 * them is refused with a CallerRegexError, which callers turn into a 400 or a
 * tool error: it never falls back to V8.
 */

/** Longest caller regex accepted, in characters. */
export const MAX_CALLER_REGEX_LENGTH = 1000;

export class CallerRegexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CallerRegexError';
  }
}

const CACHE_LIMIT = 256;
const cache = new Map<string, CallerRegex>();

/** A compiled caller regex. `test` reports whether the pattern matches anywhere in the input. */
export interface CallerRegex {
  readonly source: string;
  test(input: string): boolean;
}

export interface CallerRegexOptions {
  ignoreCase?: boolean;
  multiline?: boolean;
  dotAll?: boolean;
}

/**
 * Compile a caller-supplied pattern on RE2.
 * @throws CallerRegexError when the pattern is too long or RE2 cannot compile it.
 */
export function compileCallerRegex(pattern: string, opts: CallerRegexOptions = {}): CallerRegex {
  if (typeof pattern !== 'string') {
    throw new CallerRegexError('Regex pattern must be a string');
  }
  if (pattern.length > MAX_CALLER_REGEX_LENGTH) {
    throw new CallerRegexError(
      `Regex pattern is too long (${pattern.length} characters; the limit is ${MAX_CALLER_REGEX_LENGTH})`,
    );
  }
  let flags = 0;
  if (opts.ignoreCase) flags |= RE2JS.CASE_INSENSITIVE;
  if (opts.multiline) flags |= RE2JS.MULTILINE;
  if (opts.dotAll) flags |= RE2JS.DOTALL;
  let re: RE2JS;
  try {
    re = RE2JS.compile(pattern, flags);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CallerRegexError(
      `Invalid regex pattern: ${detail}. Patterns run on RE2, which has no lookahead, ` +
      'lookbehind or backreferences.',
    );
  }
  return {
    source: pattern,
    test: (input: string) => re.matcher(input).find(),
  };
}

/**
 * Compile a caller pattern that came with JavaScript RegExp flags (for example a
 * RegExp serialised out of an automation script). `i`, `m` and `s` carry over;
 * `g`, `y`, `u`, `d` and `v` do not change whether a pattern matches, so they are ignored.
 */
export function compileCallerRegexWithFlags(pattern: string, jsFlags = ''): CallerRegex {
  return compileCallerRegex(pattern, {
    ignoreCase: jsFlags.includes('i'),
    multiline: jsFlags.includes('m'),
    dotAll: jsFlags.includes('s'),
  });
}

/** Return the RE2 error message for a pattern, or null when it compiles. */
export function callerRegexProblem(pattern: string, opts: CallerRegexOptions = {}): string | null {
  try {
    compileCallerRegex(pattern, opts);
    return null;
  } catch (err) {
    if (err instanceof CallerRegexError) return err.message;
    throw err;
  }
}

/**
 * compileCallerRegex with a small cache, for patterns matched many times in a row
 * (UI selectors walk every node of a view tree). Errors are not cached.
 */
export function cachedCallerRegex(pattern: string, opts: CallerRegexOptions = {}): CallerRegex {
  const key = `${opts.ignoreCase ? 'i' : ''}${opts.multiline ? 'm' : ''}${opts.dotAll ? 's' : ''}/${pattern}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const compiled = compileCallerRegex(pattern, opts);
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, compiled);
  return compiled;
}

const globCache = new Map<string, CallerRegex | null>();

/**
 * Full-match matcher for a simple `*` glob (the hold rules' hostname and path), on RE2.
 * On V8 a glob such as `*a*a*a*a*b` becomes a polynomial-time regex; on RE2 it is linear.
 * Returns null when the glob cannot be compiled, which callers treat as "no match".
 */
export function compileGlob(glob: string): CallerRegex | null {
  if (globCache.has(glob)) return globCache.get(glob)!;
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  let compiled: CallerRegex | null;
  try {
    const re = RE2JS.compile(`^${escaped}$`);
    compiled = { source: glob, test: (input: string) => re.matcher(input).find() };
  } catch {
    compiled = null;
  }
  if (globCache.size >= CACHE_LIMIT) globCache.clear();
  globCache.set(glob, compiled);
  return compiled;
}
