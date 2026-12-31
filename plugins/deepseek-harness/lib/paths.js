'use strict'
const fs = require('node:fs')
const path = require('node:path')

// 路径比较：只有 Windows 大小写不敏感，POSIX 必须区分大小写
function samePath(a, b) {
  if (a === null || a === undefined || b === null || b === undefined) return false
  const ra = path.resolve(String(a))
  const rb = path.resolve(String(b))
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

function isDirectory(p) {
  try { return fs.statSync(p).isDirectory() } catch { return false }
}

function isFile(p) {
  try { return fs.statSync(p).isFile() } catch { return false }
}

// 按 UTF-8 字符边界截取前 maxBytes 字节，不产生半截多字节字符（U+FFFD）
function headUtf8(text, maxBytes) {
  const s = text === null || text === undefined ? '' : String(text)
  const buf = Buffer.from(s, 'utf8')
  if (buf.length <= maxBytes) return s
  let end = Math.max(0, maxBytes)
  // 若 cut 位置落在多字节字符中间，则 buf[end] 必为续字节（10xxxxxx），向前退到字符首字节
  while (end > 0 && end < buf.length && (buf[end] & 0xC0) === 0x80) end -= 1
  return buf.subarray(0, end).toString('utf8')
}

// 按 UTF-8 字符边界保留末尾 maxBytes 字节
function tailUtf8(text, maxBytes) {
  const s = text === null || text === undefined ? '' : String(text)
  const buf = Buffer.from(s, 'utf8')
  if (buf.length <= maxBytes) return s
  let start = Math.max(0, buf.length - maxBytes)
  while (start < buf.length && (buf[start] & 0xC0) === 0x80) start += 1
  return buf.subarray(start).toString('utf8')
}

module.exports = { samePath, isDirectory, isFile, headUtf8, tailUtf8 }
