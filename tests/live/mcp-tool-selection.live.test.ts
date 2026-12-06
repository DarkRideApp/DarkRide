// Paid, opt-in eval: does a model pick the right MCP tool for the jobs the route-backed tools exist for?
// It is excluded from the default test run and from CI. Run it deliberately with `npm run test:ai-live`.
//
// It sends the full tool list an MCP client sees (every core tool, MCP-only tools included) and one task per
// case, and scores the FIRST tool the model calls against the tools that are a right first step for that task.
// Nothing is executed. A case passes when the first call is acceptable; the suite passes at PASS_THRESHOLD.
//
//   ANTHROPIC_API_KEY            runs the eval against Anthropic (model: AI_LIVE_ANTHROPIC_MODEL or the default)
//   OPENROUTER_API_KEY           runs it against OpenRouter (set AI_LIVE_OPENROUTER_MODEL to a tool-capable model)
//   AI_LIVE_CLAUDE_CODE=1        runs it through a local Claude Code install (`claude -p`), with no API key: the
//                                tool list goes in the prompt and the model answers with the tool it would call.
//                                AI_LIVE_CLAUDE_CODE_MODEL picks the model (default: opus).
//
// The point it measures: a new tool is only useful if its name and description make a model reach for it.
// A drop below the threshold after a description change is a regression in the tool, not in the model.
import { describe, it, expect } from 'vitest';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { createProvider } from '../../backend/services/ai/registry';
import { getProviderDescriptor } from '../../shared/lib/ai-provider-catalog';
import { AiToolRegistry } from '../../backend/services/ai-tools';
import { registerAllTools } from '../../backend/services/ai-tool-definitions';
import { createTestDb } from '../../backend/test-utils/create-test-db';
import type { AiStreamEvent, AiStreamToolUseEvent } from '../../shared/types/ai-chat';

const PASS_THRESHOLD = 0.8;

interface Case {
  task: string;
  /** Tools that are a correct first call for the task. */
  accept: string[];
}

export const CASES: Case[] = [
  {
    task: 'Send captured request 4512 again, through stored proxy 3, and show me what comes back.',
    accept: ['get_request_detail', 'send_proxied_request'],
  },
  {
    task: 'Send a GET to https://api.example.com/v2/status directly, no proxy, and give me the status code.',
    accept: ['send_proxied_request'],
  },
  { task: 'An intercept rule is holding requests right now. What is it holding?', accept: ['list_held_flows'] },
  { task: 'Let held flow f-7c2 through unchanged.', accept: ['resolve_held_flow', 'list_held_flows'] },
  { task: 'Turn live interception off.', accept: ['set_intercept_armed', 'get_intercept_armed'] },
  { task: 'Install stored APK version 88 on device emulator-5554.', accept: ['install_apk_version'] },
  {
    task: 'Take the com.example.app APK off device emulator-5554 and bring it into DarkRide so it can be analysed.',
    accept: ['pull_apk_from_device'],
  },
  { task: 'Has the analysis of APK version 88 finished yet?', accept: ['get_apk_analysis_status'] },
  { task: 'Cancel analysis job 41, it is stuck.', accept: ['cancel_apk_analysis_job'] },
  {
    task: 'What changed in APK version 88 compared with the one before it? I need the diff report id.',
    accept: ['get_apk_diff_report', 'start_apk_diff'],
  },
  {
    task: 'Create an API group called "Example Payments" for the endpoints on pay.example.com.',
    accept: ['create_api_group', 'list_api_groups'],
  },
  { task: 'Work out the response schema for API catalogue endpoint 17.', accept: ['infer_api_endpoint_spec'] },
  { task: 'Which hostnames has the API catalogue seen?', accept: ['list_api_hostnames'] },
  { task: 'Bookmark captured request 4512 so I can find it later.', accept: ['save_traffic'] },
  { task: 'Is traffic capture running on device emulator-5554?', accept: ['get_capture_status'] },
  { task: 'Is Frida attached on device emulator-5554?', accept: ['get_frida_status'] },
  { task: 'Show me the WebSocket frames for captured connection 991.', accept: ['get_websocket_messages'] },
  {
    task: 'What buttons and text are on the screen of device emulator-5554 right now? I need element bounds.',
    accept: ['get_device_ui_hierarchy'],
  },
  { task: 'Has the app crashed on iPhone device 00008110-0001? List its crash reports.', accept: ['list_ios_crash_reports'] },
  {
    // Not "start capture": once an iPhone is set up, start_capture is the right call. This asks for the setup.
    task: 'iPhone device 00008110-0001 has never been set up for HTTPS capture. Set it up so its traffic can be captured.',
    accept: ['enable_ios_capture', 'get_ios_capture_status'],
  },
];

const SYSTEM =
  'You operate DarkRide, a mobile app analysis toolkit, through its tools. For the user task, call the single ' +
  'best first tool. Do not answer in text and do not ask questions.';

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;

const TARGETS = [
  { id: 'anthropic', key: env('ANTHROPIC_API_KEY'), model: env('AI_LIVE_ANTHROPIC_MODEL') },
  { id: 'openrouter', key: env('OPENROUTER_API_KEY'), model: env('AI_LIVE_OPENROUTER_MODEL') },
];

function mcpToolList() {
  const registry = new AiToolRegistry();
  registerAllTools(registry, createTestDb() as any);
  return registry
    .getToolDefinitionsForContextsForUser(registry.listContexts(), undefined, undefined, true, true)
    .filter((t) => t.name !== 'request_tools');
}

async function firstToolCall(stream: AsyncIterable<AiStreamEvent>): Promise<string | null> {
  for await (const e of stream) {
    if (e.type === 'tool_use') return (e as AiStreamToolUseEvent).name;
  }
  return null;
}

describe('MCP tool list', () => {
  it('offers every tool a case accepts', () => {
    const names = new Set(mcpToolList().map((t) => t.name));
    for (const c of CASES) for (const a of c.accept) expect(names, `${a} (case: ${c.task})`).toContain(a);
  });
});

/**
 * Run local Claude Code with an isolated context: no MCP servers, no settings, memory, skills or tools, and our
 * own system prompt. Without these flags every call would also carry the user's whole local setup.
 */
function runClaudeCode(prompt: string, model: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', [
      '-p', '--output-format', 'json', '--model', model, '--max-turns', '1',
      '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands',
      '--no-session-persistence', '--system-prompt', SYSTEM,
    ], { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const timer = setTimeout(() => child.kill(), 180_000);
    child.on('error', reject);
    child.on('close', () => { clearTimeout(timer); resolve(out); });
    child.stdin.end(prompt);
  });
}

/** Ask local Claude Code which tool it would call first. The answer is parsed, never executed. */
async function claudeCodeFirstTool(task: string, toolsJson: string, model: string): Promise<string | null> {
  const prompt =
    `These are the tools, as JSON (name, description, inputSchema):\n${toolsJson}\n\n` +
    `User task: ${task}\n\nReply with ONLY a JSON object {"tool": "<tool name>"} naming the tool you would call first.`;
  const stdout = await runClaudeCode(prompt, model);
  let result = '';
  try {
    result = String(JSON.parse(stdout).result ?? '');
  } catch {
    return null;
  }
  const m = result.match(/"tool"\s*:\s*"([a-z0-9_]+)"/);
  return m ? m[1] : null;
}

describe.skipIf(env('AI_LIVE_CLAUDE_CODE') !== '1')('live eval: MCP tool selection (local Claude Code)', () => {
  it(`picks an acceptable first tool in at least ${PASS_THRESHOLD * 100}% of cases`, async () => {
    const model = env('AI_LIVE_CLAUDE_CODE_MODEL') ?? 'opus';
    const toolsJson = JSON.stringify(mcpToolList().map(({ name, description, inputSchema }) => ({ name, description, inputSchema })));
    const answers = await Promise.all(CASES.map((c) => claudeCodeFirstTool(c.task, toolsJson, model)));
    const misses = CASES.flatMap((c, i) =>
      answers[i] && c.accept.includes(answers[i]!) ? [] : [`${c.task} -> ${answers[i] ?? 'no tool'} (want ${c.accept.join(' | ')})`],
    );
    const score = (CASES.length - misses.length) / CASES.length;
    console.log(`[mcp-tool-selection] claude-code/${model}: ${(score * 100).toFixed(0)}% (${CASES.length - misses.length}/${CASES.length})`);
    for (const m of misses) console.log(`  miss: ${m}`);
    expect(score, misses.join('\n')).toBeGreaterThanOrEqual(PASS_THRESHOLD);
  }, 900_000);
});

for (const t of TARGETS) {
  const d = getProviderDescriptor(t.id);
  const enabled = !!t.key && (!!d?.defaultModel || !!t.model);

  describe.skipIf(!enabled)(`live eval: MCP tool selection (${t.id})`, () => {
    it(`picks an acceptable first tool in at least ${PASS_THRESHOLD * 100}% of cases`, async () => {
      const tools = mcpToolList();
      const provider = createProvider(t.id, { apiKey: t.key, model: t.model });
      const misses: string[] = [];
      for (const c of CASES) {
        const name = await firstToolCall(
          provider.createStreamingRequest([{ role: 'user', content: c.task }], SYSTEM, tools, { maxOutputTokens: 1024 }),
        );
        if (!name || !c.accept.includes(name)) misses.push(`${c.task} -> ${name ?? 'no tool'} (want ${c.accept.join(' | ')})`);
      }
      const score = (CASES.length - misses.length) / CASES.length;
      // Misses name only our own fixture tasks and tool names, never provider output text.
      console.log(`[mcp-tool-selection] ${t.id}: ${(score * 100).toFixed(0)}% (${CASES.length - misses.length}/${CASES.length})`);
      for (const m of misses) console.log(`  miss: ${m}`);
      expect(score, misses.join('\n')).toBeGreaterThanOrEqual(PASS_THRESHOLD);
    }, 600_000);
  });
}
