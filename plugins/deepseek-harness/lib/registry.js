'use strict'
const { spawnSync } = require('node:child_process')

function queryUninstallInstallLocations() {
  const keys = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ]
  const found = new Set()
  for (const key of keys) {
    const out = spawnSync('reg', ['query', key, '/s', '/v', 'InstallLocation'], { encoding: 'utf8', timeout: 8000, windowsHide: true })
    if (out.status !== 0 || !out.stdout) continue
    for (const line of out.stdout.split(/\r?\n/)) {
      const m = line.match(/InstallLocation\s+REG_SZ\s+(.+)$/)
      if (m && m[1].trim()) found.add(m[1].trim())
    }
  }
  return [...found]
}

module.exports = { queryUninstallInstallLocations }
