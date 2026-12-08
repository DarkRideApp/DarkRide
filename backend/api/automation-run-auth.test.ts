import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import { randomBytes } from 'crypto';
import * as schema from '../db/schema';
import { initAuth } from '../auth/init';
import { registerAutomationEndpoints } from './automations';
import { AutomationRunner } from '../services/automation-runner';
import { AutomationCompiler } from '../services/automation-compiler';
import { AutomationScheduler } from '../services/automation-scheduler';
import { PythonBridgeManager } from '../services/python-bridge';
import { clearEndpoints, getApiRouter } from './api-service';
import { createTestDb } from '../test-utils/create-test-db';

vi.mock('../websocket/index', () => ({ broadcastToAll: vi.fn() }));

/**
 * The automation run routes behind the REAL auth middleware (the other
 * automation tests mount the router with no auth at all).
 */

let db: ReturnType<typeof createTestDb>;
let app: express.Express;
let runner: AutomationRunner;
let scheduler: AutomationScheduler;
let run: ReturnType<typeof vi.fn>;

function session(scopes: string[]): string {
  const now = new Date();
  const userId = Number(db.insert(schema.users).values({
    username: `u${randomBytes(4).toString('hex')}`, providerId: 'core.local', scopes: JSON.stringify(scopes) as any,
    enabled: true, createdAt: now, updatedAt: now,
  }).run().lastInsertRowid);
  const id = randomBytes(32).toString('hex');
  db.insert(schema.sessions).values({
    id, userId, providerId: 'core.local', createdAt: now, lastAccessedAt: now,
    expiresAt: new Date(Date.now() + 3_600_000), csrfToken: randomBytes(32).toString('hex'),
  }).run();
  return `darkride_sid=${id}`;
}

function automation(enabled = true) {
  return db.insert(schema.automations).values({
    name: 'A', code: 'export default async function() {}', passcode: 'pc-0123456789abcdef', enabled,
    requiresDevice: false, createdAt: new Date(), updatedAt: new Date(),
  }).returning().get();
}

beforeEach(() => {
  clearEndpoints();
  db = createTestDb();
  const compiler = new AutomationCompiler();
  runner = new AutomationRunner(db as any, new PythonBridgeManager(db as any), compiler);
  scheduler = new AutomationScheduler(db as any, runner);
  run = vi.fn(async () => ({ status: 'completed' }));
  (runner as any).runAutomation = run;
  registerAutomationEndpoints(db as any, runner, compiler, scheduler);
  app = express();
  app.use(express.json());
  initAuth(app, db as any);
  app.use(getApiRouter());
});

afterEach(() => scheduler.stop());

describe('POST /v1/automation/run/:id needs a sign-in', () => {
  it('refuses an anonymous call, cross-site or not, and runs nothing', async () => {
    const a = automation();
    const res = await request(app).post(`/v1/automation/run/${a.id}`).set('Origin', 'https://evil.example').send({});
    expect(res.status).toBe(401);
    const plain = await request(app).post(`/v1/automation/run/${a.id}`).send({});
    expect(plain.status).toBe(401);
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses a trailing-segment trick that is not the passcode route', async () => {
    const a = automation();
    const res = await request(app).post(`/v1/automation/run/${a.id}/`).send({});
    expect(res.status).toBe(401); // no passcode segment, so not the public route
    expect(run).not.toHaveBeenCalled();
  });
});

describe('passcode trigger', () => {
  it('runs with the right passcode and nothing else', async () => {
    const a = automation();
    expect((await request(app).get(`/v1/automation/run/${a.id}/wrong`)).status).toBe(403);
    expect((await request(app).get(`/v1/automation/run/${a.id}/pc-0123456789abcdef?deviceId=emulator-5554`)).status).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not run a disabled automation', async () => {
    const a = automation(false);
    const get = await request(app).get(`/v1/automation/run/${a.id}/pc-0123456789abcdef?deviceId=emulator-5554`);
    const post = await request(app).post(`/v1/automation/run/${a.id}/pc-0123456789abcdef`).send({ deviceId: 'emulator-5554' });
    expect([get.status, post.status]).toEqual([409, 409]);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('the passcode is shown only to callers who may run automations', () => {
  it('hides it from read-only callers in list and view', async () => {
    const a = automation();
    const reader = session(['core.automations:read']);
    const list = await request(app).get('/v1/automation/list').set('Cookie', reader);
    const view = await request(app).get(`/v1/automation/view/${a.id}`).set('Cookie', reader);
    expect(list.status).toBe(200);
    expect(list.body.data[0].passcode).toBeUndefined();
    expect(view.body.data.passcode).toBeUndefined();
    expect(JSON.stringify([list.body, view.body])).not.toContain('pc-0123456789abcdef');
  });

  it('shows it to a caller with core.automations:execute', async () => {
    const a = automation();
    const runnerCookie = session(['core.automations:read', 'core.automations:execute']);
    const view = await request(app).get(`/v1/automation/view/${a.id}`).set('Cookie', runnerCookie);
    expect(view.body.data.passcode).toBe('pc-0123456789abcdef');
  });
});

describe('an allow-listed path never opens a scoped route', () => {
  it('answers 401 to an anonymous caller on a scoped route the allow-list happens to cover', async () => {
    // /v1/auth/* is allow-listed; a scoped route registered under it must still need a caller.
    const { registerEndpoint } = await import('./api-service');
    registerEndpoint('GET', '/v1/auth/scoped-probe', (_req, res) => { res.json({ ok: true }); }, { requires: ['core.admin:*'] });
    const fresh = express();
    initAuth(fresh, db as any);
    fresh.use(getApiRouter());
    expect((await request(fresh).get('/v1/auth/scoped-probe')).status).toBe(401);
    expect((await request(fresh).get('/v1/auth/scoped-probe').set('Cookie', session(['core.admin:*']))).status).toBe(200);
  });
});

describe('session routes and captured traffic', () => {
  function sessionWithTraffic() {
    const a = automation();
    const s = db.insert(schema.automationSessions).values({
      automationId: a.id, deviceId: 'emulator-5554', status: 'success', triggerType: 'manual', startedAt: new Date(),
      logs: JSON.stringify([{ method: 'getCredentials', params: {}, result: { username: 'a', password: 's3cret-old-log' }, durationMs: 1 }]),
    }).returning().get();
    db.insert(schema.capturedTraffic).values({
      sessionId: s.id, deviceId: 'emulator-5554', requestMethod: 'GET', requestUrl: 'https://api.example/me',
      requestHeaders: JSON.stringify({ Authorization: 'Bearer real-traffic-token' }), capturedAt: new Date(),
    }).run();
    return s.id;
  }

  it('shows traffic only to core.traffic:read, and masks logs written before masking existed', async () => {
    const id = sessionWithTraffic();
    const reader = await request(app).get(`/v1/automation/session/${id}`).set('Cookie', session(['core.automations:read']));
    expect(reader.status).toBe(200);
    expect(reader.body.data.traffic).toEqual([]);
    expect(reader.body.data.trafficHidden).toBe(true);
    expect(JSON.stringify(reader.body)).not.toContain('real-traffic-token');
    expect(JSON.stringify(reader.body)).not.toContain('s3cret-old-log');
    const list = await request(app).get('/v1/automation/sessions').set('Cookie', session(['core.automations:read']));
    expect(JSON.stringify(list.body)).not.toContain('s3cret-old-log');

    const both = await request(app).get(`/v1/automation/session/${id}`).set('Cookie', session(['core.automations:read', 'core.traffic:read']));
    expect(both.body.data.traffic).toHaveLength(1);
  });

  it('exports HAR and zip only for core.traffic:read', async () => {
    const id = sessionWithTraffic();
    const reader = session(['core.automations:read']);
    expect((await request(app).get(`/v1/automation/session/${id}/export/har`).set('Cookie', reader)).status).toBe(403);
    expect((await request(app).get(`/v1/automation/session/${id}/export/zip`).set('Cookie', reader)).status).toBe(403);
    const both = session(['core.automations:read', 'core.traffic:read']);
    expect((await request(app).get(`/v1/automation/session/${id}/export/har`).set('Cookie', both)).status).toBe(200);
  });
});
