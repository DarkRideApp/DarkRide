/**
 * End to end: the real Python capture addon calling the real initAuth app over
 * loopback, with the environment the backend gives a capture mitmdump. Ties the
 * env var and header names on both sides together.
 *
 * Needs the project's Python venv (with mitmproxy). Skipped when it is absent;
 * set DARKRIDE_TEST_PYTHON to point at another interpreter.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import http from 'http';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import type { AddressInfo } from 'net';
import { createTestDb } from '../test-utils/create-test-db';
import { initAuth } from './init';
import { bridgeChildEnv, BRIDGE_TOKEN_ENV, BRIDGE_TOKEN_HEADER } from './bridge-token';
import { resolveVenvBin } from '../services/venv-bin';

const python = process.env.DARKRIDE_TEST_PYTHON || resolveVenvBin('python3');
const pythonDir = path.resolve(__dirname, '../../python');
const hasPython = existsSync(python);

// Calls the addon's own _post_to_intercept and prints what it got back. The
// addon fails open to {"action": "pass"} on any error, including a 401.
const SNIPPET = `
import json, sys
from unittest.mock import MagicMock
import mitmproxy_bridge
mitmproxy_bridge.ctx = MagicMock()
mitmproxy_bridge.ctx.options.node_webhook = sys.argv[1]
print(json.dumps(mitmproxy_bridge.DarkRideAddon()._post_to_intercept({"phase": "request"})))
`;

function runAddon(webhook: string, env: NodeJS.ProcessEnv): Promise<unknown> {
  // No proxy variables: urllib would otherwise send the loopback call through them.
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!/_proxy$/i.test(k)) clean[k] = v;
  return new Promise((resolve, reject) => {
    execFile(python, ['-c', SNIPPET, webhook], { cwd: pythonDir, env: clean, timeout: 30_000 }, (err, stdout, stderr) => {
      if (err) { reject(new Error(`${err.message}\n${stderr}`)); return; }
      resolve(JSON.parse(stdout.trim().split('\n').pop()!));
    });
  });
}

describe.skipIf(!hasPython)('capture addon -> backend round trip', () => {
  let server: http.Server;
  let webhook: string;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    initAuth(app, createTestDb() as any);
    app.post('/v1/traffic/intercept', (_req, res) => res.json({ action: 'block', reachedBackend: true }));
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    webhook = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/traffic/ingest`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('an addon started with the backend-provided environment is accepted', async () => {
    expect(await runAddon(webhook, bridgeChildEnv())).toEqual({ action: 'block', reachedBackend: true });
  }, 60_000);

  it('an addon started without the secret is refused (and fails open)', async () => {
    const env = { ...process.env, PYTHONUNBUFFERED: '1' };
    delete env[BRIDGE_TOKEN_ENV];
    expect(await runAddon(webhook, env)).toEqual({ action: 'pass' });
  }, 60_000);

  it('an addon holding an old secret (from before a backend restart) is refused', async () => {
    const env = { ...bridgeChildEnv(), [BRIDGE_TOKEN_ENV]: 'e'.repeat(64) };
    expect(await runAddon(webhook, env)).toEqual({ action: 'pass' });
  }, 60_000);
});

describe('bridge secret names match the Python addon', () => {
  it('uses the same env var and header names', () => {
    const src = readFileSync(path.join(pythonDir, 'mitmproxy_bridge.py'), 'utf8');
    expect(src).toMatch(new RegExp(`^BRIDGE_TOKEN_ENV = "${BRIDGE_TOKEN_ENV}"$`, 'm'));
    const header = /^BRIDGE_TOKEN_HEADER = "([^"]+)"$/m.exec(src)?.[1];
    expect(header?.toLowerCase()).toBe(BRIDGE_TOKEN_HEADER);
  });
});
