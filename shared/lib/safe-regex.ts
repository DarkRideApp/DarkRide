import { RE2JS } from 're2js';

/**
 * Regular expressions written by a caller (API request, MCP tool argument,
 * stored catalogue pattern, automation script, a filter typed in the UI) run
 * on RE2, never on V8's backtracking engine. RE2 matches in time linear in the
 * input, so a pattern such as `(a+)+$` cannot stall the event loop.
 *
 * Linear is not cheap by itself: RE2's cost per input character grows with the
 * size of the compiled program, and counted repeats expand into copies
 * (`x.{999}` is about 1000 instructions). So a pattern is refused when it is
 * longer than MAX_CALLER_REGEX_LENGTH characters or compiles to more than
 * MAX_CALLER_REGEX_PROGRAM_SIZE instructions. A cheap estimate of the program
 * size refuses the large ones before they are compiled, since compiling them
 * is itself slow.
 *
 * RE2 has no lookahead, lookbehind or backreferences. A pattern that uses them
 * is refused with a CallerRegexError, which callers turn into a 400 or a tool
 * error: it never falls back to V8.
 */

/** Longest caller regex accepted, in characters. */
export const MAX_CALLER_REGEX_LENGTH = 1000;

/**
 * Largest compiled RE2 program accepted, in instructions. Everyday patterns are
 * far below it: `^api\d+\.example\.com$` is 21, a UUID pattern 38, `\w{1,255}`
 * 511, and the largest single repeat RE2 allows, `.{0,1000}`, is 2002. At this
 * size one match over a 300-character URL takes about 2 ms on re2js.
 */
export const MAX_CALLER_REGEX_PROGRAM_SIZE = 2500;

export class CallerRegexError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CallerRegexError';
  }
}

/** A compiled caller regex. `test` reports whether the pattern matches anywhere in the input. */
export interface CallerRegex {
  readonly source: string;
  test(input: string): boolean;
}

export interface CallerRegexOptions {
  ignoreCase?: boolean;
  multiline?: boolean;
  dotAll?: boolean;
  /** Length cap for a pattern built from a shorter caller value (escaped exact or glob patterns). */
  maxLength?: number;
}

const RE2_LIMITS =
  'Patterns run on RE2, which has no lookahead, lookbehind, backreferences, \\uXXXX (write \\x{XXXX}), ' +
  '\\cX, [^] or \\Z.';

/**
 * Rewrite the JavaScript escapes `\uXXXX` and `\u{X…}` to RE2's `\x{…}`. A `\u`
 * whose backslash is itself escaped (`\\u0041`, a literal backslash then `u`) is left alone.
 */
export function translateUnicodeEscapes(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = pattern[i + 1];
    if (next === 'u') {
      const rest = pattern.slice(i + 2);
      const four = /^[0-9a-fA-F]{4}/.exec(rest);
      const braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(rest);
      if (braced) { out += `\\x{${braced[1]}}`; i += 1 + braced[0].length; continue; }
      if (four) { out += `\\x{${four[0]}}`; i += 1 + 4; continue; }
    }
    // Any other escape: copy the backslash and the escaped character as a pair,
    // so an escaped backslash is never read as the start of a new escape.
    out += ch + (next ?? '');
    i++;
  }
  return out;
}

/**
 * A lower-bound estimate of the compiled program size, without compiling: one
 * per atom, groups summed, counted repeats multiplied. It never over-counts much
 * (a class or a flag group is one), so refusing on it never refuses a pattern
 * the real check would accept, and it catches repeat bombs before the slow compile.
 */
export function estimateProgramSize(pattern: string): number {
  const stack: number[] = [0];
  let last = 0; // cost of the most recent atom or group, for a following repeat
  const add = (cost: number) => { stack[stack.length - 1] += cost; last = cost; };
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === 'Q') {
        const end = pattern.indexOf('\\E', i + 2);
        const lit = end === -1 ? pattern.length - (i + 2) : end - (i + 2);
        stack[stack.length - 1] += lit;
        last = lit > 0 ? 1 : 0;
        i = end === -1 ? pattern.length : end + 2;
        continue;
      }
      if ((next === 'p' || next === 'P' || next === 'x') && pattern[i + 2] === '{') {
        const close = pattern.indexOf('}', i + 3);
        i = close === -1 ? pattern.length : close + 1;
      } else {
        i += 2;
      }
      add(1);
      continue;
    }
    if (ch === '[') {
      let j = i + 1;
      if (pattern[j] === '^') j++;
      if (pattern[j] === ']') j++;
      while (j < pattern.length && pattern[j] !== ']') {
        if (pattern[j] === '\\') j += 2;
        else if (pattern[j] === '[' && pattern[j + 1] === ':') {
          const close = pattern.indexOf(':]', j + 2);
          j = close === -1 ? j + 1 : close + 2;
        } else j++;
      }
      i = j + 1;
      add(1);
      continue;
    }
    if (ch === '(') { stack.push(0); i++; continue; }
    if (ch === ')') {
      const inner = stack.length > 1 ? stack.pop()! : 0;
      add(Math.max(inner, 1));
      i++;
      continue;
    }
    if (ch === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      if (m) {
        const min = Number(m[1]);
        const max = m[2] === undefined ? min : m[3] === '' ? min + 1 : Number(m[3]);
        // Replace the repeated atom's cost with its expanded cost.
        const expanded = last * Math.max(max, 1);
        stack[stack.length - 1] += expanded - last;
        last = expanded;
        i += m[0].length;
        continue;
      }
    }
    if (ch === '*' || ch === '+' || ch === '?' || ch === '|') { i++; continue; }
    add(1);
    i++;
  }
  return stack.reduce((a, b) => a + b, 0);
}

function tooBig(size: number): CallerRegexError {
  return new CallerRegexError(
    `Regex pattern is too complex (it expands to about ${size} instructions; the limit is ` +
    `${MAX_CALLER_REGEX_PROGRAM_SIZE}). Use smaller counted repeats such as {1,100}, or + and *.`,
  );
}

/**
 * Compile a caller-supplied pattern on RE2.
 * @throws CallerRegexError when the pattern is too long, too complex, or RE2 cannot compile it.
 */
export function compileCallerRegex(pattern: string, opts: CallerRegexOptions = {}): CallerRegex {
  if (typeof pattern !== 'string') {
    throw new CallerRegexError('Regex pattern must be a string');
  }
  const maxLength = opts.maxLength ?? MAX_CALLER_REGEX_LENGTH;
  if (pattern.length > maxLength) {
    throw new CallerRegexError(
      `Regex pattern is too long (${pattern.length} characters; the limit is ${MAX_CALLER_REGEX_LENGTH})`,
    );
  }
  const translated = translateUnicodeEscapes(pattern);
  const estimate = estimateProgramSize(translated);
  if (estimate > MAX_CALLER_REGEX_PROGRAM_SIZE) throw tooBig(estimate);

  let flags = 0;
  if (opts.ignoreCase) flags |= RE2JS.CASE_INSENSITIVE;
  if (opts.multiline) flags |= RE2JS.MULTILINE;
  if (opts.dotAll) flags |= RE2JS.DOTALL;
  let re: RE2JS;
  try {
    re = RE2JS.compile(translated, flags);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CallerRegexError(`Invalid regex pattern: ${detail}. ${RE2_LIMITS}`);
  }
  const size = re.programSize();
  if (size > MAX_CALLER_REGEX_PROGRAM_SIZE) throw tooBig(size);
  return {
    source: pattern,
    test: (input: string) => re.matcher(input).find(),
  };
}

/**
 * Compile a caller pattern that came with JavaScript RegExp flags (for example a
 * RegExp serialised out of an automation script). `i`, `m` and `s` carry over;
 * `g`, `u`, `d` and `v` do not change whether a pattern matches, so they are ignored.
 * `y` (sticky) would change what matches, and RE2 has no equivalent, so it is refused.
 */
export function compileCallerRegexWithFlags(pattern: string, jsFlags = ''): CallerRegex {
  if (jsFlags.includes('y')) {
    throw new CallerRegexError('The y (sticky) regex flag is not supported; anchor the pattern with ^ instead.');
  }
  return compileCallerRegex(pattern, {
    ignoreCase: jsFlags.includes('i'),
    multiline: jsFlags.includes('m'),
    dotAll: jsFlags.includes('s'),
  });
}

/** Return the error message for a pattern, or null when it compiles. */
export function callerRegexProblem(pattern: string, opts: CallerRegexOptions = {}): string | null {
  try {
    compileCallerRegex(pattern, opts);
    return null;
  } catch (err) {
    if (err instanceof CallerRegexError) return err.message;
    throw err;
  }
}

const CACHE_LIMIT = 256;
const cache = new Map<string, CallerRegex>();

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

/** Escape every regex metacharacter, so the text matches literally. */
export function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Full-match matcher for a glob (hold rules' hostname and path, catalogue
 * wildcards), on RE2, with the same meaning as Python's fnmatch, which the
 * capture addon uses for the same hold rules: `*` is any run of characters, `?`
 * is exactly one character, and every other character is literal (a backslash
 * included). fnmatch's character sets (`[seq]`, `[!seq]`) are refused rather
 * than reimplemented, so the two can never disagree about a glob.
 * @throws CallerRegexError when the glob is too long, too complex or uses `[` or `]`.
 */
export function compileGlob(glob: string): CallerRegex {
  if (typeof glob !== 'string') throw new CallerRegexError('Glob must be a string');
  if (glob.length > MAX_CALLER_REGEX_LENGTH) {
    throw new CallerRegexError(
      `Glob is too long (${glob.length} characters; the limit is ${MAX_CALLER_REGEX_LENGTH})`,
    );
  }
  if (/[[\]]/.test(glob)) {
    throw new CallerRegexError('Glob character sets ([...]) are not supported; use * for any run of characters or ? for one.');
  }
  let body = '';
  for (const ch of glob) {
    body += ch === '*' ? '.*' : ch === '?' ? '.' : escapeRegexLiteral(ch);
  }
  // dotAll: fnmatch's * and ? match a newline too.
  const compiled = compileCallerRegex(`^${body}$`, { dotAll: true, maxLength: Infinity });
  return { source: glob, test: compiled.test };
}

const globCache = new Map<string, CallerRegex | null>();

/**
 * compileGlob with a cache, for matching. A glob that does not compile never
 * matches: configuration routes validate globs with compileGlob first, so this
 * only happens for state set before that check.
 */
export function cachedGlob(glob: string): CallerRegex | null {
  if (globCache.has(glob)) return globCache.get(glob)!;
  let compiled: CallerRegex | null;
  try {
    compiled = compileGlob(glob);
  } catch {
    compiled = null;
  }
  if (globCache.size >= CACHE_LIMIT) globCache.clear();
  globCache.set(glob, compiled);
  return compiled;
}
