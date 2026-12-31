import test from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const { buildConfigArgs, buildPluginArgs } = require('../lib/commands.js')

test("config dump 三种模式", () => {
  assert.deepEqual(buildConfigArgs({ profile: 'headless', mode: 'composed' }).args, ['--profile', 'headless', '--dump-config'])
  assert.deepEqual(buildConfigArgs({ profile: 'headless', mode: 'schema' }).args, ['--profile', 'headless', '--dump-config-schema'])
  assert.deepEqual(buildConfigArgs({ profile: 'headless', mode: 'default' }).args, ['--profile', 'headless', '--dump-default-config'])
})

test("config dump 的 patch 排在 dump 开关之前", () => {
  assert.deepEqual(
    buildConfigArgs({ profile: 'web', mode: 'composed', patch: ['D:/overlays/a.yml'] }).args,
    ['--profile', 'web', '--patch', 'D:/overlays/a.yml', '--dump-config'],
  )
})

test("plugin 子命令白名单与包名校验", () => {
  assert.deepEqual(buildPluginArgs({ profile: 'web', command: 'list' }).args, ['plugin', '--profile', 'web', 'list'])
  assert.deepEqual(buildPluginArgs({ profile: 'web', command: 'add', packages: ['@scope/pkg'] }).args, ['plugin', '--profile', 'web', 'add', '@scope/pkg'])
  assert.throws(() => buildPluginArgs({ profile: 'web', command: 'add', packages: ['bad;pkg'] }), /包名/)
  assert.throws(() => buildPluginArgs({ profile: 'web', command: 'add' }), /需要包名/)
  assert.throws(() => buildPluginArgs({ profile: 'web', command: 'rm-rf' }), /不支持的 plugin 子命令/)
})

test("allow-version 必须显式 acceptRisk，且会带上 --accept-risk", () => {
  assert.throws(() => buildPluginArgs({ profile: 'web', command: 'allow-version', packages: ['@everme/dsh@0.7.0'], acceptRisk: false }), /acceptRisk/)
  assert.throws(() => buildPluginArgs({ profile: 'web', command: 'allow-version', packages: ['@everme/dsh@0.7.0'] }), /acceptRisk/)
  assert.deepEqual(
    buildPluginArgs({ profile: 'headless', command: 'allow-version', packages: ['@everme/dsh@0.7.0'], acceptRisk: true }).args,
    ['plugin', '--profile', 'headless', 'allow-version', '@everme/dsh@0.7.0', '--accept-risk'],
  )
})

test("acceptRisk 只对 allow-version 有意义，add 不受它影响", () => {
  assert.deepEqual(
    buildPluginArgs({ profile: 'web', command: 'add', packages: ['pkg'], acceptRisk: false }).args,
    ['plugin', '--profile', 'web', 'add', 'pkg'],
  )
})
