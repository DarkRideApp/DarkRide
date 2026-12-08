import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createTestDb } from '../../test-utils/create-test-db';
import * as oauthSchema from '../../db/oauth-schema';
import { settings as settingsSchema } from '../../db/schema';
import { registerOAuthRoutes } from '../oauth';

// What the consent page reads: the host the code will go to and whether the
// client has ever been approved, both decided by the server.

const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

type Caller = { userId: number; username: string; via: string } | null;

function makeApp(db: any, caller: () => Caller) {
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    const c = caller();
    if (c) (req as any).authUser = { ...c, effectiveScopes: new Set(['mcp']) };
    next();
  });
  registerOAuthRoutes(app, db);
  return app;
}

describe('GET /oauth/authorize/details', () => {
  let db: any;
  let app: express.Express;
  let caller: Caller;

  beforeEach(() => {
    db = createTestDb([
      oauthSchema.oauthClients,
      oauthSchema.oauthAuthorizationCodes,
      settingsSchema,
    ]);
    caller = { userId: 1, username: 'alice', via: 'session' };
    app = makeApp(db, () => caller);
  });

  async function register(name: string, redirect: string): Promise<string> {
    const reg = await request(app).post('/oauth/register').send({ client_name: name, redirect_uris: [redirect] });
    expect(reg.status).toBe(201);
    return reg.body.client_id;
  }

  function details(clientId: string, redirectUri: string) {
    return request(app).get('/oauth/authorize/details').query({ client_id: clientId, redirect_uri: redirectUri });
  }

  it('returns the real redirect host, not the client-chosen name, and flags a never-approved client', async () => {
    const clientId = await register('Claude Code', 'https://attacker.example/cb');
    const res = await details(clientId, 'https://attacker.example/cb');
    expect(res.status).toBe(200);
    expect(res.body.client_name).toBe('Claude Code');
    expect(res.body.client_name_verified).toBe(false);
    expect(res.body.redirect_host).toBe('attacker.example');
    expect(res.body.redirect_scheme).toBe('https');
    expect(res.body.redirect_is_loopback).toBe(false);
    expect(res.body.approved_before).toBe(false);
    expect(res.body.new_client).toBe(true);
    expect(Number.isNaN(Date.parse(res.body.registered_at))).toBe(false);
    expect(Date.now() - Date.parse(res.body.registered_at)).toBeLessThan(60_000);
  });

  it('keeps a non-default port in the host', async () => {
    const clientId = await register('App', 'https://app.example:8443/cb');
    const res = await details(clientId, 'https://app.example:8443/cb');
    expect(res.body.redirect_host).toBe('app.example:8443');
  });

  it('shows the host the browser will really go to when the URI has userinfo', async () => {
    const uri = 'https://trusted.example@attacker.example/cb';
    const clientId = await register('App', uri);
    const res = await details(clientId, uri);
    expect(res.status).toBe(200);
    expect(res.body.redirect_host).toBe('attacker.example');
  });

  it('shows a lookalike internationalised host in its punycode form', async () => {
    const uri = 'https://аpple.example/cb'; // first letter is Cyrillic
    const clientId = await register('App', uri);
    const res = await details(clientId, uri);
    expect(res.body.redirect_host).toMatch(/^xn--/);
  });

  it('marks loopback redirects (any port) as this computer', async () => {
    const clientId = await register('Claude Code', 'http://127.0.0.1:1234/cb');
    const res = await details(clientId, 'http://127.0.0.1:55001/cb');
    expect(res.status).toBe(200);
    expect(res.body.redirect_is_loopback).toBe(true);
    expect(res.body.redirect_host).toBe('127.0.0.1:55001');

    const local = await register('Other', 'http://localhost:4000/callback');
    const res2 = await details(local, 'http://localhost:4000/callback');
    expect(res2.body.redirect_is_loopback).toBe(true);
  });

  it('does not treat a host that only starts with a loopback name as this computer', async () => {
    const clientId = await register('App', 'https://localhost.attacker.example/cb');
    const res = await details(clientId, 'https://localhost.attacker.example/cb');
    expect(res.body.redirect_is_loopback).toBe(false);
    expect(res.body.redirect_host).toBe('localhost.attacker.example');
  });

  it('is no longer new after a user clicks Allow, but stays new after Deny', async () => {
    const clientId = await register('App', 'https://app.example/cb');
    const consent = (allow: boolean) => request(app).post('/oauth/authorize/consent').send({
      client_id: clientId, redirect_uri: 'https://app.example/cb', scope: 'mcp', state: 's',
      code_challenge: CHALLENGE, code_challenge_method: 'S256', allow,
    });

    const deny = await consent(false);
    expect(deny.status).toBe(200);
    expect((await details(clientId, 'https://app.example/cb')).body.new_client).toBe(true);

    const allow = await consent(true);
    expect(allow.status).toBe(200);
    expect(allow.body.location).toMatch(/^https:\/\/app\.example\/cb\?code=/);

    // Another user now sees it as approved before.
    caller = { userId: 2, username: 'bob', via: 'session' };
    const after = await details(clientId, 'https://app.example/cb');
    expect(after.body.approved_before).toBe(true);
    expect(after.body.new_client).toBe(false);
  });

  it('refuses a redirect_uri the client did not register', async () => {
    const clientId = await register('App', 'https://app.example/cb');
    const res = await details(clientId, 'https://attacker.example/cb');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_redirect_uri');
    expect(res.body.redirect_host).toBeUndefined();
  });

  it('refuses a missing redirect_uri and an unknown client', async () => {
    const clientId = await register('App', 'https://app.example/cb');
    const missing = await request(app).get('/oauth/authorize/details').query({ client_id: clientId });
    expect(missing.status).toBe(400);
    const unknown = await details('dcr_nonexistent', 'https://app.example/cb');
    expect(unknown.status).toBe(400);
    expect(unknown.body.error).toBe('invalid_client');
  });

  it('requires a signed-in browser session', async () => {
    const clientId = await register('App', 'https://app.example/cb');
    caller = null;
    expect((await details(clientId, 'https://app.example/cb')).status).toBe(401);
    caller = { userId: 1, username: 'alice', via: 'apikey' };
    expect((await details(clientId, 'https://app.example/cb')).status).toBe(403);
    caller = { userId: 1, username: 'alice', via: 'oauth' };
    expect((await details(clientId, 'https://app.example/cb')).status).toBe(403);
  });
});
