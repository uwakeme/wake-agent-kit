'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { readEvents, summarize, readTailRecords, readLastText, shrinkRecord } = require('./events')
const { buildHeadlessArgs } = require('./dsh')
const { pidAlive, launchDetached, safeKillTree } = require('./proc')
const { isDirectory, headUtf8, tailUtf8 } = require('./paths')

function stamp() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds())
}

async function createRun({ stateDir, spec, task, cwd, sessionId, permissionMode, approvalPolicy, addDir, patch, profile = 'headless', timeoutMs }) {
  if (!isDirectory(cwd)) {
    const err = new Error('cwd 不存在或不是目录: ' + cwd)
    err.code = 'WORKSPACE_NOT_FOUND'
    throw err
  }
  // 在写 launch 前构造参数：参数非法（如 shell 元字符）时不留下半个目录
  const built = buildHeadlessArgs({ profile, task, sessionId, permissionMode, approvalPolicy, addDir, patch, kind: spec.kind })

  const runId = 'run-' + stamp() + '-' + Math.random().toString(16).slice(2, 8)
  const dir = path.join(stateDir, 'runs', runId)
  fs.mkdirSync(dir, { recursive: true })
  const startedAt = Date.now()
  const normalizedTimeout = timeoutMs && Number(timeoutMs) > 0 ? Number(timeoutMs) : null

  // meta 只写一次（拿到 pump pid 后）；pump 读的是 launch.json，不依赖 meta.json
  fs.writeFileSync(path.join(dir, 'launch.json'), JSON.stringify({
    spec, args: built.args, task, taskVia: built.taskVia, cwd, profile,
    timeoutMs: normalizedTimeout, sessionId: sessionId || null, runId, startedAt,
  }))

  let pumpPid
  let detached
  try {
    const launched = await launchDetached({
      command: process.execPath,
      args: [path.join(__dirname, 'pump.js'), dir],
      cwd,
      env: {},
      logPath: path.join(dir, 'pump-launch.log'),
    })
    pumpPid = launched.pid
    detached = launched.detached || null
  } catch (err) {
    // 启动失败也写 exit.json，避免留下永远处于 running 的假记录
    fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify({
      exitCode: 1, signal: null, endedAt: Date.now(), spawnError: String(err && err.message || err),
    }))
    if (!err.code) err.code = 'SPAWN_FAILED'
    throw err
  }

  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
    runId, cwd, profile, sessionId: sessionId || null, startedAt, pid: pumpPid, timeoutMs: normalizedTimeout,
    taskPreview: String(task).slice(0, 200), taskBytes: Buffer.byteLength(String(task)),
    permissionMode: permissionMode || null, approvalPolicy: approvalPolicy || null,
    addDir: addDir || [], patch: patch || [],
  }))
  return { runId, pid: pumpPid, dir, startedAt, detached }
}

function readMeta(dir) {
  let meta = {}
  let launch = {}
  try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) } catch { meta = {} }
  try { launch = JSON.parse(fs.readFileSync(path.join(dir, 'launch.json'), 'utf8')) } catch { launch = {} }
  // meta 未写完前从 launch 兜底拿 runId / cwd / startedAt
  return {
    runId: meta.runId || launch.runId,
    cwd: meta.cwd || launch.cwd,
    startedAt: meta.startedAt || launch.startedAt,
    taskPreview: meta.taskPreview !== undefined ? meta.taskPreview : (launch.task ? String(launch.task).slice(0, 200) : ''),
    ...meta,
  }
}

function readExit(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'exit.json'), 'utf8')) } catch { return null }
}

function readChildPid(dir) {
  try { return Number(fs.readFileSync(path.join(dir, 'child.pid'), 'utf8').trim()) || null } catch { return null }
}

function runState(dir) {
  const meta = readMeta(dir)
  const exit = readExit(dir)
  if (exit) return (exit.cancelled || exit.timedOut) ? 'cancelled' : (exit.exitCode === 0 ? 'completed' : 'failed')
  return pidAlive(meta.pid) || pidAlive(readChildPid(dir)) ? 'running' : 'unknown'
}

function classifyStderr(text) {
  const diagnostics = []
  const noise = []
  const other = []
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.trim()) continue
    if (line.includes('skipping profile bundle') || line.includes('Exact-version exemption')) noise.push(line)
    else if (line.startsWith('dsh:')) diagnostics.push(line)
    else other.push(line)
  }
  return { diagnostics, noise, other }
}

function runStatus(dir, { tailEvents = 5 } = {}) {
  const meta = readMeta(dir)
  const exit = readExit(dir)
  const summary = summarize(dir)
  const tail = readTailRecords(dir, tailEvents).map(r => shrinkRecord(r).record)
  const stderrTail = tailUtf8(readLastText(path.join(dir, 'stderr.log'), 16 * 1024), 2000)
  const pumpErrTail = tailUtf8(readLastText(path.join(dir, 'pump-error.log'), 16 * 1024), 2000)
  return {
    runId: meta.runId, state: runState(dir), pid: meta.pid || null, childPid: readChildPid(dir),
    exitCode: exit ? exit.exitCode : null,
    startedAt: meta.startedAt, endedAt: exit ? exit.endedAt : null,
    elapsedMs: (exit ? exit.endedAt : Date.now()) - (meta.startedAt || Date.now()),
    cwd: meta.cwd || null, taskPreview: meta.taskPreview || '',
    sessionId: summary.sessionId, counts: summary.counts, usage: summary.usage,
    lastPhase: summary.lastPhase, truncatedSeen: summary.truncatedSeen,
    timedOut: Boolean(exit && exit.timedOut), stale: Boolean(exit && exit.stale),
    final: { present: summary.final.present, reason: summary.final.reason }, error: summary.error,
    tail: { events: tail, stderr: classifyStderr(stderrTail), pumpErrors: pumpErrTail },
  }
}

function runEvents(dir, { fromSeq = 0, limit = 50, types = null } = {}) {
  const { events, nextSeq, total } = readEvents(dir, { fromSeq, limit, types })
  return { events, nextSeq, total }
}

function runResult(dir, { maxBytes = 100000 } = {}) {
  const meta = readMeta(dir)
  const state = runState(dir)
  const summary = summarize(dir)
  if (state === 'running' || state === 'unknown') {
    return {
      runId: meta.runId, state,
      hint: state === 'unknown' ? '进程已不在且没有退出记录，可能被外部终止' : '仍在运行，用 dsh_run_status 看进度',
    }
  }
  const text = summary.final.text || ''
  const bytes = Buffer.byteLength(text)
  const truncated = bytes > maxBytes
  const exit = readExit(dir)
  return {
    runId: meta.runId, state, exitCode: exit ? exit.exitCode : null,
    sessionId: summary.sessionId, reason: summary.final.reason,
    text: truncated ? headUtf8(text, maxBytes) : text,
    textTruncated: truncated, totalBytes: bytes,
    fullTextPath: truncated ? path.join(dir, 'events.ndjson') : null,
    usage: summary.usage, timedOut: Boolean(exit && exit.timedOut), error: summary.error,
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function cancelRun(dir, { timedOut = false, killTree = safeKillTree, verifyTimeoutMs = 2000 } = {}) {
  const meta = readMeta(dir)
  const childPid = readChildPid(dir)
  const launchPath = path.join(dir, 'launch.json')
  let launch = {}
  try { launch = JSON.parse(fs.readFileSync(launchPath, 'utf8')) } catch { launch = {} }

  // 注意：不要在杀进程前先写 cancelled 的 exit.json —— 若终止失败，会把仍在烧额度的 run 误标成已取消。
  // 先杀 dsh 子进程（真正干活的），再杀 pump 进程树；随后异步复查存活情况。
  const pumpImage = path.basename(process.execPath).toLowerCase()
  const childImages = ['cmd.exe']
  if (launch.spec && launch.spec.command) childImages.push(path.basename(launch.spec.command).toLowerCase())

  const childResult = childPid ? await killTree(childPid, { allowedImages: childImages }) : { killed: false }
  const pumpResult = meta.pid ? await killTree(meta.pid, { allowedImages: [pumpImage] }) : { killed: false }

  const isReusedPid = (pid, result) => Boolean(pid) && Boolean(result) && result.reason === 'image-mismatch'
  // PID 存活但映像名不符 ⇒ 已被其他程序复用，不属于本 run：既不杀它，也不让它阻碍按过期记录归档
  const runPidAlive = (pid, result) => Boolean(pid) && pidAlive(pid) && !isReusedPid(pid, result)

  // 短暂异步复查：给进程退出一点时间，并核实目标确实不在后才写 cancelled（不阻塞事件循环）
  const deadline = Date.now() + verifyTimeoutMs
  while (Date.now() < deadline) {
    if (!runPidAlive(meta.pid, pumpResult) && !runPidAlive(childPid, childResult)) break
    await sleep(100)
  }
  const stillAlivePids = []
  if (runPidAlive(childPid, childResult)) stillAlivePids.push(childPid)
  if (runPidAlive(meta.pid, pumpResult)) stillAlivePids.push(meta.pid)

  if (stillAlivePids.length) {
    // 有目标仍然存活：不写 cancelled、不改状态，让调用方看到真实状态并可重试
    return { killed: false, stillAlive: stillAlivePids, child: childResult, pump: pumpResult }
  }

  const stale = isReusedPid(childPid, childResult) || isReusedPid(meta.pid, pumpResult)
  const killed = Boolean(childResult.killed || pumpResult.killed)
  const cur = readExit(dir)
  if (!cur && stale) {
    // 记录里的 PID 已被无关进程复用：原进程早已不在，按过期记录归档（failed + stale:true），不误杀无关进程
    fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify({
      exitCode: 1, signal: null, endedAt: Date.now(), stale: true, timedOut: Boolean(timedOut),
    }))
    return { killed, stale: true, stillAlive: [], child: childResult, pump: pumpResult }
  }

  // 确认全部终止后再落 cancelled 标记（保留 pump 刚写的 exit.json 字段）
  const base = cur || {}
  fs.writeFileSync(path.join(dir, 'exit.json'), JSON.stringify({
    ...base, exitCode: base.exitCode && base.exitCode !== 0 ? base.exitCode : 1,
    signal: base.signal || 'SIGTERM', endedAt: base.endedAt || Date.now(),
    cancelled: true, timedOut: Boolean(timedOut || base.timedOut),
  }))
  return { killed, stale: false, stillAlive: [], child: childResult, pump: pumpResult }
}

function listRuns(stateDir, { includeFinished = true, limit = 50 } = {}) {
  const root = path.join(stateDir, 'runs')
  if (!fs.existsSync(root)) return { runs: [], stateDir }
  const dirs = fs.readdirSync(root).map(name => path.join(root, name))
  const runs = []
  for (const dir of dirs) {
    const meta = readMeta(dir)
    if (!meta.runId) continue
    const state = runState(dir)
    if (!includeFinished && state !== 'running') continue
    const exit = readExit(dir)
    let bytes = 0
    try { bytes = fs.statSync(path.join(dir, 'events.ndjson')).size } catch {}
    runs.push({
      runId: meta.runId, state, cwd: meta.cwd, sessionId: meta.sessionId || null,
      startedAt: meta.startedAt, endedAt: exit ? exit.endedAt : null, exitCode: exit ? exit.exitCode : null,
      taskPreview: meta.taskPreview || '', bytes,
    })
  }
  runs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
  return { runs: runs.slice(0, limit), stateDir }
}

module.exports = {
  createRun, runStatus, runEvents, runResult, cancelRun, listRuns, runState,
  classifyStderr, pidAlive, readMeta, readExit,
}
