import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { Store } from './lib/store.mjs';
import { DomainService } from './lib/service.mjs';
import { buildSshTools, createMcpHandler } from './lib/mcp.mjs';

const SURFACE_PATH = '/console';
const MCP_PATH = '/mcp/ssh-console';

function sendJson(response, status, payload) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(payload));
}

async function readJsonBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * @param {import('./miniapp-api.js').MiniAppContext} context
 */
export async function start(context) {
  const store = new Store(context.dataDir);
  await store.load();

  const service = new DomainService({ store, logger: context.logger });
  const mcpHandler = createMcpHandler({ tools: buildSshTools(service), logger: context.logger });

  const clientRoot = join(context.pluginRoot, 'miniapp', 'client');
  const [clientHtml, clientCss, clientJs] = await Promise.all([
    readFile(join(clientRoot, 'index.html')),
    readFile(join(clientRoot, 'styles.css')),
    readFile(join(clientRoot, 'app.js')),
  ]);

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://miniapp.local');
      const path = url.pathname;
      const method = request.method ?? 'GET';

      if (method === 'GET' && path === SURFACE_PATH) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        response.end(clientHtml);
        return;
      }
      if (method === 'GET' && path === `${SURFACE_PATH}/styles.css`) {
        response.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'no-store' });
        response.end(clientCss);
        return;
      }
      if (method === 'GET' && path === `${SURFACE_PATH}/app.js`) {
        response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
        response.end(clientJs);
        return;
      }

      if (method === 'GET' && path === '/api/state') {
        sendJson(response, 200, service.snapshot());
        return;
      }

      if (method === 'GET' && path === '/api/events') {
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        response.write(`event: snapshot\ndata: ${JSON.stringify(service.snapshot())}\n\n`);
        service.bus.add(response);
        request.on('close', () => service.bus.remove(response));
        return;
      }

      if (method === 'POST' && path === '/api/hosts') {
        const body = await readJsonBody(request);
        const host = await service.saveHost(body);
        sendJson(response, 200, { host });
        return;
      }

      if (method === 'POST' && path === '/api/hosts/probe') {
        const body = await readJsonBody(request);
        const result = await service.probeHost(body.hostId);
        sendJson(response, 200, result);
        return;
      }

      if (method === 'DELETE' && path.startsWith('/api/hosts/')) {
        const id = decodeURIComponent(path.slice('/api/hosts/'.length));
        const removed = await service.removeHost(id);
        sendJson(response, removed ? 200 : 404, { removed });
        return;
      }

      if (method === 'POST' && path === '/api/runs') {
        const body = await readJsonBody(request);
        const { run } = service.startRun({
          hostId: body.hostId,
          command: body.command,
          source: 'human',
          timeoutSeconds: body.timeoutSeconds,
        });
        sendJson(response, 200, { run });
        return;
      }

      if (method === 'POST' && path === '/api/approvals') {
        const body = await readJsonBody(request);
        const run = await service.resolveApproval(body.runId, body.decision === 'approve' ? 'approve' : 'deny');
        sendJson(response, 200, { run });
        return;
      }

      if (method === 'POST' && path === '/api/terminals') {
        const body = await readJsonBody(request);
        const terminal = await service.openTerminal(body.hostId);
        sendJson(response, 200, { terminal });
        return;
      }

      if (method === 'POST' && path === '/api/terminals/input') {
        const body = await readJsonBody(request);
        const ok = service.sendTerminal(body.terminalId, body.data ?? '');
        sendJson(response, ok ? 200 : 404, { ok });
        return;
      }

      if (method === 'POST' && path === '/api/terminals/close') {
        const body = await readJsonBody(request);
        const ok = service.closeTerminal(body.terminalId);
        sendJson(response, ok ? 200 : 404, { ok });
        return;
      }

      if (method === 'POST' && path === '/api/settings') {
        const body = await readJsonBody(request);
        const settings = await service.updateSettings(body);
        sendJson(response, 200, { settings });
        return;
      }

      if (method === 'POST' && path === MCP_PATH) {
        await mcpHandler(request, response);
        return;
      }

      sendJson(response, 404, { error: 'not_found' });
    })().catch((error) => {
      if (response.headersSent) {
        response.end();
        return;
      }
      const message = error?.message ? String(error.message) : '内部错误';
      sendJson(response, 400, { error: 'request_failed', message });
    });
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(context.listen.port, context.listen.host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  context.logger.info('miniapp.ssh-console.listening', {
    hosts: store.hosts.length,
    guardrail: store.settings.guardrail,
  });

  let disposal;
  const dispose = () => {
    if (disposal) return disposal;
    context.signal.removeEventListener('abort', onAbort);
    disposal = new Promise((resolve) => {
      service.dispose();
      server.close(() => resolve());
    });
    return disposal;
  };
  const onAbort = () => {
    void dispose();
  };
  context.signal.addEventListener('abort', onAbort, { once: true });
  if (context.signal.aborted) await dispose();

  return { dispose };
}
