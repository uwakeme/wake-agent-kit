'use strict'

const PACKAGE_RE = /^[A-Za-z0-9@._/-]+$/
const PLUGIN_COMMANDS = ['list', 'add', 'remove', 'why', 'allow-version', 'revoke-version', 'version-exemptions']
const NEEDS_PACKAGES = ['add', 'remove', 'why', 'allow-version']
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const TRUSTED_HOST_RE = /^[A-Za-z0-9*][A-Za-z0-9.*:-]*$/

function isValidProfile(value) { return typeof value === 'string' && NAME_RE.test(value) }
function isValidPermissionMode(value) { return typeof value === 'string' && NAME_RE.test(value) }
function isValidTrustedHost(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 253 && TRUSTED_HOST_RE.test(value)
}
function isValidHttpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s"'<>]/.test(value)) return false
  try { new URL(value); return true } catch { return false }
}

function buildConfigArgs({ profile = 'headless', mode = 'composed', patch = [] } = {}) {
  const flag = mode === 'schema' ? '--dump-config-schema' : mode === 'default' ? '--dump-default-config' : '--dump-config'
  const args = ['--profile', profile]
  for (const p of patch) args.push('--patch', p)
  args.push(flag)
  return { args }
}

function buildPluginArgs({ profile, command, packages = [], acceptRisk = false } = {}) {
  if (!PLUGIN_COMMANDS.includes(command)) throw new Error('不支持的 plugin 子命令: ' + command)
  if (NEEDS_PACKAGES.includes(command) && packages.length === 0) throw new Error('该子命令需要包名')
  for (const p of packages) if (!PACKAGE_RE.test(p)) throw new Error('包名不合法: ' + p)
  if (command === 'allow-version' && acceptRisk !== true) throw new Error('allow-version 需要显式 acceptRisk: true')
  const args = ['plugin', '--profile', profile, command]
  for (const p of packages) args.push(p)
  if (command === 'allow-version') args.push('--accept-risk')
  return { args }
}

module.exports = {
  buildConfigArgs, buildPluginArgs, PLUGIN_COMMANDS,
  isValidProfile, isValidPermissionMode, isValidTrustedHost, isValidHttpUrl,
}
