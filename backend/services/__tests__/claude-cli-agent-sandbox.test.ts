/**
 * The in-app agent runs the Claude CLI with bypassPermissions. These tests pin
 * the sandbox around it: the exact argv (every file, code and network
 * built-in blocked), the working directory (empty, private, outside the
 * server's own), the environment (no server secrets), and the per-turn MCP
 * config (outside the server's directory, 0600, removed after success, error
 * and abort). `spawn` is faked; everything else is the real provider.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import {
  existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync,
  writeFileSync, realpathSync,
} from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { createTestDb } from '../../test-utils/create-test-db';
import { users, apiKeys } from '../../db/schema';
import { ApiKeyManager } from '../../auth/api-key-manager';
import {
  ClaudeCliProvider, buildAgentEnv, removeLegacyMcpConfigDir, agentWorkDir, sweepStaleTurnMcpConfigs,
  writeTurnMcpConfig,
} from '../claude-cli-provider';
import { subscribe } from '../../logs';
import type { AgentIdentity } from '../ai-agent';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return { ...actual, spawn: spawnMock };
});

const EXPECTED_DISALLOWED = [
  'Read(//**)',
  'Bash', 'BashOutput', 'KillShell', 'PowerShell', 'Monitor', 'TaskStop',
  'Edit', 'MultiEdit', 'Write', 'NotebookEdit',
  'Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'LSP',
  'Task', 'Agent', 'Skill', 'Workflow', 'SendMessage', 'ListAgents', 'ReportFindings',
  'WebFetch', 'WebSearch',
  'CronCreate', 'CronDelete', 'CronList', 'ScheduleWakeup', 'EnterWorktree', 'ExitWorktree',
];
const EXPECTED_TOOL_ARGS = [
  '--tools', 'ToolSearch',
  '--disallowedTools', ...EXPECTED_DISALLOWED,
  '--disable-slash-commands',
  '--setting-sources', '',
];

interface SpawnCall {
  cmd: string;
  args: string[];
  opts: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: unknown };
  /** Snapshot of the MCP config file taken while the "CLI" was running. */
  config?: { path: string; exists: boolean; mode: number; dirMode: number; body: string };
  /** Entries of the working directory while the "CLI" was running. */
  cwdEntries?: string[];
}

type ChildPlan = 'exit-0' | 'exit-1' | 'error-only' | 'hang';

function fakeChild(plan: ChildPlan): any {
  const child: any = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = vi.fn(() => {
    child.killed = true;
    setImmediate(() => {
      child.stdout.end();
      child.stderr.end();
      child.emit('close', null);
    });
  });
  setImmediate(() => {
    if (plan === 'exit-0' || plan === 'exit-1') {
      child.stdout.end();
      child.stderr.end();
      child.emit('close', plan === 'exit-0' ? 0 : 1);
    } else if (plan === 'error-only') {
      // A spawn failure that is never followed by 'close'.
      child.emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }));
    }
    // 'hang' waits for kill()
  });
  return child;
}

function recordSpawn(calls: SpawnCall[], plan: ChildPlan) {
  return (cmd: string, args: readonly string[], opts: any) => {
    const call: SpawnCall = { cmd, args: [...args], opts };
    const i = call.args.indexOf('--mcp-config');
    if (i >= 0) {
      const path = call.args[i + 1];
      const exists = existsSync(path);
      call.config = {
        path,
        exists,
        mode: exists ? statSync(path).mode & 0o777 : -1,
        dirMode: exists ? statSync(dirname(path)).mode & 0o777 : -1,
        body: exists ? readFileSync(path, 'utf8') : '',
      };
    }
    if (opts?.cwd && existsSync(opts.cwd)) call.cwdEntries = readdirSync(opts.cwd);
    calls.push(call);
    return fakeChild(plan);
  };
}

const callbacks = () => ({
  onText: vi.fn(),
  onToolStart: vi.fn(),
  onToolResult: vi.fn(),
  onUsage: vi.fn(),
  onSessionInit: vi.fn(),
});

describe('Claude CLI agent sandbox', () => {
  let db: ReturnType<typeof createTestDb>;
  let apiKeyMgr: ApiKeyManager;
  let scratch: string;
  let identity: AgentIdentity;
  let calls: SpawnCall[];
  const serverCwd = process.cwd();

  beforeEach(() => {
    // Point os.tmpdir() at a private scratch dir so every path the provider
    // makes is observable and cleaned up.
    scratch = realpathSync(mkdtempSync(join(tmpdir(), 'agent-sandbox-test-')));
    vi.stubEnv('TMPDIR', scratch);
    vi.stubEnv('XDG_STATE_HOME', join(scratch, 'state'));
    vi.stubEnv('DARKRIDE_FAKE_SECRET', 'not-a-real-secret');
    vi.stubEnv('SESSION_SECRET', 'also-not-real');
    vi.stubEnv('LANG', 'en_GB.UTF-8');
    vi.stubEnv('LC_ALL', 'en_GB.UTF-8');
    vi.stubEnv('CLAUDE_CONFIG_DIR', '/opt/example/claude-config');

    db = createTestDb([users, apiKeys]);
    const userId = db.insert(users).values({
      username: 'alice',
      providerId: 'core.local',
      scopes: JSON.stringify(['mcp', 'core.ai:chat']),
      enabled: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }).returning({ id: users.id }).get().id;
    apiKeyMgr = new ApiKeyManager(db as any);
    identity = { identityType: 'user', actorUserId: userId, effectiveScopes: ['core.ai:chat'] };
    calls = [];
    spawnMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(scratch, { recursive: true, force: true });
  });

  function provider(oauthToken?: string): ClaudeCliProvider {
    return new ClaudeCliProvider(join(scratch, 'fallback.json'), oauthToken, db as any, apiKeyMgr, 3199);
  }

  function liveKeys() {
    return db.select().from(apiKeys).all().filter((k) => k.revokedAt == null);
  }

  it('spawns the CLI with ToolSearch as the only built-in, file mentions denied and slash commands off', async () => {
    spawnMock.mockImplementation(recordSpawn(calls, 'exit-0'));
    await provider().sendMessage('hi', callbacks(), { sessionId: 'sess-1', identity, systemPrompt: 'SP' });

    expect(calls).toHaveLength(1);
    const { cmd, args } = calls[0];
    expect(cmd).toBe('claude');
    expect(args).toEqual([
      '--print',
      '--output-format', 'stream-json',
      '--verbose',
      '--mcp-config', calls[0].config!.path,
      '--strict-mcp-config',
      '--permission-mode', 'bypassPermissions',
      '--resume', 'sess-1',
      '--model', 'sonnet',
      ...EXPECTED_TOOL_ARGS,
      '--system-prompt', 'SP',
    ]);
  });

  it('runs the CLI in an empty private directory outside the server working directory', async () => {
    spawnMock.mockImplementation(recordSpawn(calls, 'exit-0'));
    const p = provider();
    await p.sendMessage('one', callbacks(), { identity });
    await p.sendMessage('two', callbacks(), { sessionId: 'sess-2', identity });

    const cwd = calls[0].opts.cwd!;
    expect(typeof cwd).toBe('string');
    expect(cwd).toBe(join(scratch, 'state', 'darkride', 'claude-agent'));
    expect(cwd.startsWith(serverCwd)).toBe(false);
    expect(statSync(dirname(cwd)).mode & 0o777).toBe(0o700);
    expect(calls[0].cwdEntries).toEqual([]);
    expect(statSync(cwd).mode & 0o777).toBe(0o700);
    // Stable across turns, so the CLI finds a conversation's saved session on --resume.
    expect(calls[1].opts.cwd).toBe(cwd);
    // The config file never lives in the agent's working directory.
    expect(calls[0].config!.path.startsWith(cwd)).toBe(false);
  });

  it('passes only the variables the CLI needs, never server secrets', async () => {
    spawnMock.mockImplementation(recordSpawn(calls, 'exit-0'));
    await provider('fake-oauth-token').sendMessage('hi', callbacks(), { identity });

    const env = calls[0].opts.env!;
    expect(env).toBeDefined();
    expect(env.DARKRIDE_FAKE_SECRET).toBeUndefined();
    expect(env.SESSION_SECRET).toBeUndefined();
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.HOME).toBe(process.env.HOME);
    expect(env.LANG).toBe('en_GB.UTF-8');
    expect(env.LC_ALL).toBe('en_GB.UTF-8');
    expect(env.CLAUDE_CONFIG_DIR).toBe('/opt/example/claude-config');
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('fake-oauth-token');
    const allowed = /^(PATH|HOME|USER|LOGNAME|SHELL|TERM|TZ|TMPDIR|LANG|LANGUAGE|XDG_(CONFIG|CACHE|DATA|STATE|RUNTIME)_(HOME|DIR)|NODE_EXTRA_CA_CERTS|SSL_CERT_(FILE|DIR)|(HTTP|HTTPS|NO)_PROXY|(http|https|no)_proxy|LC_.*|CLAUDE_.*|ANTHROPIC_.*)$/;
    for (const name of Object.keys(env)) expect(name).toMatch(allowed);
  });

  it('buildAgentEnv keeps exactly the allowed names', () => {
    expect(buildAgentEnv({
      PATH: '/usr/bin',
      HOME: '/home/agent',
      LANG: 'C.UTF-8',
      LC_CTYPE: 'C.UTF-8',
      CLAUDE_CONFIG_DIR: '/c',
      ANTHROPIC_BASE_URL: 'https://api.example.test',
      HTTPS_PROXY: 'http://192.0.2.1:3128',
      SESSION_SECRET: 'x',
      DATABASE_URL: 'x',
      NODE_OPTIONS: '--inspect',
      PORT: '3000',
    }, 'tok')).toEqual({
      PATH: '/usr/bin',
      HOME: '/home/agent',
      LANG: 'C.UTF-8',
      LC_CTYPE: 'C.UTF-8',
      CLAUDE_CONFIG_DIR: '/c',
      ANTHROPIC_BASE_URL: 'https://api.example.test',
      HTTPS_PROXY: 'http://192.0.2.1:3128',
      CLAUDE_CODE_OAUTH_TOKEN: 'tok',
    });
  });

  it('writes the MCP config outside the server directory with 0600, and removes it after success', async () => {
    spawnMock.mockImplementation(recordSpawn(calls, 'exit-0'));
    const res = await provider().sendMessage('hi', callbacks(), { identity });
    expect(res.error).toBeUndefined();

    const cfg = calls[0].config!;
    expect(cfg.exists).toBe(true);
    expect(cfg.path.startsWith(scratch + '/')).toBe(true);
    expect(cfg.path.startsWith(serverCwd)).toBe(false);
    expect(cfg.path.startsWith(join(serverCwd, 'data'))).toBe(false);
    expect(cfg.mode).toBe(0o600);
    expect(cfg.dirMode).toBe(0o700);
    expect(JSON.parse(cfg.body).mcpServers.darkride.headers.Authorization).toMatch(/^Bearer darkride_pat_/);

    expect(existsSync(cfg.path)).toBe(false);
    expect(existsSync(dirname(cfg.path))).toBe(false);
    expect(liveKeys()).toHaveLength(0);
  });

  it('removes the config and revokes the token when the CLI exits with an error', async () => {
    spawnMock.mockImplementation(recordSpawn(calls, 'exit-1'));
    const res = await provider().sendMessage('hi', callbacks(), { identity });
    expect(res.error).toMatch(/exited with code 1/);
    expect(existsSync(calls[0].config!.path)).toBe(false);
    expect(existsSync(dirname(calls[0].config!.path))).toBe(false);
    expect(liveKeys()).toHaveLength(0);
  });

  it('removes the config and revokes the token when spawn fails with no close event', async () => {
    spawnMock.mockImplementation(recordSpawn(calls, 'error-only'));
    await expect(provider().sendMessage('hi', callbacks(), { identity })).rejects.toThrow(/ENOENT/);
    expect(calls[0].config!.exists).toBe(true);
    expect(existsSync(calls[0].config!.path)).toBe(false);
    expect(existsSync(dirname(calls[0].config!.path))).toBe(false);
    expect(liveKeys()).toHaveLength(0);
  });

  it('removes the config and revokes the token when spawn throws', async () => {
    let seenPath = '';
    spawnMock.mockImplementation((_cmd: string, args: string[]) => {
      seenPath = args[args.indexOf('--mcp-config') + 1];
      throw new Error('spawn blew up');
    });
    await expect(provider().sendMessage('hi', callbacks(), { identity })).rejects.toThrow(/blew up/);
    expect(seenPath).not.toBe('');
    expect(existsSync(seenPath)).toBe(false);
    expect(liveKeys()).toHaveLength(0);
  });

  it('removes the config and revokes the token when the turn is aborted mid-run', async () => {
    spawnMock.mockImplementation(recordSpawn(calls, 'hang'));
    const ac = new AbortController();
    const pending = provider().sendMessage('hi', callbacks(), { identity, signal: ac.signal });
    await new Promise((r) => setImmediate(r));
    expect(existsSync(calls[0].config!.path)).toBe(true);
    ac.abort();
    await pending;
    expect(existsSync(calls[0].config!.path)).toBe(false);
    expect(existsSync(dirname(calls[0].config!.path))).toBe(false);
    expect(liveKeys()).toHaveLength(0);
  });

  it('removes the config and revokes the token when the signal is already aborted', async () => {
    spawnMock.mockImplementation(recordSpawn(calls, 'hang'));
    const ac = new AbortController();
    ac.abort();
    const res = await provider().sendMessage('hi', callbacks(), { identity, signal: ac.signal });
    expect(res.error).toBe('Aborted');
    expect(existsSync(calls[0].config!.path)).toBe(false);
    expect(liveKeys()).toHaveLength(0);
  });

  it('refuses a planted work directory (symlink) before minting a token', async () => {
    spawnMock.mockImplementation(recordSpawn(calls, 'exit-0'));
    const target = join(scratch, 'elsewhere');
    mkdirSync(target);
    mkdirSync(join(scratch, 'state', 'darkride'), { recursive: true, mode: 0o700 });
    symlinkSync(target, join(scratch, 'state', 'darkride', 'claude-agent'));
    await expect(provider().sendMessage('hi', callbacks(), { identity })).rejects.toThrow(/not a plain directory/);
    expect(calls).toHaveLength(0);
    expect(db.select().from(apiKeys).all()).toHaveLength(0);
  });

  it('runs the tool self-test with exactly the agent tool flags, directory and environment', async () => {
    spawnMock.mockImplementation(recordSpawn(calls, 'exit-0'));
    await ClaudeCliProvider.testToolUse('fake-oauth-token', 'sonnet');
    const { args, opts } = calls[0];
    expect(args).toEqual([
      '--print', '--output-format', 'stream-json', '--verbose',
      '--permission-mode', 'bypassPermissions',
      '--model', 'sonnet',
      ...EXPECTED_TOOL_ARGS,
    ]);
    expect(opts.cwd).toBe(join(scratch, 'state', 'darkride', 'claude-agent'));
    expect(opts.env!.DARKRIDE_FAKE_SECRET).toBeUndefined();
    expect(opts.env!.CLAUDE_CODE_OAUTH_TOKEN).toBe('fake-oauth-token');
  });

  it('starts a new CLI session when the CLI says it has no saved session for --resume', async () => {
    // What the CLI does when --resume names a session it cannot find (for
    // example one saved under the old working directory): a result event with
    // no text, the reason on stderr, exit 1.
    spawnMock.mockImplementation((cmd: string, args: readonly string[], opts: any) => {
      calls.push({ cmd, args: [...args], opts });
      const resuming = args.includes('--resume');
      const child: any = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = vi.fn();
      setImmediate(() => {
        if (resuming) {
          child.stdout.write(JSON.stringify({
            type: 'result', subtype: 'error_during_execution', is_error: true, result: null,
            num_turns: 0, session_id: 'old-session', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 },
          }) + '\n');
          child.stderr.write('No conversation found with session ID: old-session\n');
        } else {
          child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'new-session', tools: [], mcp_servers: [], model: 'x' }) + '\n');
        }
        child.stdout.end();
        child.stderr.end();
        child.emit('close', resuming ? 1 : 0);
      });
      return child;
    });
    const res = await provider().sendMessage('hi', callbacks(), { sessionId: 'old-session', identity });
    expect(calls).toHaveLength(2);
    expect(calls[0].args).toContain('--resume');
    expect(calls[1].args).not.toContain('--resume');
    expect(res.error).toBeUndefined();
    expect(res.sessionId).toBe('new-session');
    expect(liveKeys()).toHaveLength(0);
  });

  it('removeLegacyMcpConfigDir deletes the old in-tree config directory', () => {
    const dataDir = join(scratch, 'data');
    mkdirSync(join(dataDir, 'claude-mcp-configs'), { recursive: true });
    writeFileSync(join(dataDir, 'claude-mcp-configs', 'old.json'), '{}');
    writeFileSync(join(dataDir, 'keep.db'), '');
    removeLegacyMcpConfigDir(dataDir);
    expect(existsSync(join(dataDir, 'claude-mcp-configs'))).toBe(false);
    expect(existsSync(join(dataDir, 'keep.db'))).toBe(true);
    // idempotent
    expect(() => removeLegacyMcpConfigDir(dataDir)).not.toThrow();
  });

  it('refuses a planted parent directory (symlink) too', () => {
    const target = join(scratch, 'elsewhere');
    mkdirSync(target);
    mkdirSync(join(scratch, 'state'));
    symlinkSync(target, join(scratch, 'state', 'darkride'));
    expect(() => agentWorkDir()).toThrow(/not a plain directory/);
  });

  it('tolerates the work directory already existing (two turns creating it at once)', () => {
    const first = agentWorkDir();
    // The second caller finds it made between its own check and create: EEXIST is fine.
    expect(agentWorkDir()).toBe(first);
    expect(statSync(first).mode & 0o777).toBe(0o700);
  });

  it('uses ~/.local/state when XDG_STATE_HOME is unset or relative', () => {
    vi.stubEnv('XDG_STATE_HOME', 'relative/state');
    vi.stubEnv('HOME', join(scratch, 'home'));
    expect(agentWorkDir()).toBe(join(scratch, 'home', '.local', 'state', 'darkride', 'claude-agent'));
  });

  it('logs a failed or missed revoke instead of claiming it revoked', () => {
    const lines: string[] = [];
    const unsub = subscribe('claude-cli', (e) => lines.push(`${e.severity}: ${e.message}`));
    try {
      const p = provider();
      const path1 = writeTurnMcpConfig(3199, 'fake');
      vi.spyOn(apiKeyMgr, 'revoke').mockReturnValueOnce(false);
      p.revokeEphemeralToken(41, identity.actorUserId, path1);
      expect(existsSync(path1)).toBe(false);

      const path2 = writeTurnMcpConfig(3199, 'fake');
      vi.spyOn(apiKeyMgr, 'revoke').mockImplementationOnce(() => { throw new Error('db locked'); });
      expect(() => p.revokeEphemeralToken(42, identity.actorUserId, path2)).not.toThrow();
      expect(existsSync(path2)).toBe(false);
    } finally {
      unsub();
    }
    expect(lines.some((l) => /^error: .*keyId=41.*not found/.test(l))).toBe(true);
    expect(lines.some((l) => /^error: Failed to revoke .*keyId=42.*db locked/.test(l))).toBe(true);
    expect(lines.some((l) => /^log: Revoked .*keyId=4[12]/.test(l))).toBe(false);
  });

  it('sweeps stale per-turn MCP config directories at start-up, and nothing else', () => {
    const stale1 = writeTurnMcpConfig(3199, 'fake');
    const stale2 = writeTurnMcpConfig(3199, 'fake');
    mkdirSync(join(scratch, 'darkride-plugin-keep'));
    writeFileSync(join(scratch, 'darkride-mcp-not-a-dir'), '');
    mkdirSync(join(scratch, 'elsewhere'));
    symlinkSync(join(scratch, 'elsewhere'), join(scratch, 'darkride-mcp-link'));
    expect(sweepStaleTurnMcpConfigs()).toBe(2);
    expect(existsSync(dirname(stale1))).toBe(false);
    expect(existsSync(dirname(stale2))).toBe(false);
    expect(existsSync(join(scratch, 'darkride-plugin-keep'))).toBe(true);
    expect(existsSync(join(scratch, 'darkride-mcp-not-a-dir'))).toBe(true);
    expect(existsSync(join(scratch, 'elsewhere'))).toBe(true);
  });
});
