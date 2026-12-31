'use strict'
// 会话索引：优先读 $DSH_HOME/storages/session_projcache 的投影缓存，缺失时退回会话目录列表。
// 投影缓存是缓存：可能缺失、陈旧、格式随版本变，所以读取全程容错，字段缺失一律按 null 处理，不猜。
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { samePath } = require('./paths')

const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/
const projcacheCache = new Map()

function dshHome(env = process.env) {
  const h = env.DSH_HOME && env.DSH_HOME.trim()
  return h ? path.resolve(h) : path.join(os.homedir(), '.dsh')
}

function projcacheDir(home) { return path.join(home, 'storages', 'session_projcache', 'sessions') }
function sessionsDir(home) { return path.join(home, 'sessions') }

function rowValue(record, name) {
  const row = record && record.rows && record.rows[name]
  return row && Object.prototype.hasOwnProperty.call(row, 'val') ? row.val : undefined
}

function parseProjcache(text, sessionId, { includeOutline = true } = {}) {
  let parsed
  try { parsed = JSON.parse(text) } catch { return null }
  const record = parsed && parsed.record
  if (!record) return null
  const identity = record.identity || {}
  const modelSelection = rowValue(record, 'modelSelection') || {}
  const stats = rowValue(record, 'sessionStats') || {}
  const permissions = rowValue(record, 'permissions') || {}
  const tokenUsage = rowValue(record, 'tokenUsage') || {}
  const listMeta = rowValue(record, 'sessionListMetadata') || {}
  const titleSnapshot = rowValue(record, 'titleSnapshot') || {}
  const subagent = rowValue(record, 'subagent') || {}
  const workingDirectory = rowValue(record, 'workingDirectory')
  const agentPreset = rowValue(record, 'agentPreset')
  const turnOutline = rowValue(record, 'turnOutline')
  // 实测：裸 uuid 的记录里带 subagent.identity；带 session- 前缀的会话两者都指向同一目录
  const isSubagent = !String(sessionId).startsWith('session-') || Boolean(subagent && subagent.identity)
  return {
    sessionId,
    // 续跑以 identity.cwd 为准：workingDirectory 是运行期可变的工作目录（subagent / worktree 会改它）
    cwd: identity.cwd || workingDirectory || null,
    workingDirectory: workingDirectory || null,
    createdAt: identity.createdAt || null,
    lastPromptAt: listMeta.lastPromptAt || null,
    blank: listMeta.blank === undefined ? null : listMeta.blank,
    title: (titleSnapshot && titleSnapshot.title) || rowValue(record, 'title') || null,
    model: (modelSelection.lastUsed && modelSelection.lastUsed.model) || null,
    provider: (modelSelection.lastUsed && modelSelection.lastUsed.provider) || null,
    permissions: { preset: permissions.preset || null, sandbox: permissions.sandbox || null, approval: permissions.approval || null },
    agentPreset: agentPreset === undefined || agentPreset === null ? null : agentPreset,
    stats: { turns: stats.turns || 0, steps: stats.steps || 0 },
    tokens: tokenUsage.totals || null,
    turnOutline: includeOutline ? (turnOutline || null) : null,
    isSubagent,
    subagentLabel: (subagent.identity && subagent.identity.label) || null,
    source: 'projcache',
  }
}

function readProjcacheCached(file, sessionId) {
  let stat
  try { stat = fs.statSync(file) } catch { return null }
  const hit = projcacheCache.get(file)
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.parsed
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return null }
  const parsed = parseProjcache(text, sessionId, { includeOutline: true })
  if (parsed) {
    if (projcacheCache.size >= 500) projcacheCache.delete(projcacheCache.keys().next().value)
    projcacheCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, parsed })
  }
  return parsed
}

function resumeBlockers(session) {
  const blockers = []
  if (!session) return ['会话不存在']
  if (session.agentPreset !== null && session.agentPreset !== undefined && session.agentPreset !== '') {
    blockers.push('该会话记录了 agent preset "' + session.agentPreset + '"，headless 无法接管')
  }
  if (!session.cwd) blockers.push('该会话没有记录工作目录，无法续跑')
  if (session.isSubagent) blockers.push('这是 subagent 会话，不能直接驱动')
  return blockers
}

function makeDirFallbackSession(id, slug) {
  return {
    sessionId: id, cwd: null, workingDirectory: null, workspaceSlug: slug,
    title: null, createdAt: null, lastPromptAt: null, blank: null, model: null, provider: null,
    permissions: {}, agentPreset: null, stats: { turns: 0, steps: 0 }, tokens: null, turnOutline: null,
    isSubagent: !id.startsWith('session-'), subagentLabel: null, source: 'dir',
  }
}

function listSessions({ home, cwd = null, query = null, limit = 50, includeSubagents = false } = {}) {
  const warnings = []
  const sessions = []
  const seen = new Set()
  const dir = projcacheDir(home)
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const file = path.join(dir, name)
      if (!fs.existsSync(file)) continue
      const id = name.replace(/\.json$/, '')
      const parsed = readProjcacheCached(file, id)
      if (!parsed) {
        // 区分读取失败、坏 JSON 与格式不符，警告文案如实对应
        let raw = null
        try { raw = fs.readFileSync(file, 'utf8') } catch { warnings.push('读取投影缓存失败: ' + name); continue }
        try { JSON.parse(raw) } catch { warnings.push('跳过无法解析的投影缓存: ' + name); continue }
        warnings.push('投影缓存格式不符（缺少 record），跳过: ' + name)
        continue
      }
      // 列表场景不带 turnOutline，避免每次序列化大量轮次摘要
      sessions.push({ ...parsed, turnOutline: null })
      seen.add(id)
    }
  }
  const sdir = sessionsDir(home)
  if (fs.existsSync(sdir)) {
    for (const slug of fs.readdirSync(sdir)) {
      const full = path.join(sdir, slug)
      let entries = []
      try { entries = fs.readdirSync(full, { withFileTypes: true }) } catch { continue }
      for (const e of entries) {
        if (!e.isDirectory()) continue
        const id = e.name
        if (seen.has(id)) continue
        sessions.push(makeDirFallbackSession(id, slug))
      }
    }
  }
  let out = sessions
  if (!includeSubagents) out = out.filter(s => !s.isSubagent)
  if (cwd) out = out.filter(s => s.cwd && samePath(s.cwd, cwd))
  if (query) {
    const q = String(query).toLowerCase()
    out = out.filter(s => (s.title || '').toLowerCase().includes(q))
  }
  out.sort((a, b) => (b.lastPromptAt || b.createdAt || 0) - (a.lastPromptAt || a.createdAt || 0))
  return { sessions: out.slice(0, limit), warnings, source: 'projcache+dir' }
}

function getSession(home, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return null
  const file = path.join(projcacheDir(home), sessionId + '.json')
  if (fs.existsSync(file)) {
    const parsed = readProjcacheCached(file, sessionId)
    if (parsed) return { ...parsed, turnOutline: parsed.turnOutline }
  }
  const found = findSessionDir(home, sessionId)
  if (found) return makeDirFallbackSession(sessionId, found.slug)
  return null
}

function findSessionDir(home, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) return null
  const sdir = sessionsDir(home)
  if (!fs.existsSync(sdir)) return null
  for (const slug of fs.readdirSync(sdir)) {
    const candidate = path.join(sdir, slug, sessionId)
    try {
      if (fs.statSync(candidate).isDirectory()) return { slug, dir: candidate }
    } catch { /* 继续找下一个工作区 */ }
  }
  return null
}

function clip(value, maxChars) {
  const s = typeof value === 'string' ? value : (value === undefined || value === null ? '' : JSON.stringify(value))
  return s.length > maxChars ? s.slice(0, maxChars) + '…' : s
}

function outline(session, maxChars = 500) {
  const turns = session && session.turnOutline && Array.isArray(session.turnOutline.turns) ? session.turnOutline.turns : []
  return turns.map(t => ({
    turn: t && t.turn !== undefined ? t.turn : null,
    prompt: clip(t && t.prompt, maxChars),
    response: clip(t && t.response, maxChars),
  }))
}

function listProfiles(home) {
  try {
    return fs.readdirSync(path.join(home, 'profiles'), { withFileTypes: true })
      .filter(e => e.isDirectory() && e.name !== 'node_modules')
      .map(e => e.name)
  } catch { return [] }
}

function headlessPatchRisks(home) {
  const dir = path.join(home, 'profiles', 'headless')
  const hits = []
  function walk(cur, depth) {
    if (depth > 3) return
    let entries = []
    try { entries = fs.readdirSync(cur, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') walk(path.join(cur, e.name), depth + 1)
        continue
      }
      if (!e.isFile() || !/\.ya?ml$/i.test(e.name)) continue
      const full = path.join(cur, e.name)
      let text
      try { text = fs.readFileSync(full, 'utf8') } catch { continue }
      if (text.includes('failOnStartupError')) hits.push(path.relative(dir, full))
    }
  }
  walk(dir, 1)
  return hits
}

module.exports = {
  dshHome, projcacheDir, sessionsDir, parseProjcache, resumeBlockers,
  listSessions, getSession, findSessionDir, outline, listProfiles, headlessPatchRisks,
}
