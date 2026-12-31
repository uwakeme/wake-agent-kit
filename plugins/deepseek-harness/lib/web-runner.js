'use strict'
// Web 启动包装器：由 launchDetached 拉起，把 dsh web 的 stdout/stderr 写进日志文件，自己保持存活到子进程退出。
// 这样 PowerShell 不需要做流重定向（避免 PowerShell 驻留），web_stop 杀本包装器进程树时也能连带停掉 dsh web。
const fs = require('node:fs')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { buildSpawnTarget } = require('./dsh')

const launchFile = process.argv[2]
let cfg
try {
  cfg = JSON.parse(fs.readFileSync(launchFile, 'utf8'))
} catch (err) {
  process.exit(2)
}

const outFd = fs.openSync(cfg.logPath, 'a')
let target
try {
  target = buildSpawnTarget(cfg.spec, cfg.args)
} catch (err) {
  // 参数校验失败等启动前异常也要落到日志里，不能静默退出让上层只看到「未就绪」
  try { fs.appendFileSync(cfg.logPath, '\nweb-runner error: ' + String(err && err.message || err) + '\n') } catch {}
  try { fs.closeSync(outFd) } catch {}
  process.exit(2)
}
const child = spawn(target.file, target.args, {
  cwd: cfg.cwd,
  env: { ...process.env, ...(cfg.spec.env || {}) },
  windowsHide: true,
  shell: false,
  windowsVerbatimArguments: Boolean(target.options.windowsVerbatimArguments),
  stdio: ['ignore', outFd, outFd],
})
fs.closeSync(outFd)

try { fs.writeFileSync(cfg.pidPath, String(child.pid || '')) } catch {}

child.on('error', err => {
  try { fs.appendFileSync(cfg.logPath, '\npump/launcher error: ' + String(err && err.message || err) + '\n') } catch {}
  process.exit(1)
})
child.on('close', code => process.exit(code === null ? 1 : code))
