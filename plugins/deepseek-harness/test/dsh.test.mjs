import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const require = createRequire(import.meta.url)
const { resolveLaunchSpec, buildHeadlessArgs } = require('../lib/dsh.js')

const slash = s => String(s).replace(/\\/g, '/')

const tmpDirs = new Set()
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-doctor-test-'))
  tmpDirs.add(d)
  return d
}
process.on('exit', () => {
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }
})

test('环境变量优先', () => {
  const spec = resolveLaunchSpec({
    env: { DSH_OPERATOR_CLI: 'C:/tools/dsh.cmd' },
    platform: 'win32',
    exists: () => true,
    queryRegistry: () => [],
  })
  assert.equal(spec.kind, 'shell')
  assert.equal(slash(spec.command), 'C:/tools/dsh.cmd')
  assert.equal(spec.source, 'env')
})

test('Windows 桌面版走 exe 直连规格', () => {
  const spec = resolveLaunchSpec({
    env: {},
    platform: 'win32',
    exists: p => /DeepSeek Harness\.exe$/i.test(p) || p.endsWith('app.asar'),
    queryRegistry: () => ['D:/apps/DeepSeek Harness'],
  })
  assert.equal(spec.kind, 'exe')
  assert.equal(spec.source, 'registry')
  assert.ok(spec.prefixArgs.includes('--expose-internals'))
  assert.ok(slash(spec.prefixArgs[spec.prefixArgs.length - 1]).endsWith('dsh-desktop-host/lib/cli.js'))
  assert.equal(spec.env.ELECTRON_RUN_AS_NODE, '1')
})

test('headless 参数顺序与显式透传', () => {
  const built = buildHeadlessArgs({
    profile: 'headless',
    task: '跑一下测试',
    sessionId: 'session-abc',
    permissionMode: 'workspace-write',
    approvalPolicy: 'never',
    addDir: ['D:/repo/.git'],
    patch: ['D:/overlays/x.yml'],
  })
  assert.deepEqual(built.args.slice(0, 2), ['--profile', 'headless'])
  assert.ok(built.args.indexOf('--json') > 0)
  assert.ok(built.args.includes('--session-id'))
  assert.ok(built.args.includes('--permission-mode'))
  assert.ok(built.args.includes('--approval-policy'))
  assert.ok(built.args.includes('--add-dir'))
  assert.equal(built.taskVia, 'argv')
})

test('shell 规格的任务改走 stdin', () => {
  const built = buildHeadlessArgs({ profile: 'headless', task: 'x', kind: 'shell' })
  assert.equal(built.taskVia, 'stdin')
  assert.ok(built.args.includes('-'))
})

test('doctor 在本机返回真实诊断结果', async t => {
  process.env.DSH_OPERATOR_HOME = tmpDir()
  const { resolveLaunchSpec } = require('../lib/dsh.js')
  if (!resolveLaunchSpec().command) {
    t.skip('本机未安装 dsh，跳过真实 doctor 测试')
    return
  }
  const { TOOLS } = require('../lib/tools.js')
  const doctor = TOOLS.find(t => t.name === 'dsh_doctor')
  const payload = await doctor.handler({})
  assert.ok(payload.dsh, 'doctor 应返回 dsh 段，实际: ' + JSON.stringify(payload))
  assert.ok(payload.dsh.path)
  assert.equal(payload.dsh.testedVersion, '0.3.0-rc.2')
  assert.ok(Array.isArray(payload.warnings))
  assert.ok(payload.capabilities.headless.includes('--json'))
  assert.ok(payload.capabilities.headless.includes('--session-id'))
  assert.equal(payload.state.writable, true)
})
