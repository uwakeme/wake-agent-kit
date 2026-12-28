import { randomUUID } from 'node:crypto';

import { evaluateCommand, requiresApproval } from './risk.mjs';
import { execOnHost, openShell, validateHostInput } from './ssh.mjs';

const ANSI_RE = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d\/#&.:=?%@~_]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;

function stripAnsi(text) {
  return text.replace(ANSI_RE, '');
}

export class EventBus {
  constructor() {
    this.clients = new Set();
  }

  add(response) {
    this.clients.add(response);
  }

  remove(response) {
    this.clients.delete(response);
  }

  broadcast(event, data) {
    if (this.clients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const response of this.clients) {
      try {
        response.write(payload);
      } catch {
        this.clients.delete(response);
      }
    }
  }
}

export class DomainService {
  constructor({ store, logger }) {
    this.store = store;
    this.logger = logger;
    this.bus = new EventBus();
    this.terminals = new Map();
    this.connections = new Set();
    this.runConnections = new Map();
    this.completions = new Map();
    this.pendingChunks = new Map();
    this.flushTimer = null;
  }

  // ---------------------------------------------------------------- hosts

  listHosts() {
    return this.store.hosts;
  }

  findHost(reference) {
    if (!reference) return undefined;
    const key = String(reference).trim().toLowerCase();
    return (
      this.store.hosts.find((host) => host.id === key) ||
      this.store.hosts.find((host) => host.id.toLowerCase() === key) ||
      this.store.hosts.find((host) => host.name.toLowerCase() === key)
    );
  }

  async saveHost(input) {
    const existing = input.id ? this.store.hosts.find((host) => host.id === input.id) : undefined;
    const validated = validateHostInput(input, existing ?? {});
    if (!validated.ok) {
      const error = new Error(validated.errors.join('\u3002'));
      error.userFacing = true;
      throw error;
    }
    const host = { ...validated.host };
    if (!host.id) {
      // Saving the same target twice must update it, not create a duplicate.
      const twin = this.store.hosts.find(
        (item) =>
          item.hostname === host.hostname &&
          item.port === host.port &&
          item.username === host.username &&
          (item.identityFile || '') === (host.identityFile || ''),
      );
      if (twin) host.id = twin.id;
    }
    if (!host.id) {
      host.id = randomUUID();
      host.createdAt = Date.now();
    }
    host.updatedAt = Date.now();

    const index = this.store.hosts.findIndex((item) => item.id === host.id);
    if (index >= 0) this.store.hosts[index] = host;
    else this.store.hosts.push(host);

    await this.store.saveHosts();
    this.bus.broadcast('hosts.changed', { hosts: this.store.hosts });
    return host;
  }

  async removeHost(id) {
    const index = this.store.hosts.findIndex((host) => host.id === id);
    if (index < 0) return false;
    this.store.hosts.splice(index, 1);
    await this.store.saveHosts();
    this.bus.broadcast('hosts.changed', { hosts: this.store.hosts });
    return true;
  }

  /** Remember the server host key on first successful contact. */
  async recordHostKey(host, fingerprint) {
    if (!fingerprint || host.hostKeyFingerprint === fingerprint) return;
    if (host.hostKeyPolicy === 'no') return;
    host.hostKeyFingerprint = fingerprint;
    await this.store.saveHosts();
  }

  // ----------------------------------------------------------------- runs

  /**
   * Create a run. A command the guardrail holds stays pending until a human
   * decides; nothing reaches the remote host before that decision.
   */
  startRun({ hostId, command, source = 'human', timeoutSeconds, wait = true }) {
    const host = this.findHost(hostId);
    if (!host) {
      const error = new Error(`未找到主机：${hostId}。先调用 list_hosts。`);
      error.userFacing = true;
      throw error;
    }
    const text = String(command ?? '').trim();
    if (!text) {
      const error = new Error('命令不能为空。');
      error.userFacing = true;
      throw error;
    }

    const risk = evaluateCommand(text);
    const limit = Math.min(Math.max(Number(timeoutSeconds) || this.store.settings.defaultTimeoutSeconds, 5), 600);
    const run = {
      id: randomUUID(),
      hostId: host.id,
      hostLabel: host.name,
      command: text,
      source,
      risk: risk.level,
      status: 'created',
      createdAt: Date.now(),
      startedAt: null,
      endedAt: null,
      exitCode: null,
      durationMs: null,
      output: '',
      errorOutput: '',
      truncated: false,
      approval: null,
    };

    if (requiresApproval(text, this.store.settings.guardrail)) {
      run.status = 'pending_approval';
      run.approval = {
        id: randomUUID(),
        reasons: risk.reasons,
        requestedAt: Date.now(),
        decision: null,
      };
    }

    const completion = new Promise((resolve) => {
      this.completions.set(run.id, resolve);
    });
    this.completions.set(run.id + ':promise', completion);

    this.store.putRun(run);
    void this.store.appendRun(run);
    this.bus.broadcast('run.updated', { run: this.publicRun(run) });

    if (run.status === 'pending_approval') {
      this.bus.broadcast('approval.requested', { run: this.publicRun(run) });
      return { run, completion };
    }

    void this.executeRun(run, limit);
    return { run, completion };
  }

  async executeRun(run, timeoutSeconds) {
    const host = this.findHost(run.hostId);
    if (!host) {
      this.finishRun(run, { status: 'failed', error: '主机已被删除。' });
      return;
    }
    run.status = 'running';
    run.startedAt = Date.now();
    this.store.putRun(run);
    this.bus.broadcast('run.updated', { run: this.publicRun(run) });

    const limit = Math.min(Math.max(Number(timeoutSeconds) || 60, 5), 600);
    try {
      const result = await execOnHost(host, run.command, {
        timeoutMs: limit * 1000,
        onStdout: (text) => this.appendOutput(run, 'output', text),
        onStderr: (text) => this.appendOutput(run, 'errorOutput', text),
      });
      this.flushRun(run);
      if (result.hostKeyFingerprint) await this.recordHostKey(host, result.hostKeyFingerprint);
      if (result.timedOut) {
        this.finishRun(run, { status: 'timeout', exitCode: result.exitCode, signal: result.signal });
      } else if (result.exitCode === 0) {
        this.finishRun(run, { status: 'succeeded', exitCode: 0, signal: result.signal });
      } else {
        this.finishRun(run, { status: 'failed', exitCode: result.exitCode, signal: result.signal });
      }
    } catch (error) {
      this.flushRun(run);
      this.appendOutput(run, 'errorOutput', `[ssh] ${error?.message ?? error}\n`);
      this.finishRun(run, { status: 'failed', error: String(error?.message ?? error) });
    }
  }

  appendOutput(run, field, text) {
    const max = this.store.settings.maxOutputBytes;
    const current = run[field] ?? '';
    if (current.length >= max) {
      run.truncated = true;
      return;
    }
    run[field] = current + text;
    if (run[field].length > max) {
      run[field] = run[field].slice(0, max);
      run.truncated = true;
    }
    const pending = this.pendingChunks.get(run.id) ?? { output: '', errorOutput: '' };
    pending[field] += text;
    this.pendingChunks.set(run.id, pending);
    this.scheduleFlush();
  }

  scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushAll();
    }, 120);
  }

  flushRun(run) {
    const pending = this.pendingChunks.get(run.id);
    if (!pending) return;
    this.pendingChunks.delete(run.id);
    if (pending.output) this.bus.broadcast('run.output', { runId: run.id, text: pending.output });
    if (pending.errorOutput) {
      this.bus.broadcast('run.output', { runId: run.id, text: pending.errorOutput, stream: 'stderr' });
    }
  }

  flushAll() {
    for (const runId of [...this.pendingChunks.keys()]) {
      const run = this.store.getRun(runId);
      if (run) this.flushRun(run);
    }
  }

  finishRun(run, result) {
    run.status = result.status;
    run.endedAt = Date.now();
    run.durationMs = run.startedAt ? run.endedAt - run.startedAt : null;
    if (result.exitCode !== undefined) run.exitCode = result.exitCode;
    if (result.signal) run.signal = result.signal;
    if (result.error) run.error = result.error;
    this.store.putRun(run);
    void this.store.appendRun(run);
    this.bus.broadcast('run.updated', { run: this.publicRun(run) });
    this.bus.broadcast('run.finished', { run: this.publicRun(run) });
    const resolve = this.completions.get(run.id);
    if (resolve) {
      this.completions.delete(run.id);
      resolve(this.publicRun(run));
    }
  }

  /** Wait for a run to settle; resolves with the public run record. */
  async awaitRun(runId, timeoutMs = 610000) {
    const promise = this.completions.get(runId + ':promise');
    if (!promise) {
      const existing = this.store.getRun(runId);
      return existing ? this.publicRun(existing) : undefined;
    }
    let timer = null;
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    try {
      return await Promise.race([promise, guard]);
    } finally {
      if (timer) clearTimeout(timer);
      this.completions.delete(runId + ':promise');
    }
  }

  async cancelRun(runId) {
    const run = this.store.getRun(runId);
    if (!run) return false;
    if (run.status === 'pending_approval') {
      run.status = 'denied';
      run.endedAt = Date.now();
      run.approval = { ...run.approval, decision: 'deny', decidedAt: Date.now() };
      this.store.putRun(run);
      void this.store.appendRun(run);
      this.bus.broadcast('run.updated', { run: this.publicRun(run) });
      this.bus.broadcast('approval.resolved', { runId, decision: 'deny' });
      const resolve = this.completions.get(run.id);
      if (resolve) {
        this.completions.delete(run.id);
        resolve(this.publicRun(run));
      }
      return true;
    }
    const connection = this.runConnections.get(runId);
    if (connection) {
      connection.close();
      return true;
    }
    return false;
  }

  async resolveApproval(runId, decision) {
    const run = this.store.getRun(runId);
    if (!run || run.status !== 'pending_approval') return undefined;
    run.approval = { ...run.approval, decision, decidedAt: Date.now() };
    this.store.putRun(run);
    void this.store.appendRun(run);
    this.bus.broadcast('approval.resolved', { runId, decision });

    if (decision !== 'approve') {
      run.status = 'denied';
      run.endedAt = Date.now();
      run.durationMs = null;
      this.store.putRun(run);
      void this.store.appendRun(run);
      this.bus.broadcast('run.updated', { run: this.publicRun(run) });
      this.bus.broadcast('run.finished', { run: this.publicRun(run) });
      const resolve = this.completions.get(run.id);
      if (resolve) {
        this.completions.delete(run.id);
        resolve(this.publicRun(run));
      }
      return this.publicRun(run);
    }

    run.status = 'approved';
    this.store.putRun(run);
    void this.store.appendRun(run);
    this.bus.broadcast('run.updated', { run: this.publicRun(run) });
    void this.executeRun(run, this.store.settings.defaultTimeoutSeconds);
    return this.publicRun(run);
  }

  // ------------------------------------------------------------ terminals

  async openTerminal(hostId) {
    const host = this.findHost(hostId);
    if (!host) {
      const error = new Error(`未找到主机：${hostId}。`);
      error.userFacing = true;
      throw error;
    }
    const id = randomUUID();
    const terminal = {
      id,
      hostId: host.id,
      hostLabel: host.name,
      status: 'starting',
      createdAt: Date.now(),
      output: '',
      seq: 0,
    };
    this.terminals.set(id, terminal);

    try {
      const shell = await openShell(host, {
        onData: (raw) => {
          const text = stripAnsi(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
          if (!text) return;
          terminal.seq += 1;
          terminal.output = (terminal.output + text).slice(-65536);
          this.bus.broadcast('terminal.output', { terminalId: id, text, seq: terminal.seq });
        },
      });
      terminal.shell = shell;
      terminal.status = 'open';
      this.bus.broadcast('terminal.opened', { terminal: this.publicTerminal(terminal) });
      return this.publicTerminal(terminal);
    } catch (error) {
      terminal.status = 'failed';
      this.terminals.delete(id);
      this.bus.broadcast('terminal.closed', { terminalId: id, exitCode: null });
      const failure = new Error(`无法打开终端：${error?.message ?? error}`);
      failure.userFacing = true;
      throw failure;
    }
  }

  sendTerminal(terminalId, data) {
    const terminal = this.terminals.get(terminalId);
    if (!terminal || !terminal.shell) return false;
    terminal.shell.write(String(data));
    return true;
  }

  closeTerminal(terminalId) {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) return false;
    try {
      terminal.shell?.close();
    } catch {
      // Already closed.
    }
    this.terminals.delete(terminalId);
    this.bus.broadcast('terminal.closed', { terminalId, exitCode: null });
    return true;
  }

  /** One-shot connectivity probe: does the host answer, and as which account? */
  async probeHost(hostReference) {
    const host = this.findHost(hostReference);
    if (!host) {
      const error = new Error(`未找到主机：${hostReference}`);
      error.userFacing = true;
      throw error;
    }
    let stdout = '';
    let stderr = '';
    try {
      const result = await execOnHost(host, 'echo __SSH_OK__ && uname -sr && id -un', {
        timeoutMs: 20000,
        onStdout: (text) => {
          stdout += text;
        },
        onStderr: (text) => {
          stderr += text;
        },
      });
      if (result.hostKeyFingerprint) await this.recordHostKey(host, result.hostKeyFingerprint);
      host.lastUsedAt = Date.now();
      await this.store.saveHosts();
      const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
      if (!stdout.includes('__SSH_OK__')) {
        return {
          ok: false,
          message: stderr.trim() || `远端未返回预期结果（退出码 ${result.exitCode}）`,
          exitCode: result.exitCode,
          stderr: stderr.trim(),
          ...(await this.runDiagnostics(host)),
        };
      }
      return {
        ok: true,
        message: lines.slice(1).join(' · ') || '连接正常',
        system: lines[1] ?? null,
        account: lines[2] ?? null,
        exitCode: result.exitCode,
        ...(await this.runDiagnostics(host)),
      };
    } catch (error) {
      const message = String(error?.message ?? error);
      this.logger.warn('ssh.probe.failed', { message: message.slice(0, 300) });
      return {
        ok: false,
        message,
        stderr: stderr.trim(),
        ...(await this.runDiagnostics(host)),
      };
    }
  }

  // ---------------------------------------------------------- diagnostics

  /** Explain why a connection attempt failed. */
  async runDiagnostics(host) {
    const key = host.identityFile;
    let keyStatus = '未配置私钥，将尝试使用 ssh-agent';
    if (key) {
      try {
        const { readFile } = await import('node:fs/promises');
        const buffer = await readFile(key);
        const encrypted = buffer.includes(Buffer.from('ENCRYPTED')) || buffer.includes(Buffer.from('bcrypt'));
        keyStatus = `私钥可读（${buffer.length} 字节${encrypted ? '，疑似带口令' : ''}）`;
      } catch (error) {
        keyStatus = `私钥不可读：${error.message}`;
      }
    }
    return {
      keyStatus,
      hostKeyPolicy: host.hostKeyPolicy,
      hostKeyFingerprint: host.hostKeyFingerprint ?? null,
    };
  }

  // ------------------------------------------------------------- snapshot

  publicRun(run) {
    return {
      id: run.id,
      hostId: run.hostId,
      hostLabel: run.hostLabel,
      command: run.command,
      source: run.source,
      risk: run.risk,
      status: run.status,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      exitCode: run.exitCode ?? null,
      durationMs: run.durationMs ?? null,
      output: run.output ?? '',
      errorOutput: run.errorOutput ?? '',
      truncated: run.truncated === true,
      approval: run.approval ?? null,
      error: run.error ?? null,
    };
  }

  publicTerminal(terminal) {
    return {
      id: terminal.id,
      hostId: terminal.hostId,
      hostLabel: terminal.hostLabel,
      status: terminal.status,
      createdAt: terminal.createdAt,
      seq: terminal.seq,
      output: terminal.output ?? '',
    };
  }

  snapshot() {
    return {
      hosts: this.store.hosts,
      settings: this.store.settings,
      runs: this.store.listRuns(60).map((run) => this.publicRun(run)),
      approvals: this.store.listPendingApprovals().map((run) => this.publicRun(run)),
      terminals: [...this.terminals.values()].map((terminal) => this.publicTerminal(terminal)),
    };
  }

  async updateSettings(patch) {
    const next = { ...this.store.settings };
    if (typeof patch.guardrail === 'string' && ['high_risk', 'confirm_all', 'off'].includes(patch.guardrail)) {
      next.guardrail = patch.guardrail;
    }
    if (Number.isFinite(Number(patch.defaultTimeoutSeconds))) {
      next.defaultTimeoutSeconds = Math.min(Math.max(Number(patch.defaultTimeoutSeconds), 5), 600);
    }
    this.store.settings = next;
    await this.store.saveSettings();
    this.bus.broadcast('settings.changed', { settings: this.store.settings });
    return this.store.settings;
  }

  dispose() {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    for (const connection of this.connections) {
      try {
        connection.close();
      } catch {
        // Already closed.
      }
    }
    this.connections.clear();
    for (const response of this.bus.clients) {
      try {
        response.end();
      } catch {
        // Already closed.
      }
    }
    this.bus.clients.clear();
  }
}
