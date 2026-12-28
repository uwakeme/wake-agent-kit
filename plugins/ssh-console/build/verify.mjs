import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mkdirSync } from 'node:fs';

import { start } from '../miniapp/node/server.mjs';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/(.:)/, '$1');
const DATA_DIR = process.env.SSH_CONSOLE_VERIFY_DATA_DIR || 'D:/WorkSpace/projects/wake-plugins/.ssh-console-verify-data';
const PORT = 39217;
const BASE = `http://127.0.0.1:${PORT}`;

mkdirSync(DATA_DIR, { recursive: true });

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log('PASS  ' + label);
  } else {
    failed += 1;
    console.log('FAIL  ' + label + (detail === undefined ? '' : ' :: ' + JSON.stringify(detail)));
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs = 25000, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(intervalMs);
  }
  return undefined;
}
async function getJson(path, options) {
  const response = await fetch(BASE + path, options);
  return { status: response.status, body: await response.json() };
}
async function postJson(path, body) {
  const response = await fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const lifecycle = await start({
  pluginId: 'ssh-console',
  pluginRoot: ROOT,
  dataDir: DATA_DIR,
  listen: { host: '127.0.0.1', port: PORT },
  signal: new AbortController().signal,
  logger: { debug() {}, info() {}, warn() {}, error() {} },
});
console.log('server listening on ' + PORT);

// 1. initial state
const initial = await getJson('/api/state');
check('GET /api/state returns a snapshot', initial.status === 200 && Array.isArray(initial.body.hosts), initial.body);
check('guardrail defaults to high_risk', initial.body.settings?.guardrail === 'high_risk', initial.body.settings);

// 2. register the WSL sshd host
const added = await postJson('/api/hosts', {
  name: 'wsl-test',
  hostname: 'localhost',
  username: 'wake',
  port: 22,
  identityFile: '~/.ssh/id_ed25519',
});
check('POST /api/hosts creates a host', added.status === 200 && !!added.body.host?.id, added.body);
const hostId = added.body.host?.id;

// 3. validation rejects a key outside ~/.ssh
const badKey = await postJson('/api/hosts', {
  name: 'bad', hostname: 'example.com', username: 'root', identityFile: 'C:/Windows/win.ini',
});
check('key outside ~/.ssh is rejected', badKey.status === 400 && /\u79c1\u94a5/u.test(badKey.body.message ?? ''), badKey.body);

// 4. connectivity probe
const probe = await postJson('/api/hosts/probe', { hostId });
check('host probe reaches the server', probe.status === 200 && probe.body.ok === true, probe.body);

// 5. one-shot command through the HTTP API
const started = await postJson('/api/runs', { hostId, command: 'echo HELLO_FROM_API; id -un; uname -sr' });
check('POST /api/runs accepts a command', started.status === 200 && started.body.run?.status === 'running', started.body);
const runId = started.body.run?.id;
const settled = await waitFor(async () => {
  const state = await getJson('/api/state');
  const run = state.body.runs.find((item) => item.id === runId);
  return run && run.status !== 'running' && run.status !== 'created' ? run : undefined;
});
check('command finishes successfully', settled?.status === 'succeeded' && settled?.exitCode === 0, settled);
check('command output is captured', (settled?.output ?? '').includes('HELLO_FROM_API'), settled?.output);

// 6. the approval gate holds a destructive command
await postJson('/api/runs', { hostId, command: 'mkdir -p /tmp/ssh-console-guard && touch /tmp/ssh-console-guard/marker' });
await sleep(1500);
const dangerous = await postJson('/api/runs', { hostId, command: 'rm -rf /tmp/ssh-console-guard' });
check('destructive command is held for approval', dangerous.body.run?.status === 'pending_approval', dangerous.body);
const dangerousId = dangerous.body.run?.id;
check('approval lists the detected reasons', (dangerous.body.run?.approval?.reasons ?? []).length > 0, dangerous.body.run?.approval);
await sleep(2000);
const beforeApproval = await postJson('/api/runs', { hostId, command: 'test -f /tmp/ssh-console-guard/marker && echo STILL_THERE || echo GONE' });
const beforeSettled = await waitFor(async () => {
  const state = await getJson('/api/state');
  const run = state.body.runs.find((item) => item.id === beforeApproval.body.run.id);
  return run && run.status !== 'running' && run.status !== 'created' ? run : undefined;
});
check('held command did NOT reach the host before approval', (beforeSettled?.output ?? '').includes('STILL_THERE'), beforeSettled?.output);

const approved = await postJson('/api/approvals', { runId: dangerousId, decision: 'approve' });
check('approval is accepted', approved.status === 200, approved.body);
const afterSettled = await waitFor(async () => {
  const state = await getJson('/api/state');
  const run = state.body.runs.find((item) => item.id === dangerousId);
  return run && run.status !== 'running' && run.status !== 'approved' && run.status !== 'pending_approval' ? run : undefined;
});
check('approved command executes', afterSettled?.status === 'succeeded', afterSettled);
const afterCheck = await postJson('/api/runs', { hostId, command: 'test -f /tmp/ssh-console-guard/marker && echo STILL_THERE || echo GONE' });
const afterRun = await waitFor(async () => {
  const state = await getJson('/api/state');
  const run = state.body.runs.find((item) => item.id === afterCheck.body.run.id);
  return run && run.status !== 'running' && run.status !== 'created' ? run : undefined;
});
check('approved command really deleted the target', (afterRun?.output ?? '').includes('GONE'), afterRun?.output);

// 7. SSE delivers live output
const sseEvents = [];
const sseAbort = new AbortController();
const ssePromise = (async () => {
  const response = await fetch(BASE + '/api/events', { headers: { accept: 'text/event-stream' }, signal: sseAbort.signal });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      let name = 'message';
      let data = '';
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) name = line.slice(6).trim();
        else if (line.startsWith('data:')) data += line.slice(5).trim();
      }
      sseEvents.push({ name, data });
    }
  }
})().catch(() => undefined);
await sleep(400);
const sseRun = await postJson('/api/runs', { hostId, command: 'echo SSE_MARKER; sleep 1; echo SSE_DONE' });
const sseSettled = await waitFor(async () => {
  const state = await getJson('/api/state');
  const run = state.body.runs.find((item) => item.id === sseRun.body.run.id);
  return run && run.status !== 'running' && run.status !== 'created' ? run : undefined;
});
await sleep(600);
sseAbort.abort();
check('SSE delivers run.output', sseEvents.some((event) => event.name === 'run.output' && event.data.includes('SSE_MARKER')), sseEvents.map((e) => e.name));
check('SSE delivers run.finished', sseEvents.some((event) => event.name === 'run.finished'), sseEvents.map((e) => e.name));
check('SSE delivers the initial snapshot', sseEvents.some((event) => event.name === 'snapshot'), sseEvents.map((e) => e.name));

// 8. MCP compliance with the official SDK client
const transport = new StreamableHTTPClientTransport(new URL(BASE + '/mcp/ssh-console'));
const client = new Client({ name: 'ssh-console-verifier', version: '1.0.0' });
await client.connect(transport);
check('MCP initialize + connect succeeds', true);

const listed = await client.listTools();
const toolNames = listed.tools.map((tool) => tool.name).sort();
const expected = ['check_run', 'close_terminal', 'list_hosts', 'open_terminal', 'read_terminal', 'recent_runs', 'run_command', 'send_terminal_input'];
check('MCP tools/list returns the full tool set', JSON.stringify(toolNames) === JSON.stringify(expected), toolNames);
check('every tool declares a JSON schema', listed.tools.every((tool) => tool.inputSchema?.type === 'object'), listed.tools.map((t) => [t.name, t.inputSchema?.type]));

const hostList = await client.callTool({ name: 'list_hosts', arguments: {} });
check('MCP list_hosts returns the configured host', hostList.content[0].text.includes('wsl-test'), hostList.content[0].text);

const mcpRun = await client.callTool({
  name: 'run_command',
  arguments: { host: 'wsl-test', command: 'echo MCP_MARKER; hostname' },
});
check('MCP run_command executes and returns output', mcpRun.content[0].text.includes('MCP_MARKER'), mcpRun.content[0].text);
check('MCP run_command reports a successful exit code', mcpRun.content[0].text.includes('"status": "succeeded"'), mcpRun.content[0].text);

const mcpDanger = await client.callTool({
  name: 'run_command',
  arguments: { host: 'wsl-test', command: 'rm -rf /tmp/ssh-console-mcp-guard' },
});
check('MCP run_command holds a destructive command', mcpDanger.content[0].text.includes('pending_approval'), mcpDanger.content[0].text);
const mcpRunId = JSON.parse(mcpDanger.content[0].text).runId;
await postJson('/api/approvals', { runId: mcpRunId, decision: 'approve' });
const mcpChecked = await waitFor(async () => {
  const result = await client.callTool({ name: 'check_run', arguments: { runId: mcpRunId } });
  const payload = JSON.parse(result.content[0].text);
  return payload.status !== 'running' && payload.status !== 'pending_approval' ? payload : undefined;
});
check('MCP check_run reports the approved run finished', mcpChecked?.status === 'succeeded', mcpChecked);

const recent = await client.callTool({ name: 'recent_runs', arguments: { limit: 5 } });
check('MCP recent_runs returns history', JSON.parse(recent.content[0].text).runs.length > 0, recent.content[0].text);

const terminal = await client.callTool({ name: 'open_terminal', arguments: { host: 'wsl-test' } });
const terminalId = JSON.parse(terminal.content[0].text).terminalId;
check('MCP open_terminal opens an interactive session', !!terminalId, terminal.content[0].text);
await client.callTool({ name: 'send_terminal_input', arguments: { terminalId, data: 'echo TERMINAL_MARKER\n' } });
await sleep(1200);
const terminalRead = await client.callTool({ name: 'read_terminal', arguments: { terminalId } });
check('MCP read_terminal returns shell output', terminalRead.content[0].text.includes('TERMINAL_MARKER'), terminalRead.content[0].text);
await client.callTool({ name: 'close_terminal', arguments: { terminalId } });

await client.close();

await lifecycle.dispose();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
