'use strict'
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')

function stateDir(env) {
  const override = env.DSH_OPERATOR_HOME
  if (override && override.trim()) return path.resolve(override.trim())
  return path.join(os.homedir(), '.dsh-operator')
}

function ensureStateDir(env) {
  const dir = stateDir(env)
  fs.mkdirSync(path.join(dir, 'runs'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'web'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true })
  return dir
}

function isWritable(dir) {
  try {
    const probe = path.join(dir, '.write-probe')
    fs.writeFileSync(probe, 'x')
    fs.unlinkSync(probe)
    return true
  } catch { return false }
}

module.exports = { stateDir, ensureStateDir, isWritable }
