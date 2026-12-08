/**
 * Limits for every search that runs a caller regex over many inputs (APK code
 * and assets, traffic lists, saved traffic). RE2 keeps each match linear, but
 * re2js is far slower than V8, so a large APK or capture could still hold the
 * loop for tens of seconds. A search stops at the time budget and returns what
 * it found, flagged as truncated.
 */
export const searchLimits = {
  /** Wall-clock budget for one search, in ms. */
  timeBudgetMs: 2000,
  /**
   * In regex mode, lines longer than this (minified code, embedded data) are
   * skipped; a single value longer than this (a URL or path) is matched on its
   * first this-many characters only.
   */
  maxRegexLineLength: 4000,
};

/** Let other requests run between files. */
export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export class SearchBudget {
  private readonly deadline: number;
  private readonly budgetMs: number;
  private lastYield = performance.now();
  truncatedReason: string | null = null;
  skippedLongLines = 0;
  clippedInputs = 0;

  constructor(budgetMs = searchLimits.timeBudgetMs) {
    this.budgetMs = budgetMs;
    this.deadline = performance.now() + budgetMs;
  }

  /** True (and records why) once the time budget is spent. */
  expired(): boolean {
    if (this.truncatedReason) return true;
    if (performance.now() <= this.deadline) return false;
    this.truncatedReason = `Search stopped after ${this.budgetMs} ms; the results are partial. Narrow it with a path or source filter.`;
    return true;
  }

  /** Yield to the event loop when the search has held it for 20 ms or more. Call between files and lines. */
  async maybeYield(): Promise<void> {
    if (performance.now() - this.lastYield < 20) return;
    await yieldToEventLoop();
    this.lastYield = performance.now();
  }

  /** In regex mode, whether a line is too long to scan (counted, then skipped). */
  skipLine(line: string, regexMode: boolean): boolean {
    if (!regexMode || line.length <= searchLimits.maxRegexLineLength) return false;
    this.skippedLongLines++;
    return true;
  }

  /**
   * The part of one value a regex may scan: the first maxRegexLineLength
   * characters. A longer value is counted, so the response can say some
   * values were matched on their start only.
   */
  clip(input: string): string {
    if (input.length <= searchLimits.maxRegexLineLength) return input;
    this.clippedInputs++;
    return input.slice(0, searchLimits.maxRegexLineLength);
  }

  /** Fields to merge into a search response. */
  report(): { truncated: boolean; truncatedReason?: string; skippedLongLines?: number; clippedInputs?: number } {
    return {
      truncated: this.truncatedReason !== null,
      ...(this.truncatedReason ? { truncatedReason: this.truncatedReason } : {}),
      ...(this.skippedLongLines > 0 ? { skippedLongLines: this.skippedLongLines } : {}),
      ...(this.clippedInputs > 0 ? { clippedInputs: this.clippedInputs } : {}),
    };
  }
}
