import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { clearEndpoints, getApiRouter } from '../api-service';
import { registerToolApiEndpoints } from '../tool-api';
import { AiToolRegistry } from '../../services/ai-tools';

vi.mock('../../logs', () => ({
  createLoggers: () => ({ log: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));

/**
 * `scopes` are the caller's effective scopes; null sends the request with no identity, as if auth had not run.
 * `via` is how the caller authenticated (a browser session unless a test says otherwise).
 */
function createApp(registry: AiToolRegistry, scopes: string[] | null = [], via: 'session' | 'apikey' = 'session'): express.Express {
  clearEndpoints();
  registerToolApiEndpoints(registry);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (scopes) {
      req.authUser = { userId: 1, username: 'u', via, effectiveScopes: new Set(scopes) };
    }
    next();
  });
  app.use(getApiRouter());
  return app;
}

function createRegistry(): AiToolRegistry {
  const registry = new AiToolRegistry();

  registry.register({
    name: 'get_weather',
    description: 'Get current weather for a city',
    inputSchema: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
    context: ['general', 'travel'],
    execute: vi.fn().mockResolvedValue({ temp: 22, condition: 'sunny' }),
  });

  registry.register({
    name: 'search_flights',
    description: 'Search for flights',
    inputSchema: {
      type: 'object',
      properties: { from: { type: 'string' }, to: { type: 'string' } },
      required: ['from', 'to'],
    },
    context: ['travel'],
    execute: vi.fn().mockResolvedValue({ flights: [] }),
  });

  registry.register({
    name: 'run_analysis',
    description: 'Run data analysis',
    inputSchema: {
      type: 'object',
      properties: { dataset: { type: 'string' } },
    },
    context: ['general'],
    execute: vi.fn().mockResolvedValue({ rows: 100 }),
  });

  return registry;
}

describe('Tool API Endpoints', () => {
  let registry: AiToolRegistry;
  let app: express.Express;

  beforeEach(() => {
    registry = createRegistry();
    app = createApp(registry);
  });

  describe('GET /v1/tools', () => {
    it('should list all registered tools', async () => {
      const res = await request(app).get('/v1/tools');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toBeInstanceOf(Array);
      expect(res.body.data).toHaveLength(3);

      const names = res.body.data.map((t: any) => t.name);
      expect(names).toContain('get_weather');
      expect(names).toContain('search_flights');
      expect(names).toContain('run_analysis');
    });

    it('should include name, description, and contexts for each tool', async () => {
      const res = await request(app).get('/v1/tools');

      const weatherTool = res.body.data.find((t: any) => t.name === 'get_weather');
      expect(weatherTool).toBeDefined();
      expect(weatherTool.description).toBe('Get current weather for a city');
      expect(weatherTool.contexts).toEqual(['general', 'travel']);
    });

    it('should deduplicate tools that appear in multiple contexts', async () => {
      // get_weather is in both 'general' and 'travel' contexts
      // The endpoint iterates contexts and deduplicates by name
      const res = await request(app).get('/v1/tools');

      const weatherOccurrences = res.body.data.filter((t: any) => t.name === 'get_weather');
      expect(weatherOccurrences).toHaveLength(1);
    });

    it('should return empty array when no tools are registered', async () => {
      const emptyRegistry = new AiToolRegistry();
      app = createApp(emptyRegistry);

      const res = await request(app).get('/v1/tools');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual([]);
    });
  });

  describe('POST /v1/tools/:name', () => {
    it('should execute a known tool and return the result', async () => {
      const res = await request(app)
        .post('/v1/tools/get_weather')
        .send({ city: 'London' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toEqual({ temp: 22, condition: 'sunny' });
    });

    it('should pass request body as params to the tool', async () => {
      const params = { from: 'NYC', to: 'LAX' };

      await request(app)
        .post('/v1/tools/search_flights')
        .send(params);

      const tool = registry.getToolsForContext('travel').find(t => t.name === 'search_flights');
      expect(tool?.execute).toHaveBeenCalledWith(params);
    });

    it('should return 404 for unknown tool', async () => {
      const res = await request(app)
        .post('/v1/tools/nonexistent_tool')
        .send({});

      expect(res.status).toBe(404);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe('Unknown tool: nonexistent_tool');
    });

    it('should return 500 when tool execution fails', async () => {
      // Override the execute mock to throw
      const failingRegistry = new AiToolRegistry();
      failingRegistry.register({
        name: 'failing_tool',
        description: 'A tool that always fails',
        inputSchema: { type: 'object', properties: {} },
        context: ['test'],
        execute: vi.fn().mockRejectedValue(new Error('Database connection lost')),
      });
      app = createApp(failingRegistry);

      const res = await request(app)
        .post('/v1/tools/failing_tool')
        .send({});

      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe('Database connection lost');
    });

    it('should pass empty object as params when no body is sent', async () => {
      await request(app)
        .post('/v1/tools/run_analysis')
        .send();

      const tool = registry.getToolsForContext('general').find(t => t.name === 'run_analysis');
      // Express parses missing body as empty object when using express.json()
      expect(tool?.execute).toHaveBeenCalledWith({});
    });

    it('should handle tool that returns null', async () => {
      const registryWithNull = new AiToolRegistry();
      registryWithNull.register({
        name: 'null_tool',
        description: 'Returns null',
        inputSchema: { type: 'object', properties: {} },
        context: ['test'],
        execute: vi.fn().mockResolvedValue(null),
      });
      app = createApp(registryWithNull);

      const res = await request(app)
        .post('/v1/tools/null_tool')
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toBeNull();
    });

    it('should handle tool that returns a string', async () => {
      const registryWithString = new AiToolRegistry();
      registryWithString.register({
        name: 'string_tool',
        description: 'Returns a string',
        inputSchema: { type: 'object', properties: {} },
        context: ['test'],
        execute: vi.fn().mockResolvedValue('hello world'),
      });
      app = createApp(registryWithString);

      const res = await request(app)
        .post('/v1/tools/string_tool')
        .send({});

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toBe('hello world');
    });

    it('should handle tool execution error without message property', async () => {
      const failingRegistry = new AiToolRegistry();
      failingRegistry.register({
        name: 'bad_error_tool',
        description: 'Throws a weird error',
        inputSchema: { type: 'object', properties: {} },
        context: ['test'],
        execute: vi.fn().mockRejectedValue(new Error('')),
      });
      app = createApp(failingRegistry);

      const res = await request(app)
        .post('/v1/tools/bad_error_tool')
        .send({});

      // The api-service catch wrapper handles empty message
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });

  describe('GET /v1/tools scope filtering', () => {
    let scoped: AiToolRegistry;

    beforeEach(() => {
      scoped = new AiToolRegistry();
      const tool = (name: string, context: string[], requiredScope?: string) => ({
        name,
        description: `description of ${name}`,
        inputSchema: { type: 'object', properties: {} },
        context,
        requiredScope,
        execute: vi.fn(),
      });
      scoped.register(tool('creds_tool', ['credentials'], 'core.credentials:read'));
      scoped.register(tool('device_shell_tool', ['devices'], 'core.devices:manage'));
      scoped.register(tool('open_tool', ['credentials', 'devices']));
    });

    const namesFor = async (scopes: string[] | null) =>
      (await request(createApp(scoped, scopes)).get('/v1/tools')).body.data?.map((t: { name: string }) => t.name).sort();

    it('lists only the tools the caller may run', async () => {
      expect(await namesFor(['core.credentials:read'])).toEqual(['creds_tool', 'open_tool']);
    });

    it('lists only unrestricted tools for a caller with no scopes', async () => {
      expect(await namesFor([])).toEqual(['open_tool']);
    });

    it('lists a tool when a wildcard grant covers its scope', async () => {
      expect(await namesFor(['core.credentials:*', 'core.devices:*'])).toEqual(['creds_tool', 'device_shell_tool', 'open_tool']);
    });

    it('does not mention a hidden tool anywhere in the response', async () => {
      const res = await request(createApp(scoped, ['core.credentials:read'])).get('/v1/tools');
      expect(JSON.stringify(res.body)).not.toContain('device_shell_tool');
    });

    it('answers 401 with no tool names when the request carries no identity', async () => {
      const res = await request(createApp(scoped, null)).get('/v1/tools');
      expect(res.status).toBe(401);
      expect(JSON.stringify(res.body)).not.toContain('open_tool');
    });
  });

  describe('POST /v1/tools/:name scope enforcement', () => {
    const guarded = vi.fn(async (params: any) => ({ echoed: params }));
    const open = vi.fn(async () => 'ok');
    let scoped: AiToolRegistry;

    beforeEach(() => {
      guarded.mockClear();
      open.mockClear();
      scoped = new AiToolRegistry();
      scoped.register({
        name: 'guarded_tool',
        description: 'needs a scope',
        inputSchema: { type: 'object', properties: {} },
        context: ['credentials'],
        requiredScope: 'core.credentials:read',
        execute: guarded,
      });
      scoped.register({
        name: 'open_tool',
        description: 'no scope',
        inputSchema: { type: 'object', properties: {} },
        context: ['credentials'],
        execute: open,
      });
    });

    it('runs a tool when the caller holds its required scope', async () => {
      const res = await request(createApp(scoped, ['core.credentials:read']))
        .post('/v1/tools/guarded_tool').send({ a: 1 });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, data: { echoed: { a: 1 } } });
    });

    it('accepts a wildcard scope that covers the requirement', async () => {
      const res = await request(createApp(scoped, ['core.credentials:*']))
        .post('/v1/tools/guarded_tool').send({});
      expect(res.status).toBe(200);
    });

    it('refuses with 403 and does not run the tool when the scope is missing', async () => {
      const res = await request(createApp(scoped, ['core.apk:read']))
        .post('/v1/tools/guarded_tool').send({});
      expect(res.status).toBe(403);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toMatch(/core\.credentials:read/);
      expect(guarded).not.toHaveBeenCalled();
    });

    it('refuses a caller with no scopes at all', async () => {
      const res = await request(createApp(scoped, []))
        .post('/v1/tools/guarded_tool').send({});
      expect(res.status).toBe(403);
      expect(guarded).not.toHaveBeenCalled();
    });

    it('refuses with 401 and runs nothing when the request carries no identity', async () => {
      const res = await request(createApp(scoped, null))
        .post('/v1/tools/guarded_tool').send({});
      expect(res.status).toBe(401);
      expect(guarded).not.toHaveBeenCalled();
      const unguarded = await request(createApp(scoped, null))
        .post('/v1/tools/open_tool').send({});
      expect(unguarded.status).toBe(401);
      expect(open).not.toHaveBeenCalled();
    });

    it('runs a tool that declares no required scope for a browser session', async () => {
      const res = await request(createApp(scoped, []))
        .post('/v1/tools/open_tool').send({});
      expect(res.status).toBe(200);
      expect(open).toHaveBeenCalledTimes(1);
    });

    it('refuses a tool that declares no required scope to an API key without core.admin:*', async () => {
      const res = await request(createApp(scoped, ['core.credentials:read'], 'apikey'))
        .post('/v1/tools/open_tool').send({});
      expect(res.status).toBe(403);
      expect(open).not.toHaveBeenCalled();
      const list = await request(createApp(scoped, ['core.credentials:read'], 'apikey')).get('/v1/tools');
      expect(list.body.data.map((t: any) => t.name)).not.toContain('open_tool');
    });

    it('runs it for an API key holding core.admin:*', async () => {
      const res = await request(createApp(scoped, ['core.admin:*'], 'apikey'))
        .post('/v1/tools/open_tool').send({});
      expect(res.status).toBe(200);
    });
  });
});
