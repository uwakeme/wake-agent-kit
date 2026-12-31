'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { queryUninstallInstallLocations } = require('./registry')
const { findOnPath } = require('./proc')
const { headUtf8 } = require('./paths')

const TESTED_VERSION = '0.3.0-rc.2'
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const MAX_CAPTURE_BYTES = 16 * 1024 * 1024
// cmd.exe 下在引号外也会解释的元字符；shell 规格的 argv 里出现这些直接拒绝而不是静默拼接出错
const CMD_META_RE = /[&|<>^%!"]/

function defaultExists(p) {
  try { return fs.existsSync(p) } catch { return false }
}

function isValidName(value) {
  return typeof value === 'string' && NAME_RE.test(value)
}

function makeExeSpec(dir, exists) {
  const exe = path.join(dir, 'DeepSeek Harness.exe')
  const asar = path.join(dir, 'resources', 'app.asar')
  const cli = path.join(dir, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
  // 注意：app.asar 是文件，cli 在 asar 内部，纯 Node 的 existsSync 永远看不到它，只能检查 asar 本身
  if (exists(exe) && exists(asar)) {
    return { kind: 'exe', command: exe, prefixArgs: ['--expose-internals', cli], env: { ELECTRON_RUN_AS_NODE: '1' }, source: null, installDir: dir }
  }
  return null
}

function makeCmdSpec(dir, exists) {
  const cmd = path.join(dir, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
  if (exists(cmd)) return { kind: 'shell', command: cmd, prefixArgs: [], env: {}, source: null }
  return null
}

function resolveLaunchSpec({ env = process.env, platform = process.platform, exists = defaultExists, queryRegistry = queryUninstallInstallLocations } = {}) {
  const override = env.DSH_OPERATOR_CLI && env.DSH_OPERATOR_CLI.trim()
  if (override) {
    const p = path.resolve(override)
    const shell = /\.(cmd|bat)$/i.test(p)
    return { kind: shell ? 'shell' : 'exe', command: p, prefixArgs: [], env: {}, source: 'env' }
  }
  const commonDirs = platform === 'win32'
    ? [
      env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness') : null,
      env.ProgramFiles ? path.join(env.ProgramFiles, 'DeepSeek Harness') : null,
    ].filter(Boolean)
    : []

  // 1. 常见安装目录（零子进程开销，先查）
  for (const dir of commonDirs) {
    const exeSpec = makeExeSpec(dir, exists)
    if (exeSpec) return { ...exeSpec, source: 'common-path' }
  }
  for (const dir of commonDirs) {
    const cmdSpec = makeCmdSpec(dir, exists)
    if (cmdSpec) return { ...cmdSpec, source: 'common-cmd' }
  }

  // 2. 注册表卸载项（需要 spawn reg.exe，只在常见目录没命中时查）
  if (platform === 'win32') {
    let regDirs = []
    try { regDirs = queryRegistry() || [] } catch { regDirs = [] }
    for (const dir of regDirs) {
      const exeSpec = makeExeSpec(dir, exists)
      if (exeSpec) return { ...exeSpec, source: 'registry' }
    }
    for (const dir of regDirs) {
      const cmdSpec = makeCmdSpec(dir, exists)
      if (cmdSpec) return { ...cmdSpec, source: 'registry-cmd' }
    }
  }

  // 3. PATH 上的 dsh（覆盖 macOS / Linux / npm 版 dsh）
  const onPath = findOnPath('dsh', { env, exists, platform })
  if (onPath) {
    const shell = /\.(cmd|bat)$/i.test(onPath)
    return { kind: shell ? 'shell' : 'exe', command: onPath, prefixArgs: [], env: {}, source: 'path' }
  }

  return { kind: null, command: null, prefixArgs: [], env: {}, source: 'not-found' }
}

function buildHeadlessArgs({ profile = 'headless', task, sessionId, permissionMode, approvalPolicy, addDir, patch, kind = 'exe' }) {
  const args = ['--profile', profile]
  for (const p of patch || []) args.push('--patch', p)
  args.push('--json')
  if (sessionId) args.push('--session-id', sessionId)
  if (permissionMode) args.push('--permission-mode', permissionMode)
  if (approvalPolicy) args.push('--approval-policy', approvalPolicy)
  for (const dir of addDir || []) args.push('--add-dir', dir)
  const taskVia = kind === 'shell' ? 'stdin' : 'argv'
  if (taskVia === 'stdin') {
    args.push('-')
  } else {
    // 实测 dsh（Commander）支持 --：不加时以 - 开头的任务会被当成 unknown option
    args.push('--', task)
  }
  if (kind === 'shell') assertShellSafeArgs(args)
  return { args, taskVia }
}

function assertShellSafeArgs(args) {
  for (const a of args) {
    if (CMD_META_RE.test(String(a))) {
      const err = new Error('shell 规格（.cmd）的参数含命令行特殊字符，无法安全传递: ' + a)
      err.code = 'INVALID_ARGUMENT'
      throw err
    }
  }
}

// 为 shell 规格（.cmd/.bat）构造显式 cmd.exe 调用，替代 Node shell:true 的无引号拼接
function buildSpawnTarget(spec, args) {
  const fullArgs = [...spec.prefixArgs, ...args]
  if (spec.kind !== 'shell') {
    return { file: spec.command, args: fullArgs, options: { shell: false } }
  }
  assertShellSafeArgs(fullArgs)
  const quoteToken = t => '"' + String(t).replace(/"/g, '') + '"'
  const line = [spec.command, ...fullArgs].map(quoteToken).join(' ')
  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', '"' + line + '"'], options: { shell: false, windowsVerbatimArguments: true } }
}

function runDshAsync(spec, args, { cwd, timeoutMs = 60000, input, maxCaptureBytes = MAX_CAPTURE_BYTES } = {}) {
  return new Promise(resolve => {
    let target
    try {
      target = buildSpawnTarget(spec, args)
    } catch (err) {
      resolve({ stdout: '', stderr: '', exitCode: 1, timedOut: false, spawnError: null, argError: String(err && err.message || err), argErrorCode: err && err.code })
      return
    }
    let child
    try {
      child = spawn(target.file, target.args, {
        cwd,
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
        windowsVerbatimArguments: Boolean(target.options.windowsVerbatimArguments),
        detached: process.platform !== 'win32',
        env: { ...process.env, ...(spec.env || {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      resolve({ stdout: '', stderr: '', exitCode: 1, timedOut: false, spawnError: String(err && err.message || err) })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let spawnErr = null

    if (child.stdout) child.stdout.setEncoding('utf8')
    if (child.stderr) child.stderr.setEncoding('utf8')
    // 用字节计数器累计输出上限，避免每个 chunk 都对整串 byteLength（O(n²)）
    const cap = Math.max(1, Number(maxCaptureBytes) || MAX_CAPTURE_BYTES)
    let stdoutBytes = 0
    let stderrBytes = 0
    const appendCapped = (current, used, chunk) => {
      if (used >= cap) return [current, used]
      const remaining = cap - used
      const chunkBytes = Buffer.byteLength(chunk, 'utf8')
      if (chunkBytes <= remaining) return [current + chunk, used + chunkBytes]
      const piece = headUtf8(chunk, remaining)
      return [current + piece, used + Buffer.byteLength(piece, 'utf8')]
    }
    if (child.stdout) child.stdout.on('data', d => {
      const [next, used] = appendCapped(stdout, stdoutBytes, d)
      stdout = next
      stdoutBytes = used
    })
    if (child.stderr) child.stderr.on('data', d => {
      const [next, used] = appendCapped(stderr, stderrBytes, d)
      stderr = next
      stderrBytes = used
    })
    if (child.stdin) {
      child.stdin.on('error', () => {})
      if (input !== undefined && input !== null) child.stdin.write(input)
      child.stdin.end()
    }

    const timer = timeoutMs && timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 15000 })
        } else {
          try { process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} }
        }
      }, timeoutMs)
      : null

    function done(payload) {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(payload)
    }

    child.on('error', err => {
      spawnErr = String(err && err.message || err)
      done({ stdout, stderr, exitCode: 1, timedOut, spawnError: spawnErr })
    })
    child.on('close', code => {
      done({ stdout, stderr, exitCode: code === null ? 1 : code, timedOut, spawnError: spawnErr })
    })
  })
}

async function detectCapabilities(spec) {
  if (!spec || !spec.command) return { launcher: [], headless: [], web: [], plugin: [] }
  // 并行探测四段 help，避免 doctor 串行等 4 个进程
  const [launcher, headless, web, plugin] = await Promise.all([
    runDshAsync(spec, ['--help'], { timeoutMs: 60000 }),
    runDshAsync(spec, ['--profile', 'headless', '--help'], { timeoutMs: 60000 }),
    runDshAsync(spec, ['--profile', 'web', '--help'], { timeoutMs: 60000 }),
    runDshAsync(spec, ['plugin', '--help'], { timeoutMs: 60000 }),
  ])
  const cap = { launcher: [], headless: [], web: [], plugin: [] }
  const scan = (out, names, into) => {
    for (const n of names) if (out.includes(n)) into.push(n)
  }
  scan(launcher.stdout + launcher.stderr, ['--profile', '--patch', '--dump-config', '--dump-config-schema', '--dump-default-config'], cap.launcher)
  scan(headless.stdout + headless.stderr, ['--json', '--session-id', '--permission-mode', '--approval-policy', '--add-dir'], cap.headless)
  scan(web.stdout + web.stderr, ['--port', '--host', '--no-open', '--public-url', '--trusted-host', '--tls-cert', '--tls-key'], cap.web)
  scan(plugin.stdout + plugin.stderr, ['--profile', 'allow-version', 'revoke-version', 'version-exemptions'], cap.plugin)
  return cap
}

module.exports = {
  TESTED_VERSION, resolveLaunchSpec, buildHeadlessArgs, runDshAsync, detectCapabilities,
  buildSpawnTarget, isValidName, assertShellSafeArgs,
}
