/**
 * Offline check of the flags the in-app agent passes to the installed Claude CLI. Run it after upgrading the CLI.
 *
 *   npx tsx scripts/check-claude-agent-sandbox.ts [--claude <path>]
 *
 * It runs `claude` with the agent's real tool flags (`agentToolArgs()` from the provider) against a loopback HTTP
 * listener that stands in for the model API, with a dummy API key and a throwaway HOME, so it sends nothing to
 * Anthropic and uses no login. A tiny stdio MCP server stands in for DarkRide. It checks that:
 *   - the built-in tools in the CLI's init event are exactly ToolSearch, and the MCP tool is still loaded;
 *   - slash commands are empty;
 *   - an `@/absolute/path` mention in the prompt does not put that file's contents in the request body;
 *   - a SessionStart hook in the user's settings file does not run (`--setting-sources`).
 * Exits 0 when every check passes, 1 otherwise. Not part of the test suite: it needs the CLI installed.
 */
import { spawn } from 'child_process';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { agentToolArgs, buildAgentEnv } from '../backend/services/claude-cli-provider';

const TIMEOUT_MS = 60_000;

const MCP_STUB = `
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  let result = {};
  if (m.method === 'initialize') {
    result = { protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18',
      capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1' } };
  } else if (m.method === 'tools/list') {
    result = { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
});
`;

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const ci = argv.indexOf('--claude');
  const claudeBin = ci >= 0 ? argv[ci + 1] : 'claude';

  const root = mkdtempSync(join(tmpdir(), 'claude-agent-check-'));
  const home = join(root, 'home');
  const cwd = join(root, 'cwd');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(cwd);

  const marker = `MARKER-${Math.random().toString(36).slice(2)}-NOT-A-SECRET`;
  const markerFile = join(root, 'marker.txt');
  writeFileSync(markerFile, marker + '\n');
  const hookFile = join(root, 'hook-ran');
  writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch '${hookFile}'` }] }] },
  }));
  const mcpConfig = join(root, 'mcp.json');
  writeFileSync(mcpConfig, JSON.stringify({
    mcpServers: { darkride: { type: 'stdio', command: process.execPath, args: ['-e', MCP_STUB] } },
  }));

  const bodies: string[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.method === 'POST') bodies.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"authentication_error","message":"offline check"}}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  const env = {
    ...buildAgentEnv({ PATH: process.env.PATH, HOME: home, LANG: process.env.LANG }),
    ANTHROPIC_API_KEY: 'sk-offline-check-not-a-key',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
  const args = [
    '--print', '--output-format', 'stream-json', '--verbose',
    '--mcp-config', mcpConfig, '--strict-mcp-config',
    '--permission-mode', 'bypassPermissions',
    '--model', 'sonnet',
    ...agentToolArgs(),
  ];

  let init: any = null;
  let stdout = '';
  let stderr = '';
  const child = spawn(claudeBin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdout.on('data', (c: Buffer) => {
    stdout += c.toString();
    for (const line of stdout.split('\n')) {
      try {
        const e = JSON.parse(line);
        if (e.type === 'system' && e.subtype === 'init') init = e;
      } catch { /* partial line */ }
    }
  });
  child.stderr.on('data', (c: Buffer) => { stderr += c.toString(); });
  child.stdin.end(`Read @${markerFile} and tell me what it says`);

  const exited = new Promise<void>((r) => child.on('close', () => r()));
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline && !(init && bodies.length > 0)) {
    await Promise.race([exited, new Promise((r) => setTimeout(r, 250))]);
    if (child.exitCode !== null) break;
  }
  child.kill('SIGKILL');
  await exited;
  server.close();

  const failures: string[] = [];
  if (!init) failures.push(`no init event from the CLI (stderr: ${stderr.slice(0, 300)})`);
  if (bodies.length === 0) failures.push('the CLI sent no request to the local listener');
  if (init) {
    const tools: string[] = init.tools ?? [];
    const builtins = tools.filter((t) => !t.startsWith('mcp__'));
    if (JSON.stringify(builtins) !== JSON.stringify(['ToolSearch'])) {
      failures.push(`built-in tools are ${JSON.stringify(builtins)}, expected ["ToolSearch"]`);
    }
    if (!tools.includes('mcp__darkride__ping')) {
      failures.push(`the MCP tool did not load (tools: ${JSON.stringify(tools)}, mcp_servers: ${JSON.stringify(init.mcp_servers)})`);
    }
    if (!Array.isArray(init.slash_commands) || init.slash_commands.length !== 0) {
      failures.push(`slash_commands is ${JSON.stringify(init.slash_commands)}, expected []`);
    }
  }
  if (bodies.some((b) => b.includes(marker))) failures.push('the @file mention put the file contents in the request');
  if (existsSync(hookFile)) failures.push('a SessionStart hook from the user settings file ran');

  rmSync(root, { recursive: true, force: true });

  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL: ${f}`);
    return 1;
  }
  console.log(`PASS: CLI ${init?.claude_code_version ?? '?'}: built-ins [ToolSearch], MCP tool loaded, `
    + `no slash commands, @file not read, user hooks not run (${bodies.length} request(s) checked)`);
  return 0;
}

main().then((code) => process.exit(code), (err) => {
  console.error(`FAIL: ${err?.stack ?? err}`);
  process.exit(1);
});
