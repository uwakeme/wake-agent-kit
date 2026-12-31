import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function callServer(reqs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server.js'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err += d })
    child.on('error', reject)
    child.on('close', () => resolve({ out, err }))
    for (const r of reqs) child.stdin.write(JSON.stringify(r) + '\n')
    child.stdin.end()
  })
}

test('initialize 握手返回能力与版本', async () => {
  const { out } = await callServer([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }
  ])
  const msg = JSON.parse(out.trim().split('\n')[0])
  assert.equal(msg.id, 1)
  assert.equal(msg.result.serverInfo.name, 'deepseek-harness')
  assert.ok(msg.result.capabilities.tools)
  assert.equal(msg.result.protocolVersion, '2025-06-18')
})

test('tools/list 返回注册的工具', async () => {
  const { out } = await callServer([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' }
  ])
  const lines = out.trim().split('\n').map(l => JSON.parse(l))
  const list = lines.find(m => m.id === 2)
  assert.ok(Array.isArray(list.result.tools))
  assert.ok(list.result.tools.every(t => t.name.startsWith('dsh_')))
  assert.ok(list.result.tools.every(t => t.description && t.inputSchema))
})

test('tools/call 失败时返回 isError 与错误对象', async () => {
  const { out } = await callServer([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dsh_missing', arguments: {} } }
  ])
  const lines = out.trim().split('\n').map(l => JSON.parse(l))
  const call = lines.find(m => m.id === 2)
  assert.equal(call.result.isError, true)
  const payload = JSON.parse(call.result.content[0].text)
  assert.equal(payload.error.code, 'INVALID_ARGUMENT')
  assert.ok(payload.error.hint)
})
