/**
 * E2E specs that stand in for the capture addon must authenticate.
 *
 * Several Playwright specs seed traffic or hold flows by POSTing to the
 * addon's callback routes themselves. Those routes no longer open for a bare
 * loopback request: the real addon sends the per-process bridge secret, which
 * a spec cannot know. A spec therefore has to go through normal session auth,
 * and a session POST needs the X-CSRF-Token header or csrfProtection answers
 * 403 before the route runs. This test reads every spec and fails on a POST to
 * a callback route that sends neither header, so the mistake shows up in the
 * unit suite instead of as a timeout in the browser run.
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { BRIDGE_CALLBACK_PATHS, BRIDGE_TOKEN_HEADER } from './bridge-token';

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function listSpecs(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSpecs(full));
    else if (entry.name.endsWith('.spec.ts')) out.push(full);
  }
  return out;
}

/**
 * The text of the call whose opening parenthesis is at `open`, up to and
 * including its matching close. String and template literals are skipped so
 * parentheses inside them do not count.
 */
function callText(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

/** POST calls in `src` aimed at a callback route that send no auth header. */
function unauthenticatedBridgePosts(src: string): string[] {
  const bad: string[] = [];
  const re = /\.post\s*\(/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const call = callText(src, m.index + m[0].length - 1);
    // The URL is the first argument; only look there for the route.
    const comma = call.indexOf(',');
    const firstArg = comma === -1 ? call.slice(1, -1) : call.slice(1, comma);
    const hitsBridge = BRIDGE_CALLBACK_PATHS.some((p) =>
      new RegExp(`${p.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}(?![\\w-])`).test(firstArg));
    if (!hitsBridge) continue;
    const authed = /x-csrf-token/i.test(call) || call.toLowerCase().includes(BRIDGE_TOKEN_HEADER);
    if (!authed) bad.push(firstArg.trim());
  }
  return bad;
}

describe('unauthenticatedBridgePosts', () => {
  it('flags a POST to a callback route with no auth header', () => {
    const src = "await page.request.post(`${API_BASE}/v1/intercept/hold`, { data: { flowId: 'x(1)' } });";
    expect(unauthenticatedBridgePosts(src)).toEqual(['`${API_BASE}/v1/intercept/hold`']);
  });

  it('accepts a session POST that sends the CSRF header', () => {
    const src = "page.request.post('/v1/traffic/ingest', { headers: { 'X-CSRF-Token': t }, data: {} })";
    expect(unauthenticatedBridgePosts(src)).toEqual([]);
  });

  it('accepts a POST that sends the bridge secret header', () => {
    const src = "request.post('/v1/traffic/ws-end', { headers: { 'X-DarkRide-Bridge-Token': t } })";
    expect(unauthenticatedBridgePosts(src)).toEqual([]);
  });

  it('ignores routes that only share a prefix with a callback route', () => {
    const src = "page.request.post('/v1/intercept/holds-export', { data: {} })";
    expect(unauthenticatedBridgePosts(src)).toEqual([]);
  });
});

describe('E2E specs that act as the capture addon', () => {
  const specs = [
    ...listSpecs(path.join(REPO_ROOT, 'tests', 'e2e')),
    ...fs.readdirSync(path.join(REPO_ROOT, 'plugins'), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .flatMap((d) => listSpecs(path.join(REPO_ROOT, 'plugins', d.name, '__tests__', 'e2e'))),
  ];

  it('finds the specs', () => {
    expect(specs.length).toBeGreaterThan(0);
  });

  it.each(specs.map((s) => [path.relative(REPO_ROOT, s), s]))(
    '%s authenticates every POST to a callback route',
    (_rel, file) => {
      expect(unauthenticatedBridgePosts(fs.readFileSync(file, 'utf8'))).toEqual([]);
    },
  );
});
