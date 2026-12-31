#!/usr/bin/env node
// 本地自检：协议握手 + 工具清单 + doctor 冒烟
// 用法：node scripts/selfcheck.mjs
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import path from 'node:path'

const require = createRequire(import.meta.url)
const expectedTools = require('../lib/tools.js').TOOLS.length
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const child = spawn(process.execPath, [path.join(root, 'server.js')], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] })
let buffer = ''
const seen = new Map()
let finished = false

child.stdout.setEncoding('utf8')
child.stdout.on('data', chunk => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i).trim()
    buffer = buffer.slice(i + 1)
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.id !== undefined) seen.set(msg.id, msg)
  }
})

function send(obj) { child.stdin.write(JSON.stringify(obj) + '\n') }

send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'selfcheck', version: '1' } } })
send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'dsh_doctor', arguments: {} } })

function finish() {
  if (finished) return
  finished = true
  const toolList = seen.get(2) && seen.get(2).result.tools.map(t => t.name)
  let doctor = null
  try {
    doctor = seen.get(3) && JSON.parse(seen.get(3).result.content[0].text)
  } catch { doctor = null }
  const ok = Boolean(toolList && toolList.length === expectedTools && doctor && doctor.dsh && doctor.dsh.path)
  console.log('tools:', toolList ? toolList.length : 'none')
  console.log('doctor ok:', Boolean(doctor && doctor.dsh && doctor.dsh.path))
  if (doctor && doctor.error) console.log('doctor error:', doctor.error.code, doctor.error.message)
  console.log(ok ? 'SELFCHECK PASS' : 'SELFCHECK FAIL')
  child.kill()
  process.exit(ok ? 0 : 1)
}

const deadline = Date.now() + 180000
const timer = setInterval(() => {
  if ((seen.has(1) && seen.has(2) && seen.has(3)) || Date.now() > deadline) {
    clearInterval(timer)
    finish()
  }
}, 200)
child.on('exit', () => { clearInterval(timer); finish() })
