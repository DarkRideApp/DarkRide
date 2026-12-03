import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IosTunnelSupervisor, normalizeTunnel, judgeTunnelAgentLog } from './ios-tunnel-supervisor';
import type { GoIosClient, ManagedProcess, StartOptions } from './go-ios-client';
import { GoIosError } from './go-ios-errors';

interface FakeAgent {
  healthy: boolean;
  ready: boolean;
  tunnels: unknown[];
  deleted: string[];
}

function fakeFetch(agent: FakeAgent): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    if (init?.method === 'DELETE') { agent.deleted.push(decodeURIComponent(u.pathname.replace('/tunnel/', ''))); return new Response(null, { status: 204 }); }
    if (u.pathname === '/health') {
      if (!agent.healthy) throw new Error('ECONNREFUSED');
      return new Response(null, { status: 200 });
    }
    if (u.pathname === '/ready') {
      if (!agent.healthy) throw new Error('ECONNREFUSED');
      return new Response(null, { status: agent.ready ? 200 : 503 });
    }
    if (u.pathname === '/tunnels') {
      if (!agent.healthy) throw new Error('ECONNREFUSED');
      return new Response(JSON.stringify(agent.tunnels), { status: 200 });
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
}

function fakeClient(onStart: (args: string[], opts: StartOptions) => ManagedProcess) {
  const starts: Array<{ args: string[]; opts: StartOptions }> = [];
  const client = {
    agentHost: '127.0.0.1',
    agentPort: 60105,
    start: async (args: string[], opts: StartOptions) => { starts.push({ args, opts }); return onStart(args, opts); },
  } as unknown as GoIosClient;
  return { client, starts };
}

function controllableProcess(agent?: FakeAgent) {
  let resolveExit!: (v: { code: number | null; signal: NodeJS.Signals | null; error?: GoIosError }) => void;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: GoIosError }>((r) => { resolveExit = r; });
  let killed = false;
  const proc: ManagedProcess = {
    pid: 1,
    exited,
    kill: () => { killed = true; if (agent) agent.healthy = false; resolveExit({ code: null, signal: 'SIGTERM' }); },
  };
  return { proc, crash: (msg: string) => { if (agent) agent.healthy = false; resolveExit({ code: 1, signal: null, error: new GoIosError(msg, 'UNKNOWN', 1) }); }, killed: () => killed };
}

describe('IosTunnelSupervisor', () => {
  let dir: string;
  afterEach(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });
  const mk = () => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-')); return dir; };

  it('adopts an agent that is already running instead of starting another', async () => {
    const agent: FakeAgent = { healthy: true, ready: true, tunnels: [], deleted: [] };
    const { client, starts } = fakeClient(() => { throw new Error('should not start'); });
    const sup = new IosTunnelSupervisor(client, { dir: mk(), fetchFn: fakeFetch(agent) });
    await sup.ensureRunning();
    expect(sup.state).toBe('adopted');
    expect(starts).toHaveLength(0);
  });

  it('starts the agent in userspace mode with a private pair-record directory', async () => {
    const agent: FakeAgent = { healthy: false, ready: false, tunnels: [], deleted: [] };
    const ctl = controllableProcess(agent);
    const { client, starts } = fakeClient(() => { agent.healthy = true; agent.ready = true; return ctl.proc; });
    const d = mk();
    const sup = new IosTunnelSupervisor(client, { dir: d, fetchFn: fakeFetch(agent), readyTimeoutMs: 2000 });
    await sup.ensureRunning();
    expect(sup.state).toBe('running');
    expect(starts[0].args).toEqual(['tunnel', 'start', '--userspace', `--pair-record-path=${d}`]);
    expect(starts[0].opts.cwd).toBe(d);
    await sup.stop();
  });

  it('collapses concurrent ensureRunning calls into one start', async () => {
    const agent: FakeAgent = { healthy: false, ready: false, tunnels: [], deleted: [] };
    const ctl = controllableProcess(agent);
    const { client, starts } = fakeClient(() => { agent.healthy = true; agent.ready = true; return ctl.proc; });
    const sup = new IosTunnelSupervisor(client, { dir: mk(), fetchFn: fakeFetch(agent), readyTimeoutMs: 2000 });
    await Promise.all([sup.ensureRunning(), sup.ensureRunning(), sup.ensureRunning()]);
    expect(starts).toHaveLength(1);
    await sup.stop();
  });

  it('treats a started-but-not-yet-ready agent as running once the wait elapses', async () => {
    const agent: FakeAgent = { healthy: false, ready: false, tunnels: [], deleted: [] };
    const ctl = controllableProcess(agent);
    const { client } = fakeClient(() => { agent.healthy = true; return ctl.proc; });
    const sup = new IosTunnelSupervisor(client, { dir: mk(), fetchFn: fakeFetch(agent), readyTimeoutMs: 300 });
    await sup.ensureRunning();
    expect(sup.state).toBe('running');
    await sup.stop();
  });

  it('restarts the agent after it crashes', async () => {
    const agent: FakeAgent = { healthy: false, ready: false, tunnels: [], deleted: [] };
    const procs = [controllableProcess(agent), controllableProcess(agent)];
    let n = 0;
    const { client, starts } = fakeClient(() => { agent.healthy = true; agent.ready = true; return procs[n++].proc; });
    const sup = new IosTunnelSupervisor(client, { dir: mk(), fetchFn: fakeFetch(agent), readyTimeoutMs: 2000, backoffMs: () => 10 });
    await sup.ensureRunning();
    expect(sup.state).toBe('running');

    procs[0].crash('exit status 1');
    await new Promise((r) => setTimeout(r, 150));
    expect(starts).toHaveLength(2);
    expect(sup.state).toBe('running');
    await sup.stop();
  });

  it('records the failure reason when the agent dies', async () => {
    const agent: FakeAgent = { healthy: false, ready: false, tunnels: [], deleted: [] };
    const ctl = controllableProcess(agent);
    const { client } = fakeClient(() => { agent.healthy = true; agent.ready = true; return ctl.proc; });
    const sup = new IosTunnelSupervisor(client, { dir: mk(), fetchFn: fakeFetch(agent), readyTimeoutMs: 2000, backoffMs: () => 60_000 });
    await sup.ensureRunning();
    ctl.crash('could not creat pair record manager');
    await new Promise((r) => setTimeout(r, 30));
    expect(sup.state).toBe('failed');
    expect(sup.lastError).toContain('pair record manager');
    await sup.stop();
  });

  it('does not restart after stop()', async () => {
    const agent: FakeAgent = { healthy: false, ready: false, tunnels: [], deleted: [] };
    const ctl = controllableProcess(agent);
    const { client, starts } = fakeClient(() => { agent.healthy = true; agent.ready = true; return ctl.proc; });
    const sup = new IosTunnelSupervisor(client, { dir: mk(), fetchFn: fakeFetch(agent), readyTimeoutMs: 2000, backoffMs: () => 5 });
    await sup.ensureRunning();
    await sup.stop();
    await new Promise((r) => setTimeout(r, 50));
    expect(ctl.killed()).toBe(true);
    expect(starts).toHaveLength(1);
    expect(sup.state).toBe('stopped');
  });

  it('lists tunnels and finds one by udid', async () => {
    const agent: FakeAgent = {
      healthy: true, ready: true, deleted: [],
      tunnels: [{ Udid: 'AAA', Address: 'fd00::1', RsdPort: 1234, UserspaceTUN: true, UserspaceTUNPort: 60106 }],
    };
    const { client } = fakeClient(() => { throw new Error('unused'); });
    const sup = new IosTunnelSupervisor(client, { dir: mk(), fetchFn: fakeFetch(agent) });
    expect(await sup.tunnelFor('AAA')).toEqual({ udid: 'AAA', address: 'fd00::1', rsdPort: 1234, userspace: true, userspacePort: 60106 });
    expect(await sup.tunnelFor('BBB')).toBeNull();
  });

  it('returns no tunnels when the agent is not reachable', async () => {
    const agent: FakeAgent = { healthy: false, ready: false, tunnels: [], deleted: [] };
    const { client } = fakeClient(() => { throw new Error('unused'); });
    const sup = new IosTunnelSupervisor(client, { dir: mk(), fetchFn: fakeFetch(agent) });
    expect(await sup.listTunnels()).toEqual([]);
  });

  it('refresh deletes the per-device tunnel', async () => {
    const agent: FakeAgent = { healthy: true, ready: true, tunnels: [], deleted: [] };
    const { client } = fakeClient(() => { throw new Error('unused'); });
    const sup = new IosTunnelSupervisor(client, { dir: mk(), fetchFn: fakeFetch(agent) });
    await sup.refresh('00008030-AAAA');
    expect(agent.deleted).toEqual(['00008030-AAAA']);
  });
});

describe('normalizeTunnel', () => {
  it('accepts lower-camel field names too', () => {
    expect(normalizeTunnel({ udid: 'X', address: 'a', rsdPort: 5, userspaceTUN: true, userspaceTUNPort: 7 }))
      .toEqual({ udid: 'X', address: 'a', rsdPort: 5, userspace: true, userspacePort: 7 });
  });
  it('rejects entries without a udid', () => {
    expect(normalizeTunnel({ Address: 'a' })).toBeNull();
    expect(normalizeTunnel(null)).toBeNull();
  });
});

describe('normalizeTunnel against go-ios v1.3.2 JSON', () => {
  // Field tags from go-ios v1.3.2 ios/tunnel/tunnel.go; the device check on a
  // real iPhone (2026-12-01) showed a userspace tunnel reading as not userspace.
  it('reads userspaceTun and userspaceTunPort', () => {
    expect(normalizeTunnel({ address: 'fd00::1', rsdPort: 58783, udid: 'U1', userspaceTun: true, userspaceTunPort: 60106 }))
      .toEqual({ udid: 'U1', address: 'fd00::1', rsdPort: 58783, userspace: true, userspacePort: 60106 });
  });
});

describe('judgeTunnelAgentLog', () => {
  // go-ios logs the reason under `error` (golog.Error(..., "error", err)), not `err`.
  const line = (msg: string, error?: string, level = 'ERROR') => ({ level, msg, attrs: error ? { error } : {}, raw: '' });

  it('treats a connection ending normally as info, and keeps the reason', () => {
    for (const reason of [
      'TunnelRWCThroughInterface: proxyConns failed: readfrom tcp 127.0.0.1:60106->127.0.0.1:52344: use of closed network connection',
      'TunnelRWCThroughInterface: proxyConns failed: read tcp 127.0.0.1:60106->127.0.0.1:52344: wsarecv: An existing connection was forcibly closed by the remote host.',
      'TunnelRWCThroughInterface: proxyConns failed: write tcp 127.0.0.1:60106->127.0.0.1:52344: write: broken pipe',
      'TunnelRWCThroughInterface: proxyConns failed: connection reset by peer',
    ]) {
      const v = judgeTunnelAgentLog(line('userspace tunnel connection failed', reason));
      expect(v.level).toBe('info');
      expect(v.text).toContain(reason);
    }
  });

  it('keeps a connection that could not be made as an error', () => {
    const v = judgeTunnelAgentLog(line('userspace tunnel connection failed', 'TunnelRWCThroughInterface: Connect to remote failed: connection refused'));
    expect(v).toEqual({ level: 'error', text: 'userspace tunnel connection failed: TunnelRWCThroughInterface: Connect to remote failed: connection refused' });
  });

  it('keeps other errors, and an unexplained connection failure, as errors', () => {
    expect(judgeTunnelAgentLog(line('failed to read userspace tunnel connection preamble', 'EOF')).level).toBe('error');
    expect(judgeTunnelAgentLog(line('userspace tunnel connection failed')).level).toBe('error');
  });

  it('ignores lines below ERROR', () => {
    expect(judgeTunnelAgentLog(line('Received connection request', undefined, 'INFO')).level).toBe('ignore');
  });
});
