import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { parseProjcache, resumeBlockers, listSessions, getSession } = require('../lib/sessions.js')

const fixture = fs.readFileSync(new URL('./fixtures/projcache-session.json', import.meta.url), 'utf8')

const tmpDirs = new Set()
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sessions-test-'))
  tmpDirs.add(d)
  return d
}
process.on('exit', () => {
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }
})

test("从投影缓存解析会话字段", () => {
  const s = parseProjcache(fixture, 'session-test')
  assert.equal(s.sessionId, 'session-test')
  assert.equal(s.cwd, 'D:/WorkSpace/article')
  assert.equal(s.title, 'DeepSeek 文章撰写')
  assert.equal(s.agentPreset, 'standard')
  assert.equal(s.permissions.preset, 'workspace-write')
  assert.equal(s.stats.steps, 236)
  assert.equal(s.model, 'deepseek-flash')
})

test("带 agent preset 的会话不能被 headless 续跑", () => {
  const s = parseProjcache(fixture, 'session-test')
  const blockers = resumeBlockers(s)
  assert.equal(blockers.length, 1)
  assert.match(blockers[0], /agent preset/)
})

test("坏 JSON 不抛异常，返回 null", () => {
  assert.equal(parseProjcache('{ broken', 'session-x'), null)
})

test("identity.cwd 优先于 workingDirectory", () => {
  const text = JSON.stringify({
    version: 7,
    record: {
      identity: { formatVersion: 4, createdAt: 1, cwd: 'D:/repo' },
      rows: { workingDirectory: { val: 'C:/temp/eval' } },
    },
  })
  const s = parseProjcache(text, 'session-x')
  assert.equal(s.cwd, 'D:/repo')
  assert.equal(s.workingDirectory, 'C:/temp/eval')
})

test("裸 uuid 且带 subagent 记录时判为 subagent 会话", () => {
  const text = JSON.stringify({
    version: 7,
    record: {
      identity: { cwd: 'D:/repo' },
      rows: { subagent: { val: { identity: { mode: 'continuable', label: 'x' } } } },
    },
  })
  const s = parseProjcache(text, '2318584e-1148-4cc8-a44a-7b3073702f79')
  assert.equal(s.isSubagent, true)
  const blockers = resumeBlockers(s)
  assert.ok(blockers.some(b => /subagent/.test(b)))
})

test("titleSnapshot 优先于 title", () => {
  const text = JSON.stringify({
    version: 7,
    record: {
      identity: { cwd: 'D:/repo' },
      rows: { title: { val: '旧标题' }, titleSnapshot: { val: { title: '新标题' } } },
    },
  })
  assert.equal(parseProjcache(text, 'session-x').title, '新标题')
})

test("字段缺失时按 null 处理不抛错", () => {
  const text = JSON.stringify({ version: 7, record: { identity: {}, rows: {} } })
  const s = parseProjcache(text, 'session-x')
  assert.equal(s.title, null)
  assert.equal(s.model, null)
  assert.equal(s.agentPreset, null)
  assert.equal(s.permissions.preset, null)
  assert.equal(s.stats.steps, 0)
  assert.equal(s.isSubagent, false)
})

test("listSessions 合并投影缓存与目录，默认排除 subagent", () => {
  const home = tmpDir()
  const pc = path.join(home, 'storages', 'session_projcache', 'sessions')
  fs.mkdirSync(pc, { recursive: true })
  fs.mkdirSync(path.join(home, 'sessions', '--D-repo--', 'session-a'), { recursive: true })
  fs.mkdirSync(path.join(home, 'sessions', '--D-repo--', 'bare-uuid-1'), { recursive: true })
  fs.writeFileSync(path.join(pc, 'session-a.json'), JSON.stringify({
    version: 7,
    record: { identity: { cwd: 'D:/repo', createdAt: 5 }, rows: { title: { val: 'A' }, sessionListMetadata: { val: { lastPromptAt: 9 } } } },
  }))
  fs.writeFileSync(path.join(pc, 'broken.json'), '{ nope')

  const out = listSessions({ home })
  assert.equal(out.sessions.length, 1)
  assert.equal(out.sessions[0].sessionId, 'session-a')
  assert.equal(out.source, 'projcache+dir')
  assert.ok(out.warnings.some(w => w.includes('broken.json')))

  const withSub = listSessions({ home, includeSubagents: true })
  assert.equal(withSub.sessions.length, 2)
  assert.ok(withSub.sessions.some(s => s.sessionId === 'bare-uuid-1' && s.source === 'dir'))
})

test("getSession 命中目录兜底，非法 id 返回 null", () => {
  const home = tmpDir()
  fs.mkdirSync(path.join(home, 'sessions', '--D-repo--', 'session-b'), { recursive: true })
  const s = getSession(home, 'session-b')
  assert.equal(s.sessionId, 'session-b')
  assert.equal(s.source, 'dir')
  assert.equal(getSession(home, '../escape'), null)
  assert.equal(getSession(home, 'session-nope'), null)
})
