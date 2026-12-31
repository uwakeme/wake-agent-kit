'use strict'
const CODES = [
  'DSH_NOT_FOUND', 'DSH_VERSION_UNSUPPORTED', 'CAPABILITY_MISSING', 'INVALID_ARGUMENT',
  'WORKSPACE_NOT_FOUND', 'SESSION_NOT_FOUND', 'SESSION_NOT_RESUMABLE', 'SESSION_BUSY',
  'RUN_NOT_FOUND', 'RUN_ALREADY_FINISHED', 'TASK_TOO_LONG', 'SPAWN_FAILED', 'TIMEOUT',
  'STATE_DIR_UNWRITABLE', 'PLUGIN_COMMAND_REJECTED', 'WEB_START_FAILED', 'INTERNAL',
]

function toolError(code, message, hint) {
  if (!CODES.includes(code)) throw new Error('未知错误码: ' + code)
  return { error: { code, message, hint } }
}

module.exports = { CODES, toolError }
