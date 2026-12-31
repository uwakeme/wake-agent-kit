'use strict'
const { createMcpServer } = require('./lib/mcp')
const { TOOLS } = require('./lib/tools')
const { version } = require('./package.json')

const server = createMcpServer({ name: 'deepseek-harness', version, tools: TOOLS })
server.start()
