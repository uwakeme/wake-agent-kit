'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { headUtf8 } = require('./paths')

const MAX_EVENT_BYTES = 4096
const summaryCache = new Map()

function eventsFile(dir) { return path.join(dir, 'events.ndjson') }

function appendEvent(dir, record) {
  fs.appendFileSync(eventsFile(dir), JSON.stringify(record) + '\n')
}

function readEvents(dir, { fromSeq = 0, limit = 50, types = null } = {}) {
  const file = eventsFile(dir)
  if (!fs.existsSync(file)) return { events: [], nextSeq: fromSeq, total: 0 }
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
  const events = []
  let total = 0
  for (const line of lines) {
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    total += 1
    if (typeof rec.seq !== 'number' || rec.seq < fromSeq) continue
    if (types && (!rec.event || !types.includes(rec.event.type))) continue
    if (events.length < limit) events.push(rec)
  }
  return { events, nextSeq: events.length ? events[events.length - 1].seq + 1 : fromSeq, total }
}

// 只读文件末尾，避免每次轮询把整个日志读进内存
function readTailLines(file, maxBytes = 512 * 1024) {
  if (!fs.existsSync(file)) return []
  let fd
  try {
    const size = fs.statSync(file).size
    if (size === 0) return []
    const start = Math.max(0, size - maxBytes)
    const len = size - start
    const buf = Buffer.alloc(len)
    fd = fs.openSync(file, 'r')
    fs.readSync(fd, buf, 0, len, start)
    let text = buf.toString('utf8')
    // 起始不在行首时丢掉第一行残缺内容
    if (start > 0) {
      const nl = text.indexOf('\n')
      text = nl >= 0 ? text.slice(nl + 1) : ''
    }
    return text.split('\n').filter(l => l.trim())
  } catch { return [] } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
  }
}

function readLastText(file, maxBytes) {
  if (!fs.existsSync(file)) return ''
  let fd
  try {
    const size = fs.statSync(file).size
    if (size === 0) return ''
    const start = Math.max(0, size - maxBytes)
    const len = size - start
    const buf = Buffer.alloc(len)
    fd = fs.openSync(file, 'r')
    fs.readSync(fd, buf, 0, len, start)
    return buf.toString('utf8')
  } catch { return '' } finally {
    if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
  }
}

function readTailRecords(dir, count = 5) {
  if (count <= 0) return []
  // 单条可能被截到 4 KiB，多留一些窗口确保凑够 count 条
  const windowBytes = Math.max(64 * 1024, count * 24 * 1024)
  const out = []
  for (const line of readTailLines(eventsFile(dir), windowBytes)) {
    try { out.push(JSON.parse(line)) } catch { /* 尾部可能正在写入半行，跳过 */ }
  }
  return out.slice(-count)
}

// 按字节截断到 maxBytes 以内（不是字符数），中文/emoji 不产生 U+FFFD
function shrinkRecord(rec, maxBytes = MAX_EVENT_BYTES) {
  const full = JSON.stringify(rec)
  if (Buffer.byteLength(full) <= maxBytes) return { record: rec, truncated: false }
  const type = rec && rec.event && rec.event.type ? rec.event.type : (rec && rec.raw !== undefined ? 'raw' : 'unknown')
  const source = rec && rec.raw !== undefined ? String(rec.raw) : full
  let budget = Math.max(256, maxBytes - 512)
  for (let i = 0; i < 30; i++) {
    const record = {
      seq: rec && rec.seq, at: rec && rec.at, truncated: true,
      event: { type, truncated: true, preview: headUtf8(source, budget) },
    }
    if (Buffer.byteLength(JSON.stringify(record)) <= maxBytes) return { record, truncated: true }
    budget = Math.floor(budget * 0.75)
  }
  return {
    record: { seq: rec && rec.seq, at: rec && rec.at, truncated: true, event: { type, truncated: true, preview: '' } },
    truncated: true,
  }
}

function summarize(dir) {
  const file = eventsFile(dir)
  let stat = null
  try { stat = fs.statSync(file) } catch { stat = null }
  const key = dir
  const cached = summaryCache.get(key)
  if (stat && cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
    return cached.value
  }

  const { events } = readEvents(dir, { fromSeq: 0, limit: Number.MAX_SAFE_INTEGER })
  const counts = { events: events.length, toolCalls: 0, toolErrors: 0, steps: 0, turns: 0 }
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, stepsWithUsage: 0, stepsWithoutUsage: 0 }
  const turnIds = new Set()
  let sessionId = null
  let cwd = null
  let lastPhase = null
  let truncatedSeen = false
  let final = { present: false, reason: null, text: '' }
  let error = null
  for (const rec of events) {
    if (rec.raw !== undefined) continue
    const e = rec.event
    if (!e) continue
    if (e.truncated === true) truncatedSeen = true
    if (e.type === 'session') { sessionId = e.sessionId || sessionId; cwd = e.cwd || cwd; continue }
    if (e.type === 'status') {
      lastPhase = e.phase
      if (typeof e.turn === 'number') turnIds.add(e.turn)
      if (e.phase === 'step_end') {
        counts.steps += 1
        if (e.usage) {
          usage.stepsWithUsage += 1
          usage.inputTokens += e.usage.inputTokens || 0
          usage.outputTokens += e.usage.outputTokens || 0
          usage.cacheReadTokens += e.usage.cacheReadTokens || 0
          usage.cacheWriteTokens += e.usage.cacheWriteTokens || 0
        } else { usage.stepsWithoutUsage += 1 }
      }
      continue
    }
    if (e.type === 'tool_call') { counts.toolCalls += 1; continue }
    if (e.type === 'tool_result') { if (e.status === 'error') counts.toolErrors += 1; continue }
    if (e.type === 'final') { final = { present: true, reason: e.reason ?? null, text: e.text || '' }; continue }
    if (e.type === 'error') { error = e.message || '未知错误'; continue }
  }
  counts.turns = turnIds.size
  const value = { sessionId, cwd, counts, usage, lastPhase, truncatedSeen, final, error }
  if (summaryCache.size >= 200) summaryCache.delete(summaryCache.keys().next().value)
  summaryCache.set(key, { size: stat ? stat.size : -1, mtimeMs: stat ? stat.mtimeMs : -1, value })
  return value
}

module.exports = {
  eventsFile, appendEvent, readEvents, summarize,
  readTailRecords, readLastText, shrinkRecord, MAX_EVENT_BYTES,
}
