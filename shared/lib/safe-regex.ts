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
 * MAX_CALLER_REGEX_INSTRUCTIONS instructions, the bound on its cost per
 * character. A cheap estimate of the program size refuses the very large ones
 * (over MAX_CALLER_REGEX_PROGRAM_SIZE) before they are compiled, since
 * compiling them is itself slow.
 *
 * RE2 has no lookahead, lookbehind or backreferences. A pattern that uses them
 * is refused with a CallerRegexError, which callers turn into a 400 or a tool
 * error: it never falls back to V8.
 */

/** Longest caller regex accepted, in characters. */
export const MAX_CALLER_REGEX_LENGTH = 1000;

/**
 * Largest program the compile guard lets through to the compiler, in
 * instructions: a pattern estimated above this is refused without compiling,
 * since compiling a huge repeat is itself slow. The cost per character is
 * bounded by the much smaller MAX_CALLER_REGEX_INSTRUCTIONS after compiling.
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
  /**
   * Instruction cap (see MAX_CALLER_REGEX_INSTRUCTIONS). Only for patterns built
   * here whose real cost the instruction count overstates: an anchored escaped
   * literal, or a glob, which is bounded by its own width check.
   */
  maxInstructions?: number;
}

const RE2_LIMITS =
  'Patterns run on RE2, which has no lookahead, lookbehind, backreferences, \\uXXXX (write \\x{XXXX}), ' +
  '\\cX, [^] or \\Z.';

/**
 * Rewrite the JavaScript escapes `\uXXXX` and `\u{X…}` to RE2's `\x{…}`. A `\u`
 * whose backslash is itself escaped (`\\u0041`, a literal backslash then `u`) is
 * left alone, and so is everything inside a `\Q…\E` literal run.
 */
export function translateUnicodeEscapes(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch !== '\\') { out += ch; continue; }
    const next = pattern[i + 1];
    if (next === 'Q') {
      const end = pattern.indexOf('\\E', i + 2);
      const stop = end === -1 ? pattern.length : end + 2;
      out += pattern.slice(i, stop);
      i = stop - 1;
      continue;
    }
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
 * Turn every capturing group, named or not, into a non-capturing one. Only
 * whether a pattern matches is ever used, and on re2js each capture costs work
 * for every live thread on every character (`(.?){64}` is three times slower
 * than `(?:.?){64}`). Escapes, classes and `\Q…\E` runs are copied unchanged.
 */
export function dropCaptureGroups(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\') {
      if (pattern[i + 1] === 'Q') {
        const end = pattern.indexOf('\\E', i + 2);
        const stop = end === -1 ? pattern.length : end + 2;
        out += pattern.slice(i, stop);
        i = stop - 1;
      } else {
        out += ch + (pattern[i + 1] ?? '');
        i++;
      }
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
      out += pattern.slice(i, j + 1);
      i = j;
      continue;
    }
    if (ch === '(') {
      if (pattern[i + 1] !== '?') { out += '(?:'; continue; }
      const named = /^\(\?P?<[A-Za-z_][A-Za-z0-9_]*>/.exec(pattern.slice(i, i + 40));
      if (named) { out += '(?:'; i += named[0].length - 1; continue; }
    }
    out += ch;
  }
  return out;
}

/**
 * Most compiled instructions a caller regex may have: the bound on its cost per
 * input character. RE2's NFA visits each instruction at most once per input
 * character, so per-character work is at most program size x the cost of one
 * instruction visit. Measured on re2js (2026-12, 4000-character inputs chosen
 * to keep every thread alive: runs of a, x, K, U+212A, s, U+017F, Greek, Han,
 * digits, spaces and newlines), the worst instruction visit was about 75 ns, on
 * case-folded literals (`(?i)k`, which also matches U+212A) and `\pL` classes;
 * dot and digit repeats were 25 to 30 ns, and zero-width assertion chains such
 * as `(?:.\B\B\B){100}` about 25 ns. 100 instructions x 75 ns = 7.5 us per
 * character, inside the 8 us target for every shape measured. Everyday patterns
 * fit: `^api\d+\.example\.com$` is 21, a UUID 38, `[0-9a-f]{64}$` 67.
 */
export const MAX_CALLER_REGEX_INSTRUCTIONS = 100;

/**
 * Most match "width" a glob may have (see globWidth). Globs are compiled
 * anchored, where the instruction count overstates the cost (an anchored
 * literal runs one thread), so they are bounded by this measure instead.
 */
export const MAX_CALLER_REGEX_WIDTH = 112;

/** Width a `*` in a glob costs. */
const UNBOUNDED_REPEAT_WEIGHT = 4;

export interface PatternEstimate {
  /** Lower-bound estimate of the compiled program size, in instructions. */
  size: number;
}

/**
 * Estimate a pattern's program size without compiling it, so repeat bombs are
 * refused before the slow compile. It is only a guard against slow compiles:
 * the compiled program size is what bounds the cost per character. Every atom
 * counts at least 1, zero-width assertions (`^`, `$`, `\b`, `\B`) included;
 * counted repeats multiply; group syntax (`?:`, `?P<name>`, `?<name>`, flag
 * groups) is not counted.
 */
export function estimatePattern(pattern: string): PatternEstimate {
  interface Frame { size: number; lastSize: number }
  const newFrame = (): Frame => ({ size: 0, lastSize: 0 });
  const stack: Frame[] = [newFrame()];
  const top = () => stack[stack.length - 1];
  let quantified = false; // the previous token was a quantifier (so a following ? is lazy)
  const atom = (size: number) => {
    const f = top();
    f.size += size; f.lastSize = size;
    quantified = false;
  };
  const repeat = (factor: number) => {
    const f = top();
    const size = f.lastSize * factor;
    f.size += size - f.lastSize; f.lastSize = size;
    quantified = true;
  };
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === 'Q') {
        const end = pattern.indexOf('\\E', i + 2);
        const text = pattern.slice(i + 2, end === -1 ? pattern.length : end);
        i = end === -1 ? pattern.length : end + 2;
        if (text.length > 0) {
          // A following repeat applies to the last character only, as in RE2.
          top().size += text.length - 1;
          atom(1);
        }
        continue;
      }
      if ((next === 'p' || next === 'P' || next === 'x') && pattern[i + 2] === '{') {
        const close = pattern.indexOf('}', i + 3);
        i = close === -1 ? pattern.length : close + 1;
      } else if (next === 'p' || next === 'P') {
        i += 3; // \pL: a one-letter class name, one atom
      } else {
        i += 2;
      }
      atom(1);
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
      atom(1);
      continue;
    }
    if (ch === '(') {
      if (pattern[i + 1] === '?') {
        const rest = pattern.slice(i + 2);
        const named = /^P?<([A-Za-z_][A-Za-z0-9_]*)>/.exec(rest);
        const flags = /^[A-Za-z-]*([:)])/.exec(rest);
        if (named) {
          i += 2 + named[0].length;
        } else if (flags && flags[1] === ')') {
          // (?i) and the like: a flag change, not a group or an atom.
          i += 2 + flags[0].length;
          continue;
        } else if (flags) {
          i += 2 + flags[0].length; // (?:  or (?i:
        } else {
          i += 2;
        }
      } else {
        i++;
      }
      stack.push(newFrame());
      quantified = false;
      continue;
    }
    if (ch === ')') {
      const inner = stack.length > 1 ? stack.pop()! : newFrame();
      atom(Math.max(inner.size, 1));
      i++;
      continue;
    }
    if (ch === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(i));
      if (m) {
        const min = Number(m[1]);
        const open = m[2] !== undefined && m[3] === '';
        const max = m[2] === undefined ? min : open ? min + 1 : Number(m[3]);
        repeat(Math.max(max, 1));
        i += m[0].length;
        continue;
      }
    }
    if (ch === '*' || ch === '+' || ch === '?') {
      if (quantified && ch === '?') quantified = false; // lazy marker on the previous quantifier
      else quantified = true;
      i++;
      continue;
    }
    if (ch === '|') {
      top().lastSize = 0;
      quantified = false;
      i++;
      continue;
    }
    atom(1);
    i++;
  }
  while (stack.length > 1) {
    const inner = stack.pop()!;
    atom(Math.max(inner.size, 1));
  }
  return { size: stack[0].size };
}

/** Lower-bound estimate of the compiled program size (see estimatePattern). */
export function estimateProgramSize(pattern: string): number {
  return estimatePattern(pattern).size;
}

function tooBig(size: number): CallerRegexError {
  return new CallerRegexError(
    `Regex pattern is too complex (it expands to about ${size} instructions; the limit is ` +
    `${MAX_CALLER_REGEX_PROGRAM_SIZE}). Use smaller counted repeats such as {1,30}, or + and *.`,
  );
}

function tooCostly(size: number): CallerRegexError {
  return new CallerRegexError(
    `Regex pattern is too costly to match (it compiles to ${size} instructions; the limit is ` +
    `${MAX_CALLER_REGEX_INSTRUCTIONS}, which keeps matching fast). Use + or * instead of counted repeats ` +
    'such as {0,100}, avoid long chains of literals, classes or assertions, and for a long literal search ' +
    'use a plain-text search instead of a regex.',
  );
}

/**
 * Compile a caller-supplied pattern on RE2.
 * @throws CallerRegexError when the pattern is too long, too complex, too costly, or RE2 cannot compile it.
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
  // Guard against slow compiles only; the compiled size below is authoritative.
  const estimate = estimatePattern(translated);
  if (estimate.size > MAX_CALLER_REGEX_PROGRAM_SIZE) throw tooBig(estimate.size);

  let flags = 0;
  if (opts.ignoreCase) flags |= RE2JS.CASE_INSENSITIVE;
  if (opts.multiline) flags |= RE2JS.MULTILINE;
  if (opts.dotAll) flags |= RE2JS.DOTALL;
  let re: RE2JS;
  try {
    re = RE2JS.compile(dropCaptureGroups(translated), flags);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new CallerRegexError(`Invalid regex pattern: ${detail}. ${RE2_LIMITS}`);
  }
  const size = re.programSize();
  if (size > MAX_CALLER_REGEX_PROGRAM_SIZE) throw tooBig(size);
  if (size > (opts.maxInstructions ?? MAX_CALLER_REGEX_INSTRUCTIONS)) throw tooCostly(size);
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
  const key = `${opts.ignoreCase ? 'i' : ''}${opts.multiline ? 'm' : ''}${opts.dotAll ? 's' : ''}:${opts.maxLength ?? ''}:${opts.maxInstructions ?? ''}/${pattern}`;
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
  // A run of * means the same as one * to fnmatch, and each extra one would add width.
  const collapsed = glob.replace(/\*{2,}/g, '*');
  const width = globWidth(collapsed);
  if (width > MAX_CALLER_REGEX_WIDTH) {
    throw new CallerRegexError(
      `Glob is too costly to match (its width is about ${width}; the limit is ${MAX_CALLER_REGEX_WIDTH}). ` +
      'Each * adds 4 and each character after the first * adds 1; use fewer * or a shorter glob.',
    );
  }
  let body = '';
  for (const ch of collapsed) {
    body += ch === '*' ? '.*' : ch === '?' ? '.' : escapeRegexLiteral(ch);
  }
  // dotAll: fnmatch's * and ? match a newline too. The width was checked above
  // on the glob itself: the instruction count would also charge the anchored text
  // before the first *, which costs nothing per character.
  const compiled = compileCallerRegex(`^${body}$`, { dotAll: true, maxLength: Infinity, maxInstructions: Infinity });
  return { source: glob, test: compiled.test };
}

/**
 * Match width of a glob (see MAX_CALLER_REGEX_WIDTH). The glob is anchored, so
 * text before the first * is matched by a single thread and is free; after it,
 * each * is 4 and every other character 1. A run of * counts once.
 */
export function globWidth(glob: string): number {
  glob = glob.replace(/\*{2,}/g, '*');
  const first = glob.indexOf('*');
  if (first === -1) return 0;
  let width = 0;
  for (const ch of glob.slice(first)) width += ch === '*' ? UNBOUNDED_REPEAT_WEIGHT : 1;
  return width;
}

const globCache = new Map<string, CallerRegex | null>();

/**
 * compileGlob with a cache, for matching. A glob that does not compile never
 * matches: configuration routes validate globs with compileGlob first, so this
 * only happens for state set before that check (or before a limit tightened).
 * `onRefused` is called once per such glob, when it is first compiled, so the
 * caller can log why the rule is inactive.
 */
export function cachedGlob(glob: string, onRefused?: (glob: string, reason: string) => void): CallerRegex | null {
  if (globCache.has(glob)) return globCache.get(glob)!;
  let compiled: CallerRegex | null;
  try {
    compiled = compileGlob(glob);
  } catch (err) {
    compiled = null;
    onRefused?.(glob, err instanceof Error ? err.message : String(err));
  }
  if (globCache.size >= CACHE_LIMIT) globCache.clear();
  globCache.set(glob, compiled);
  return compiled;
}

/** Why a glob cannot be used (it never matches), or null when it compiles. */
export function globProblem(glob: string): string | null {
  try {
    compileGlob(glob);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}
