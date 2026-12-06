import fs from 'fs';
import path from 'path';
import { describe, it, expect } from 'vitest';
import { ROUTE_TOOL_SPECS } from './index';
import { routeParams } from './dispatch';
import { AiToolRegistry } from '../ai-tools';
import { registerAllTools } from '../ai-tool-definitions';
import { createTestDb } from '../../test-utils/create-test-db';

/**
 * Every route-backed tool must wrap a route that exists, with the same method,
 * and be listed under a scope that route actually requires. This reads the
 * route source rather than booting the app, so it needs no services and runs
 * in milliseconds; a renamed route or a changed scope fails here first.
 */

interface SourceRoute {
  method: string;
  path: string;
  requires: string[];
  file: string;
}

function readRoutes(): SourceRoute[] {
  const apiDir = path.resolve(__dirname, '../../api');
  const files = fs
    .readdirSync(apiDir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((f) => path.join(apiDir, f));
  const routes: SourceRoute[] = [];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const re = /registerEndpoint\(\s*'(GET|POST|PUT|PATCH|DELETE)',\s*'([^']+)'/g;
    const hits: Array<{ index: number; method: string; path: string }> = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) hits.push({ index: m.index, method: m[1], path: m[2] });
    hits.forEach((h, i) => {
      const end = i + 1 < hits.length ? hits[i + 1].index : src.length;
      const segment = src.slice(h.index, end);
      const req = segment.match(/requires:\s*\[([^\]]*)\]/);
      const requires = req ? [...req[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
      routes.push({ method: h.method, path: h.path, requires, file: path.basename(file) });
    });
  }
  return routes;
}

const ROUTES = readRoutes();

describe('route-backed tools match the routes they wrap', () => {
  it('found the route table', () => {
    expect(ROUTES.length).toBeGreaterThan(200);
  });

  it('has at least one tool per gap area', () => {
    expect(ROUTE_TOOL_SPECS.length).toBeGreaterThan(20);
  });

  it('tool names are unique snake_case', () => {
    const names = ROUTE_TOOL_SPECS.map((s) => s.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  describe.each(ROUTE_TOOL_SPECS.map((s) => [s.name, s] as const))('%s', (_name, spec) => {
    const matches = ROUTES.filter((r) => r.method === spec.method && r.path === spec.route);

    it('wraps exactly one registered route', () => {
      expect(matches, `${spec.method} ${spec.route}`).toHaveLength(1);
    });

    it('is listed under a scope the route requires', () => {
      expect(matches[0]?.requires ?? []).toContain(spec.requiredScope);
    });

    it('takes every path param as a required input', () => {
      for (const p of routeParams(spec.route)) {
        expect(spec.inputSchema.properties, `param ${p}`).toHaveProperty(p);
        expect(spec.inputSchema.required ?? [], `param ${p}`).toContain(p);
      }
    });

    it('declares every query and body input in its schema', () => {
      for (const n of [...(spec.query ?? []), ...(spec.body ?? [])]) {
        expect(spec.inputSchema.properties, `input ${n}`).toHaveProperty(n);
      }
    });

    it('treats every non-GET route as changing state', () => {
      // Which of these ask first is the confirmation policy in ai-tool-definitions.test.ts.
      if (spec.method !== 'GET') expect(spec.mutates).toBe(true);
    });

    it('tells MCP clients the same thing the confirmation flag says', () => {
      const registry = new AiToolRegistry();
      registerAllTools(registry, createTestDb() as any);
      const ann = registry.annotationsFor(spec.name)!;
      const confirms = spec.requiresConfirmation ?? spec.mutates;
      expect(ann.readOnlyHint).toBe(spec.readOnly ?? !spec.mutates);
      if (ann.readOnlyHint) expect(ann.destructiveHint).toBe(false);
      else expect(ann.destructiveHint).toBe(confirms);
    });

    it('has a real description', () => {
      expect(spec.description.length).toBeGreaterThan(40);
    });
  });

  it('no route-backed tool is overwritten by, or overwrites, another tool', () => {
    const db = createTestDb();
    const registry = new AiToolRegistry();
    registerAllTools(registry, db as any);
    const mcpOnly = new Set(
      registry.listTools(undefined, true, true).map((t) => t.name).filter((n) => !registry.listTools().some((x) => x.name === n)),
    );
    for (const spec of ROUTE_TOOL_SPECS) expect(mcpOnly, spec.name).toContain(spec.name);
  });

  it('hides every route-backed tool from the in-app agent and POST /v1/tools', () => {
    const db = createTestDb();
    const registry = new AiToolRegistry();
    registerAllTools(registry, db as any);
    const visible = registry.getToolDefinitionsForContextsForUser(registry.listContexts()).map((t) => t.name);
    for (const spec of ROUTE_TOOL_SPECS) expect(visible).not.toContain(spec.name);
    const mcp = registry.getToolDefinitionsForContextsForUser(registry.listContexts(), undefined, undefined, true, true).map((t) => t.name);
    for (const spec of ROUTE_TOOL_SPECS) expect(mcp).toContain(spec.name);
  });
});

describe('docs', () => {
  it('docs/api.md lists every route-backed tool with its route', () => {
    const doc = fs.readFileSync(path.resolve(__dirname, '../../../docs/api.md'), 'utf8');
    for (const s of ROUTE_TOOL_SPECS) expect(doc, s.name).toContain(`| \`${s.name}\` | \`${s.method} ${s.route}\``);
  });

  it('docs/api.md lists each route-backed tool once, in one clean table', () => {
    const doc = fs.readFileSync(path.resolve(__dirname, '../../../docs/api.md'), 'utf8');
    expect(doc).not.toMatch(/^\[console\]/m);
    for (const s of ROUTE_TOOL_SPECS) {
      expect(doc.split(`| \`${s.name}\` | \``).length - 1, s.name).toBe(1);
      const asks = (s.requiresConfirmation ?? s.mutates) ? 'yes' : 'no';
      expect(doc, s.name).toContain(`| \`${s.name}\` | \`${s.method} ${s.route}\` | \`${s.requiredScope}\` | ${asks} |`);
    }
  });
});
