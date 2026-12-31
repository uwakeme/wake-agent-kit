import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const pkgVersion = require("../package.json").version

// 测试期间绝不碰真实 ~/.dsh-operator；所有临时目录在进程退出时清理
const tmpDirs = new Set()
function tmpDir(prefix = "dsh-review-test-") {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.add(d)
  return d
}
process.env.DSH_OPERATOR_HOME = tmpDir("dsh-test-state-")
process.on("exit", () => {
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }
})

function sendRaw(writes, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["server.js"], {
      cwd: root, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...extraEnv },
    })
    let out = ""
    child.stdout.on("data", d => { out += d })
    child.on("error", reject)
    child.on("close", () => resolve(out))
    for (const w of writes) child.stdin.write(w)
    child.stdin.end()
  })
}

const initLine = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n"

test("审查#2：同一 chunk 里坏 JSON 行之后的合法请求仍能得到响应", async () => {
  const out = await sendRaw([initLine + "this is not json\n" + JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n"])
  const msgs = out.trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  assert.ok(msgs.some(m => m.id === 2 && Array.isArray(m.result.tools)), "id=2 应有响应，实际 out=" + out)
})

test("审查#3：handler 返回 toolError 时带 isError: true", async () => {
  const out = await sendRaw([
    initLine,
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "dsh_run_status", arguments: { runId: "run-20260101-000000-ffffff" } } }) + "\n",
  ])
  const msgs = out.trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  const call = msgs.find(m => m.id === 2)
  assert.equal(call.result.isError, true)
  const payload = JSON.parse(call.result.content[0].text)
  assert.equal(payload.error.code, "RUN_NOT_FOUND")
})

test("审查#31：tools/list 标了只读 annotations，成功返回带 structuredContent", async () => {
  const out = await sendRaw([
    initLine,
    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n",
    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "dsh_run_list", arguments: {} } }) + "\n",
  ])
  const msgs = out.trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l))
  const list = msgs.find(m => m.id === 2).result.tools
  const statusTool = list.find(t => t.name === "dsh_run_status")
  const cancelTool = list.find(t => t.name === "dsh_run_cancel")
  assert.equal(statusTool.annotations.readOnlyHint, true)
  assert.equal(cancelTool.annotations.destructiveHint, true)
  const call = msgs.find(m => m.id === 3).result
  assert.ok(call.structuredContent && Array.isArray(call.structuredContent.runs))
})

test("审查#4/#34：app.asar 内部路径在纯 Node 不存在时也能命中 common-path 与 registry", () => {
  const { resolveLaunchSpec } = require("../lib/dsh.js")
  // 模拟真实文件系统语义：只对 .exe 和恰好是 app.asar 的路径返回 true
  const strictExists = p => /DeepSeek Harness\.exe$/i.test(p) || p.endsWith("app.asar")
  const specCommon = resolveLaunchSpec({
    env: { LOCALAPPDATA: "D:/Local", ProgramFiles: "C:/Program Files" },
    platform: "win32",
    exists: strictExists,
    queryRegistry: () => { throw new Error("common-path 应先于 registry 命中，不该查注册表") },
  })
  assert.equal(specCommon.source, "common-path", "实际 source=" + specCommon.source)

  const specReg = resolveLaunchSpec({
    env: { LOCALAPPDATA: "D:/Local", ProgramFiles: "C:/Program Files" },
    platform: "win32",
    exists: p => p.startsWith("D:\\Custom") && (/\.exe$/i.test(p) || p.endsWith("app.asar")),
    queryRegistry: () => ["D:\\Custom\\DeepSeek Harness"],
  })
  assert.equal(specReg.source, "registry")
})

test("审查#10b：argv 模式下任务前加 -- 分隔，以 - 开头的任务不被当选项", () => {
  const { buildHeadlessArgs } = require("../lib/dsh.js")
  const built = buildHeadlessArgs({ profile: "headless", task: "- 修复登录 bug" })
  assert.ok(built.args.includes("--"), "args 应含 --: " + JSON.stringify(built.args))
  const idx = built.args.indexOf("--")
  assert.equal(built.args[idx + 1], "- 修复登录 bug")
})

test("审查#18/#19：shrinkRecord 按字节截断不超过 4 KiB，中文无 U+FFFD", () => {
  const { shrinkRecord } = require("../lib/tools.js")
  const rec = { seq: 1, at: 2, event: { type: "tool_result", result: "中文内容".repeat(3000) } }
  const { record } = shrinkRecord(rec)
  assert.equal(record.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(record)) <= 4096, "实际字节=" + Buffer.byteLength(JSON.stringify(record)))
  assert.ok(!JSON.stringify(record).includes("\uFFFD"), "不应有 U+FFFD")
})

test("审查#11：runStatus 的 tail 事件也按 4 KiB 截断", () => {
  const { runStatus } = require("../lib/runs.js")
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ runId: "run-x", pid: process.pid, startedAt: Date.now() }))
  fs.writeFileSync(path.join(dir, "exit.json"), JSON.stringify({ exitCode: 0, endedAt: Date.now() }))
  fs.writeFileSync(path.join(dir, "events.ndjson"), JSON.stringify({ seq: 0, at: 1, event: { type: "final", text: "字".repeat(10000) } }) + "\n")
  const s = runStatus(dir, { tailEvents: 1 })
  for (const rec of s.tail.events) {
    assert.ok(Buffer.byteLength(JSON.stringify(rec)) <= 4096, "tail 单条超限")
  }
})

test("审查#1/#23：createRun 遇到不存在或是文件的 cwd 直接拒绝，不写悬挂 run、不崩进程", async () => {
  const runs = require("../lib/runs.js")
  const stateDir = tmpDir()
  const fileCwd = path.join(tmpDir(), "a-file.txt")
  fs.writeFileSync(fileCwd, "not a dir")
  const spec = { kind: "exe", command: process.execPath, prefixArgs: [], env: {} }
  await assert.rejects(
    () => runs.createRun({ stateDir, spec, task: "x", cwd: "Z:/definitely-missing-xyz-123" }),
    /cwd/i,
  )
  await assert.rejects(
    () => runs.createRun({ stateDir, spec, task: "x", cwd: fileCwd }),
    /cwd/i,
  )
  const listed = runs.listRuns(stateDir, {})
  assert.equal(listed.runs.length, 0, "不应留下悬挂 run 目录")
})

test("审查#1：可执行文件不存在时 createRun 写 exit.json 并返回失败状态，不抛未捕获异常", async t => {
  const runs = require("../lib/runs.js")
  const stateDir = tmpDir()
  const spec = { kind: "exe", command: path.join(tmpDir(), "no-such-exe-xyz.exe"), prefixArgs: [], env: {} }
  const r = await runs.createRun({ stateDir, spec, task: "x", cwd: stateDir })
  t.after(async () => { try { await require("../lib/runs.js").cancelRun(r.dir) } catch {} })
  let state = runs.runState(r.dir)
  for (let i = 0; i < 50 && (state === "running" || state === "starting"); i++) {
    await new Promise(res => setTimeout(res, 200))
    state = runs.runState(r.dir)
  }
  assert.notEqual(state, "running")
  assert.ok(runs.readExit(r.dir), "应写 exit.json")
})

test("审查#7/#8：pump 在假 MCP 父进程被 taskkill /T 后仍存活，且 timeoutMs 在 pump 里生效", async t => {
  const runs = require("../lib/runs.js")
  const stateDir = tmpDir()
  const workDir = tmpDir()
  const script = "console.log(JSON.stringify({type:'session',sessionId:'session-p7',cwd:process.cwd()}));setInterval(()=>console.log(JSON.stringify({type:'text',text:'tick'})),300);setTimeout(()=>{console.log(JSON.stringify({type:'final',sessionId:'session-p7',reason:{kind:'completed'},text:'done'}));process.exit(0)},30000)"
  const spec = { kind: "exe", command: process.execPath, prefixArgs: ["-e", script, "--"], env: {} }

  const parentSrc = [
    "const runs = require(" + JSON.stringify(path.join(root, "lib", "runs.js")) + ");",
    "const spec = " + JSON.stringify(spec) + ";",
    "runs.createRun({ stateDir: " + JSON.stringify(stateDir) + ", spec, task: 'x', cwd: " + JSON.stringify(workDir) + ", timeoutMs: 6000 })",
    "  .then(r => { require('fs').writeFileSync(" + JSON.stringify(path.join(stateDir, "run.json")) + ", JSON.stringify(r)); setInterval(() => {}, 1000); })",
    "  .catch(e => { require('fs').writeFileSync(" + JSON.stringify(path.join(stateDir, "err.txt")) + ", String(e && e.stack || e)); });",
  ].join("\n")
  const parent = spawn(process.execPath, ["-e", parentSrc], { stdio: "ignore", windowsHide: true })
  let trackedRunDir = null
  t.after(async () => {
    // 兜底清理：测试失败也绝不能留下挂着的子进程把 node --test 卡住
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(parent.pid), "/T", "/F"], { windowsHide: true })
    else { try { process.kill(parent.pid, "SIGKILL") } catch {} }
    if (trackedRunDir) {
      try {
        const r = require("../lib/runs.js")
        if (!r.readExit(trackedRunDir)) await r.cancelRun(trackedRunDir)
      } catch {}
    }
  })
  for (let i = 0; i < 40 && !fs.existsSync(path.join(stateDir, "run.json")); i++) {
    await new Promise(r => setTimeout(r, 150))
  }
  assert.ok(fs.existsSync(path.join(stateDir, "run.json")), "run.json 未生成；err=" + (fs.existsSync(path.join(stateDir, "err.txt")) ? fs.readFileSync(path.join(stateDir, "err.txt"), "utf8") : "none"))
  const info = JSON.parse(fs.readFileSync(path.join(stateDir, "run.json"), "utf8"))
  trackedRunDir = info.dir
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(parent.pid), "/T", "/F"], { windowsHide: true })
  } else {
    try { process.kill(parent.pid, "SIGKILL") } catch {}
  }
  await new Promise(r => setTimeout(r, 1200))
  assert.equal(runs.pidAlive(info.pid), true, "父进程被树杀后 pump 应仍存活")

  let st = runs.runStatus(info.dir, { tailEvents: 2 })
  for (let i = 0; i < 50 && (st.state === "running" || st.state === "starting"); i++) {
    await new Promise(r => setTimeout(r, 300))
    st = runs.runStatus(info.dir, { tailEvents: 2 })
  }
  assert.equal(st.state, "cancelled", "timeoutMs 应使任务被取消，实际 " + JSON.stringify(st))
  const exit = runs.readExit(info.dir)
  assert.equal(exit.timedOut, true, "exit.json 应带 timedOut: true: " + JSON.stringify(exit))
})

test("审查#6：取消已死亡的 PID 时不谎报 killed: true，并补齐 exit.json", async () => {
  const runs = require("../lib/runs.js")
  const dir = tmpDir()
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ runId: "run-dead", pid: 4194303, startedAt: Date.now() }))
  const out = await runs.cancelRun(dir)
  assert.equal(out.killed, false)
  assert.ok(runs.readExit(dir))
})

test("审查#13/#21：cwd 过滤兼容正反斜杠，resumeBlockers 不依赖未赋值的 origin，列表不带 turnOutline", () => {
  const { listSessions, resumeBlockers } = require("../lib/sessions.js")
  const home = tmpDir()
  const pc = path.join(home, "storages", "session_projcache", "sessions")
  fs.mkdirSync(pc, { recursive: true })
  fs.writeFileSync(path.join(pc, "session-1.json"), JSON.stringify({
    version: 7,
    record: {
      identity: { cwd: "D:/WorkSpace/article", createdAt: 1 },
      rows: { turnOutline: { val: { turns: [{ prompt: "x" }] } } },
    },
  }))
  const byBackslash = listSessions({ home, cwd: "D:\\WorkSpace\\article" })
  assert.equal(byBackslash.sessions.length, 1, "反斜杠过滤应命中")
  assert.equal(byBackslash.sessions[0].turnOutline, null)
  assert.equal(resumeBlockers({ cwd: "D:/a", agentPreset: null, isSubagent: false, origin: "subagent" }).length, 0)
})

test("审查#20/#37：server.js 与 package.json 版本一致，server.js 不硬编码版本号", () => {
  const manifest = require("../.minimax-plugin/plugin.json")
  assert.equal(manifest.version, pkgVersion)
  const serverSrc = fs.readFileSync(path.join(root, "server.js"), "utf8")
  assert.ok(!serverSrc.includes("'" + pkgVersion + "'") && !serverSrc.includes('"' + pkgVersion + '"'), "server.js 不应硬编码版本号")
})
test("审查#5：pickWebTarget 忽略无端口普通链接与非本机链接，优先本机服务 URL", () => {
  const { pickWebTarget } = require("../lib/web.js")
  const log = [
    'dsh: loading MCP server https://api.deepseek.com/v1',
    'check docs at https://docs.example.com',
    'some internal metrics at http://10.255.255.1:9999/metrics',
    'DeepSeek Harness is serving on http://127.0.0.1:3080/?token=abc',
  ].join("\n")
  const t = pickWebTarget(log, null)
  assert.ok(t, "应挑到地址")
  assert.equal(t.host, "127.0.0.1")
  assert.equal(t.port, 3080)
  assert.equal(t.https, false)
})

test("审查#10/#24：patch 不存在、profile 不存在、shell 特殊字符都返回 INVALID_ARGUMENT 而不是静默坏掉", async () => {
  const { TOOLS } = require("../lib/tools.js")
  const { buildHeadlessArgs } = require("../lib/dsh.js")
  const start = TOOLS.find(t => t.name === "dsh_run_start")
  const cwd = tmpDir()
  const r1 = await start.handler({ task: "hi", cwd, patch: [path.join(cwd, "no-such-patch.yml")] })
  assert.equal(r1.error && r1.error.code, "INVALID_ARGUMENT")
  const r2 = await start.handler({ task: "hi", cwd, profile: "no-such-profile-xyz" })
  assert.equal(r2.error && r2.error.code, "INVALID_ARGUMENT")
  assert.throws(() => buildHeadlessArgs({ profile: "headless", task: "x", patch: ["D:/bad&evil.yml"], kind: "shell" }), /特殊字符/)
})

test("审查#12：waitPort 有单次连接超时，遇到静默丢包地址也能按 deadline 返回", async () => {
  const { waitPort } = require("../lib/web.js")
  const t0 = Date.now()
  const ok = await waitPort("192.0.2.1", 65000, Date.now() + 1500)
  assert.equal(ok, false)
  assert.ok(Date.now() - t0 < 8000, "waitPort 卡住了: " + (Date.now() - t0))
})

test("审查#19：headUtf8 / tailUtf8 不在多字节字符中间切断", () => {
  const { headUtf8, tailUtf8 } = require("../lib/paths.js")
  const s = "中文测试abc"
  const h = headUtf8(s, 5)
  assert.equal(h, "中", "截 5 字节应只保留完整的「中」字")
  assert.ok(!h.includes("\uFFFD"))
  const t = tailUtf8(s, 5)
  assert.ok(!t.includes("\uFFFD"), "tail 也不应有 U+FFFD: " + t)
  assert.ok(Buffer.byteLength(t) <= 5)
})



test("顾问复查：终止失败且目标仍存活时，cancelRun 不写假 cancelled、dsh_run_cancel 返回明确失败", async t => {
  const runs = require("../lib/runs.js")
  const state = tmpDir()
  const dir = path.join(state, "runs", "run-fakekill01")
  fs.mkdirSync(dir, { recursive: true })

  // 一个真实活着的子进程；注入一个「杀不掉」的 killTree 模拟终止失败、进程保持存活
  const alive = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true })
  t.after(() => {
    if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(alive.pid), "/T", "/F"], { windowsHide: true })
    else { try { process.kill(alive.pid, "SIGKILL") } catch {} }
  })

  fs.writeFileSync(path.join(dir, "launch.json"), JSON.stringify({ spec: { kind: "exe", command: process.execPath, prefixArgs: [], env: {} }, runId: "run-fakekill01", cwd: state, startedAt: Date.now() }))
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ runId: "run-fakekill01", pid: null, startedAt: Date.now() }))
  fs.writeFileSync(path.join(dir, "child.pid"), String(alive.pid))

  const out = await runs.cancelRun(dir, { killTree: () => ({ killed: false, reason: "kill-failed" }), verifyTimeoutMs: 200 })
  assert.equal(out.killed, false)
  assert.ok(out.stillAlive.includes(alive.pid))
  assert.ok(!runs.readExit(dir), "不得写入假 exit.json")
  assert.equal(runs.runState(dir), "running")

  // 通过工具层再验一次：返回 isError 的 SPAWN_FAILED，状态仍如实显示 running
  process.env.DSH_OPERATOR_HOME = state
  const originalCancel = runs.cancelRun
  runs.cancelRun = async () => ({ killed: false, stillAlive: [alive.pid], child: {}, pump: {} })
  try {
    const { TOOLS } = require("../lib/tools.js")
    const res = await TOOLS.find(x => x.name === "dsh_run_cancel").handler({ runId: "run-fakekill01" })
    assert.ok(res.error && res.error.code === "SPAWN_FAILED")
    const st = await TOOLS.find(x => x.name === "dsh_run_status").handler({ runId: "run-fakekill01" })
    assert.equal(st.state, "running")
  } finally {
    runs.cancelRun = originalCancel
    process.env.DSH_OPERATOR_HOME = tmpDir("dsh-test-state-")
  }
})

test("顾问复查：web 停止失败（进程仍活着）时保留登记，确认停止后再注销", async t => {
  if (process.platform !== "win32") { t.skip("用 powershell.exe 模拟不在允许名单里的存活进程，仅 Windows"); return }
  const web = require("../lib/web.js")
  const state = tmpDir()
  process.env.DSH_OPERATOR_HOME = state
  // 用真实存活的 cmd.exe 之外的进程（powershell.exe）当实例 pid，不在 stopWeb 允许名单里 → 模拟终止失败
  const alive = spawn("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep -Seconds 20"], { stdio: "ignore", windowsHide: true })
  t.after(() => { spawnSync("taskkill", ["/PID", String(alive.pid), "/T", "/F"], { windowsHide: true }) })
  await new Promise(r => setTimeout(r, 400))

  web.saveWeb(state, { id: "web-999-stopfail", pid: alive.pid, host: "127.0.0.1", port: null, startedAt: Date.now() })
  const { TOOLS } = require("../lib/tools.js")
  const stopTool = TOOLS.find(x => x.name === "dsh_web_stop")
  const res = await stopTool.handler({ id: "web-999-stopfail" })
  assert.ok(res.error && res.error.code === "SPAWN_FAILED", "应返回失败 toolError: " + JSON.stringify(res))
  assert.equal(web.listWeb(state).length, 1, "进程仍活着时必须保留登记")

  // 真正停掉进程后再 stop 一次 → 注销成功
  spawnSync("taskkill", ["/PID", String(alive.pid), "/T", "/F"], { windowsHide: true })
  await new Promise(r => setTimeout(r, 500))
  const res2 = await stopTool.handler({ id: "web-999-stopfail" })
  assert.ok(!res2.error, "已退出后 stop 应正常注销")
  assert.equal(web.listWeb(state).length, 0)
})
