'use strict'
// 跨平台进程工具：脱离父进程树的后台启动、存活探测、映像名核对与安全杀树。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

function pidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

function quoteWinArg(s) {
  s = String(s)
  if (s.length && !/[\s"]/.test(s)) return s
  let out = '"'
  let bs = 0
  for (const ch of s) {
    if (ch === '\\') { bs += 1; continue }
    if (ch === '"') { out += '\\'.repeat(bs * 2 + 1) + '"'; bs = 0; continue }
    if (bs) { out += '\\'.repeat(bs); bs = 0 }
    out += ch
  }
  return out + '\\'.repeat(bs * 2) + '"'
}

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'"
}

// 经 PowerShell Start-Process 拉起：PowerShell 启动完立即退出，目标进程的 PPID 指向已退出的 PID，
// 因此宿主用 taskkill /T 杀 MCP 服务时不会连带杀掉 pump 或 dsh Web。
// 异步 spawn 读 PID，不阻塞事件循环；失败由调用方决定是否回退。
function startWithPowerShell({ command, args = [], cwd, env = {}, powershell = 'powershell.exe' }) {
  return new Promise(resolve => {
    // 注意：不能用 Start-Process 的 -RedirectStandardOutput/-RedirectStandardError —— Windows PowerShell 5.1
    // 会挂异步流读取器并让 PowerShell 一直驻留到子进程结束，PPID 链就断不了。
    // 用 -WindowStyle Hidden（新隐藏控制台）让 PowerShell 启动完立即退出；日志由子进程内部写文件。
    const argLine = args.map(quoteWinArg).join(' ')
    const lines = ['$ErrorActionPreference = "Stop"']
    for (const [k, v] of Object.entries(env || {})) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) lines.push('$env:' + k + ' = ' + psQuote(String(v)))
    }
    lines.push(
      '$p = Start-Process -FilePath ' + psQuote(command) +
      ' -ArgumentList ' + psQuote(argLine) +
      ' -WorkingDirectory ' + psQuote(cwd) +
      ' -WindowStyle Hidden -PassThru',
      'Write-Output $p.Id',
    )
    const b64 = Buffer.from(lines.join('; '), 'utf16le').toString('base64')
    let child
    try {
      child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (err) {
      resolve({ ok: false, message: String(err && err.message || err) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer = null
    const finish = r => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(r)
    }
    timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish({ ok: false, message: 'PowerShell 启动器超时（20000 毫秒）' })
    }, 20000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', err => finish({ ok: false, message: String(err && err.message || err) }))
    child.on('close', status => {
      const pid = Number(String(stdout || '').trim().split(/\r?\n/).filter(Boolean).pop())
      if (status === 0 && Number.isInteger(pid) && pid > 0) {
        finish({ ok: true, pid })
        return
      }
      const msg = String(stderr || stdout || '').trim().slice(0, 400) || '未返回 PID'
      finish({ ok: false, message: msg })
    })
  })
}

// 直接 detached 启动（POSIX 的常规路径，以及 Windows 上 PowerShell 不可用时的回退路径）。
// stdout/stderr 重定向到调用方给定的日志文件（没有就丢弃），避免写宿主 stdio。
function spawnDetachedDirect({ command, args = [], cwd, env = {}, logPath }) {
  return new Promise((resolve, reject) => {
    let outFd = null
    if (logPath) {
      try { outFd = fs.openSync(logPath, 'a') } catch { outFd = null }
    }
    let child
    try {
      child = spawn(command, args, {
        cwd, detached: true, windowsHide: true,
        env: { ...process.env, ...env },
        stdio: outFd === null ? 'ignore' : ['ignore', outFd, outFd],
      })
    } catch (err) {
      if (outFd !== null) { try { fs.closeSync(outFd) } catch {} }
      const e = new Error('后台启动失败: ' + String(err && err.message || err))
      e.code = 'SPAWN_FAILED'
      reject(e)
      return
    }
    if (outFd !== null) { try { fs.closeSync(outFd) } catch {} }
    let settled = false
    child.once('spawn', () => {
      if (settled) return
      settled = true
      child.unref()
      resolve({ pid: child.pid })
    })
    child.once('error', err => {
      if (settled) return
      settled = true
      const e = new Error('后台启动失败: ' + String(err && err.message || err))
      e.code = 'SPAWN_FAILED'
      reject(e)
    })
  })
}

/**
 * 后台启动一个脱离调用者进程树的进程。
 * Windows 下优先经 PowerShell Start-Process 拉起（PowerShell 不可用或被策略拦住时回退到 detached 直接启动，
 * 返回 detached:'fallback' 标记树杀保护降级）；POSIX 下用 detached:true 开新会话。
 */
async function launchDetached({ command, args = [], cwd, env = {}, logPath, powershell = 'powershell.exe' }) {
  if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    const err = new Error('cwd 不存在或不是目录: ' + cwd)
    err.code = 'WORKSPACE_NOT_FOUND'
    throw err
  }

  if (process.platform === 'win32') {
    const r = await startWithPowerShell({ command, args, cwd, env, powershell })
    if (r.ok) return { pid: r.pid, detached: 'start-process' }
    try {
      const fallback = await spawnDetachedDirect({ command, args, cwd, env, logPath })
      return {
        pid: fallback.pid,
        detached: 'fallback',
        warning: 'PowerShell 启动器不可用（' + r.message + '），已回退到 detached 直接启动，宿主树杀时可能连带终止',
      }
    } catch (err) {
      const e = new Error('后台启动失败: PowerShell: ' + r.message + '；直接启动: ' + String(err && err.message || err))
      e.code = 'SPAWN_FAILED'
      throw e
    }
  }

  const effectiveLog = logPath || path.join(os.tmpdir(), 'dsh-launch-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6) + '.log')
  const direct = await spawnDetachedDirect({ command, args, cwd, env, logPath: effectiveLog })
  return { pid: direct.pid, detached: 'setsid' }
}

// 异步跑一个短命令（tasklist / ps / taskkill），不阻塞事件循环
function runCommand(file, args, { timeoutMs = 15000 } = {}) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) {
      resolve({ stdout: '', stderr: String(err && err.message || err), exitCode: null, error: String(err && err.message || err) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer = null
    const finish = r => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(r)
    }
    timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish({ stdout, stderr, exitCode: null, timedOut: true })
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('error', err => finish({ stdout, stderr, exitCode: null, error: String(err && err.message || err) }))
    child.on('close', code => finish({ stdout, stderr, exitCode: code }))
  })
}

// 查询进程映像名（用于杀进程前核对身份，避免 PID 复用误杀无关程序）
async function getImageName(pid) {
  if (!pidAlive(pid)) return null
  if (process.platform === 'win32') {
    const r = await runCommand('tasklist', ['/FI', 'PID eq ' + pid, '/FO', 'CSV', '/NH'], { timeoutMs: 5000 })
    const m = String(r.stdout || '').match(/^"([^"]+)",\s*"?(\d+)"?/m)
    if (!m || Number(m[2]) !== Number(pid)) return null
    return m[1].toLowerCase()
  }
  const r = await runCommand('ps', ['-p', String(pid), '-o', 'comm='], { timeoutMs: 5000 })
  const s = String(r.stdout || '').trim()
  return s ? path.basename(s).toLowerCase() : null
}

/**
 * 杀一棵进程树：先确认进程存活，再核对映像名白名单。
 * 目标不存在时返回 killed:false 且不执行 taskkill；映像名不匹配（PID 复用）时拒绝杀；
 * 映像名核对不到（tasklist/ps 失败或输出异常）时 fail-closed 同样拒绝杀。
 * 全流程异步（tasklist/ps/taskkill 走 spawn + await），不阻塞事件循环。
 */
async function safeKillTree(pid, { allowedImages = null, getImage = getImageName } = {}) {
  if (!pid || typeof pid !== 'number') return { killed: false, reason: 'no-pid' }
  if (!pidAlive(pid)) return { killed: false, reason: 'not-running' }
  if (allowedImages && allowedImages.length) {
    const allow = allowedImages.map(s => String(s).toLowerCase())
    const img = await getImage(pid)
    if (!img) return { killed: false, reason: 'image-unverified' }
    if (!allow.includes(img)) {
      return { killed: false, reason: 'image-mismatch', imageName: img }
    }
  }
  if (process.platform === 'win32') {
    const r = await runCommand('taskkill', ['/PID', String(pid), '/T', '/F'], { timeoutMs: 15000 })
    // 仅当 taskkill 成功且复查进程已不在（或恰好自己退出了）才算终止成功；失败绝不谎报 killed
    const gone = !pidAlive(pid)
    if (r.exitCode === 0 && gone) return { killed: true, exitStatus: r.exitCode }
    if (gone) return { killed: true, exitStatus: r.exitCode }
    return { killed: false, reason: 'kill-failed', exitStatus: r.exitCode }
  }
  try { process.kill(-pid, 'SIGTERM') } catch {
    try { process.kill(pid, 'SIGTERM') } catch (e) { return { killed: false, reason: 'signal-failed', detail: String(e && e.message || e) } }
  }
  return { killed: true }
}

// 纯 JS 在 PATH 里找可执行文件（不 spawn where/which，零开销，测试可注入 exists）
function findOnPath(name, { env = process.env, exists = p => fs.existsSync(p), platform = process.platform } = {}) {
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean)
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext)
      if (exists(candidate)) return candidate
    }
  }
  return null
}

module.exports = { pidAlive, launchDetached, getImageName, safeKillTree, findOnPath, quoteWinArg }
