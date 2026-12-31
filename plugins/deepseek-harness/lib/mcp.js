'use strict'

const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05']

const STRUCTURED_CONTENT_MAX_BYTES = 256 * 1024

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function buildToolCallResult(payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  // 工具 handler 返回的 toolError（{error:{code,...}}）也必须按 MCP 失败语义返回 isError: true
  const isError = isPlainObject(payload) && isPlainObject(payload.error) && Boolean(payload.error.code)
  const res = { content: [{ type: 'text', text }] }
  if (isError) res.isError = true
  // 大结果已用 content 文本传一份，不再重复塞 structuredContent（否则响应体积翻倍）
  if (isPlainObject(payload) && Buffer.byteLength(text, 'utf8') <= STRUCTURED_CONTENT_MAX_BYTES) res.structuredContent = payload
  return res
}

function createMcpServer({ name, version, tools }) {
  const byName = new Map(tools.map(t => [t.name, t]))
  let buffer = ''

  function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n') }
  function result(id, value) { send({ jsonrpc: '2.0', id, result: value }) }
  function failure(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }) }

  async function dispatch(msg) {
    if (!isPlainObject(msg)) return
    const { id, method, params } = msg
    if (method === 'initialize') {
      const wanted = params && params.protocolVersion
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(wanted) ? wanted : SUPPORTED_PROTOCOLS[0]
      result(id, { protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name, version } })
      return
    }
    if (method === 'ping') {
      if (id !== undefined) result(id, {})
      return
    }
    if (method === 'tools/list') {
      result(id, {
        tools: tools.map(t => {
          const item = { name: t.name, description: t.description, inputSchema: t.inputSchema }
          if (t.annotations) item.annotations = t.annotations
          return item
        }),
      })
      return
    }
    if (method === 'tools/call') {
      const tool = byName.get(params && params.name)
      if (!tool) {
        result(id, { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code: 'INVALID_ARGUMENT', message: '未知工具: ' + (params && params.name), hint: '用 tools/list 查看可用工具' } }) }] })
        return
      }
      try {
        const payload = await tool.handler((params && params.arguments) || {})
        result(id, buildToolCallResult(payload))
      } catch (err) {
        const body = { error: { code: 'INTERNAL', message: String(err && err.message || err), hint: '把这段错误连同操作步骤反馈给插件作者' } }
        result(id, { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] })
      }
      return
    }
    if (id !== undefined) failure(id, -32601, '未知方法: ' + method)
  }

  function onChunk(chunk) {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        // 坏行只丢这一行，继续处理同一 chunk 里后续的合法请求
        process.stderr.write('mcp: 跳过无法解析的 JSON 行\n')
        continue
      }
      Promise.resolve(dispatch(msg)).catch(err => process.stderr.write('mcp: ' + String(err && err.stack || err) + '\n'))
    }
  }

  return {
    start() {
      process.stdin.setEncoding('utf8')
      process.stdin.on('data', onChunk)
      // stdin 结束时不在这里硬退出：让事件循环把在途响应写完再自然退出
      process.stdin.on('end', () => { process.stdin.pause() })
      process.stderr.write('deepseek-harness mcp server started\n')
    },
    stop() { process.stdin.off('data', onChunk) },
  }
}

module.exports = { createMcpServer, SUPPORTED_PROTOCOLS, buildToolCallResult, STRUCTURED_CONTENT_MAX_BYTES }
