import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { Client } from 'ssh2';

const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
const USERNAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const JUMP_RE = /^[A-Za-z0-9._-]{1,64}@[A-Za-z0-9._-]{1,253}$|^[A-Za-z0-9._-]{1,253}$/;

export function sshDirectory() {
  return join(homedir(), '.ssh');
}

/**
 * Validate and normalize host input.
 * @returns {{ ok: true, host: object } | { ok: false, errors: string[] }}
 */
export function validateHostInput(input, existing = {}) {
  const errors = [];
  const hostname = String(input.hostname ?? existing.hostname ?? '').trim();
  const username = String(input.username ?? existing.username ?? '').trim();
  const name = String(input.name ?? existing.name ?? '').trim();
  const port = Number(input.port ?? existing.port ?? 22);
  const jumpHost = String(input.jumpHost ?? existing.jumpHost ?? '').trim();
  const hostKeyPolicy = String(input.hostKeyPolicy ?? existing.hostKeyPolicy ?? 'accept-new');
  const identityFile = String(input.identityFile ?? existing.identityFile ?? '').trim();

  if (!name) errors.push('主机名称不能为空');
  else if (name.length > 64) errors.push('主机名称不能超过 64 字符');

  if (!hostname) errors.push('主机地址不能为空');
  else if (!HOSTNAME_RE.test(hostname)) errors.push('主机地址格式不合法');

  if (!username) errors.push('登录用户不能为空');
  else if (!USERNAME_RE.test(username)) errors.push('登录用户格式不合法');

  if (!Number.isInteger(port) || port < 1 || port > 65535) errors.push('端口需在 1-65535 之间');

  if (!['accept-new', 'yes', 'no'].includes(hostKeyPolicy)) {
    errors.push('主机指纹策略不受支持');
  }

  if (jumpHost && !JUMP_RE.test(jumpHost)) errors.push('跳板机格式不合法');

  let resolvedIdentity = '';
  if (identityFile) {
    let candidate = identityFile;
    if (candidate === '~') candidate = homedir();
    else if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
      candidate = join(homedir(), candidate.slice(2));
    }
    const absolute = isAbsolute(candidate) ? resolve(candidate) : resolve(sshDirectory(), candidate);
    const rel = relative(sshDirectory(), absolute);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      errors.push('私钥文件必须位于 ~/.ssh 目录内');
    } else if (!existsSync(absolute)) {
      errors.push('私钥文件不存在：' + absolute);
    } else {
      resolvedIdentity = absolute;
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    host: {
      ...existing,
      name,
      hostname,
      username,
      port,
      jumpHost,
      hostKeyPolicy,
      identityFile: resolvedIdentity,
    },
  };
}

/** The OpenSSH-style fingerprint of a server host key. */
export function fingerprintKey(key) {
  const digest = createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}

/** Read the configured private key. Only keys inside ~/.ssh are reachable. */
export async function readPrivateKey(host) {
  if (!host.identityFile) return undefined;
  return readFile(host.identityFile);
}

function splitJump(jumpHost) {
  const at = jumpHost.lastIndexOf('@');
  if (at >= 0) return { user: jumpHost.slice(0, at), host: jumpHost.slice(at + 1) };
  return { user: 'root', host: jumpHost };
}

function readyPromise(conn, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('连接超时，请检查主机地址、端口与网络'));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      conn.off('ready', onReady);
      conn.off('error', onError);
      conn.off('end', onEnd);
    };
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const onEnd = () => {
      cleanup();
      reject(new Error('远端在认证完成前关闭了连接'));
    };
    conn.once('ready', onReady);
    conn.once('error', onError);
    conn.once('end', onEnd);
  });
}

/**
 * Open an SSH connection.
 *
 * The transport is a bundled pure-Node SSH implementation, so it works the
 * same whether the host machine has an ssh client installed.
 *
 * @returns {{ conn: import('ssh2').Client, close: () => void, hostKeyFingerprint: string | null }}
 */
export async function openConnection(host, options = {}) {
  const timeoutMs = options.timeoutMs ?? 20000;
  const privateKey = await readPrivateKey(host);

  let observedFingerprint = null;
  const verifyHostKey = (key) => {
    const fingerprint = fingerprintKey(key);
    observedFingerprint = fingerprint;
    if (host.hostKeyPolicy === 'no') return true;
    if (host.hostKeyFingerprint && host.hostKeyFingerprint !== fingerprint) {
      return new Error(
        `主机指纹与已记录的不一致（记录：${host.hostKeyFingerprint}，实际：${fingerprint}），已拒绝连接`,
      );
    }
    return true;
  };

  const conn = new Client();
  conn.on('error', () => {
    // Channel level errors are surfaced per call; the client error is logged by the caller.
  });

  let jumpConn = null;
  let sock;
  if (host.jumpHost) {
    const jump = splitJump(host.jumpHost);
    jumpConn = new Client();
    jumpConn.on('error', () => undefined);
    jumpConn.connect({
      host: jump.host,
      port: 22,
      username: jump.user,
      privateKey,
      hostVerifier: () => true,
      readyTimeout: timeoutMs,
      keepaliveInterval: 15000,
    });
    await readyPromise(jumpConn, timeoutMs);
    sock = await new Promise((resolve, reject) => {
      jumpConn.forwardOut('127.0.0.1', 0, host.hostname, host.port, (error, stream) => {
        if (error) reject(error);
        else resolve(stream);
      });
    });
  }

  conn.connect({
    ...(sock ? { sock } : { host: host.hostname, port: host.port }),
    username: host.username,
    ...(privateKey ? { privateKey } : {}),
    hostVerifier: verifyHostKey,
    readyTimeout: timeoutMs,
    keepaliveInterval: 15000,
    keepaliveCountMax: 3,
  });

  try {
    await readyPromise(conn, timeoutMs);
  } catch (error) {
    conn.end();
    if (jumpConn) jumpConn.end();
    throw error;
  }

  return {
    conn,
    hostKeyFingerprint: observedFingerprint,
    close: () => {
      try {
        conn.end();
      } catch {
        // Already closed.
      }
      if (jumpConn) {
        try {
          jumpConn.end();
        } catch {
          // Already closed.
        }
      }
    },
  };
}

/**
 * Run one command and stream its output.
 * @returns {Promise<{ exitCode: number | null, signal: string | null, timedOut: boolean }>}
 */
export async function execOnHost(host, command, options = {}) {
  const { conn, close, hostKeyFingerprint } = await openConnection(host, {
    timeoutMs: options.connectTimeoutMs,
  });
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      close();
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        conn.end();
      } catch {
        // Already closed.
      }
    }, options.timeoutMs ?? 60000);

    conn.exec(command, { pty: false }, (error, stream) => {
      if (error) {
        clearTimeout(timer);
        close();
        reject(error);
        return;
      }
      stream.on('data', (chunk) => options.onStdout?.(chunk.toString()));
      stream.stderr.on('data', (chunk) => options.onStderr?.(chunk.toString()));
      stream.on('close', (code, signal) => finish({ exitCode: code, signal, timedOut, hostKeyFingerprint }));
    });
  });
}

/**
 * Open an interactive shell.
 * @returns {Promise<{ write: (data: string) => void, close: () => void }>}
 */
export async function openShell(host, options = {}) {
  const { conn, close } = await openConnection(host, { timeoutMs: options.connectTimeoutMs });
  const stream = await new Promise((resolve, reject) => {
    conn.shell({ term: 'xterm-256color', cols: 120, rows: 30 }, (error, channel) => {
      if (error) reject(error);
      else resolve(channel);
    });
  });
  stream.on('data', (chunk) => options.onData?.(chunk.toString()));
  stream.stderr.on('data', (chunk) => options.onData?.(chunk.toString()));
  return {
    write: (data) => stream.write(data),
    resize: (cols, rows) => {
      try {
        stream.setWindow(rows, cols, 0, 0);
      } catch {
        // The server may not support resize.
      }
    },
    close: () => {
      close();
    },
  };
}
