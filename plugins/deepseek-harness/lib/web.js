'use strict'
const fs = require('node:fs')
const path = require('node:path')
const net = require('node:net')
const http = require('node:http')
const https = require('node:https')
const { launchDetached, safeKillTree, pidAlive } = require('./proc')
const { assertShellSafeArgs } = require('./dsh')

const WEB_ID_RE = /^web-[A-Za-z0-9-]+$/

// dsh 要求 --host 是本机某个具体 IPv4/IPv6 字面量，通配地址会被拒
function isConcreteHost(host) {
  if (typeof host !== 'string' || !host.trim()) return false
  const h = host.trim().replace(/^\[/, '').replace(/\]$/, '')
  if (net.isIP(h) === 0) return false
  if (h === '0.0.0.0' || h === '::' || h === '::0' || h === '0:0:0:0:0:0:0:0') return false
  return true
}

function buildWebArgs({ profile = 'web', port, host, open = false, publicUrl, trustedHost = [], tlsCert, tlsKey } = {}) {
  const args = ['--profile', profile]
  if (host) args.push('--host', host)
  if (port !== undefined && port !== null) args.push('--port', String(port))
  if (!open) args.push('--no-open')
  if (publicUrl) args.push('--public-url', publicUrl)
  for (const t of trustedHost) args.push('--trusted-host', t)
  if (tlsCert && tlsKey) args.push('--tls-cert', tlsCert, '--tls-key', tlsKey)
  return { args }
}

function stripBrackets(h) {
  return String(h || '').replace(/^\[/, '').replace(/\]$/, '')
}

function parseWebUrl(text) {
  const m = String(text).match(/https?:\/\/[^\s'"]+/)
  return m ? m[0] : null
}

// 从日志里挑出 Web UI 的真实监听地址：要求显式端口，优先本机回环地址和 serving/listening 行，
// 避免抓到 MCP 端点或文档链接这类无关 URL
function pickWebTarget(text, preferredHost = null) {
  const lines = String(text || '').split(/\r?\n/)
  const candidates = []
  for (const line of lines) {
    const matches = line.match(/https?:\/\/[^\s'"<>]+/g)
    if (!matches) continue
    for (const raw of matches) {
      let u
      try { u = new URL(raw) } catch { continue }
      if (!u.port) continue // 无显式端口的多为普通网页链接
      const host = stripBrackets(u.hostname)
      let score = 0
      if (host === '127.0.0.1' || host === 'localhost' || host === '::1') score += 3
      if (preferredHost && host.toLowerCase() === String(preferredHost).toLowerCase()) score += 3
      if (/serving|listening|ready|started/i.test(line)) score += 2
      if (/api|models|github|docs/i.test(line)) score -= 2
      candidates.push({ score, target: { url: raw, host, port: Number(u.port), https: u.protocol === 'https:' } })
    }
  }
  if (!candidates.length) return null
  candidates.sort((a, b) => b.score - a.score)
  return candidates[0].target
}

// dsh 打印的 Web UI 地址可能带访问令牌：回显与登记一律打码，完整地址只留在 dsh 自己的日志里
const TOKEN_PARAM_RE = /([?&](?:token|access_token|api_key|apikey|key)=)[^&\s'"]+/gi

function redactUrl(url) {
  if (!url) return { url: null, redacted: false }
  const out = String(url).replace(TOKEN_PARAM_RE, '$1***')
  return { url: out, redacted: out !== String(url) }
}

function probeHttp(host, port, timeoutMs = 2000, useHttps = false) {
  return new Promise(resolve => {
    const mod = useHttps ? https : http
    const options = {
      host: stripBrackets(host) || '127.0.0.1', port, path: '/', timeout: timeoutMs,
      // 自签证书也要能拿到 HTTP 状态码（任何 HTTP 响应都算就绪）
      ...(useHttps ? { rejectUnauthorized: false } : {}),
    }
    const req = mod.get(options, res => {
      res.resume()
      resolve({ ok: true, status: res.statusCode })
    })
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, status: null }) })
    req.on('error', () => resolve({ ok: false, status: null }))
  })
}

function waitPort(host, port, deadline) {
  return new Promise(resolve => {
    const attempt = () => {
      if (Date.now() > deadline) { resolve(false); return }
      const socket = net.connect({ host: stripBrackets(host) || '127.0.0.1', port })
      // 单次连接超时：防止防火墙静默丢包把 socket 卡在 deadline 之后
      socket.setTimeout(Math.max(500, Math.min(2000, deadline - Date.now())))
      const retry = () => {
        socket.destroy()
        if (Date.now() > deadline) resolve(false)
        else setTimeout(attempt, 300)
      }
      socket.on('connect', () => { socket.destroy(); resolve(true) })
      socket.on('timeout', retry)
      socket.on('error', retry)
    }
    attempt()
  })
}

function readLog(logPath, maxChars = 200000) {
  try {
    const text = fs.readFileSync(logPath, 'utf8')
    return text.length > maxChars ? text.slice(-maxChars) : text
  } catch { return '' }
}

function webDir(stateDir) { return path.join(stateDir, 'web') }

function saveWeb(stateDir, instance) {
  const dir = webDir(stateDir)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, instance.id + '.json'), JSON.stringify(instance))
  return instance
}

async function startWeb({ spec, stateDir, port, host, open = false, publicUrl, trustedHost = [], tlsCert, tlsKey, profile = 'web', cwd }) {
  const id = 'web-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6)
  const dir = webDir(stateDir)
  const built = buildWebArgs({ profile, port, host, open, publicUrl, trustedHost, tlsCert, tlsKey })
  // shell 规格（.cmd）的参数会经 cmd.exe 拼接，先在这里校验元字符：失败直接抛 INVALID_ARGUMENT，
  // 不要等到 web-runner 里才炸（那样日志是空的，用户只看到启动未就绪）
  if (spec.kind === 'shell') assertShellSafeArgs([...(spec.prefixArgs || []), ...built.args])
  fs.mkdirSync(dir, { recursive: true })
  const logPath = path.join(dir, id + '.log')
  const stderrPath = logPath // stdout 与 stderr 合并写进同一个日志文件
  const pidPath = path.join(dir, id + '.child.pid')
  const launchFile = path.join(dir, id + '.launch.json')
  fs.writeFileSync(launchFile, JSON.stringify({
    spec: { command: spec.command, prefixArgs: spec.prefixArgs, kind: spec.kind, env: spec.env || {} },
    args: built.args, cwd: cwd || process.cwd(), logPath, pidPath,
  }))
  const launched = await launchDetached({
    command: process.execPath,
    args: [path.join(__dirname, 'web-runner.js'), launchFile],
    cwd: cwd || process.cwd(),
    env: {},
    logPath: path.join(dir, id + '.launch.log'),
  })
  const instance = {
    id, pid: launched.pid, host: host || '127.0.0.1', port: port || null,
    url: null, ready: false, startedAt: Date.now(), logPath, stderrPath, argv: built.args,
    command: process.execPath, pidPath, launchPath: launchFile, detached: launched.detached || null,
  }
  return saveWeb(stateDir, instance)
}

// 只认 <id>.json（严格按实例 id 规则），避免把同目录下的 <id>.launch.json 当成实例
const WEB_INSTANCE_FILE_RE = /^web-[A-Za-z0-9-]+\.json$/

function listWeb(stateDir) {
  const dir = webDir(stateDir)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir).filter(n => WEB_INSTANCE_FILE_RE.test(n)).map(n => {
    try {
      const obj = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'))
      return obj && typeof obj.id === 'string' && WEB_ID_RE.test(obj.id) ? obj : null
    } catch { return null }
  }).filter(Boolean)
}

function removeWeb(stateDir, id) {
  if (typeof id !== 'string' || !WEB_ID_RE.test(id)) return false
  const dir = webDir(stateDir)
  let removed = false
  // 连同启动参数文件和子进程 pid 文件一起清理，不留残留
  for (const suffix of ['.json', '.launch.json', '.launch.log', '.child.pid']) {
    try { fs.unlinkSync(path.join(dir, id + suffix)); if (suffix === '.json') removed = true } catch {}
  }
  return removed
}

function childPidOf(instance) {
  if (!instance) return null
  if (instance.pidPath) {
    try { const n = Number(fs.readFileSync(instance.pidPath, 'utf8').trim()); if (n) return n } catch {}
  }
  return null
}

function webAlive(instance) {
  return pidAlive(instance && instance.pid) || pidAlive(childPidOf(instance))
}

async function stopWeb(instance, { verifyTimeoutMs = 2000 } = {}) {
  if (!instance || !instance.pid) return { stopped: false, reason: 'no-pid' }
  const wrapperImage = path.basename(process.execPath).toLowerCase()
  // 子进程映像名从启动时落盘的 launch.json 推导（与 cancelRun 一致），不硬编码某个安装名
  const launchPath = instance.launchPath || (instance.logPath ? path.join(path.dirname(instance.logPath), instance.id + '.launch.json') : null)
  let launch = {}
  if (launchPath) {
    try { launch = JSON.parse(fs.readFileSync(launchPath, 'utf8')) } catch { launch = {} }
  }
  const childImages = ['cmd.exe']
  if (launch.spec && launch.spec.command) childImages.push(path.basename(launch.spec.command).toLowerCase())
  // 先杀 dsh 子进程再杀包装器，防包装器先退导致漏杀
  const cpid = childPidOf(instance)
  const childOut = cpid ? await safeKillTree(cpid, { allowedImages: childImages }) : { killed: false }
  const wrapperOut = await safeKillTree(instance.pid, { allowedImages: [wrapperImage] })
  const deadline = Date.now() + verifyTimeoutMs
  while (Date.now() < deadline) {
    if (!webAlive(instance)) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const alive = webAlive(instance)
  return { stopped: !alive && Boolean(childOut.killed || wrapperOut.killed), stillAlive: alive }
}

module.exports = {
  buildWebArgs, parseWebUrl, pickWebTarget, redactUrl, probeHttp, waitPort, readLog, isConcreteHost,
  startWeb, saveWeb, listWeb, removeWeb, stopWeb, webAlive, WEB_ID_RE,
}
