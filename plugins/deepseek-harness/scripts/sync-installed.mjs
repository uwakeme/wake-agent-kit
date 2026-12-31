#!/usr/bin/env node
// 把本目录（仓库里的插件源码）同步到 MiniMax Code 的本地插件目录。
// test/ 只在仓库源码里跑回归，不会同步进已安装插件包。
// 用法：
//   node scripts/sync-installed.mjs --dry-run   只看差异，不写盘
//   node scripts/sync-installed.mjs             执行同步（写差异文件，目标里多余的文件移到回收站）
// 目标根目录默认 D:/Agent/.minimax/plugins，可用 MINIMAX_PLUGINS_DIR 环境变量覆盖。
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dryRun = process.argv.includes('--dry-run')
const pluginsRoot = process.env.MINIMAX_PLUGINS_DIR
  ? path.resolve(process.env.MINIMAX_PLUGINS_DIR)
  : path.resolve('D:/Agent/.minimax/plugins')
const dest = path.join(pluginsRoot, 'deepseek-harness')
const destAbs = path.resolve(dest)

// 不同步进已安装包的目录
const SKIP_IN_SYNC = new Set(['node_modules', '.git', 'test'])

function listRel(rootDir, baseDir = rootDir) {
  const out = []
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    if (SKIP_IN_SYNC.has(entry.name)) continue
    const full = path.join(baseDir, entry.name)
    if (entry.isDirectory()) out.push(...listRel(rootDir, full))
    else if (entry.isFile()) out.push(path.relative(rootDir, full).split(path.sep).join('/'))
  }
  return out.sort()
}

function assertInsideDest(target) {
  const abs = path.resolve(target)
  if (!abs.startsWith(destAbs + path.sep)) throw new Error('路径越界，拒绝操作: ' + abs)
  return abs
}

// 移到回收站，避免同步脚本永久删除文件
function sendToRecycleBin(absFile) {
  if (process.platform !== 'win32') { fs.unlinkSync(absFile); return }
  const quoted = absFile.replace(/'/g, "''")
  const cmd = "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile('" + quoted + "', 'OnlyErrorDialogs', 'SendToRecycleBin')"
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', cmd], { encoding: 'utf8', windowsHide: true, timeout: 30000 })
  if (r.status !== 0) throw new Error('移入回收站失败: ' + absFile + ' ' + (r.stderr || ''))
}

function removeEmptyParents(fromDir, stopAt) {
  let cur = fromDir
  while (path.resolve(cur) !== path.resolve(stopAt) && path.resolve(cur).startsWith(path.resolve(stopAt) + path.sep)) {
    try {
      if (fs.readdirSync(cur).length === 0) fs.rmdirSync(cur)
      else break
    } catch { break }
    cur = path.dirname(cur)
  }
}

const srcFiles = listRel(pkgRoot)
console.log('源目录: ' + pkgRoot + '（排除 test/）')
console.log('目标  : ' + dest + (dryRun ? '（dry-run，不写盘）' : ''))

if (!fs.existsSync(dest)) {
  console.log('目标目录不存在，' + (dryRun ? '将' : '已') + '完整写入 ' + srcFiles.length + ' 个文件')
  if (!dryRun) {
    for (const rel of srcFiles) {
      const to = assertInsideDest(path.join(dest, rel))
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.copyFileSync(path.join(pkgRoot, rel), to)
    }
  }
  process.exit(0)
}

// 安全护栏：只动确实是本插件的目录
const manifestPath = path.join(dest, '.minimax-plugin', 'plugin.json')
if (!fs.existsSync(manifestPath) || JSON.parse(fs.readFileSync(manifestPath, 'utf8')).name !== 'deepseek-harness') {
  console.error('拒绝同步：目标目录不是 deepseek-harness 插件目录 -> ' + dest)
  process.exit(1)
}

const dstFiles = listRel(dest)
const stale = dstFiles.filter(f => !srcFiles.includes(f))
const changed = []
const same = []

for (const rel of srcFiles) {
  const a = fs.readFileSync(path.join(pkgRoot, rel))
  const to = path.join(dest, rel)
  const b = fs.existsSync(to) ? fs.readFileSync(to) : null
  if (b && a.equals(b)) same.push(rel)
  else changed.push(rel)
}

console.log('一致 ' + same.length + '，待写入/更新 ' + changed.length + '，多余待清理 ' + stale.length)
for (const f of changed) console.log('  write   ' + f)
for (const f of stale) console.log('  recycle ' + f)

if (!dryRun) {
  for (const rel of changed) {
    const to = assertInsideDest(path.join(dest, rel))
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(path.join(pkgRoot, rel), to)
  }
  for (const rel of stale) {
    const target = assertInsideDest(path.join(dest, rel))
    sendToRecycleBin(target)
    removeEmptyParents(path.dirname(target), dest)
  }
  console.log('同步完成')
}
