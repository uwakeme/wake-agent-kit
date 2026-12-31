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

const tmpDirs = new Set()
function tmpDir(prefix = "dsh-review2-test-") {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.add(d)
  return d
}
const baseState = tmpDir("dsh-review2-state-")
process.env.DSH_OPERATOR_HOME = baseState
process.on("exit", () => {
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }) } catch {} }
})

function killPid(pid) {
  if (!pid) return
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true })
  else { try { process.kill(pid, "SIGKILL") } catch {} }
}

async function waitPidAlive(pid) {
  for (let i = 0; i < 40; i++) {
    try { process.kill(pid, 0); return true } catch (e) { if (e.code === "EPERM") return true }
    await new Promise(r => setTimeout(r, 50))
  }
  return false
}

function spawnSleeper() {
  return spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true })
}

test("复查N1：launchDetached 的 PowerShell 启动不阻塞事件循环", async t => {
  if (process.platform !== "win32") { t.skip("仅在 Windows 上有 PowerShell 启动路径"); return }
  const { launchDetached } = require("../lib/proc.js")
  const dir = tmpDir()
  let ticked = false
  setTimeout(() => { ticked = true }, 1)
  const r = await launchDetached({
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    cwd: dir, env: {}, logPath: path.join(dir, "launch.log"),
  })
  t.after(() => killPid(r.pid))
  assert.equal(r.detached, "start-process")
  assert.ok(Number.isInteger(r.pid) && r.pid > 0)
  assert.equal(ticked, true, "PowerShell 启动期间事件循环应能处理定时器")
})

test("复查N1：PowerShell 不可用时回退到 detached 直接启动并标记 fallback", async t => {
  if (process.platform !== "win32") { t.skip("仅在 Windows 上有 PowerShell 回退逻辑"); return }
  const { launchDetached } = require("../lib/proc.js")
  const dir = tmpDir()
  const r = await launchDetached({
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000)"],
    cwd: dir, env: {}, logPath: path.join(dir, "launch.log"),
    powershell: "definitely-no-such-powershell-zz.exe",
  })
  t.after(() => killPid(r.pid))
  assert.equal(r.detached, "fallback")
  assert.ok(Number.isInteger(r.pid) && r.pid > 0)
  assert.equal(await waitPidAlive(r.pid), true)
})

test("复查N2：cancelRun 返回 Promise，等待复查期间不阻塞事件循环", async t => {
  const runs = require("../lib/runs.js")
  const dir = tmpDir()
  const alive = spawnSleeper()
  t.after(() => killPid(alive.pid))
  await waitPidAlive(alive.pid)
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ runId: "run-async0001", pid: null, startedAt: Date.now() }))
  fs.writeFileSync(path.join(dir, "child.pid"), String(alive.pid))
  let ticked = false
  setTimeout(() => { ticked = true }, 20)
  const p = runs.cancelRun(dir, { killTree: () => ({ killed: false, reason: "kill-failed" }), verifyTimeoutMs: 200 })
  assert.equal(typeof p.then, "function", "cancelRun 应返回 Promise")
  const out = await p
  assert.ok(out.stillAlive.includes(alive.pid))
  assert.equal(ticked, true, "复查等待期间事件循环应能处理定时器")
  assert.ok(!runs.readExit(dir), "进程仍活着时不得写假 exit.json")
})

test("复查N2：真实取消路径（tasklist/taskkill 异步）等待期间不阻塞事件循环", async t => {
  const runs = require("../lib/runs.js")
  const dir = tmpDir()
  const alive = spawnSleeper()
  t.after(() => killPid(alive.pid))
  await waitPidAlive(alive.pid)
  fs.writeFileSync(path.join(dir, "launch.json"), JSON.stringify({ spec: { kind: "exe", command: process.execPath, prefixArgs: [], env: {} }, runId: "run-async0002", cwd: dir, startedAt: Date.now() }))
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ runId: "run-async0002", pid: alive.pid, startedAt: Date.now() }))
  let ticked = false
  setTimeout(() => { ticked = true }, 10)
  const out = await runs.cancelRun(dir, { verifyTimeoutMs: 500 })
  assert.equal(out.killed, true, JSON.stringify(out))
  assert.equal(ticked, true, "映像名核对与杀树期间事件循环应能处理定时器")
  assert.equal(runs.runState(dir), "cancelled")
})

test("复查N2：stopWeb 返回 Promise，死进程实例正常返回 stopped:false", async () => {
  const web = require("../lib/web.js")
  const p = web.stopWeb({ id: "web-async-0001", pid: 4194303, host: "127.0.0.1", port: null })
  assert.equal(typeof p.then, "function", "stopWeb 应返回 Promise")
  const out = await p
  assert.equal(out.stopped, false)
  assert.equal(out.stillAlive, false)
})

test("复查N3：映像名核对不到时 fail-closed，拒绝杀进程", async t => {
  const { safeKillTree, pidAlive } = require("../lib/proc.js")
  const alive = spawnSleeper()
  t.after(() => killPid(alive.pid))
  await waitPidAlive(alive.pid)
  const out = await safeKillTree(alive.pid, { allowedImages: ["node.exe", "node"], getImage: () => null })
  assert.equal(out.killed, false)
  assert.equal(out.reason, "image-unverified")
  assert.equal(pidAlive(alive.pid), true, "核对失败时不应杀进程")
})

test("复查N4：记录里的 PID 已被其他进程占用时按过期记录归档，不误杀也不报终止失败", async t => {
  const runs = require("../lib/runs.js")
  const state = tmpDir()
  const dir = path.join(state, "runs", "run-ghost001")
  fs.mkdirSync(dir, { recursive: true })
  const alive = spawnSleeper()
  t.after(() => killPid(alive.pid))
  await waitPidAlive(alive.pid)
  fs.writeFileSync(path.join(dir, "launch.json"), JSON.stringify({
    spec: { kind: "exe", command: "other-unrelated-app.exe", prefixArgs: [], env: {} },
    runId: "run-ghost001", cwd: state, startedAt: Date.now(),
  }))
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ runId: "run-ghost001", pid: null, startedAt: Date.now() }))
  fs.writeFileSync(path.join(dir, "child.pid"), String(alive.pid))
  const prev = process.env.DSH_OPERATOR_HOME
  process.env.DSH_OPERATOR_HOME = state
  try {
    const { TOOLS } = require("../lib/tools.js")
    const res = await TOOLS.find(x => x.name === "dsh_run_cancel").handler({ runId: "run-ghost001" })
    assert.ok(!res.error, "stale 归档不应返回终止失败: " + JSON.stringify(res))
    assert.equal(res.stale, true)
    assert.equal(res.state, "failed")
    const exit = runs.readExit(dir)
    assert.equal(exit.stale, true)
    assert.equal(runs.runState(dir), "failed")
    assert.equal(runs.pidAlive(alive.pid), true, "不相关的进程不能被误杀")
  } finally {
    process.env.DSH_OPERATOR_HOME = prev
  }
})

test("复查N5：stopWeb 从 launch.json 推导子进程映像名并停掉包装器与子进程", async t => {
  if (process.platform !== "win32") { t.skip("依赖 powershell.exe 作为非默认映像名的子进程"); return }
  const web = require("../lib/web.js")
  const state = tmpDir()
  const webDir = path.join(state, "web")
  fs.mkdirSync(webDir, { recursive: true })
  const id = "web-image-0001"
  const wrapper = spawnSleeper()
  const child = spawn("powershell.exe", ["-NoProfile", "-Command", "Start-Sleep -Seconds 30"], { stdio: "ignore", windowsHide: true })
  t.after(() => { killPid(child.pid); killPid(wrapper.pid) })
  await waitPidAlive(wrapper.pid)
  await waitPidAlive(child.pid)
  const pidPath = path.join(webDir, id + ".child.pid")
  fs.writeFileSync(path.join(webDir, id + ".launch.json"), JSON.stringify({
    spec: { command: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", prefixArgs: [], kind: "exe", env: {} },
    args: [], cwd: state, logPath: path.join(webDir, id + ".log"), pidPath,
  }))
  fs.writeFileSync(pidPath, String(child.pid))
  const instance = {
    id, pid: wrapper.pid, host: "127.0.0.1", port: null, startedAt: Date.now(),
    logPath: path.join(webDir, id + ".log"), stderrPath: path.join(webDir, id + ".log"), pidPath,
  }
  const out = await web.stopWeb(instance)
  assert.equal(out.stopped, true, JSON.stringify(out))
  assert.equal(out.stillAlive, false)
  assert.equal(web.webAlive(instance), false)
})

test("复查N7：runDshAsync 输出上限按字节累计，超出部分被截断", async () => {
  const { runDshAsync } = require("../lib/dsh.js")
  const spec = { kind: "exe", command: process.execPath, prefixArgs: [], env: {} }
  const out = await runDshAsync(spec, ["-e", "process.stdout.write('x'.repeat(200000))"], { timeoutMs: 60000, maxCaptureBytes: 1000 })
  assert.equal(out.exitCode, 0)
  assert.ok(Buffer.byteLength(out.stdout) <= 1000, "输出应不超过上限 1000: " + Buffer.byteLength(out.stdout))
  assert.ok(Buffer.byteLength(out.stdout) > 0, "应保留上限内的输出")
})

test("复查N8：超过 256 KiB 的返回不重复携带 structuredContent", () => {
  const { buildToolCallResult } = require("../lib/mcp.js")
  const small = buildToolCallResult({ ok: true, items: [1, 2] })
  assert.ok(small.structuredContent)
  assert.equal(small.isError, undefined)
  const errRes = buildToolCallResult({ error: { code: "INVALID_ARGUMENT", message: "x", hint: "y" } })
  assert.equal(errRes.isError, true)
  assert.ok(errRes.structuredContent)
  const bigText = "x".repeat(300 * 1024)
  const big = buildToolCallResult({ text: bigText })
  assert.equal(big.structuredContent, undefined)
  assert.equal(JSON.parse(big.content[0].text).text.length, bigText.length)
})

test("复查N9：shell 规格下 web 启动参数含元字符时返回 INVALID_ARGUMENT 且不留登记", async () => {
  const state = tmpDir()
  const home = tmpDir()
  fs.mkdirSync(path.join(home, "profiles", "web"), { recursive: true })
  const fakeCmd = path.join(tmpDir(), "dsh.cmd")
  fs.writeFileSync(fakeCmd, "@echo off\n")
  const script = [
    "const { TOOLS } = require(" + JSON.stringify(path.join(root, "lib", "tools.js")) + ");",
    "TOOLS.find(t => t.name === 'dsh_web_start').handler({ publicUrl: 'https://example.com/?a=1&b=2', host: '127.0.0.1', cwd: process.env.DSH_OPERATOR_HOME })",
    "  .then(r => { process.stdout.write(JSON.stringify(r)); process.exit(0) })",
    "  .catch(e => { process.stdout.write(JSON.stringify({ thrown: String(e && e.message || e) })); process.exit(1) });",
  ].join("\n")
  const r = spawnSync(process.execPath, ["-e", script], {
    cwd: root, encoding: "utf8", timeout: 30000, windowsHide: true,
    env: { ...process.env, DSH_OPERATOR_CLI: fakeCmd, DSH_OPERATOR_HOME: state, DSH_HOME: home },
  })
  assert.equal(r.status, 0, "stderr=" + r.stderr + " stdout=" + r.stdout)
  const res = JSON.parse(r.stdout)
  assert.equal(res.error && res.error.code, "INVALID_ARGUMENT", "实际: " + r.stdout)
  const webDir = path.join(state, "web")
  assert.equal(fs.existsSync(webDir) ? fs.readdirSync(webDir).length : 0, 0)
})

test("复查N11：findOnPath 在 Windows 上优先 .exe 而非 .cmd", () => {
  const { findOnPath } = require("../lib/proc.js")
  const found = findOnPath("dsh", {
    platform: "win32",
    env: { PATH: "C:\\bin" },
    exists: () => true,
  })
  assert.equal(found.split(/[\\/]/).pop().toLowerCase(), "dsh.exe", "实际: " + found)
})

test("复查N12：annotations title 使用中文显示名而非工具名", () => {
  const { TOOLS } = require("../lib/tools.js")
  for (const t of TOOLS) {
    assert.ok(t.annotations && t.annotations.title, t.name + " 缺 title")
    assert.notEqual(t.annotations.title, t.name, t.name + " 的 title 仍是工具名")
  }
})

test("复查N12：投影缓存警告区分坏 JSON 与格式不符", () => {
  const { listSessions } = require("../lib/sessions.js")
  const home = tmpDir()
  const pc = path.join(home, "storages", "session_projcache", "sessions")
  fs.mkdirSync(pc, { recursive: true })
  fs.writeFileSync(path.join(pc, "session-bad.json"), "{ nope")
  fs.writeFileSync(path.join(pc, "session-shape.json"), JSON.stringify({ version: 7, rows: {} }))
  const out = listSessions({ home })
  assert.ok(out.warnings.some(w => w.includes("session-bad.json") && w.includes("无法解析")), JSON.stringify(out.warnings))
  assert.ok(out.warnings.some(w => w.includes("session-shape.json") && w.includes("格式")), JSON.stringify(out.warnings))
})
