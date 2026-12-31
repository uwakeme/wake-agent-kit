import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { readEvents, summarize } = require('../lib/events.js')
const { listRuns } = require('../lib/runs.js')

const tmpDirs = new Set()
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-operator-test-'))
  tmpDirs.add(d)
  return d
}
process.on('exit', () => {
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }
})

test("事件按 seq 落盘并能按类型过滤", () => {
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, 'events.ndjson'), [
    JSON.stringify({ seq: 0, at: 1, event: { type: 'session', sessionId: 'session-1', cwd: 'D:/w' } }),
    JSON.stringify({ seq: 1, at: 2, event: { type: 'status', phase: 'turn_start', turn: 1 } }),
    JSON.stringify({ seq: 2, at: 3, event: { type: 'tool_call', callId: 'c1', tool: 'read', input: {} } }),
    JSON.stringify({ seq: 3, at: 4, raw: 'not json' }),
  ].join('\n') + '\n')
  const all = readEvents(dir, { fromSeq: 0, limit: 100 })
  assert.equal(all.total, 4)
  assert.equal(all.events[0].event.type, 'session')
  const calls = readEvents(dir, { fromSeq: 0, limit: 100, types: ['tool_call'] })
  assert.equal(calls.events.length, 1)
  assert.equal(calls.events[0].event.tool, 'read')
  const paged = readEvents(dir, { fromSeq: 2, limit: 1 })
  assert.equal(paged.events.length, 1)
  assert.equal(paged.events[0].seq, 2)
  assert.equal(paged.nextSeq, 3)
})

test("摘要能取出 sessionId、工具计数与 final", () => {
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, 'events.ndjson'), [
    JSON.stringify({ seq: 0, at: 1, event: { type: 'session', sessionId: 'session-9', cwd: 'D:/w' } }),
    JSON.stringify({ seq: 1, at: 2, event: { type: 'tool_call', callId: 'c1', tool: 'read', input: {} } }),
    JSON.stringify({ seq: 2, at: 3, event: { type: 'tool_result', callId: 'c1', status: 'error', result: 'boom' } }),
    JSON.stringify({ seq: 3, at: 4, event: { type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 5 } } }),
    JSON.stringify({ seq: 4, at: 5, event: { type: 'final', sessionId: 'session-9', reason: { kind: 'completed' }, text: 'done' } }),
  ].join('\n') + '\n')
  const s = summarize(dir)
  assert.equal(s.sessionId, 'session-9')
  assert.equal(s.counts.toolCalls, 1)
  assert.equal(s.counts.toolErrors, 1)
  assert.equal(s.counts.turns, 1)
  assert.equal(s.usage.inputTokens, 10)
  assert.equal(s.usage.outputTokens, 5)
  assert.equal(s.final.present, true)
  assert.equal(s.final.reason.kind, 'completed')
  assert.equal(s.final.text, 'done')
})

test("列表把目录里的 run 都列出来", () => {
  const state = tmpDir()
  const dir = path.join(state, 'runs', 'run-x')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ runId: 'run-x', cwd: 'D:/w', startedAt: 1, taskPreview: 'hi' }))
  const runs = listRuns(state, { includeFinished: true, limit: 10 })
  assert.equal(runs.runs.length, 1)
  assert.equal(runs.runs[0].runId, 'run-x')
})
