#!/usr/bin/env node
// 静态校验：清单字段、路径规则、包体限制、图标字节、Skill frontmatter、MCP 声明
// 用法：node scripts/validate-package.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const problems = []
const warnings = []

const SEGMENT_RE = /^[A-Za-z0-9._-]+$/
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
const NAME_RE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+].+)?$/
const CATEGORIES = ['Office', 'Studio', 'Design & Sites', 'Code', 'Business', 'Sales', 'Productivity', 'Tools', 'Science & Healthcare', 'Education', 'Other']
const KNOWN_MANIFEST_FIELDS = ['schemaVersion', 'name', 'displayName', 'version', 'description', 'author', 'icon', 'darkIcon', 'category', 'exampleQueries', 'apps', 'mcpServers', 'skills', 'agents', 'hooks', '$schema']
const KNOWN_MCP_FIELDS = ['type', 'command', 'args', 'env', 'description', 'timeout', 'url', 'headers']

function rel(p) { return path.relative(root, p).split(path.sep).join('/') }

function checkPathRules(relative) {
  if (!relative) return
  if (relative.includes('\\')) problems.push('路径含反斜杠: ' + relative)
  if (path.isAbsolute(relative)) problems.push('路径是绝对路径: ' + relative)
  const segments = relative.split('/')
  if (segments.length > 16) problems.push('路径段超过 16: ' + relative)
  if (Buffer.byteLength(relative) > 512) problems.push('路径超过 512 字节: ' + relative)
  for (const seg of segments) {
    if (!seg) { problems.push('路径有空段: ' + relative); continue }
    if (seg === '.' || seg === '..') problems.push('路径含 . 或 ..: ' + relative)
    if (seg.endsWith('.')) problems.push('路径段以 . 结尾: ' + relative)
    if (!SEGMENT_RE.test(seg)) problems.push('路径段含非法字符: ' + relative)
    if (Buffer.byteLength(seg) > 128) problems.push('路径段超过 128 字节: ' + relative)
    if (RESERVED.test(seg)) problems.push('路径段用了 Windows 保留名: ' + relative)
  }
}

function findDuplicateKeys(text) {
  const dups = []
  const stack = []
  let i = 0
  const n = text.length
  while (i < n) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (j < n) {
        if (text[j] === '\\') { j += 2; continue }
        if (text[j] === '"') break
        j += 1
      }
      const raw = text.slice(i, j + 1)
      let k = j + 1
      while (k < n && /\s/.test(text[k])) k += 1
      const top = stack[stack.length - 1]
      if (top && top.type === 'object' && text[k] === ':') {
        let key
        try { key = JSON.parse(raw) } catch { key = raw }
        if (top.keys.has(key)) dups.push(key)
        top.keys.add(key)
      }
      i = j + 1
      continue
    }
    if (c === '{') { stack.push({ type: 'object', keys: new Set() }); i += 1; continue }
    if (c === '[') { stack.push({ type: 'array', keys: null }); i += 1; continue }
    if (c === '}' || c === ']') { stack.pop(); i += 1; continue }
    i += 1
  }
  return dups
}

function readJson(relative) {
  const file = path.join(root, relative)
  if (!fs.existsSync(file)) { problems.push(relative + ': 文件不存在'); return null }
  const text = fs.readFileSync(file, 'utf8')
  if (text.charCodeAt(0) === 0xfeff) problems.push(relative + ': 含 BOM')
  if (!text.trim().startsWith('{')) problems.push(relative + ': 根不是对象')
  let parsed
  try { parsed = JSON.parse(text) } catch (e) { problems.push(relative + ': JSON 解析失败 ' + e.message); return null }
  const dups = findDuplicateKeys(text)
  if (dups.length) problems.push(relative + ': 有重复键 ' + dups.join(', '))
  if (!text.endsWith('\n')) warnings.push(relative + ': 结尾没有换行')
  return parsed
}

function sniffImage(buf) {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg'
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  return null
}

function checkImage(relative) {
  if (!relative) return
  const file = path.join(root, relative)
  if (!fs.existsSync(file)) { problems.push('图标不存在: ' + relative); return }
  const ext = path.extname(relative).toLowerCase().replace('.', '')
  const kind = sniffImage(fs.readFileSync(file))
  const expected = ext === 'jpg' ? 'jpeg' : ext
  if (!kind) problems.push('图标不是 PNG/JPEG/WebP: ' + relative)
  else if (kind !== expected) problems.push('图标扩展名与字节不一致: ' + relative + '（字节是 ' + kind + '）')
}

function checkSkill(relative) {
  const file = path.join(root, relative)
  if (!fs.existsSync(file)) { problems.push('Skill 文件不存在: ' + relative); return }
  const text = fs.readFileSync(file, 'utf8')
  if (text.charCodeAt(0) === 0xfeff) problems.push(relative + ': 含 BOM')
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
  if (!m) { problems.push(relative + ': 缺 frontmatter'); return }
  const dirName = path.basename(path.dirname(relative))
  const name = m[1].match(/^name:\s*(.+)$/m)
  if (!name || name[1].trim() !== dirName) problems.push(relative + ': frontmatter name 与目录名不一致')
  if (!/^description:\s*\S/m.test(m[1])) problems.push(relative + ': 缺 description')
}

function checkMcp(relative) {
  const doc = readJson(relative)
  if (!doc) return
  if (doc.schemaVersion !== 1) problems.push(relative + ': schemaVersion 必须是 1')
  const servers = doc.mcpServers
  if (!servers || typeof servers !== 'object' || Array.isArray(servers) || Object.keys(servers).length === 0) {
    problems.push(relative + ': mcpServers 必须是非空对象')
    return
  }
  for (const [name, server] of Object.entries(servers)) {
    if (!NAME_RE.test(name)) problems.push(relative + ': MCP 名不合规 ' + name)
    if (!server || typeof server !== 'object') { problems.push(relative + ': ' + name + ' 不是对象'); continue }
    for (const key of Object.keys(server)) {
      if (!KNOWN_MCP_FIELDS.includes(key)) problems.push(relative + ': ' + name + ' 出现未定义字段 ' + key)
    }
    if (!['stdio', 'streamable-http', 'sse'].includes(server.type)) {
      problems.push(relative + ': ' + name + ' 的 type 不受支持 ' + server.type)
      continue
    }
    if (server.type === 'stdio') {
      if (typeof server.command !== 'string' || !server.command || /[\\/]/.test(server.command)) {
        problems.push(relative + ': ' + name + ' 的 command 必须是 PATH 上的可执行名（不能带斜杠）')
      }
      const args = server.args === undefined ? [] : server.args
      if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) problems.push(relative + ': ' + name + ' 的 args 必须是字符串数组')
      for (const a of args || []) {
        if (path.isAbsolute(a) || a.includes('\\') || a.split('/').includes('..')) problems.push(relative + ': ' + name + ' 的 arg 不合规 ' + a)
      }
    } else {
      if (typeof server.url !== 'string' || !/^https?:\/\//.test(server.url)) problems.push(relative + ': ' + name + ' 的 url 必须是 http(s) 地址')
    }
    if (server.env !== undefined) {
      if (!server.env || typeof server.env !== 'object' || Array.isArray(server.env)) problems.push(relative + ': ' + name + ' 的 env 必须是对象')
      else for (const [k, v] of Object.entries(server.env)) if (typeof v !== 'string') problems.push(relative + ': ' + name + ' 的 env.' + k + ' 必须是字符串')
    }
    if (server.timeout !== undefined && (!Number.isInteger(server.timeout) || server.timeout <= 0)) {
      problems.push(relative + ': ' + name + ' 的 timeout 必须是正整数毫秒')
    }
  }
}

const pkgJson = readJson('package.json')
const manifest = readJson('.minimax-plugin/plugin.json')
if (manifest && pkgJson) {
  if (pkgJson.version !== manifest.version) problems.push('package.json version (' + pkgJson.version + ') 与清单 version (' + manifest.version + ') 不一致')
  if (!fs.existsSync(path.join(root, 'server.js'))) problems.push('server.js 不存在')
}
if (manifest) {
  const required = ['schemaVersion', 'name', 'version', 'description', 'author', 'icon', 'category', 'exampleQueries', 'apps', 'mcpServers', 'skills']
  for (const key of required) if (!(key in manifest)) problems.push('清单缺字段: ' + key)
  for (const key of Object.keys(manifest)) if (!KNOWN_MANIFEST_FIELDS.includes(key)) warnings.push('清单出现未定义字段（运行时会忽略）: ' + key)
  if (manifest.schemaVersion !== 1) problems.push('schemaVersion 必须是 1')
  if (!NAME_RE.test(manifest.name || '')) problems.push('清单 name 不合规')
  if (manifest.name !== path.basename(root)) problems.push('清单 name 与目录名不一致: ' + manifest.name)
  if (!SEMVER_RE.test(manifest.version || '')) problems.push('版本不是 SemVer')
  if (!CATEGORIES.includes(manifest.category)) problems.push('category 不在允许列表内: ' + manifest.category)
  if (typeof manifest.description !== 'string' || !manifest.description.trim()) problems.push('description 为空')
  if (typeof manifest.author !== 'string' || !manifest.author.trim()) problems.push('author 为空')
  if (!Array.isArray(manifest.exampleQueries) || !manifest.exampleQueries.length) problems.push('exampleQueries 为空')
  else for (const q of manifest.exampleQueries) if (typeof q !== 'string' || !q.trim()) problems.push('exampleQueries 有空白项')
  for (const key of ['apps', 'mcpServers', 'skills']) {
    if (!Array.isArray(manifest[key])) problems.push('清单 ' + key + ' 必须是数组')
  }
  const referenced = [manifest.icon, manifest.darkIcon, ...(manifest.mcpServers || []), ...(manifest.skills || []), ...(manifest.apps || []), ...(manifest.agents || []), ...(manifest.hooks || [])]
  for (const relative of referenced) {
    if (!relative) continue
    checkPathRules(relative)
    if (!fs.existsSync(path.join(root, relative))) problems.push('清单引用的文件不存在: ' + relative)
  }
  checkImage(manifest.icon)
  if (manifest.darkIcon) checkImage(manifest.darkIcon)
  for (const relative of manifest.mcpServers || []) checkMcp(relative)
  for (const relative of manifest.skills || []) {
    if (!/^skills\/[A-Za-z0-9._-]+\/SKILL\.md$/.test(relative || '')) problems.push('Skill 路径形状不对: ' + relative)
    else checkSkill(relative)
  }
  const effective = (manifest.apps || []).length + (manifest.mcpServers || []).length + (manifest.skills || []).length
    + (manifest.agents || []).length + (manifest.hooks || []).length
  if (effective === 0 && !manifest.appearance) problems.push('没有任何有效能力（apps / mcpServers / skills / agents / hooks）')
}

let fileCount = 0
let entryCount = 0
let totalBytes = 0
const lowerPaths = new Map()
;(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    const relative = rel(full)
    entryCount += 1
    checkPathRules(relative)
    const lower = relative.toLowerCase()
    if (lowerPaths.has(lower)) problems.push('大小写不敏感路径冲突: ' + relative + ' 与 ' + lowerPaths.get(lower))
    else lowerPaths.set(lower, relative)
    if (entry.isSymbolicLink()) { problems.push('存在符号链接: ' + relative); continue }
    if (entry.isDirectory()) { walk(full); continue }
    if (!entry.isFile()) { problems.push('非常规文件: ' + relative); continue }
    fileCount += 1
    const size = fs.statSync(full).size
    totalBytes += size
    if (size > 16 * 1024 * 1024) problems.push('单文件超过 16 MiB: ' + relative)
    if (!/\.(js|mjs|cjs|json|md)$/.test(entry.name)) continue
    const text = fs.readFileSync(full, 'utf8')
    if (text.charCodeAt(0) === 0xfeff) problems.push(relative + ': 含 BOM')
  }
})(root)

if (entryCount > 2048) problems.push('条目数超过 2048: ' + entryCount)
if (fileCount > 1024) problems.push('文件数超过 1024: ' + fileCount)
if (totalBytes > 64 * 1024 * 1024) problems.push('总体积超过 64 MiB')

for (const w of warnings) console.error('warn: ' + w)
if (problems.length) {
  console.error('VALIDATION FAIL')
  for (const p of problems) console.error(' - ' + p)
  process.exit(1)
}
console.log('VALIDATION PASS files=' + fileCount + ' entries=' + entryCount + ' bytes=' + totalBytes)
