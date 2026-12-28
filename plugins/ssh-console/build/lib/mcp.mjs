import { randomUUID } from 'node:crypto';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const SERVER_INFO = { name: 'ssh-console', version: '1.0.0' };

function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)) return requested;
  return DEFAULT_PROTOCOL_VERSION;
}

async function readJsonBody(request, limit = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('request_too_large');
    chunks.push(chunk);
  }
  if (size === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  return JSON.parse(text);
}

/**
 * A Streamable HTTP MCP endpoint served by the Mini App Node runtime.
 * The plugin manifest points mcpEndpoints at this path.
 */
export function createMcpHandler({ tools, logger }) {
  const sessions = new Map();

  async function dispatch(message) {
    if (!message || typeof message !== 'object') return undefined;
    const { id, method, params } = message;
    const isNotification = id === undefined || id === null;

    if (method === undefined) return undefined;

    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, messageText) => ({ jsonrpc: '2.0', id, error: { code, message: messageText } });

    switch (method) {
      case 'initialize':
        return ok({
          protocolVersion: negotiateProtocolVersion(params?.protocolVersion),
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions:
            'Operate the user remote servers over SSH. Call list_hosts first to get host ids, then run_command. Destructive commands are held for human approval: the call returns status "pending_approval" and you must tell the user to approve it in the SSH Console page, then poll check_run.',
        });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: tools.list() });
      case 'tools/call': {
        const name = params?.name;
        const tool = tools.get(name);
        if (!tool) return fail(-32602, `Unknown tool: ${name}`);
        try {
          const result = await tool.handler(params?.arguments ?? {});
          const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
          return ok({ content: [{ type: 'text', text }], isError: false });
        } catch (error) {
          const text = error?.message ? String(error.message) : String(error);
          return ok({ content: [{ type: 'text', text }], isError: true });
        }
      }
      case 'logging/setLevel':
        return ok({});
      default:
        if (isNotification) return undefined;
        return fail(-32601, `Method not found: ${method}`);
    }
  }

  return async function handleMcpRequest(request, response) {
    if (request.method !== 'POST') {
      response.writeHead(405, { 'content-type': 'application/json', allow: 'POST' });
      response.end(JSON.stringify({ error: 'method_not_allowed' }));
      return;
    }

    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      const status = error?.message === 'request_too_large' ? 413 : 400;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
      return;
    }

    const sessionId = request.headers['mcp-session-id'];
    if (typeof sessionId === 'string' && sessionId && !sessions.has(sessionId)) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } }));
      return;
    }

    const messages = Array.isArray(body) ? body : [body];
    const responses = [];
    let newSessionId;

    for (const message of messages) {
      if (message?.method === 'initialize' && !newSessionId) {
        newSessionId = randomUUID();
        sessions.set(newSessionId, { createdAt: Date.now() });
      }
      const result = await dispatch(message);
      if (result) responses.push(result);
    }

    if (responses.length === 0) {
      response.writeHead(202, newSessionId ? { 'mcp-session-id': newSessionId } : {});
      response.end();
      return;
    }

    const headers = { 'content-type': 'application/json; charset=utf-8' };
    if (newSessionId) headers['mcp-session-id'] = newSessionId;
    response.writeHead(200, headers);
    response.end(JSON.stringify(Array.isArray(body) ? responses : responses[0]));
  };
}

/**
 * The Agent-facing tool set. Every tool validates its arguments and returns
 * a JSON payload the model can act on.
 */
export function buildSshTools(service) {
  const hostPayload = (host) => ({
    id: host.id,
    name: host.name,
    hostname: host.hostname,
    port: host.port,
    username: host.username,
    identityFile: host.identityFile || null,
    jumpHost: host.jumpHost || null,
    hostKeyPolicy: host.hostKeyPolicy,
    lastUsedAt: host.lastUsedAt ?? null,
  });

  const definitions = [
    {
      name: 'list_hosts',
      description:
        'List the SSH hosts configured in the SSH Console Mini App. Call this before running a command so the command targets a real host id.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      handler: async () => ({
        hosts: service.listHosts().map(hostPayload),
        guardrail: service.store.settings.guardrail,
        note: 'Use the host id (or name) in run_command.',
      }),
    },
    {
      name: 'run_command',
      description:
        'Run a shell command on a configured remote host over SSH. Returns the exit code and captured output. Commands the safety guardrail flags are held for human approval: the call returns status "pending_approval" with a runId, tell the user to approve it in the SSH Console page, and poll check_run for the result.',
      inputSchema: {
        type: 'object',
        properties: {
          host: { type: 'string', description: 'Host id or name from list_hosts.' },
          command: { type: 'string', description: 'Shell command to execute on the remote host.' },
          timeoutSeconds: {
            type: 'number',
            description: 'Seconds before the command is terminated. Default 60, maximum 600.',
          },
          wait: {
            type: 'boolean',
            description: 'Wait for the command to finish. Default true. Use false for long running commands and poll check_run.',
          },
        },
        required: ['host', 'command'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const wait = args.wait !== false;
        const { run, completion } = service.startRun({
          hostId: args.host,
          command: args.command,
          source: 'agent',
          timeoutSeconds: args.timeoutSeconds,
        });

        if (run.status === 'pending_approval') {
          return {
            runId: run.id,
            status: 'pending_approval',
            host: run.hostLabel,
            command: run.command,
            reasons: run.approval.reasons,
            message:
              'The safety guardrail is holding this command for human approval. Ask the user to approve it in the SSH Console page, then poll check_run with this runId.',
          };
        }

        if (!wait) {
          return { runId: run.id, status: 'running', host: run.hostLabel, command: run.command };
        }

        const settled = await Promise.race([
          completion,
          new Promise((resolve) => setTimeout(() => resolve(undefined), (Number(args.timeoutSeconds) || 60) * 1000 + 5000)),
        ]);
        if (!settled) {
          return {
            runId: run.id,
            status: 'running',
            host: run.hostLabel,
            command: run.command,
            message: 'The command is still running. Poll check_run with this runId.',
          };
        }
        return {
          runId: settled.id,
          status: settled.status,
          host: settled.hostLabel,
          command: settled.command,
          exitCode: settled.exitCode,
          durationMs: settled.durationMs,
          output: settled.output,
          errorOutput: settled.errorOutput,
          truncated: settled.truncated,
        };
      },
    },
    {
      name: 'check_run',
      description:
        'Read the current state and output of a command run started by run_command. Use it after a "pending_approval" or "running" result.',
      inputSchema: {
        type: 'object',
        properties: { runId: { type: 'string', description: 'Run id returned by run_command.' } },
        required: ['runId'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const run = service.store.getRun(String(args.runId ?? ''));
        if (!run) return { status: 'not_found', message: 'No run with that id.' };
        return {
          runId: run.id,
          status: run.status,
          host: run.hostLabel,
          command: run.command,
          exitCode: run.exitCode ?? null,
          durationMs: run.durationMs ?? null,
          output: run.output ?? '',
          errorOutput: run.errorOutput ?? '',
          truncated: run.truncated === true,
          reasons: run.approval?.reasons ?? [],
        };
      },
    },
    {
      name: 'recent_runs',
      description: 'List the most recent command runs with their status, command and exit code.',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'number', description: 'How many runs to return. Default 20, maximum 100.' } },
        additionalProperties: false,
      },
      handler: async (args) => {
        const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
        return {
          runs: service.store.listRuns(limit).map((run) => ({
            runId: run.id,
            host: run.hostLabel,
            command: run.command,
            source: run.source,
            status: run.status,
            exitCode: run.exitCode ?? null,
            createdAt: run.createdAt,
            durationMs: run.durationMs ?? null,
          })),
        };
      },
    },
    {
      name: 'open_terminal',
      description: 'Open an interactive shell session on a configured host and return a terminal id for send_terminal_input and read_terminal.',
      inputSchema: {
        type: 'object',
        properties: { host: { type: 'string', description: 'Host id or name from list_hosts.' } },
        required: ['host'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const terminal = await service.openTerminal(args.host);
        return { terminalId: terminal.id, host: terminal.hostLabel, status: terminal.status };
      },
    },
    {
      name: 'send_terminal_input',
      description: 'Send text to an open interactive terminal. Append a newline to run a command.',
      inputSchema: {
        type: 'object',
        properties: {
          terminalId: { type: 'string', description: 'Terminal id returned by open_terminal.' },
          data: { type: 'string', description: 'Text to write to the remote shell.' },
        },
        required: ['terminalId', 'data'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const ok = service.sendTerminal(String(args.terminalId ?? ''), args.data ?? '');
        return ok ? { ok: true } : { ok: false, message: 'Unknown terminal id.' };
      },
    },
    {
      name: 'read_terminal',
      description: 'Read the recent output of an open interactive terminal.',
      inputSchema: {
        type: 'object',
        properties: {
          terminalId: { type: 'string', description: 'Terminal id returned by open_terminal.' },
          sinceSeq: { type: 'number', description: 'Only return output after this sequence number.' },
        },
        required: ['terminalId'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const terminal = service.terminals.get(String(args.terminalId ?? ''));
        if (!terminal) return { ok: false, message: 'Unknown terminal id.' };
        const since = Number(args.sinceSeq ?? 0);
        return { terminalId: terminal.id, seq: terminal.seq, output: terminal.output ?? '' , sinceSeq: since };
      },
    },
    {
      name: 'close_terminal',
      description: 'Close an open interactive terminal.',
      inputSchema: {
        type: 'object',
        properties: { terminalId: { type: 'string', description: 'Terminal id returned by open_terminal.' } },
        required: ['terminalId'],
        additionalProperties: false,
      },
      handler: async (args) => {
        const ok = service.closeTerminal(String(args.terminalId ?? ''));
        return ok ? { ok: true } : { ok: false, message: 'Unknown terminal id.' };
      },
    },
  ];

  const map = new Map(definitions.map((definition) => [definition.name, definition]));
  return {
    list: () => definitions.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
    get: (name) => map.get(name),
  };
}
