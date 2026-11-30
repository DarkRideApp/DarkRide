import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const BACKEND = join(__dirname, '..');
const EXCLUDED = new Set(['services/device-manager.ts', 'services/ios-device-manager.ts']);

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && !name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** Index of the matching close paren for the open paren at `open`, or -1. */
function closeParen(src: string, open: number): number {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

/** True when the argument list contains a top-level comma (i.e. a second argument). */
function hasSecondArg(args: string): boolean {
  let depth = 0;
  for (const c of args) {
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) return true;
  }
  return false;
}

describe('busy callers', () => {
  it('every markBusy/tryAcquireBusy call outside the managers names a reason', () => {
    const offenders: string[] = [];
    let checked = 0;
    for (const file of walk(BACKEND)) {
      const rel = relative(BACKEND, file).split(sep).join('/');
      if (EXCLUDED.has(rel)) continue;
      const src = readFileSync(file, 'utf8');
      // `?.(` covers optional calls such as deviceManager?.markBusy?.(id, 'frida')
      const re = /\b(markBusy|tryAcquireBusy)\??\.?\(/g;
      for (let m = re.exec(src); m; m = re.exec(src)) {
        const open = m.index + m[0].length - 1;
        const close = closeParen(src, open);
        const args = close === -1 ? '' : src.slice(open + 1, close);
        checked++;
        if (!hasSecondArg(args)) {
          const line = src.slice(0, m.index).split('\n').length;
          offenders.push(`${rel}:${line} ${m[0]}${args.trim()})`);
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
