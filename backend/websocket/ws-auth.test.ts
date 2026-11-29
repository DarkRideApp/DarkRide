/**
 * Bearer-token auth on /ws: upgrade auth, periodic re-validation, the server
 * heartbeat, and the scope filter that keeps a device-scoped key away from
 * everything else on the socket.
 *
 * Runs a real http server + `ws` client against a migrated in-memory DB, and
 * the real channel/handler registrations (traffic channels, livelog), so the
 * production `requires` declarations are what is under test.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server as HttpServer } from 'http';
import { createHash, randomBytes } from 'crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import { WebSocket } from 'ws';
import * as schema from '../db/schema';
import type { AppDatabase } from '../db/index';
import { applyMigrations } from '../test-utils/create-test-db';
import { SessionManager } from '../auth/session-manager';
import { setupWebSocket, broadcastToAll, getConnectedClients } from './index';
import { getWebsocketHandler, onSocketScopesChanged, registerWebsocketEndpoint } from './handlers';
import { registerTrafficEndpoints } from '../api/traffic';
import { registerLiveLogEndpoints } from './livelog-handlers';
import { registerLiveStreamEndpoints } from './live-stream';
import { registerAiChatEndpoints } from './ai-chat-handlers';

let httpServer: HttpServer;
let port: number;
let db: AppDatabase;
let sessionManager: SessionManager;
let aliceId: number;
let bobId: number;
let countCalls = 0;

function createDb(): AppDatabase {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = OFF');
  applyMigrations(sqlite);
  return drizzle(sqlite, { schema });
}

function insertUser(username: string, scopes: string[]): number {
  const now = new Date();
  const r = db.insert(schema.users).values({
    username,
    providerId: 'core.local',
    scopes: JSON.stringify(scopes) as any,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  }).run();
  return Number(r.lastInsertRowid);
}

function insertKey(owner: number, scopes: string[]): { plain: string; id: number } {
  const plain = 'darkride_pat_' + randomBytes(20).toString('hex');
  const r = db.insert(schema.apiKeys).values({
    userId: owner,
    name: 'phone',
    keyHash: createHash('sha256').update(plain).digest('hex'),
    keyPrefix: plain.substring(13, 21),
    scopes: JSON.stringify(scopes) as any,
    createdAt: new Date(),
  }).run();
  return { plain, id: Number(r.lastInsertRowid) };
}

/** A client that records every message from the moment it is created. */
interface Client {
  ws: WebSocket;
  messages: any[];
  next(predicate?: (m: any) => boolean, timeoutMs?: number): Promise<any>;
  closed: Promise<{ code: number; reason: string }>;
}

function connect(headers: Record<string, string> = {}, opts: { autoPong?: boolean } = {}): Client {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers, autoPong: opts.autoPong ?? true });
  const messages: any[] = [];
  let cursor = 0;
  const waiters: Array<() => void> = [];
  ws.on('message', (data) => {
    messages.push(JSON.parse(data.toString()));
    for (const w of waiters.splice(0)) w();
  });
  ws.on('error', () => { /* surfaced through `closed` */ });
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  const next = (predicate: (m: any) => boolean = () => true, timeoutMs = 2000): Promise<any> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; saw ${JSON.stringify(messages.slice(cursor))}`)), timeoutMs);
      const check = () => {
        while (cursor < messages.length) {
          const m = messages[cursor++];
          if (predicate(m)) { clearTimeout(timer); resolve(m); return; }
        }
        waiters.push(check);
      };
      check();
    });
  return { ws, messages, next, closed };
}

const opened = (c: Client) => new Promise<void>((resolve, reject) => {
  if (c.ws.readyState === WebSocket.OPEN) { resolve(); return; }
  c.ws.once('open', () => resolve());
  c.ws.once('close', (code) => reject(new Error(`closed ${code} before open`)));
});

/** Round trip through the test handler; resolves with the echoed authUser. */
async function whoami(c: Client): Promise<any> {
  const nonce = randomBytes(4).toString('hex');
  c.ws.send(JSON.stringify({ action: 'test:whoami', nonce }));
  return c.next((m) => m.type === 'whoami' && m.nonce === nonce);
}

function serverSocketForKey(apiKeyId: number): any {
  for (const s of getConnectedClients()) {
    if ((s as any).authUser?.apiKeyId === apiKeyId) return s;
  }
  return undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  db = createDb();
  sessionManager = new SessionManager(db as any);
  aliceId = insertUser('alice', ['core.admin:*']);
  bobId = insertUser('bob', ['core.devices:read', 'core.devices:manage', 'core.traffic:read', 'core.logs:read']);

  // Echoes the socket's identity. Declares a scope so a bearer socket may call it.
  registerWebsocketEndpoint('test:whoami', (message, socket) => {
    const au = (socket as any).authUser;
    socket.send(JSON.stringify({
      type: 'whoami',
      nonce: message.nonce,
      authUser: au ? { ...au, effectiveScopes: [...au.effectiveScopes] } : null,
    }));
  }, { requires: ['core.devices:read'] });
  registerWebsocketEndpoint('test:count', () => { countCalls++; }, { requires: ['core.devices:read'] });
  registerTrafficEndpoints(db);
  registerLiveLogEndpoints();

  httpServer = createServer();
  setupWebSocket(httpServer, sessionManager, db, { allowedOrigins: [], bearerRevalidateMs: 50, heartbeatMs: 50 });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => {
    const addr = httpServer.address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
    resolve();
  }));
});

afterAll(async () => {
  for (const s of getConnectedClients()) s.terminate();
  await new Promise<void>((resolve) => httpServer.close(() => resolve()));
});

beforeEach(() => {
  for (const s of getConnectedClients()) s.terminate();
});

describe('/ws bearer auth', () => {
  it('valid PAT gets authUser via apikey', async () => {
    const { plain, id } = insertKey(bobId, ['core.devices:read', 'core.devices:manage']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    const { authUser } = await whoami(c);
    expect(authUser).toMatchObject({ userId: bobId, username: 'bob', via: 'apikey', apiKeyId: id });
    expect(authUser.effectiveScopes.sort()).toEqual(['core.devices:manage', 'core.devices:read']);
    c.ws.close();
  });

  it('invalid PAT opens then closes 4001', async () => {
    const c = connect({ authorization: 'Bearer darkride_pat_' + 'ab'.repeat(20) });
    await opened(c);
    const { code, reason } = await c.closed;
    expect(code).toBe(4001);
    expect(reason).toBe('Invalid API key');
  });

  it('an unrecognised bearer scheme is treated as no credentials (4001 Authentication required)', async () => {
    const c = connect({ authorization: 'Bearer foo' });
    const { code, reason } = await c.closed;
    expect(code).toBe(4001);
    expect(reason).toBe('Authentication required');
  });

  it('cookie wins when both present', async () => {
    const session = sessionManager.create(aliceId, 'core.local', null, null);
    const { plain } = insertKey(bobId, ['core.devices:read']);
    const c = connect({ cookie: `darkride_sid=${session.id}`, authorization: `Bearer ${plain}` });
    await opened(c);
    const { authUser } = await whoami(c);
    expect(authUser).toMatchObject({ userId: aliceId, username: 'alice', via: 'session', sessionId: session.id });
    expect(authUser.apiKeyId).toBeUndefined();
    c.ws.close();
  });

  it('an invalid cookie falls back to a valid bearer token', async () => {
    const { plain, id } = insertKey(bobId, ['core.devices:read']);
    const c = connect({ cookie: 'darkride_sid=nope', authorization: `Bearer ${plain}` });
    await opened(c);
    const { authUser } = await whoami(c);
    expect(authUser).toMatchObject({ via: 'apikey', apiKeyId: id });
    c.ws.close();
  });

  it('revalidation closes socket after revoke', async () => {
    const { plain, id } = insertKey(bobId, ['core.devices:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    await whoami(c);
    db.update(schema.apiKeys).set({ revokedAt: new Date() }).where(eq(schema.apiKeys.id, id)).run();
    const { code, reason } = await c.closed;
    expect(code).toBe(4001);
    expect(reason).toBe('Invalid API key');
  });

  it('revalidation picks up a narrowed scope set and drops subscriptions it no longer covers', async () => {
    const carol = insertUser(`carol-${randomBytes(3).toString('hex')}`, ['core.devices:read', 'core.traffic:read']);
    const { plain, id } = insertKey(carol, ['core.devices:read', 'core.traffic:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    c.ws.send(JSON.stringify({ action: '__ws:subscribe', channels: ['traffic-entry'] }));
    await whoami(c);
    expect(serverSocketForKey(id).subscriptions.has('traffic-entry')).toBe(true);

    db.update(schema.users).set({ scopes: JSON.stringify(['core.devices:read']) as any })
      .where(eq(schema.users.id, carol)).run();
    await sleep(200);
    const { authUser } = await whoami(c);
    expect(authUser.effectiveScopes).toEqual(['core.devices:read']);
    expect(serverSocketForKey(id).subscriptions.has('traffic-entry')).toBe(false);
    c.ws.close();
  });

  it('revalidation tells scope listeners the socket\'s new scope set', async () => {
    const erin = insertUser(`erin-${randomBytes(3).toString('hex')}`, ['core.devices:read', 'core.traffic:read']);
    const { plain, id } = insertKey(erin, ['core.devices:read', 'core.traffic:read']);
    const seen: string[][] = [];
    const off = onSocketScopesChanged((socket, scopes) => {
      if ((socket as any).authUser?.apiKeyId === id) seen.push([...scopes].sort());
    });
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    db.update(schema.users).set({ scopes: JSON.stringify(['core.traffic:read']) as any })
      .where(eq(schema.users.id, erin)).run();
    await sleep(200);
    off();
    expect(seen.at(-1)).toEqual(['core.traffic:read']);
    c.ws.close();
  });

  it('frames a revoked client sends during the close handshake are dropped', async () => {
    const { plain, id } = insertKey(bobId, ['core.devices:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    await whoami(c);
    const server = serverSocketForKey(id);
    const handled = countCalls;
    let arrived = 0;
    server.on('message', () => { arrived++; });

    // The client stops reading, so it never sees the close frame and never answers it:
    // the server socket stays CLOSING while the client keeps writing.
    (c.ws as any)._socket.pause();
    db.update(schema.apiKeys).set({ revokedAt: new Date() }).where(eq(schema.apiKeys.id, id)).run();
    const deadline = Date.now() + 2000;
    while (server.readyState === WebSocket.OPEN && Date.now() < deadline) await sleep(10);
    expect(server.readyState).toBe(WebSocket.CLOSING);

    for (let i = 0; i < 3; i++) c.ws.send(JSON.stringify({ action: 'test:count' }));
    while (arrived < 3 && Date.now() < deadline) await sleep(10);
    expect(arrived).toBe(3); // the frames reached the server
    expect(countCalls).toBe(handled); // and no handler ran
    server.terminate();
  });

  it('cookie sockets are not re-validated', async () => {
    const session = sessionManager.create(aliceId, 'core.local', null, null);
    const c = connect({ cookie: `darkride_sid=${session.id}` });
    await opened(c);
    await whoami(c);
    db.update(schema.sessions).set({ revokedAt: new Date() }).where(eq(schema.sessions.id, session.id)).run();
    await sleep(250); // five re-validation periods
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    const { authUser } = await whoami(c);
    expect(authUser.via).toBe('session');
    c.ws.close();
  });

  it('socket that stops answering pings is terminated', async () => {
    const { plain } = insertKey(bobId, ['core.devices:read']);
    const c = connect({ authorization: `Bearer ${plain}` }, { autoPong: false });
    await opened(c);
    const before = Date.now();
    const { code } = await c.closed;
    expect(code).toBe(1006); // terminate(): no close frame
    expect(Date.now() - before).toBeLessThan(1500);
  });

  it('a socket that answers pings stays open', async () => {
    const session = sessionManager.create(aliceId, 'core.local', null, null);
    const c = connect({ cookie: `darkride_sid=${session.id}` });
    await opened(c);
    await sleep(300);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    c.ws.close();
  });
});

describe('/ws bearer scope filter', () => {
  it('bearer socket does not receive unlisted broadcast types', async () => {
    const { plain } = insertKey(bobId, ['core.devices:read', 'core.devices:manage']);
    const session = sessionManager.create(aliceId, 'core.local', null, null);
    const phone = connect({ authorization: `Bearer ${plain}` });
    const browser = connect({ cookie: `darkride_sid=${session.id}` });
    await Promise.all([opened(phone), opened(browser)]);
    await Promise.all([whoami(phone), whoami(browser)]);

    broadcastToAll({ type: 'session-log', line: 'secret' });
    broadcastToAll({ type: 'livelog', message: 'secret' });
    broadcastToAll({ message: 'no type at all' });
    broadcastToAll({ type: 'device-status', deviceId: 'd1' });

    expect(await phone.next()).toEqual({ type: 'device-status', deviceId: 'd1' });
    // The cookie socket still gets everything, in order.
    expect(await browser.next()).toEqual({ type: 'session-log', line: 'secret' });
    expect(await browser.next()).toEqual({ type: 'livelog', message: 'secret' });
    expect(await browser.next()).toEqual({ message: 'no type at all' });
    expect(await browser.next()).toEqual({ type: 'device-status', deviceId: 'd1' });
    phone.ws.close();
    browser.ws.close();
  });

  it('device broadcasts need core.devices:read; startup and restart notices need nothing', async () => {
    const { plain } = insertKey(bobId, ['core.traffic:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    await c.next((m) => m.type === 'startup-progress');
    broadcastToAll({ type: 'device-status', deviceId: 'd1' });
    broadcastToAll({ type: 'busy-timeout-warning', deviceId: 'd1' });
    broadcastToAll({ type: 'system:restarting', message: 'x' });
    expect(await c.next()).toEqual({ type: 'system:restarting', message: 'x' });
    expect(c.messages.filter((m) => m.type === 'device-status' || m.type === 'busy-timeout-warning')).toEqual([]);
    c.ws.close();
  });

  it('stream message types are not delivered as unsubscribed broadcasts', async () => {
    const { plain } = insertKey(bobId, ['core.devices:read', 'core.devices:manage']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    await whoami(c);
    for (const type of ['device-stream-started', 'device-stream-stopped', 'device-input-state', 'video-reset', 'video-config-change', 'time-sync', 'error']) {
      broadcastToAll({ type });
    }
    broadcastToAll({ type: 'busy-timeout-warning', deviceId: 'd1' });
    expect(await c.next()).toEqual({ type: 'busy-timeout-warning', deviceId: 'd1' });
    c.ws.close();
  });

  it('a restricted socket whose identity was cleared can still be refused a channel without throwing', async () => {
    const { registerFilteredChannel } = await import('./channel-registry');
    registerFilteredChannel('test:open-channel-cleared');
    const { plain, id } = insertKey(bobId, ['core.devices:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    await whoami(c);
    const server = serverSocketForKey(id);
    server.authUser = undefined;
    expect(() => getWebsocketHandler('__ws:subscribe')!.handler({ channels: ['test:open-channel-cleared'] }, server)).not.toThrow();
    expect(server.subscriptions.has('test:open-channel-cleared')).toBe(false);
    c.ws.close();
  });

  it('bearer socket cannot subscribe to traffic-entry without the traffic scope', async () => {
    const { plain, id } = insertKey(bobId, ['core.devices:read', 'core.devices:manage']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    await whoami(c);
    const seen = c.messages.length;
    c.ws.send(JSON.stringify({ action: '__ws:subscribe', channels: ['traffic-entry'] }));
    await whoami(c);
    expect(serverSocketForKey(id).subscriptions.has('traffic-entry')).toBe(false);
    // Denial is silent: nothing but the whoami reply arrived.
    expect(c.messages.slice(seen).map((m) => m.type)).toEqual(['whoami']);

    broadcastToAll({ type: 'traffic-entry', id: 1 });
    broadcastToAll({ type: 'device-status', deviceId: 'd1' });
    expect(await c.next()).toEqual({ type: 'device-status', deviceId: 'd1' });
    c.ws.close();
  });

  it('bearer socket cannot subscribe to a filtered channel that declares no scope', async () => {
    const { registerFilteredChannel } = await import('./channel-registry');
    registerFilteredChannel('test:open-channel');
    const { plain, id } = insertKey(bobId, ['core.devices:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    c.ws.send(JSON.stringify({ action: '__ws:subscribe', channels: ['test:open-channel'] }));
    await whoami(c);
    expect(serverSocketForKey(id).subscriptions.has('test:open-channel')).toBe(false);
    c.ws.close();
  });

  it('bearer socket cannot livelog/subscribe', async () => {
    const { plain } = insertKey(bobId, ['core.devices:read', 'core.logs:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    c.ws.send(JSON.stringify({ action: 'livelog/subscribe' }));
    expect(await c.next((m) => m.type !== 'startup-progress')).toMatchObject({ type: 'error', error: 'Insufficient scope' });
    c.ws.close();
  });

  it('bearer socket gets Insufficient scope for an unknown action', async () => {
    const { plain } = insertKey(bobId, ['core.devices:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    c.ws.send(JSON.stringify({ action: 'no-such-action' }));
    expect(await c.next((m) => m.type !== 'startup-progress')).toEqual({ type: 'error', error: 'Insufficient scope', required: ['core.admin:*'], missing: ['core.admin:*'] });
    c.ws.close();
  });

  it('bearer socket with core.traffic:read receives subscribed traffic-entry', async () => {
    const { plain } = insertKey(bobId, ['core.devices:read', 'core.traffic:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    c.ws.send(JSON.stringify({ action: '__ws:subscribe', channels: ['traffic-entry'] }));
    await whoami(c);
    broadcastToAll({ type: 'traffic-entry', id: 7 });
    expect(await c.next()).toEqual({ type: 'traffic-entry', id: 7 });
    c.ws.close();
  });

  it('cookie socket without core.traffic:read cannot subscribe to traffic-entry', async () => {
    const dave = insertUser(`dave-${randomBytes(3).toString('hex')}`, ['core.devices:read']);
    const session = sessionManager.create(dave, 'core.local', null, null);
    const c = connect({ cookie: `darkride_sid=${session.id}` });
    await opened(c);
    c.ws.send(JSON.stringify({ action: '__ws:subscribe', channels: ['traffic-entry'] }));
    await whoami(c);
    broadcastToAll({ type: 'traffic-entry', id: 8 });
    broadcastToAll({ type: 'device-status', deviceId: 'd2' });
    expect(await c.next()).toEqual({ type: 'device-status', deviceId: 'd2' });
    c.ws.close();
  });
});

describe('/ws tokens holding core.admin:*', () => {
  beforeAll(() => {
    registerAiChatEndpoints({} as any);
  });

  it('an admin token socket receives unlisted broadcasts and may join a channel that declares no scope', async () => {
    const { registerFilteredChannel } = await import('./channel-registry');
    registerFilteredChannel('test:open-channel-2');
    const { plain, id } = insertKey(aliceId, ['core.admin:*']); // a direct row: user-created keys cannot hold wildcards
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    c.ws.send(JSON.stringify({ action: '__ws:subscribe', channels: ['test:open-channel-2'] }));
    await whoami(c);
    expect(serverSocketForKey(id).subscriptions.has('test:open-channel-2')).toBe(true);
    broadcastToAll({ type: 'session-log', line: 'x' });
    expect(await c.next()).toEqual({ type: 'session-log', line: 'x' });
    c.ws.close();
  });

  it('a token without core.admin:* cannot start an AI run', async () => {
    const { plain } = insertKey(bobId, ['core.devices:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    // The action declares core.ai:chat; even a key holding it may not start a run.
    db.update(schema.users).set({ scopes: JSON.stringify(['core.devices:read', 'core.devices:manage', 'core.traffic:read', 'core.logs:read', 'core.ai:chat']) as any })
      .where(eq(schema.users.id, bobId)).run();
    const { plain: chatKey } = insertKey(bobId, ['core.ai:chat']);
    const chat = connect({ authorization: `Bearer ${chatKey}` });
    await opened(chat);
    chat.ws.send(JSON.stringify({ action: 'ai:message', message: 'hi' }));
    expect(await chat.next((m) => m.type !== 'startup-progress')).toEqual({ type: 'error', error: 'Insufficient scope', required: ['core.admin:*'], missing: ['core.admin:*'] });
    chat.ws.send(JSON.stringify({ action: 'ai:yolo', conversationId: 1, enabled: true }));
    expect(await chat.next()).toEqual({ type: 'error', error: 'Insufficient scope', required: ['core.admin:*'], missing: ['core.admin:*'] });
    c.ws.close();
    chat.ws.close();
  });
});

describe('/ws current caller', () => {
  it('a WebSocket handler runs with the socket identity as the current caller', async () => {
    const { currentCaller } = await import('../auth/request-caller');
    let seen: any;
    registerWebsocketEndpoint('test:caller', async (_m, socket) => {
      await sleep(1);
      seen = currentCaller();
      socket.send(JSON.stringify({ type: 'caller-done' }));
    }, { requires: ['core.devices:read'] });
    const { plain, id } = insertKey(bobId, ['core.devices:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    c.ws.send(JSON.stringify({ action: 'test:caller' }));
    await c.next((m) => m.type === 'caller-done');
    expect(seen).toMatchObject({ via: 'apikey', apiKeyId: id });
    c.ws.close();
  });
});

describe('/ws device-stream-set-tier scope', () => {
  beforeAll(() => {
    registerLiveStreamEndpoints({ onDeviceOffline() {} } as any);
  });

  it('device-stream-set-tier with read-only scope is refused', async () => {
    const { plain } = insertKey(bobId, ['core.devices:read']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    c.ws.send(JSON.stringify({ action: 'device-stream-set-tier', deviceId: 'd1', tier: 2 }));
    expect(await c.next((m) => m.type !== 'startup-progress')).toEqual({
      type: 'error', error: 'Insufficient scope', required: ['core.devices:manage'], missing: ['core.devices:manage'],
    });
    c.ws.close();
  });

  it('device-stream-set-tier with core.devices:manage is accepted', async () => {
    const { plain } = insertKey(bobId, ['core.devices:read', 'core.devices:manage']);
    const c = connect({ authorization: `Bearer ${plain}` });
    await opened(c);
    c.ws.send(JSON.stringify({ action: 'device-stream-set-tier', deviceId: 'd1', tier: 2 }));
    // No stream for d1, so the handler is a silent no-op: the next reply is ours.
    expect((await whoami(c)).type).toBe('whoami');
    expect(c.messages.filter((m) => m.type === 'error')).toEqual([]);
    c.ws.close();
  });
});
