'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { toolError } = require('./errors')
const { resolveLaunchSpec, detectCapabilities, runDshAsync, TESTED_VERSION, isValidName } = require('./dsh')
const { ensureStateDir, isWritable } = require('./state')
const runs = require('./runs')
const sessions = require('./sessions')
const { buildConfigArgs, buildPluginArgs, PLUGIN_COMMANDS, isValidProfile, isValidPermissionMode, isValidTrustedHost, isValidHttpUrl } = require('./commands')
const { shrinkRecord } = require('./events')
const { samePath, isDirectory, isFile, headUtf8, tailUtf8 } = require('./paths')
const { pidAlive } = require('./proc')
const web = require('./web')

const RUN_ID_RE = /^run-[A-Za-z0-9-]+$/
const VERSION_RE = /\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\b/
const SPEC_TTL_MS = 10 * 60 * 1000
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000

let specCache = null
let capCache = null
// 进程内同会话启动互斥（防两个并发 dsh_run_start 在 await 间隙同时通过 SESSION_BUSY 检查）
const pendingSessions = new Set()

function getSpec({ refresh = false } = {}) {
  if (!refresh && specCache && Date.now() - specCache.at < SPEC_TTL_MS) return specCache.spec
  const spec = resolveLaunchSpec()
  const prevCommand = specCache && specCache.spec && specCache.spec.command
  specCache = { spec, at: Date.now() }
  if (prevCommand !== spec.command) capCache = null
  return spec
}

async function getCapabilities(spec) {
  if (capCache && capCache.command === spec.command && Date.now() - capCache.at < SPEC_TTL_MS) return capCache.capabilities
  const capabilities = await detectCapabilities(spec)
  capCache = { command: spec.command, capabilities, at: Date.now() }
  return capabilities
}

function invalidateSpec() {
  specCache = null
  capCache = null
}

function ensureState() {
  try {
    return { dir: ensureStateDir(process.env) }
  } catch (err) {
    return { error: toolError('STATE_DIR_UNWRITABLE', '状态目录不可用: ' + String(err && err.message || err), '检查 DSH_OPERATOR_HOME 指向的目录权限') }
  }
}

function resolveRunDir(stateDirPath, runId) {
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId)) {
    return { error: toolError('INVALID_ARGUMENT', 'runId 格式不对: ' + String(runId), 'runId 形如 run-20261230-171900-a1b2c3，用 dsh_run_list 查') }
  }
  const dir = path.join(stateDirPath, 'runs', runId)
  if (!fs.existsSync(dir)) return { error: toolError('RUN_NOT_FOUND', '没有这个 run: ' + runId, '用 dsh_run_list 列出已有 run') }
  return { dir }
}

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function extractVersion(out) {
  for (const line of String(out.stdout || '').split(/\r?\n/)) {
    const m = line.match(VERSION_RE)
    if (m) return m[0]
  }
  for (const line of String(out.stderr || '').split(/\r?\n/)) {
    if (line.includes('skipping profile bundle')) continue
    const m = line.match(VERSION_RE)
    if (m) return m[0]
  }
  return null
}

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

// 实例的 stdout/stderr 合并写在同一日志文件时只读一次
function readWebLog(instance) {
  const paths = [...new Set([instance.logPath, instance.stderrPath].filter(Boolean))]
  return paths.map(p => web.readLog(p)).join('\n')
}

// 校验 profile 格式；若本机已有 profiles 目录，则核对它在已有列表里
function validateProfileName(home, profile, { mustExist = true } = {}) {
  if (!isValidProfile(profile)) {
    return toolError('INVALID_ARGUMENT', 'profile 名称不合法: ' + profile, '只用字母、数字、点、下划线、连字符，且以字母或数字开头')
  }
  if (mustExist) {
    const known = sessions.listProfiles(home)
    if (known.length > 0 && !known.includes(profile)) {
      return toolError('INVALID_ARGUMENT', 'profile "' + profile + '" 不存在（当前已有：' + known.join(', ') + '）', '换一个已存在的 profile；新建 profile 请先在 dsh 里初始化')
    }
  }
  return null
}

function mapRunStartError(err) {
  const code = err && (err.code === 'WORKSPACE_NOT_FOUND' || err.code === 'INVALID_ARGUMENT' || err.code === 'SPAWN_FAILED') ? err.code : 'SPAWN_FAILED'
  if (code === 'SPAWN_FAILED') invalidateSpec()
  const hints = {
    WORKSPACE_NOT_FOUND: '传一个存在的目录绝对路径（不是文件）',
    INVALID_ARGUMENT: '检查传给 dsh 的参数；若使用 .cmd 的 shell 规格，参数里不能含 & | % ^ 等特殊字符',
    SPAWN_FAILED: '确认后台启动器（PowerShell Start-Process）与泵进程可用（PowerShell 不可用时会回退直接启动）；必要时先跑一次 dsh_doctor',
  }
  return toolError(code, String(err && err.message || err), hints[code])
}

const TOOLS = [
  {
    name: 'dsh_doctor',
    description: '诊断本机 DeepSeek Harness 环境：定位 dsh、读取版本、并行探测可用参数、检查状态目录与已索引会话。只读，不启动 agent、不消耗模型额度。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      const spec = getSpec({ refresh: true })
      if (!spec.command) {
        return toolError('DSH_NOT_FOUND', '本机没有找到可用的 dsh 命令',
          '安装 DeepSeek Harness 桌面版（或让 dsh 在 PATH 上），或用环境变量 DSH_OPERATOR_CLI 指向 dsh.cmd / 可执行文件后重试')
      }
      const state = ensureState()
      if (state.error) return state.error
      // doctor 是诊断入口：强制清能力缓存，防同路径升级 dsh 后读到旧 --json/--session-id 探测结果
      capCache = null
      const [versionOut, capabilities] = await Promise.all([
        runDshAsync(spec, ['--version'], { timeoutMs: 60000 }),
        getCapabilities(spec),
      ])
      if (versionOut.spawnError) {
        invalidateSpec()
        return toolError('SPAWN_FAILED', 'dsh 启动失败: ' + versionOut.spawnError,
          '确认 ' + spec.command + ' 存在且可执行；必要时用 DSH_OPERATOR_CLI 指定正确路径')
      }
      const version = extractVersion(versionOut)
      const warnings = []
      if (version !== TESTED_VERSION) warnings.push('dsh 版本 ' + (version || '未知') + ' 与已验证版本 ' + TESTED_VERSION + ' 不一致，可能有破坏性变更')
      if ((versionOut.stderr || '').includes('skipping profile bundle')) warnings.push('dsh 启动时有插件被跳过（版本不兼容），属警告不是失败')
      if (!capabilities.headless.includes('--json')) warnings.push('当前 dsh 没有 --json，事件流不可用')
      if (!capabilities.headless.includes('--session-id')) warnings.push('当前 dsh 没有 --session-id，无法续跑会话')
      const home = sessions.dshHome(process.env)
      const riskyPatches = sessions.headlessPatchRisks(home)
      if (riskyPatches.length) {
        warnings.push('headless profile 的 ' + riskyPatches.join(' / ') + ' 里有 failOnStartupError 的 MCP 客户端：启动会变慢，客户端起不来时整次 run 会失败')
      }
      const allRuns = runs.listRuns(state.dir, { includeFinished: true, limit: 1000 }).runs
      const sessionIndex = sessions.listSessions({ home, limit: 1000, includeSubagents: true })
      return {
        ok: capabilities.headless.includes('--json'),
        dsh: { path: spec.command, source: spec.source, version, testedVersion: TESTED_VERSION, versionMatch: version === TESTED_VERSION },
        node: { version: process.version },
        home: { dshHome: home, profiles: sessions.listProfiles(home) },
        capabilities,
        state: {
          dir: state.dir, writable: isWritable(state.dir),
          runs: { active: allRuns.filter(r => r.state === 'running').length, total: allRuns.length },
        },
        sessions: { indexed: sessionIndex.sessions.length, source: sessionIndex.source },
        warnings,
      }
    },
  },
  {
    name: 'dsh_run_start',
    description: '后台启动一次 DeepSeek Harness 任务并立即返回 runId（不阻塞；泵进程独立于 MCP 服务存活，宿主树杀 MCP 也不会打断 run）。每次运行都会消耗 dsh 配置的模型额度；插件不注入任何权限预设，不传 permissionMode / approvalPolicy / addDir 时权限完全由 dsh 自身配置决定。timeoutMs 可选，由泵进程执行超时终止（MCP 服务重启后仍有效）。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '交给 dsh 的任务文本（以 - 开头也可，内部自动加 -- 分隔）' },
        cwd: { type: 'string', description: '工作目录绝对路径（给了 sessionId 时可省略，默认取会话记录的工作目录）' },
        sessionId: { type: 'string', description: '要续跑的会话 id' },
        permissionMode: { type: 'string', description: 'dsh 权限预设名；不传表示沿用 dsh 自身配置' },
        approvalPolicy: { type: 'string', enum: ['ask', 'never'], description: '审批策略；不传表示沿用 dsh 自身配置' },
        addDir: { type: 'array', items: { type: 'string' }, description: '额外可写目录（必须已存在的绝对路径目录）' },
        patch: { type: 'array', items: { type: 'string' }, description: '额外的 profile 覆盖层文件（必须已存在的绝对路径文件）' },
        profile: { type: 'string', description: 'dsh profile，默认 headless，必须是已初始化的 profile' },
        timeoutMs: { type: 'number', description: '可选超时（毫秒，100 到 86400000），默认不设；由泵进程执行，不随 MCP 退出失效' },
      },
      required: ['task'],
      additionalProperties: false,
    },
    handler: async args => {
      let spec = getSpec()
      if (!spec.command) spec = getSpec({ refresh: true })
      if (!spec.command) {
        return toolError('DSH_NOT_FOUND', '本机没有找到可用的 dsh 命令',
          '安装 DeepSeek Harness 桌面版，或用环境变量 DSH_OPERATOR_CLI 指向 dsh.cmd / 可执行文件后重试')
      }
      const task = typeof args.task === 'string' ? args.task : ''
      if (!task.trim()) {
        return toolError('INVALID_ARGUMENT', 'task 不能为空', '传一句要交给 dsh 的任务文本')
      }
      const taskBytes = Buffer.byteLength(task)
      const taskLimit = spec.kind === 'shell' ? 1024 * 1024 : 16000
      if (taskBytes > taskLimit) {
        return toolError('TASK_TOO_LONG', '任务文本 ' + taskBytes + ' 字节，超过上限 ' + taskLimit + ' 字节',
          '缩短任务文本，或把长内容写进文件让 dsh 自己读（命令行有长度上限）')
      }
      let cwd = args.cwd ? String(args.cwd) : null
      if (cwd && (!path.isAbsolute(cwd) || !isDirectory(cwd))) {
        return toolError('WORKSPACE_NOT_FOUND', '工作目录不存在或不是目录: ' + cwd, '给一个存在的绝对目录路径')
      }
      const sessionId = args.sessionId ? String(args.sessionId) : null
      if (sessionId) {
        const session = sessions.getSession(sessions.dshHome(process.env), sessionId)
        if (!session) {
          return toolError('SESSION_NOT_FOUND', '找不到会话: ' + sessionId, '用 dsh_sessions_list 列出已有会话')
        }
        const blockers = sessions.resumeBlockers(session)
        if (blockers.length) {
          return toolError('SESSION_NOT_RESUMABLE', '该会话不能被 headless 续跑：' + blockers.join('；'),
            '用 dsh_session_get 看 resumeBlockers；带 agent preset 的会话请改用新会话')
        }
        if (!cwd) {
          cwd = session.cwd
        } else if (session.cwd && !samePath(cwd, session.cwd)) {
          return toolError('SESSION_NOT_RESUMABLE', 'cwd 与会话记录的工作目录不一致：' + session.cwd,
            '把 cwd 换成会话记录里的目录，或改用新会话')
        }
        // 续跑时 session.cwd 也要做存在且为目录的校验（会话记录里的目录可能已被删除）
        if (!cwd || !isDirectory(cwd)) {
          return toolError('WORKSPACE_NOT_FOUND', '会话记录的工作目录已不存在或不是目录: ' + cwd, '改用新会话，或恢复该目录后重试')
        }
      } else if (!cwd) {
        return toolError('INVALID_ARGUMENT', '没有 sessionId 时必须给 cwd', '传工作目录绝对路径')
      }

      const approvalPolicy = args.approvalPolicy ? String(args.approvalPolicy) : null
      if (approvalPolicy && approvalPolicy !== 'ask' && approvalPolicy !== 'never') {
        return toolError('INVALID_ARGUMENT', 'approvalPolicy 只能是 ask 或 never', '改成 ask / never，或不传')
      }
      if (args.permissionMode !== undefined && args.permissionMode !== null && !isValidPermissionMode(String(args.permissionMode))) {
        return toolError('INVALID_ARGUMENT', 'permissionMode 格式不对: ' + args.permissionMode, '只用字母、数字、点、下划线、连字符，如 workspace-write')
      }
      for (const key of ['addDir', 'patch']) {
        const list = args[key]
        if (list === undefined || list === null) continue
        if (!Array.isArray(list) || list.some(p => typeof p !== 'string' || !path.isAbsolute(p))) {
          return toolError('INVALID_ARGUMENT', key + ' 必须是绝对路径数组', '每个元素都写绝对路径')
        }
        for (const p of list) {
          if (key === 'patch' && !isFile(p)) return toolError('INVALID_ARGUMENT', 'patch 文件不存在或不是文件: ' + p, '确认覆盖层文件路径正确')
          if (key === 'addDir' && !isDirectory(p)) return toolError('INVALID_ARGUMENT', 'addDir 目录不存在或不是目录: ' + p, '确认目录已存在')
        }
      }
      const home = sessions.dshHome(process.env)
      const profile = args.profile ? String(args.profile) : 'headless'
      const profileErr = validateProfileName(home, profile, { mustExist: true })
      if (profileErr) return profileErr

      let timeoutMs = null
      if (args.timeoutMs !== undefined && args.timeoutMs !== null) {
        if (typeof args.timeoutMs !== 'number' || !Number.isFinite(args.timeoutMs) || args.timeoutMs <= 0) {
          return toolError('INVALID_ARGUMENT', 'timeoutMs 必须是正数（毫秒）', '例如 timeoutMs: 300000 表示 5 分钟；不需要超时就别传')
        }
        timeoutMs = clampInt(args.timeoutMs, null, 100, MAX_TIMEOUT_MS)
      }

      const capabilities = await getCapabilities(spec)
      if (!capabilities.headless.includes('--json')) {
        return toolError('CAPABILITY_MISSING', '当前 dsh 的 headless 不支持 --json', '升级 DeepSeek Harness 后重试')
      }
      if (sessionId && !capabilities.headless.includes('--session-id')) {
        return toolError('CAPABILITY_MISSING', '当前 dsh 的 headless 不支持 --session-id，无法续跑', '升级 DeepSeek Harness，或改用新会话')
      }

      const state = ensureState()
      if (state.error) return state.error

      // 同会话互斥：检查 + 启动放进同一临界区
      if (sessionId) {
        if (pendingSessions.has(sessionId)) {
          return toolError('SESSION_BUSY', '会话 ' + sessionId + ' 正在启动 run', '等当前启动完成后再试')
        }
        const active = runs.listRuns(state.dir, { includeFinished: false, limit: 1000 }).runs
          .filter(r => r.sessionId === sessionId)
        if (active.length) {
          return toolError('SESSION_BUSY', '会话 ' + sessionId + ' 已有活跃 run: ' + active.map(r => r.runId).join(', '),
            '等它结束或用 dsh_run_cancel 取消后再续跑')
        }
        pendingSessions.add(sessionId)
      }

      try {
        const created = await runs.createRun({
          stateDir: state.dir, spec, task, cwd, sessionId,
          permissionMode: args.permissionMode ? String(args.permissionMode) : null,
          approvalPolicy,
          addDir: args.addDir || [], patch: args.patch || [],
          profile, timeoutMs,
        })
        return {
          runId: created.runId, pid: created.pid, startedAt: created.startedAt, cwd, profile,
          detached: created.detached || null,
          logPaths: { events: path.join(created.dir, 'events.ndjson'), stderr: path.join(created.dir, 'stderr.log') },
          note: '后台运行中：用 dsh_run_status 看进度，dsh_run_result 取最终答案',
          ...(created.detached === 'fallback'
            ? { warning: 'PowerShell 启动器不可用，已回退到 detached 直接启动：宿主树杀 MCP 服务时可能连带终止本次 run' }
            : {}),
        }
      } catch (err) {
        return mapRunStartError(err)
      } finally {
        if (sessionId) pendingSessions.delete(sessionId)
      }
    },
  },
  {
    name: 'dsh_run_status',
    description: '查看一次后台 run 的状态与进度（从落盘事件派生，MCP 服务重启后仍可查）。用量只累加出现过 usage 的步，缺失的步单独计数；tail 事件单条上限 4 KiB；记录里的 PID 已被其他进程复用时状态记为 failed 且 stale: true。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'dsh_run_start 返回的 runId' },
        tailEvents: { type: 'number', description: '返回末尾多少条事件，默认 5，上限 50' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    handler: async args => {
      const state = ensureState()
      if (state.error) return state.error
      const target = resolveRunDir(state.dir, args.runId)
      if (target.error) return target.error
      return runs.runStatus(target.dir, { tailEvents: clampInt(args.tailEvents, 5, 1, 50) })
    },
  },
  {
    name: 'dsh_run_events',
    description: '分页读取一次 run 的事件流（session / status / thinking / text / tool_call / tool_result / final / error）。单条事件超过 4 KiB 会按字节截断并标记。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'runId' },
        fromSeq: { type: 'number', description: '从哪个序号开始读，默认 0' },
        limit: { type: 'number', description: '最多返回多少条，默认 50，上限 200' },
        types: { type: 'array', items: { type: 'string' }, description: '只返回这些事件类型，如 ["tool_call","tool_result"]' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    handler: async args => {
      const state = ensureState()
      if (state.error) return state.error
      const target = resolveRunDir(state.dir, args.runId)
      if (target.error) return target.error
      const types = args.types === undefined || args.types === null ? null : args.types
      if (types !== null && (!Array.isArray(types) || types.some(t => typeof t !== 'string'))) {
        return toolError('INVALID_ARGUMENT', 'types 必须是字符串数组', '例如 ["tool_call","tool_result"]')
      }
      const page = runs.runEvents(target.dir, {
        fromSeq: clampInt(args.fromSeq, 0, 0, Number.MAX_SAFE_INTEGER),
        limit: clampInt(args.limit, 50, 1, 200),
        types,
      })
      let truncated = false
      const events = page.events.map(rec => {
        const shrunk = shrinkRecord(rec)
        if (shrunk.truncated) truncated = true
        return shrunk.record
      })
      return { runId: args.runId, events, nextSeq: page.nextSeq, total: page.total, truncated }
    },
  },
  {
    name: 'dsh_run_result',
    description: '取一次 run 的最终答案（final 事件的文本）。run 还没结束时不返回答案，只给状态与提示。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'runId' },
        maxBytes: { type: 'number', description: '答案文本上限（字节），默认 100000' },
      },
      required: ['runId'],
      additionalProperties: false,
    },
    handler: async args => {
      const state = ensureState()
      if (state.error) return state.error
      const target = resolveRunDir(state.dir, args.runId)
      if (target.error) return target.error
      return runs.runResult(target.dir, { maxBytes: clampInt(args.maxBytes, 100000, 1000, 5000000) })
    },
  },
  {
    name: 'dsh_run_cancel',
    description: '取消一次仍在运行的 run（先核对进程存活与映像名再杀进程树，同时处理 pump 与 dsh 子进程；映像名核对不到时拒绝杀）。已经结束的 run 返回 RUN_ALREADY_FINISHED；若进程早已退出会如实返回 killed:false 并补齐状态；记录里的 PID 已被其他进程复用时按过期记录归档为 failed（stale: true），不会误杀无关进程。',
    inputSchema: {
      type: 'object',
      properties: { runId: { type: 'string', description: 'runId' } },
      required: ['runId'],
      additionalProperties: false,
    },
    handler: async args => {
      const state = ensureState()
      if (state.error) return state.error
      const target = resolveRunDir(state.dir, args.runId)
      if (target.error) return target.error
      if (runs.readExit(target.dir)) {
        return toolError('RUN_ALREADY_FINISHED', 'run 已经结束: ' + args.runId, '用 dsh_run_result 取结果，或 dsh_run_status 看状态')
      }
      const out = await runs.cancelRun(target.dir)
      if (out.stillAlive && out.stillAlive.length) {
        return toolError('SPAWN_FAILED', '终止失败：进程仍在运行（PID ' + out.stillAlive.join(', ') + '），run 仍可能消耗额度',
          '未写入 cancelled 标记，当前状态仍为 ' + runs.runState(target.dir) + '；请检查权限后重试 dsh_run_cancel，或手动结束上述进程')
      }
      if (out.stale) {
        return {
          runId: args.runId, state: runs.runState(target.dir), killed: out.killed, stale: true,
          hint: out.killed
            ? '已终止仍属于本 run 的包装进程；记录里的另一个 PID 已被其他进程占用，已按过期记录归档'
            : '记录里的 PID 已不属于本 run（已被其他进程复用），已按过期记录归档，不会去杀无关进程',
        }
      }
      return {
        runId: args.runId, state: runs.runState(target.dir), killed: out.killed,
        hint: out.killed
          ? '已终止进程树并确认进程已退出'
          : '进程已自行退出，已记录 cancelled 状态',
      }
    },
  },
  {
    name: 'dsh_run_list',
    description: '列出状态目录里的 run（按开始时间倒序），含状态、工作目录、会话、任务摘要与事件日志体积。v0.2 不自动清理，删除交给用户。',
    inputSchema: {
      type: 'object',
      properties: {
        includeFinished: { type: 'boolean', description: '是否包含已结束的 run，默认 true' },
        limit: { type: 'number', description: '最多返回多少条，默认 50，上限 200' },
      },
      additionalProperties: false,
    },
    handler: async args => {
      const state = ensureState()
      if (state.error) return state.error
      const includeFinished = args.includeFinished === undefined ? true : Boolean(args.includeFinished)
      return runs.listRuns(state.dir, { includeFinished, limit: clampInt(args.limit, 50, 1, 200) })
    },
  },
  {
    name: 'dsh_sessions_list',
    description: '列出本机 dsh 会话（读投影缓存，缺失时退回会话目录）。每条都带 headlessResumable 与中文 resumeBlockers，可直接判断能不能续跑。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '按工作目录过滤（绝对路径，正斜杠/反斜杠均可）' },
        query: { type: 'string', description: '标题子串，不区分大小写' },
        limit: { type: 'number', description: '最多返回多少条，默认 50，上限 200' },
        includeSubagents: { type: 'boolean', description: '是否包含 subagent 会话，默认 false' },
      },
      additionalProperties: false,
    },
    handler: async args => {
      const home = sessions.dshHome(process.env)
      const listed = sessions.listSessions({
        home,
        cwd: args.cwd ? String(args.cwd) : null,
        query: args.query ? String(args.query) : null,
        limit: clampInt(args.limit, 50, 1, 200),
        includeSubagents: Boolean(args.includeSubagents),
      })
      return {
        sessions: listed.sessions.map(s => {
          const blockers = sessions.resumeBlockers(s)
          return {
            sessionId: s.sessionId, cwd: s.cwd, workingDirectory: s.workingDirectory,
            title: s.title, createdAt: s.createdAt, lastPromptAt: s.lastPromptAt, blank: s.blank,
            model: s.model, provider: s.provider, permissions: s.permissions, agentPreset: s.agentPreset,
            stats: s.stats, tokens: s.tokens, isSubagent: s.isSubagent, subagentLabel: s.subagentLabel,
            source: s.source, headlessResumable: blockers.length === 0, resumeBlockers: blockers,
          }
        }),
        source: listed.source,
        warnings: listed.warnings,
      }
    },
  },
  {
    name: 'dsh_session_get',
    description: '查一个 dsh 会话的详情：元数据、每轮提示与回答摘要（单条截断 500 字符）、原始日志路径、能否被 headless 续跑及原因。不解析 zstd 原始日志内容。',
    inputSchema: {
      type: 'object',
      properties: { sessionId: { type: 'string', description: '会话 id（形如 session-<uuid>）' } },
      required: ['sessionId'],
      additionalProperties: false,
    },
    handler: async args => {
      const sessionId = typeof args.sessionId === 'string' ? args.sessionId : ''
      const home = sessions.dshHome(process.env)
      const session = sessions.getSession(home, sessionId)
      if (!session) {
        return toolError('SESSION_NOT_FOUND', '找不到会话: ' + sessionId, '用 dsh_sessions_list 列出已有会话')
      }
      const blockers = sessions.resumeBlockers(session)
      const found = sessions.findSessionDir(home, sessionId)
      return {
        sessionId: session.sessionId, cwd: session.cwd, workingDirectory: session.workingDirectory,
        title: session.title, createdAt: session.createdAt, lastPromptAt: session.lastPromptAt, blank: session.blank,
        model: session.model, provider: session.provider, permissions: session.permissions, agentPreset: session.agentPreset,
        stats: session.stats, tokens: session.tokens, isSubagent: session.isSubagent, subagentLabel: session.subagentLabel,
        source: session.source,
        turnOutline: sessions.outline(session, 500),
        headlessResumable: blockers.length === 0, resumeBlockers: blockers,
        logPath: found ? path.join(found.dir, 'session.v4.jsonl.zstd') : null,
        logNote: '原始日志是 zstd 压缩的 JSONL（格式 v4），本工具不解析内容',
        resumeCommandHint: blockers.length === 0 && session.cwd
          ? 'dsh --profile headless --json --session-id ' + sessionId + ' -- "<任务>"（cwd 必须是 ' + session.cwd + '）'
          : null,
      }
    },
  },
  {
    name: 'dsh_config_dump',
    description: '打印 dsh profile 的组合配置树（composed）、配置 JSON Schema（schema）或不含用户层的默认树（default）。只读，不启动 agent、不消耗模型额度。文本超限时截断，全文落状态目录 tmp/。',
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'string', description: 'dsh profile，默认 headless' },
        mode: { type: 'string', enum: ['composed', 'schema', 'default'], description: '默认 composed' },
        patch: { type: 'array', items: { type: 'string' }, description: '额外覆盖层文件（必须已存在的绝对路径文件），仅 composed 模式生效' },
        maxBytes: { type: 'number', description: '返回文本上限（字节），默认 200000' },
      },
      additionalProperties: false,
    },
    handler: async args => {
      const spec = getSpec()
      if (!spec.command) {
        return toolError('DSH_NOT_FOUND', '本机没有找到可用的 dsh 命令',
          '安装 DeepSeek Harness 桌面版，或用环境变量 DSH_OPERATOR_CLI 指向 dsh.cmd / 可执行文件后重试')
      }
      const mode = args.mode ? String(args.mode) : 'composed'
      if (!['composed', 'schema', 'default'].includes(mode)) {
        return toolError('INVALID_ARGUMENT', 'mode 只能是 composed / schema / default', '改成这三个之一，或不传（默认 composed）')
      }
      const home = sessions.dshHome(process.env)
      const profile = args.profile ? String(args.profile) : 'headless'
      const profileErr = validateProfileName(home, profile, { mustExist: true })
      if (profileErr) return profileErr

      let patch = []
      if (args.patch !== undefined && args.patch !== null && mode === 'composed') {
        if (!Array.isArray(args.patch) || args.patch.some(p => typeof p !== 'string' || !path.isAbsolute(p))) {
          return toolError('INVALID_ARGUMENT', 'patch 必须是绝对路径数组', '每个元素都写绝对路径')
        }
        for (const p of args.patch) {
          if (!isFile(p)) return toolError('INVALID_ARGUMENT', 'patch 文件不存在或不是文件: ' + p, '确认覆盖层文件路径正确')
        }
        patch = args.patch
      }
      const maxBytes = clampInt(args.maxBytes, 200000, 1000, 5000000)
      const built = buildConfigArgs({ profile, mode, patch })
      const out = await runDshAsync(spec, built.args, { timeoutMs: 120000 })
      if (out.argError) {
        return toolError('INVALID_ARGUMENT', out.argError, '若使用 shell 规格的 dsh.cmd，路径参数不要包含 & % 等特殊字符')
      }
      if (out.spawnError) {
        invalidateSpec()
        return toolError('SPAWN_FAILED', 'dsh 启动失败: ' + out.spawnError, '确认 ' + spec.command + ' 存在且可执行')
      }
      if (out.timedOut) {
        return toolError('TIMEOUT', 'dsh 导出配置超过 120000 毫秒', 'profile 可能卡在启动阶段；先用 dsh_doctor 看环境')
      }
      const text = out.stdout || ''
      const totalBytes = Buffer.byteLength(text)
      const truncated = totalBytes > maxBytes
      let fullTextPath = null
      if (truncated) {
        const state = ensureState()
        if (state.error) return state.error
        fullTextPath = path.join(state.dir, 'tmp', 'config-' + Date.now() + '.txt')
        try {
          fs.writeFileSync(fullTextPath, text)
        } catch {
          fullTextPath = null
        }
      }
      return {
        profile, mode, exitCode: out.exitCode,
        text: headUtf8(text, maxBytes),
        truncated, totalBytes, fullTextPath,
        stderr: tailUtf8(out.stderr, 20000),
      }
    },
  },
  {
    name: 'dsh_plugin_manage',
    description: '管理 dsh profile 的插件：list / add / remove / why，以及 dsh 自有的 allow-version / revoke-version / version-exemptions。只暴露白名单子命令，不做任意 pnpm 参数透传。注意：add / remove 会改动 profile 目录并执行第三方包的安装脚本（postinstall 等任意代码），执行前请向用户确认包来源可信。v0.2 同步执行（异步等待，不阻塞 MCP 心跳），可能耗时数分钟。',
    inputSchema: {
      type: 'object',
      properties: {
        profile: { type: 'string', description: '目标 profile（必填），如 headless / web；首次使用会自动初始化' },
        command: { type: 'string', enum: PLUGIN_COMMANDS, description: '子命令' },
        packages: { type: 'array', items: { type: 'string' }, description: '包名；add / remove / why / allow-version 必填' },
        acceptRisk: { type: 'boolean', description: 'allow-version 必须显式传 true' },
        timeoutMs: { type: 'number', description: '超时（毫秒），默认 180000，上限 600000' },
      },
      required: ['profile', 'command'],
      additionalProperties: false,
    },
    handler: async args => {
      const spec = getSpec()
      if (!spec.command) {
        return toolError('DSH_NOT_FOUND', '本机没有找到可用的 dsh 命令',
          '安装 DeepSeek Harness 桌面版，或用环境变量 DSH_OPERATOR_CLI 指向 dsh.cmd / 可执行文件后重试')
      }
      const profile = typeof args.profile === 'string' ? args.profile.trim() : ''
      // plugin 子命令首次使用会初始化 profile（§2.8），所以这里只查格式不查已存在
      const profileErr = validateProfileName(sessions.dshHome(process.env), profile, { mustExist: false })
      if (profileErr) return profileErr
      const command = args.command ? String(args.command) : ''
      const packages = args.packages === undefined || args.packages === null ? [] : args.packages
      if (!Array.isArray(packages) || packages.some(p => typeof p !== 'string')) {
        return toolError('INVALID_ARGUMENT', 'packages 必须是字符串数组', '例如 ["@scope/pkg"]')
      }
      let built
      try {
        built = buildPluginArgs({ profile, command, packages, acceptRisk: args.acceptRisk === true })
      } catch (err) {
        return toolError('PLUGIN_COMMAND_REJECTED', String(err && err.message || err),
          '只用白名单子命令与合法包名；allow-version 需要显式 acceptRisk: true')
      }
      const timeoutMs = clampInt(args.timeoutMs, 180000, 1000, 600000)
      const startedAt = Date.now()
      const out = await runDshAsync(spec, built.args, { timeoutMs })
      const durationMs = Date.now() - startedAt
      if (out.spawnError) {
        invalidateSpec()
        return toolError('SPAWN_FAILED', 'dsh 启动失败: ' + out.spawnError, '确认 ' + spec.command + ' 存在且可执行')
      }
      if (out.timedOut) {
        return toolError('TIMEOUT', 'plugin 命令超过 ' + timeoutMs + ' 毫秒被截断',
          '拆成更小的操作（先 list 再逐个 add），或加大 timeoutMs（上限 600000）')
      }
      const stdout = out.stdout || ''
      const stderr = out.stderr || ''
      const truncated = Buffer.byteLength(stdout) > 200000 || Buffer.byteLength(stderr) > 20000
      return {
        profile, command, argv: built.args, exitCode: out.exitCode,
        stdout: headUtf8(stdout, 200000), stderr: tailUtf8(stderr, 20000),
        durationMs, truncated,
        warnings: [
          'add / remove 会改动 profile 目录并可能执行安装脚本（第三方代码），执行前确认包来源可信',
        ],
      }
    },
  },
  {
    name: 'dsh_web_start',
    description: '后台启动 dsh 的 Web UI（默认 web profile）并等它就绪。默认加 --no-open，不自动弹浏览器。就绪判定：显式端口直接探测，否则从 stdout/stderr 日志里挑本机服务 URL（要求带显式端口，优先 127.0.0.1/localhost 与 serving/listening 行，忽略 MCP 等无关 URL）；支持 HTTPS（自签证书也算就绪）；任何 HTTP 响应都算就绪。',
    inputSchema: {
      type: 'object',
      properties: {
        port: { type: 'number', description: '监听端口；0 表示让系统挑空闲端口' },
        host: { type: 'string', description: '本机某个具体 IPv4/IPv6 字面量（通配地址会被 dsh 拒绝），如 127.0.0.1' },
        open: { type: 'boolean', description: '是否让 dsh 用默认浏览器打开 Web UI，默认 false' },
        publicUrl: { type: 'string', description: '对外展示的 http(s) URL' },
        trustedHost: { type: 'array', items: { type: 'string' }, description: '浏览器信任栅栏的主机名列表（字母数字、点、连字符、*、:端口）' },
        tlsCert: { type: 'string', description: 'TLS 证书文件路径，必须与 tlsKey 成对且文件存在' },
        tlsKey: { type: 'string', description: 'TLS 私钥文件路径，必须与 tlsCert 成对且文件存在（只记路径，不记内容）' },
        profile: { type: 'string', description: 'dsh profile，默认 web，必须是已初始化的 profile' },
        cwd: { type: 'string', description: 'dsh Web 的工作目录（绝对目录路径），默认取当前进程工作目录' },
        waitMs: { type: 'number', description: '最多等多久算就绪，默认 30000' },
      },
      additionalProperties: false,
    },
    handler: async args => {
      const spec = getSpec()
      if (!spec.command) {
        return toolError('DSH_NOT_FOUND', '本机没有找到可用的 dsh 命令',
          '安装 DeepSeek Harness 桌面版，或用环境变量 DSH_OPERATOR_CLI 指向 dsh.cmd / 可执行文件后重试')
      }
      const state = ensureState()
      if (state.error) return state.error
      const host = args.host === undefined || args.host === null ? null : String(args.host)
      if (host !== null && !web.isConcreteHost(host)) {
        return toolError('INVALID_ARGUMENT', 'host 必须是本机某个具体 IPv4/IPv6 字面量: ' + host,
          '通配地址（0.0.0.0 / ::）与主机名都会被 dsh 拒绝；用 127.0.0.1 或 ::1，或不传')
      }
      let port = null
      if (args.port !== undefined && args.port !== null) {
        const n = Number(args.port)
        if (!Number.isInteger(n) || n < 0 || n > 65535) {
          return toolError('INVALID_ARGUMENT', 'port 必须是 0-65535 的整数', '0 表示让系统挑空闲端口')
        }
        port = n
      }
      const tlsCert = args.tlsCert ? String(args.tlsCert) : null
      const tlsKey = args.tlsKey ? String(args.tlsKey) : null
      if (Boolean(tlsCert) !== Boolean(tlsKey)) {
        return toolError('INVALID_ARGUMENT', 'tlsCert 与 tlsKey 必须成对', '两个都传，或都不传')
      }
      if (tlsCert && (!isFile(tlsCert) || !isFile(tlsKey))) {
        return toolError('INVALID_ARGUMENT', 'tlsCert 或 tlsKey 文件不存在', '确认两个文件路径都存在且可读')
      }
      if (args.publicUrl !== undefined && args.publicUrl !== null && !isValidHttpUrl(String(args.publicUrl))) {
        return toolError('INVALID_ARGUMENT', 'publicUrl 不是合法的 http(s) 地址', '例如 https://harness.example.com')
      }
      const trustedHost = args.trustedHost === undefined || args.trustedHost === null ? [] : args.trustedHost
      if (!Array.isArray(trustedHost) || trustedHost.some(t => !isValidTrustedHost(t))) {
        return toolError('INVALID_ARGUMENT', 'trustedHost 含不合法的主机名', '只传主机名或主机:端口，例如 localhost / example.com:8443')
      }
      const home = sessions.dshHome(process.env)
      const profile = args.profile ? String(args.profile) : 'web'
      const profileErr = validateProfileName(home, profile, { mustExist: true })
      if (profileErr) return profileErr
      const cwd = args.cwd ? String(args.cwd) : process.cwd()
      if (!isDirectory(cwd)) {
        return toolError('WORKSPACE_NOT_FOUND', '工作目录不存在或不是目录: ' + cwd, '传一个存在的绝对目录路径')
      }
      // 端口冲突预检：本插件已经有存活实例占着同一个端口时直接提示，不白等超时
      if (port && port > 0) {
        const occupied = web.listWeb(state.dir).find(i => i.port === port && web.webAlive(i))
        if (occupied) {
          return toolError('INVALID_ARGUMENT', '端口 ' + port + ' 已被本插件启动的实例占用: ' + occupied.id,
            '直接复用 ' + (occupied.url || '该实例') + '，或先 dsh_web_stop（id=' + occupied.id + '）停掉再启动')
        }
      }

      let instance
      try {
        instance = await web.startWeb({
          spec, stateDir: state.dir, port, host,
          open: Boolean(args.open),
          publicUrl: args.publicUrl ? String(args.publicUrl) : null,
          trustedHost, tlsCert, tlsKey, profile, cwd,
        })
      } catch (err) {
        const code = err && ['WORKSPACE_NOT_FOUND', 'INVALID_ARGUMENT', 'SPAWN_FAILED'].includes(err.code) ? err.code : 'SPAWN_FAILED'
        const hint = code === 'INVALID_ARGUMENT'
          ? '若使用 .cmd 的 shell 规格，参数（publicUrl / trustedHost / 路径）里不能含 & | < > ^ % ! 等特殊字符'
          : '确认 dsh 路径与启动目录正确'
        return toolError(code, String(err && err.message || err), hint)
      }

      const waitMs = clampInt(args.waitMs, 30000, 1000, 600000)
      const deadline = Date.now() + waitMs
      let targetPort = port && port > 0 ? port : null
      let connectHost = host || '127.0.0.1'
      let useHttps = Boolean(tlsCert)
      let parsedUrl = null

      while (!targetPort && Date.now() < deadline) {
        const picked = web.pickWebTarget(readWebLog(instance), host)
        if (picked && picked.port) {
          // 只有拿到有效端口才结束轮询，碰到别的 URL 不再误判失败
          targetPort = picked.port
          connectHost = picked.host || connectHost
          useHttps = Boolean(picked.https || useHttps)
          parsedUrl = picked.url
          break
        }
        if (!web.webAlive(instance)) break
        await sleep(500)
      }

      if (!targetPort) {
        const elapsedNoPort = Date.now() - instance.startedAt
        if (!web.webAlive(instance)) {
          // 进程已确认退出：自动注销空登记，避免遗留垃圾
          web.removeWeb(state.dir, instance.id)
        }
        return toolError('WEB_START_FAILED', 'Web UI 启动未就绪（已等待 ' + elapsedNoPort + ' 毫秒仍未拿到监听端口）',
          '看日志 ' + instance.logPath + '（pid ' + instance.pid + '）；进程还在时可用 dsh_web_stop（id=' + instance.id + '）停掉')
      }

      const connected = await web.waitPort(connectHost, targetPort, deadline)
      if (!connected) {
        const elapsed = Date.now() - instance.startedAt
        return toolError('WEB_START_FAILED', '端口 ' + targetPort + ' 在 deadline 前连不上（已等待 ' + elapsed + ' 毫秒）',
          '看日志 ' + instance.logPath + '（pid ' + instance.pid + '）；端口可能被占用，或进程已退出')
      }
      const probe = await web.probeHttp(connectHost, targetPort, 3000, useHttps)
      const logged = parsedUrl || web.pickWebTarget(readWebLog(instance), connectHost)
      const safe = web.redactUrl(logged ? logged.url : ((useHttps ? 'https://' : 'http://') + connectHost + ':' + targetPort))
      const ready = web.saveWeb(state.dir, {
        ...instance,
        host: connectHost, port: targetPort, https: useHttps,
        url: safe.url,
        urlHasToken: safe.redacted,
        ready: probe.ok,
      })
      return {
        id: ready.id, pid: ready.pid, host: ready.host, port: ready.port, url: ready.url,
        ready: ready.ready, httpStatus: probe.status, startedAt: ready.startedAt, logPath: ready.logPath,
        detached: ready.detached || null,
        urlNote: safe.redacted ? '地址里的访问令牌已打码；完整地址在日志文件里' : null,
        ...(ready.detached === 'fallback'
          ? { warning: 'PowerShell 启动器不可用，已回退到 detached 直接启动：宿主树杀 MCP 服务时可能连带终止 Web 进程' }
          : {}),
      }
    },
  },
  {
    name: 'dsh_web_stop',
    description: '停掉一个 dsh Web UI 实例（核对存活与映像名后杀进程树）并注销它的登记；进程已退出时如实返回 stopped:false 并清理登记。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'dsh_web_start 返回的实例 id' } },
      required: ['id'],
      additionalProperties: false,
    },
    handler: async args => {
      const state = ensureState()
      if (state.error) return state.error
      const id = typeof args.id === 'string' ? args.id : ''
      const instance = web.listWeb(state.dir).find(i => i.id === id)
      if (!instance) {
        return toolError('INVALID_ARGUMENT', '没有这个 web 实例: ' + id, '用 dsh_web_status 列出实例')
      }
      const out = await web.stopWeb(instance)
      const alive = web.webAlive(instance)
      if (alive) {
        // 进程还活着：保留登记，用户以后仍能凭它重试 dsh_web_stop
        return toolError('SPAWN_FAILED', 'Web 实例停止失败，进程仍在运行（pid ' + instance.pid + '），已保留实例登记',
          '重试 dsh_web_stop，或手动结束进程后再次调用注销登记')
      }
      web.removeWeb(state.dir, id)
      return {
        id, stopped: out.stopped,
        hint: out.stopped ? '已终止进程树并注销实例' : '进程已不在运行，已注销实例登记',
      }
    },
  },
  {
    name: 'dsh_web_status',
    description: '列出本插件启动过的 dsh Web UI 实例：进程是否存活、端口、HTTP 状态码与是否需要清理的 stale 标记。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: async () => {
      const state = ensureState()
      if (state.error) return state.error
      const list = web.listWeb(state.dir)
      const instances = await Promise.all(list.map(async i => {
        const alive = web.webAlive(i)
        let httpStatus = null
        if (alive && i.port) {
          const probe = await web.probeHttp(i.host, i.port, 1500, Boolean(i.https))
          httpStatus = probe.ok ? probe.status : null
        }
        return {
          id: i.id, pid: i.pid, host: i.host, port: i.port, url: web.redactUrl(i.url).url,
          alive, httpStatus, ready: Boolean(i.ready), stale: !alive, startedAt: i.startedAt, logPath: i.logPath,
        }
      }))
      return {
        instances,
        hint: instances.some(i => i.stale) ? '带 stale:true 的实例进程已退出但登记还在，可用 dsh_web_stop 按 id 注销' : null,
      }
    },
  },
]

const READ_ONLY = new Set([
  'dsh_doctor', 'dsh_run_status', 'dsh_run_events', 'dsh_run_result', 'dsh_run_list',
  'dsh_sessions_list', 'dsh_session_get', 'dsh_config_dump', 'dsh_web_status',
])
const DESTRUCTIVE = new Set(['dsh_plugin_manage', 'dsh_run_cancel', 'dsh_web_stop'])
const TOOL_TITLES = {
  dsh_doctor: '检查 dsh 环境',
  dsh_run_start: '启动 dsh 任务',
  dsh_run_status: '查询 run 状态',
  dsh_run_events: '读取 run 事件',
  dsh_run_result: '读取 run 结果',
  dsh_run_cancel: '取消 run',
  dsh_run_list: '列出 run',
  dsh_sessions_list: '列出 dsh 会话',
  dsh_session_get: '查看 dsh 会话',
  dsh_config_dump: '导出 dsh 配置',
  dsh_plugin_manage: '管理 dsh 插件',
  dsh_web_start: '启动 dsh Web UI',
  dsh_web_stop: '停止 dsh Web UI',
  dsh_web_status: '查询 dsh Web 实例',
}

for (const t of TOOLS) {
  const title = TOOL_TITLES[t.name] || t.name
  if (READ_ONLY.has(t.name)) {
    t.annotations = { title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  } else if (DESTRUCTIVE.has(t.name)) {
    t.annotations = { title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: t.name === 'dsh_plugin_manage' }
  } else {
    // dsh_run_start / dsh_web_start：启动新进程、可能调用外部模型或监听端口
    t.annotations = { title, readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  }
}

module.exports = { TOOLS, shrinkRecord }
