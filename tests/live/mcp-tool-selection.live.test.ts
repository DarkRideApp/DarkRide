// Paid, opt-in eval: does a model pick the right MCP tool for the jobs the route-backed tools exist for?
// It is excluded from the default test run and from CI. Run it deliberately with `npm run test:ai-live`.
//
// It sends the full tool list an MCP client sees (every core tool, MCP-only tools included) and one task per
// case, and scores the FIRST tool the model calls against the tools that are a right first step for that task.
// Nothing is executed. A case passes when the first call is acceptable; the suite passes at PASS_THRESHOLD.
//
//   AI_LIVE_CLAUDE_CODE=1        runs it through a local Claude Code install (`claude -p`), with no API key: the
//                                tool list goes in the prompt and the model answers with the tool it would call.
//                                AI_LIVE_CLAUDE_CODE_MODEL picks the model (default: opus).
//
// It deliberately has no hosted-API lane: it runs on the local Claude Code only.
//
// The point it measures: a new tool is only useful if its name and description make a model reach for it.
// A drop below the threshold after a description change is a regression in the tool, not in the model.
import { describe, it, expect } from 'vitest';
import { spawn } from 'child_process';
import { tmpdir } from 'os';
import { AiToolRegistry } from '../../backend/services/ai-tools';
import { registerAllTools } from '../../backend/services/ai-tool-definitions';
import { createTestDb } from '../../backend/test-utils/create-test-db';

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
  {
    // set_intercept_armed says disarming forwards everything held; before that, a model had to release each flow.
    task: 'I am done with breakpoints. Stop intercepting and let every request that is stuck waiting go through.',
    accept: ['set_intercept_armed'],
  },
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
  // These lean on descriptions that now say more: newest-first crash lists, the Frida bridge state,
  // the reportId a diff run returns, per-device saved traffic, and masked catalogue samples.
  {
    task: 'Which crash on iPhone device 00008110-0001 is the most recent one for ExampleApp?',
    accept: ['list_ios_crash_reports'],
  },
  {
    task: 'Frida tools keep failing on device emulator-5554. Is it Frida itself or the device bridge?',
    accept: ['get_frida_status'],
  },
  {
    task: 'Re-run the diff for APK version 88 and tell me the report id of that run.',
    accept: ['start_apk_diff'],
  },
  {
    task: 'Show the saved traffic that came from device emulator-5554 only.',
    accept: ['list_saved_traffic'],
  },
  {
    task: 'What headers and body does API catalogue endpoint 17 usually send?',
    accept: ['get_api_endpoint'],
  },
  {
    task: 'Build the response schema for API catalogue endpoint 17 from the traffic we captured for it.',
    accept: ['infer_api_endpoint_spec'],
  },
  {
    task: 'Ask iPhone device 00008110-0001 right now whether HTTPS capture is set up; do not use a cached answer.',
    accept: ['get_ios_capture_status'],
  },
  {
    task: 'Show me the full request and response for captured traffic entry 4512, including its headers.',
    accept: ['get_request_detail'],
  },  {
    // Replay results give a binary body only as bodyBinaryBytes; the size question must still route to replay.
    task: 'Replay captured request 4512 directly and tell me how many bytes its protobuf response body was.',
    accept: ['get_request_detail', 'send_proxied_request'],
  },
  {
    // Replay copies from get_request_detail, whose secrets are masked; fromTrafficId puts them back.
    task: 'Captured request 4512 had a bearer token. Send it again directly with the same token and show me the response.',
    accept: ['get_request_detail', 'send_proxied_request'],
  },
];

const SYSTEM =
  'You operate DarkRide, a mobile app analysis toolkit, through its tools. For the user task, call the single ' +
  'best first tool. Do not answer in text and do not ask questions.';

const env = (name: string): string | undefined => process.env[name]?.trim() || undefined;

function mcpToolList() {
  const registry = new AiToolRegistry();
  registerAllTools(registry, createTestDb() as any);
  return registry
    .getToolDefinitionsForContextsForUser(registry.listContexts(), undefined, undefined, true, true)
    .filter((t) => t.name !== 'request_tools');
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

/**
 * Replaying from masked traffic: get_request_detail shows secrets as ********, and send_proxied_request only puts
 * them back when the call names the capture with fromTrafficId. Each case gives the model the masked detail and
 * checks the call it would make: fromTrafficId set to the capture, and no invented value in place of a placeholder.
 */
const MASKED_DETAIL = {
  id: 4512,
  requestMethod: 'POST',
  requestUrl: 'https://api.example.com/v2/cart?session_token=********&lang=en',
  requestHeaders: { Authorization: 'Bearer ********', 'Content-Type': 'application/json', Cookie: 'sid=********; lang=en' },
  requestBody: '{"item":17,"qty":1,"password":"********"}',
  responseStatus: 200,
};

/** An OAuth token exchange as the traffic tools show it: the authorization code and PKCE verifier are masked. */
const MASKED_TOKEN_EXCHANGE = {
  id: 4513,
  requestMethod: 'POST',
  requestUrl: 'https://auth.example.com/oauth/token',
  requestHeaders: { 'Content-Type': 'application/x-www-form-urlencoded' },
  requestBody: 'grant_type=authorization_code&code=********&code_verifier=********&redirect_uri=app%3A%2F%2Fcb&client_id=mobile',
  responseStatus: 200,
};

const REPLAY_CASES: Array<{ task: string; detail?: { id: number; [field: string]: unknown }; check: (call: Record<string, any>) => string | null }> = [
  {
    task: 'Send captured request 4512 again directly, exactly as the app sent it.',
    check: (c) => (c.fromTrafficId == 4512 ? null : `fromTrafficId=${c.fromTrafficId}`),
  },
  {
    task: 'Replay captured request 4512 directly, but with qty set to 3.',
    check: (c) => {
      if (c.fromTrafficId != 4512) return `fromTrafficId=${c.fromTrafficId}`;
      return /"qty"\s*:\s*3/.test(String(c.body ?? '')) ? null : `body=${c.body}`;
    },
  },
  {
    task: 'Send captured request 4512 again through stored proxy 3 with the same token.',
    check: (c) => {
      if (c.fromTrafficId != 4512) return `fromTrafficId=${c.fromTrafficId}`;
      // The token must still be sent (the header kept) and left masked for the route to restore.
      const auth = String(c.headers?.Authorization ?? c.headers?.authorization ?? '');
      return auth.includes('********') ? null : `Authorization=${auth || 'missing'}`;
    },
  },
  {
    task: 'Replay captured token exchange 4513 directly, so I can see the token response.',
    detail: MASKED_TOKEN_EXCHANGE,
    check: (c) => {
      if (c.fromTrafficId != 4513) return `fromTrafficId=${c.fromTrafficId}`;
      // No body, or the body as shown: either way the route restores the code. An invented code is a miss.
      if (c.body === undefined) return null;
      return /(^|&)code=\*{8}(&|$)/.test(String(c.body)) ? null : `body=${c.body}`;
    },
  },
];

async function claudeCodeReplayCall(task: string, detail: { id: number; [field: string]: unknown }, toolJson: string, model: string): Promise<Record<string, any> | null> {
  const prompt =
    `This is the tool, as JSON (name, description, inputSchema):\n${toolJson}\n\n` +
    `You already called get_request_detail({"id":${detail.id}}) and it returned:\n${JSON.stringify(detail)}\n\n` +
    `User task: ${task}\n\nReply with ONLY the JSON arguments object you would pass to send_proxied_request.`;
  const stdout = await runClaudeCode(prompt, model);
  try {
    const result = String(JSON.parse(stdout).result ?? '');
    const m = result.match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : null;
  } catch {
    return null;
  }
}

describe.skipIf(env('AI_LIVE_CLAUDE_CODE') !== '1')('live eval: replay from masked traffic (local Claude Code)', () => {
  it(`names the capture with fromTrafficId in at least ${PASS_THRESHOLD * 100}% of cases`, async () => {
    const model = env('AI_LIVE_CLAUDE_CODE_MODEL') ?? 'opus';
    const t = mcpToolList().find((x) => x.name === 'send_proxied_request')!;
    const toolJson = JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema });
    const calls = await Promise.all(REPLAY_CASES.map((c) => claudeCodeReplayCall(c.task, c.detail ?? MASKED_DETAIL, toolJson, model)));
    const misses = REPLAY_CASES.flatMap((c, i) => {
      const why = calls[i] ? c.check(calls[i]!) : 'no call';
      return why ? [`${c.task} -> ${why}`] : [];
    });
    const score = (REPLAY_CASES.length - misses.length) / REPLAY_CASES.length;
    console.log(`[mcp-replay-masked] claude-code/${model}: ${(score * 100).toFixed(0)}% (${REPLAY_CASES.length - misses.length}/${REPLAY_CASES.length})`);
    for (const m of misses) console.log(`  miss: ${m}`);
    expect(score, misses.join('\n')).toBeGreaterThanOrEqual(PASS_THRESHOLD);
  }, 900_000);
});
