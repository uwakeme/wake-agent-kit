'use strict'
// 泵进程：node lib/pump.js <runDir>
// 读 launch.json 拉起 dsh，把 stdout 逐行解析成事件日志，stderr 原样落盘，结束时写 exit.json。
// 它与 MCP 服务解耦：Windows 下由 Start-Process 脱离 PPID 链启动，MCP 被 taskkill /T 时仍能继续写事件。
const fs = require('node:fs')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { appendEvent } = require('./events')
const { buildSpawnTarget } = require('./dsh')

const runDir = process.argv[2]
if (!runDir) {
  process.stderr.write('pump: 缺少 run 目录参数\n')
  process.exit(2)
}

function logPumpError(err) {
  try {
    const line = '[' + new Date().toISOString() + '] ' + String(err && err.stack || err && err.message || err) + '\n'
    fs.appendFileSync(path.join(runDir, 'pump-error.log'), line)
  } catch { /* 兜底日志本身失败不再抛出 */ }
}

function hasTimeoutFlag() {
  try { return fs.existsSync(path.join(runDir, 'timeout.flag')) } catch { return false }
}

function writeExit(payload) {
  try {
    let existing = null
    try { existing = JSON.parse(fs.readFileSync(path.join(runDir, 'exit.json'), 'utf8')) } catch { existing = null }
    const out = { ...payload }
    if ((existing && existing.cancelled) || (out.cancelled) || hasTimeoutFlag()) out.cancelled = true
    if ((existing && existing.timedOut) || out.timedOut || hasTimeoutFlag()) out.timedOut = true
    if (hasTimeoutFlag()) out.cancelled = true
    fs.writeFileSync(path.join(runDir, 'exit.json'), JSON.stringify(out))
  } catch (err) { logPumpError(err) }
}

function killChildTree(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 })
  } else {
    try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch {} }
  }
}

let timer = null

function main() {
  const launch = JSON.parse(fs.readFileSync(path.join(runDir, 'launch.json'), 'utf8'))
  const spec = launch.spec
  const target = buildSpawnTarget(spec, launch.args)

  const child = spawn(target.file, target.args, {
    cwd: launch.cwd,
    env: { ...process.env, ...(spec.env || {}) },
    detached: process.platform !== 'win32',
    windowsHide: true,
    shell: false,
    windowsVerbatimArguments: Boolean(target.options.windowsVerbatimArguments),
    stdio: [launch.taskVia === 'stdin' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })

  try {
    if (child.pid) fs.writeFileSync(path.join(runDir, 'child.pid'), String(child.pid))
  } catch (err) { logPumpError(err) }

  if (launch.timeoutMs && Number(launch.timeoutMs) > 0) {
    timer = setTimeout(() => {
      try { fs.writeFileSync(path.join(runDir, 'timeout.flag'), String(Date.now())) } catch {}
      killChildTree(child.pid)
      writeExit({ exitCode: 1, signal: 'SIGTERM', endedAt: Date.now(), cancelled: true, timedOut: true })
    }, Number(launch.timeoutMs))
    timer.unref()
  }

  if (launch.taskVia === 'stdin' && child.stdin) {
    child.stdin.on('error', () => {})
    child.stdin.write(launch.task)
    child.stdin.end()
  }

  let seq = 0
  let buffer = ''
  let finished = false

  function recordLine(line) {
    try {
      appendEvent(runDir, { seq, at: Date.now(), event: JSON.parse(line) })
    } catch {
      try { appendEvent(runDir, { seq, at: Date.now(), raw: line }) } catch (e) { logPumpError(e) }
    }
    seq += 1
  }

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    let i
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i)
      buffer = buffer.slice(i + 1)
      if (!line.trim()) continue
      recordLine(line)
    }
  })

  const stderrLog = fs.createWriteStream(path.join(runDir, 'stderr.log'), { flags: 'a' })
  stderrLog.on('error', err => logPumpError(err))
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    try { stderrLog.write(chunk) } catch (e) { logPumpError(e) }
  })

  function finish(payload) {
    if (finished) return
    finished = true
    if (timer) clearTimeout(timer)
    writeExit(payload)
    try { stderrLog.end(() => process.exit(0)) } catch { process.exit(0) }
    // 兜底：stderrLog 卡在挂起写入时最多再等 2 秒
    setTimeout(() => process.exit(0), 2000).unref()
  }

  child.on('error', err => {
    try {
      appendEvent(runDir, { seq, at: Date.now(), event: { type: 'error', message: String(err && err.message || err) } })
      seq += 1
    } catch (e) { logPumpError(e) }
    finish({ exitCode: 1, signal: null, endedAt: Date.now(), spawnError: String(err && err.message || err) })
  })

  child.on('close', (code, signal) => {
    if (finished) return
    if (buffer.trim()) { recordLine(buffer); buffer = '' }
    finish({ exitCode: code === null ? 1 : code, signal: signal || null, endedAt: Date.now() })
  })
}

process.on('uncaughtException', err => {
  logPumpError(err)
  writeExit({ exitCode: 1, signal: null, endedAt: Date.now(), pumpError: String(err && err.message || err) })
  process.exit(1)
})

try {
  main()
} catch (err) {
  logPumpError(err)
  writeExit({ exitCode: 1, signal: null, endedAt: Date.now(), pumpError: String(err && err.message || err) })
  process.exit(1)
}
