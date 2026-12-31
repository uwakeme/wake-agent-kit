import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
const { parseWebUrl, buildWebArgs, isConcreteHost, redactUrl } = require('../lib/web.js')
const { listWeb, saveWeb, removeWeb, webAlive, stopWeb } = require('../lib/web.js')

const tmpDirs = new Set()
function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.add(d)
  return d
}
process.on('exit', () => {
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }
})

test("web 参数组装", () => {
  const built = buildWebArgs({ profile: 'web', port: 3080, host: '127.0.0.1', open: false })
  assert.deepEqual(built.args, ['--profile', 'web', '--host', '127.0.0.1', '--port', '3080', '--no-open'])
  assert.ok(built.args.includes('--no-open'))
})

test("open 为 true 时不加 --no-open，tls 必须成对", () => {
  const built = buildWebArgs({ profile: 'web', port: 0, open: true, publicUrl: 'https://x.example', trustedHost: ['a.example'] })
  assert.deepEqual(built.args, ['--profile', 'web', '--port', '0', '--public-url', 'https://x.example', '--trusted-host', 'a.example'])
  const tls = buildWebArgs({ profile: 'web', tlsCert: 'C:/c.pem', tlsKey: 'C:/k.pem' })
  assert.ok(tls.args.includes('--tls-cert') && tls.args.includes('--tls-key'))
})

test("从 stdout 解析 URL", () => {
  const url = parseWebUrl('DeepSeek Harness is serving on http://127.0.0.1:3080\n')
  assert.equal(url, 'http://127.0.0.1:3080')
  assert.equal(parseWebUrl('没有地址'), null)
})

test("URL 里的访问令牌打码", () => {
  const r = redactUrl('http://127.0.0.1:3080/?token=abc123XYZ')
  assert.equal(r.url, 'http://127.0.0.1:3080/?token=***')
  assert.equal(r.redacted, true)
  assert.deepEqual(redactUrl('http://127.0.0.1:3080'), { url: 'http://127.0.0.1:3080', redacted: false })
  assert.deepEqual(redactUrl(null), { url: null, redacted: false })
})

test("web 目录下的 .launch.json 不被当成实例，注销时一并清理辅助文件", () => {
  const dir = tmpDir("dsh-web-list-test-")
  saveWeb(dir, { id: "web-123-abcdef", pid: process.pid, host: "127.0.0.1", port: 3080, startedAt: Date.now() })
  fs.writeFileSync(path.join(dir, "web", "web-123-abcdef.launch.json"), JSON.stringify({ spec: { command: "node" }, args: [] }))
  fs.writeFileSync(path.join(dir, "web", "web-123-abcdef.launch.log"), "launcher")
  fs.writeFileSync(path.join(dir, "web", "web-123-abcdef.child.pid"), "12345")
  const list = listWeb(dir)
  assert.equal(list.length, 1)
  assert.equal(list[0].id, "web-123-abcdef")
  removeWeb(dir, "web-123-abcdef")
  assert.equal(listWeb(dir).length, 0)
  assert.equal(fs.readdirSync(path.join(dir, "web")).length, 0, "注销后 web 目录不应留下辅助文件")
})

test("webAlive / stopWeb / dsh_web_status / dsh_web_stop 对死进程不误杀且能注销", async () => {
  const dir = tmpDir("dsh-web-stop-test-")
  process.env.DSH_OPERATOR_HOME = dir
  saveWeb(dir, { id: "web-456-fedcba", pid: 4194303, host: "127.0.0.1", port: null, startedAt: Date.now() })
  assert.equal(webAlive(listWeb(dir)[0]), false)
  assert.equal((await stopWeb(listWeb(dir)[0])).stopped, false)
  const { TOOLS } = require("../lib/tools.js")
  return TOOLS.find(t => t.name === "dsh_web_status").handler({}).then(async st => {
    assert.ok(Array.isArray(st.instances) && st.instances.length === 1)
    assert.equal(st.instances[0].stale, true)
    const stop = await TOOLS.find(t => t.name === "dsh_web_stop").handler({ id: "web-456-fedcba" })
    assert.equal(stop.stopped, false)
    assert.equal(listWeb(dir).length, 0)
  })
})

test("host 必须是本机具体 IP 字面量，通配与主机名都拒绝", () => {
  assert.equal(isConcreteHost('127.0.0.1'), true)
  assert.equal(isConcreteHost('::1'), true)
  assert.equal(isConcreteHost('192.168.1.10'), true)
  assert.equal(isConcreteHost('0.0.0.0'), false)
  assert.equal(isConcreteHost('::'), false)
  assert.equal(isConcreteHost('localhost'), false)
  assert.equal(isConcreteHost(''), false)
})
