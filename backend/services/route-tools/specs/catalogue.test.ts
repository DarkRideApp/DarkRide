import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import * as schema from '../../../db/schema';
import { clearEndpoints } from '../../../api/api-service';
import { registerApiCatalogueEndpoints } from '../../../api/api-catalogue';
import { createTestDb } from '../../../test-utils/create-test-db';
import type { ToolCaller } from '../../ai-tools';
import { MASKED_VALUE } from '../../secret-masking';
import { runRouteTool, type RouteToolSpec } from '../dispatch';
import { CATALOGUE_TOOLS, SPEC_MAX_DEPTH, SPEC_MAX_PROPERTIES, looksLikeToken, sanitiseSpecField } from './catalogue';

function tool(name: string): RouteToolSpec {
  const spec = CATALOGUE_TOOLS.find((t) => t.name === name);
  if (!spec) throw new Error(`no tool ${name}`);
  return spec;
}

function caller(scopes: string[]): ToolCaller {
  return { userId: 1, username: 'tester', via: 'oauth', effectiveScopes: new Set(scopes) };
}

const MANAGE = caller(['core.traffic:read', 'core.traffic:manage']);
const READ_ONLY = caller(['core.traffic:read']);

let db: any;

function addGroup(name: string, notes: string | null = null): number {
  return Number(
    db.insert(schema.apiEndpointGroups).values({ name, notes, createdAt: new Date() }).run().lastInsertRowid,
  );
}

function addEndpoint(hostname: string, path: string, method = 'GET', groupId: number | null = null): number {
  const now = new Date();
  return Number(
    db
      .insert(schema.apiEndpoints)
      .values({ method, hostname, pathPattern: path, firstSeen: now, lastSeen: now, groupId })
      .run().lastInsertRowid,
  );
}

function endpointRow(id: number) {
  return db.select().from(schema.apiEndpoints).where(eq(schema.apiEndpoints.id, id)).all()[0];
}

function groupRow(id: number) {
  return db.select().from(schema.apiEndpointGroups).where(eq(schema.apiEndpointGroups.id, id)).all()[0];
}

function patternsOf(groupId: number) {
  return db
    .select()
    .from(schema.apiEndpointGroupPatterns)
    .where(eq(schema.apiEndpointGroupPatterns.groupId, groupId))
    .all();
}

beforeEach(() => {
  clearEndpoints();
  db = createTestDb();
  registerApiCatalogueEndpoints(db);
});

describe('catalogue tool specs', () => {
  it('does not wrap the destructive group or bulk endpoint deletes', () => {
    const routes = CATALOGUE_TOOLS.map((t) => `${t.method} ${t.route}`);
    expect(routes).not.toContain('DELETE /v1/api-catalogue/groups/:id');
    expect(routes).not.toContain('DELETE /v1/api-catalogue/endpoints');
    expect(routes).not.toContain('DELETE /v1/api-catalogue/endpoints/:id');
  });

  it('does not duplicate get_api_group, which already returns the pattern list', () => {
    expect(CATALOGUE_TOOLS.map((t) => `${t.method} ${t.route}`)).not.toContain(
      'GET /v1/api-catalogue/groups/:id/patterns',
    );
  });
});

describe('create_api_group', () => {
  it('creates the group with trimmed name, description and notes', async () => {
    const out: any = await runRouteTool(
      tool('create_api_group'),
      { name: '  Example App API ', description: 'Mobile backend', notes: '# Auth\nBearer token' },
      MANAGE,
    );
    expect(out).toMatchObject({ name: 'Example App API', description: 'Mobile backend', notes: '# Auth\nBearer token' });
    expect(groupRow(out.id)).toMatchObject({ name: 'Example App API', notes: '# Auth\nBearer token' });
  });

  it('refuses a blank name before the route runs', async () => {
    await expect(runRouteTool(tool('create_api_group'), { name: '   ' }, MANAGE)).rejects.toThrow(/name is required/);
    expect(db.select().from(schema.apiEndpointGroups).all()).toHaveLength(0);
  });

  it('reports a duplicate name as 409', async () => {
    addGroup('Example App API');
    await expect(runRouteTool(tool('create_api_group'), { name: 'Example App API' }, MANAGE)).rejects.toThrow(
      /409 Group name already exists/,
    );
  });

  it('is refused to a caller without core.traffic:manage', async () => {
    await expect(runRouteTool(tool('create_api_group'), { name: 'X' }, READ_ONLY)).rejects.toThrow(/insufficient scope/);
    expect(db.select().from(schema.apiEndpointGroups).all()).toHaveLength(0);
  });
});

describe('update_api_group', () => {
  it('changes only the fields passed', async () => {
    const id = addGroup('Old', 'old notes');
    const out = await runRouteTool(tool('update_api_group'), { id, notes: 'new notes' }, MANAGE);
    expect(out).toEqual({ updated: true, id });
    expect(groupRow(id)).toMatchObject({ name: 'Old', notes: 'new notes' });
  });

  it('refuses an update with no fields instead of the route answering a misleading 404', async () => {
    const id = addGroup('Old');
    await expect(runRouteTool(tool('update_api_group'), { id }, MANAGE)).rejects.toThrow(/at least one of/);
  });

  it('refuses a blank name and trims a real one', async () => {
    const id = addGroup('Old');
    await expect(runRouteTool(tool('update_api_group'), { id, name: ' ' }, MANAGE)).rejects.toThrow(/name is required/);
    await runRouteTool(tool('update_api_group'), { id, name: ' New ' }, MANAGE);
    expect(groupRow(id).name).toBe('New');
  });

  it('reports a missing group as 404', async () => {
    await expect(runRouteTool(tool('update_api_group'), { id: 999, notes: 'x' }, MANAGE)).rejects.toThrow(/404 Group not found/);
  });
});

describe('add_api_group_pattern and remove_api_group_pattern', () => {
  it('adds a wildcard pattern and returns its id', async () => {
    const id = addGroup('G');
    const out: any = await runRouteTool(
      tool('add_api_group_pattern'),
      { id, pattern: '*.example.com', patternType: 'wildcard' },
      MANAGE,
    );
    expect(out).toMatchObject({ groupId: id, pattern: '*.example.com', patternType: 'wildcard' });
    expect(patternsOf(id)).toHaveLength(1);
    expect(patternsOf(id)[0].id).toBe(out.id);
  });

  it('defaults patternType to exact', async () => {
    const id = addGroup('G');
    const out: any = await runRouteTool(tool('add_api_group_pattern'), { id, pattern: 'api.example.com' }, MANAGE);
    expect(out.patternType).toBe('exact');
  });

  it('passes the route refusal of a bad regex through', async () => {
    const id = addGroup('G');
    await expect(
      runRouteTool(tool('add_api_group_pattern'), { id, pattern: '([', patternType: 'regex' }, MANAGE),
    ).rejects.toThrow(/400 Invalid regex/);
  });

  it('removes a pattern by id', async () => {
    const id = addGroup('G');
    const added: any = await runRouteTool(tool('add_api_group_pattern'), { id, pattern: 'api.example.com' }, MANAGE);
    const out = await runRouteTool(tool('remove_api_group_pattern'), { id, patternId: added.id }, MANAGE);
    expect(out).toEqual({ removed: true, patternId: added.id });
    expect(patternsOf(id)).toHaveLength(0);
    await expect(runRouteTool(tool('remove_api_group_pattern'), { id, patternId: added.id }, MANAGE)).rejects.toThrow(
      /404 Pattern not found/,
    );
  });
});

describe('remove_api_group_pattern scoping', () => {
  it('refuses to remove a pattern that belongs to a different group', async () => {
    const owner = addGroup('Owner');
    const other = addGroup('Other');
    const added: any = await runRouteTool(tool('add_api_group_pattern'), { id: owner, pattern: 'api.example.com' }, MANAGE);
    await expect(
      runRouteTool(tool('remove_api_group_pattern'), { id: other, patternId: added.id }, MANAGE),
    ).rejects.toThrow(/404 Pattern not found/);
    expect(patternsOf(owner)).toHaveLength(1);
  });
});

describe('apply_api_group_patterns', () => {
  it('groups only ungrouped endpoints whose hostname matches', async () => {
    const g = addGroup('G');
    const other = addGroup('Other');
    const a = addEndpoint('api.example.com', '/a');
    const b = addEndpoint('cdn.example.com', '/b');
    const taken = addEndpoint('auth.example.com', '/c', 'GET', other);
    const miss = addEndpoint('example.org', '/d');
    await runRouteTool(tool('add_api_group_pattern'), { id: g, pattern: '*.example.com', patternType: 'wildcard' }, MANAGE);

    const out = await runRouteTool(tool('apply_api_group_patterns'), { id: g }, MANAGE);

    expect(out).toEqual({ assigned: 2 });
    expect(endpointRow(a).groupId).toBe(g);
    expect(endpointRow(b).groupId).toBe(g);
    expect(endpointRow(taken).groupId).toBe(other);
    expect(endpointRow(miss).groupId).toBeNull();
  });
});

describe('assign_hostname_to_api_group', () => {
  it('moves every endpoint on the exact hostname, including grouped ones', async () => {
    const g = addGroup('G');
    const other = addGroup('Other');
    const a = addEndpoint('api.example.com', '/a');
    const b = addEndpoint('api.example.com', '/b', 'POST', other);
    const c = addEndpoint('api2.example.com', '/c');

    const out = await runRouteTool(tool('assign_hostname_to_api_group'), { id: g, hostname: 'api.example.com' }, MANAGE);

    expect(out).toEqual({ assigned: 2 });
    expect(endpointRow(a).groupId).toBe(g);
    expect(endpointRow(b).groupId).toBe(g);
    expect(endpointRow(c).groupId).toBeNull();
  });

  it('passes the route refusal of a missing hostname through', async () => {
    const g = addGroup('G');
    await expect(runRouteTool(tool('assign_hostname_to_api_group'), { id: g }, MANAGE)).rejects.toThrow(
      /400 hostname is required/,
    );
  });
});

describe('set_api_endpoint_group', () => {
  it('assigns and unassigns a group', async () => {
    const g = addGroup('G');
    const e = addEndpoint('api.example.com', '/a');
    expect(await runRouteTool(tool('set_api_endpoint_group'), { id: e, groupId: g }, MANAGE)).toEqual({
      endpointId: e,
      groupId: g,
    });
    expect(endpointRow(e).groupId).toBe(g);
    await runRouteTool(tool('set_api_endpoint_group'), { id: e, groupId: null }, MANAGE);
    expect(endpointRow(e).groupId).toBeNull();
  });

  it('refuses a missing groupId rather than silently ungrouping', async () => {
    const g = addGroup('G');
    const e = addEndpoint('api.example.com', '/a', 'GET', g);
    await expect(runRouteTool(tool('set_api_endpoint_group'), { id: e }, MANAGE)).rejects.toThrow(/groupId is required/);
    await expect(runRouteTool(tool('set_api_endpoint_group'), { id: e, groupId: '2' }, MANAGE)).rejects.toThrow(
      /groupId is required/,
    );
    expect(endpointRow(e).groupId).toBe(g);
  });

  it('reports a missing endpoint as 404', async () => {
    const g = addGroup('G');
    await expect(runRouteTool(tool('set_api_endpoint_group'), { id: 999, groupId: g }, MANAGE)).rejects.toThrow(/404/);
  });
});

describe('infer_api_endpoint_spec', () => {
  function capture(url: string, body: unknown) {
    db.insert(schema.capturedTraffic)
      .values({
        requestMethod: 'GET',
        requestUrl: url,
        hostname: new URL(url).hostname,
        responseStatus: 200,
        responseBody: JSON.stringify(body),
        capturedAt: new Date(),
      } as any)
      .run();
  }

  it('stores the spec and returns it with secret examples masked', async () => {
    const e = addEndpoint('api.example.com', '/v1/login');
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl';
    capture('https://api.example.com/v1/login', {
      user: { name: 'Alice Example', id: '123e4567-e89b-12d3-a456-426614174000' },
      session: { accessToken: 'plain-short', refresh: 'abc' },
      items: [{ apiKey: 'k-123', label: 'first' }],
      opaque: jwt,
    });

    const out: any = await runRouteTool(tool('infer_api_endpoint_spec'), { id: e }, MANAGE);

    expect(out.endpointId).toBe(e);
    expect(out.responseCount).toBe(1);
    const p = out.spec.properties;
    expect(p.user.properties.name.examples).toEqual(['Alice Example']);
    expect(p.user.properties.id.examples).toEqual(['123e4567-e89b-12d3-a456-426614174000']);
    // every value under a secret-named key is masked, at any depth
    expect(p.session.properties.accessToken.examples).toEqual([MASKED_VALUE]);
    expect(p.session.properties.refresh.examples).toEqual([MASKED_VALUE]);
    // a secret field nested under an array
    expect(p.items.items.properties.apiKey.examples).toEqual([MASKED_VALUE]);
    expect(p.items.items.properties.label.examples).toEqual(['first']);
    // a token-shaped value under an innocent key
    expect(p.opaque.examples).toEqual([MASKED_VALUE]);
    expect(JSON.stringify(out)).not.toContain('plain-short');
    expect(JSON.stringify(out)).not.toContain(jwt);

    // the route stored the (unmasked) spec on the endpoint
    expect(JSON.parse(endpointRow(e).responseSpec).properties.user).toBeDefined();
  });

  it('returns a null spec with a note when no JSON was captured', async () => {
    const e = addEndpoint('api.example.com', '/v1/none');
    const out: any = await runRouteTool(tool('infer_api_endpoint_spec'), { id: e }, MANAGE);
    expect(out).toMatchObject({ endpointId: e, responseCount: 0, spec: null });
    expect(out.note).toMatch(/cleared/);
  });

  it('reports a missing endpoint as 404', async () => {
    await expect(runRouteTool(tool('infer_api_endpoint_spec'), { id: 999 }, MANAGE)).rejects.toThrow(/404/);
  });

  it('is refused to a read-only caller', async () => {
    const e = addEndpoint('api.example.com', '/v1/x');
    await expect(runRouteTool(tool('infer_api_endpoint_spec'), { id: e }, READ_ONLY)).rejects.toThrow(/insufficient scope/);
  });
});

describe('sanitiseSpecField bounds', () => {
  it('cuts the tree at the depth limit', () => {
    let field: any = { type: 'string', required: true, examples: ['leaf'] };
    for (let i = 0; i < SPEC_MAX_DEPTH + 5; i++) field = { type: 'object', required: true, properties: { n: field } };
    const out: any = sanitiseSpecField(field);
    let node = out;
    let depth = 0;
    while (node.properties) {
      node = node.properties.n;
      depth++;
    }
    expect(depth).toBe(SPEC_MAX_DEPTH);
    expect(node.truncated).toMatch(/nested deeper/);
  });

  it('caps properties per object and says how many were left out', () => {
    const properties: Record<string, any> = {};
    for (let i = 0; i < SPEC_MAX_PROPERTIES + 7; i++) properties[`f${i}`] = { type: 'number', required: true };
    const out: any = sanitiseSpecField({ type: 'object', required: true, properties });
    expect(Object.keys(out.properties)).toHaveLength(SPEC_MAX_PROPERTIES);
    expect(out.omittedProperties).toBe(7);
  });

  it('recognises token-shaped values but leaves ordinary strings and UUIDs', () => {
    expect(looksLikeToken('Bearer abc')).toBe(true);
    expect(looksLikeToken('a1'.repeat(20))).toBe(true);
    expect(looksLikeToken('123e4567-e89b-12d3-a456-426614174000')).toBe(false);
    expect(looksLikeToken('Hello world, this is a fairly long sentence 123')).toBe(false);
  });
});

describe('list_api_hostnames', () => {
  it('filters, limits and counts', async () => {
    addEndpoint('b.example.com', '/a');
    addEndpoint('a.example.com', '/a');
    addEndpoint('a.example.com', '/b');
    addEndpoint('other.test', '/a');

    expect(await runRouteTool(tool('list_api_hostnames'), {}, READ_ONLY)).toEqual({
      total: 3,
      returned: 3,
      hostnames: ['a.example.com', 'b.example.com', 'other.test'],
    });
    expect(await runRouteTool(tool('list_api_hostnames'), { contains: 'EXAMPLE', limit: 1 }, READ_ONLY)).toEqual({
      total: 2,
      returned: 1,
      hostnames: ['a.example.com'],
    });
  });

  it('is refused to a caller with no traffic scope', async () => {
    await expect(runRouteTool(tool('list_api_hostnames'), {}, caller(['core.devices:read']))).rejects.toThrow(
      /insufficient scope/,
    );
  });
});

describe('list_api_endpoint_sessions', () => {
  it('lists the sessions linked to an endpoint, newest first', async () => {
    const e = addEndpoint('api.example.com', '/a');
    const mk = (name: string, startedAt: Date) =>
      Number(
        db
          .insert(schema.automationSessions)
          .values({ name, status: 'success', triggerType: 'manual', startedAt })
          .run().lastInsertRowid,
      );
    const older = mk('older', new Date('2026-01-01T00:00:00Z'));
    const newer = mk('newer', new Date('2026-02-01T00:00:00Z'));
    mk('unrelated', new Date('2026-03-01T00:00:00Z'));
    db.insert(schema.apiEndpointSessions).values([{ endpointId: e, sessionId: older }, { endpointId: e, sessionId: newer }]).run();

    const out: any = await runRouteTool(tool('list_api_endpoint_sessions'), { id: e }, READ_ONLY);

    expect(out.map((s: any) => s.name)).toEqual(['newer', 'older']);
    expect(out[0]).toMatchObject({ id: newer, status: 'success', deviceId: null });
    // raw SQL: timestamps come back as stored, Unix seconds
    expect(out[0].startedAt).toBe(Date.parse('2026-02-01T00:00:00Z') / 1000);
  });
});

describe('nonexistent group ids (no route checks the group exists)', () => {
  it('fail with the foreign key error when foreign keys are on, as in production', async () => {
    db.$client.pragma('foreign_keys = ON');
    const e = addEndpoint('api.example.com', '/a');
    await expect(
      runRouteTool(tool('add_api_group_pattern'), { id: 999, pattern: 'x.example.com' }, MANAGE),
    ).rejects.toThrow(/500 FOREIGN KEY/);
    await expect(
      runRouteTool(tool('assign_hostname_to_api_group'), { id: 999, hostname: 'api.example.com' }, MANAGE),
    ).rejects.toThrow(/500 FOREIGN KEY/);
    await expect(runRouteTool(tool('set_api_endpoint_group'), { id: e, groupId: 999 }, MANAGE)).rejects.toThrow(
      /500 FOREIGN KEY/,
    );
    expect(endpointRow(e).groupId).toBeNull();
  });
});
