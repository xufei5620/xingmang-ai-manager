// 临时探测：本机假接口，回一段合法的 Responses 流（照 scripts/cli-config-smoke-relay.cjs 的事件顺序），不连外网。核完就删。
import http from 'node:http'
import crypto from 'node:crypto'

function responseObject(id, model, status, output, usage) {
  return { id, object: 'response', created_at: Math.floor(Date.now() / 1000), status, model, output, error: null, incomplete_details: null, instructions: null, max_output_tokens: null, metadata: {}, parallel_tool_calls: true, previous_response_id: null, reasoning: { effort: null, summary: null }, store: false, temperature: 1, text: { format: { type: 'text' } }, tool_choice: 'auto', tools: [], top_p: 1, truncation: 'disabled', usage: usage || null, user: null }
}
function events(model, text) {
  const id = `resp_${crypto.randomBytes(6).toString('hex')}`
  const itemId = `msg_${crypto.randomBytes(6).toString('hex')}`
  const part = { type: 'output_text', text, annotations: [] }
  const item = { id: itemId, type: 'message', role: 'assistant', status: 'completed', content: [part] }
  const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 12 }
  return [
    { type: 'response.created', response: responseObject(id, model, 'in_progress', []) },
    { type: 'response.in_progress', response: responseObject(id, model, 'in_progress', []) },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', item_id: itemId, output_index: 0, content_index: 0, part: { ...part, text: '' } },
    { type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: text },
    { type: 'response.output_text.done', item_id: itemId, output_index: 0, content_index: 0, text },
    { type: 'response.content_part.done', item_id: itemId, output_index: 0, content_index: 0, part },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: responseObject(id, model, 'completed', [item], usage) },
  ].map((event, index) => ({ ...event, sequence_number: index }))
}

http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    let body = null
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
    console.log(`[relay] ${req.method} ${req.url} model=${body?.model ?? '-'} stream=${body?.stream ?? '-'}`)
    if (req.url.includes('/models')) {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-5.5', object: 'model' }] }))
      return
    }
    if (req.method === 'POST' && req.url.startsWith('/v1/responses')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      for (const event of events(body?.model || 'gpt-5.5', 'PROBE_REPLY_OK')) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      res.end()
      return
    }
    res.setHeader('content-type', 'application/json')
    res.end('{}')
  })
}).listen(18080, '127.0.0.1', () => console.log('[relay] up'))
