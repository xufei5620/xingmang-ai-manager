// 临时：本机假网关，冒充中转 Gemini 分组的 /v1beta 原生接口，记下 Antigravity 发来的每个请求。核完就删
// （docs/COLLABORATION.md「一次性探测工作流」）。不连中转，不读任何密钥。
import fs from 'node:fs'
import http from 'node:http'

export interface FakeRecord {
  tag: string
  n: number
  method: string
  path: string
  model: string | null
  action: string | null
  bearer: boolean
  thinking: unknown
  toolNames: string[]
  last: string
  note?: string
}

// 中转 Gemini 分组可能列出的型号：官方四个 + 星芒不放进菜单的几个 + 生图型号。
export const groupModels = [
  'gemini-3.8-flash',
  'gemini-4-argon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-neon-max',
  'gemini-3.1-flash-image',
  'gemini-nano-banana-3',
]

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

function clip(value: unknown, limit: number): string {
  const text = String(value ?? '')
  return text.length > limit ? `${text.slice(0, limit)}...(${text.length})` : text
}

interface Part { text?: string, functionCall?: { name: string, args?: unknown }, functionResponse?: { name: string }, inlineData?: { mimeType: string, data?: string } }
interface Content { role?: string, parts?: Part[] }
interface Body {
  contents?: Content[]
  tools?: Array<{ functionDeclarations?: Array<{ name: string }> }>
  generationConfig?: { thinkingConfig?: { thinkingLevel?: unknown, thinkingBudget?: unknown } }
}

function describe(part: Part): string {
  if (part.text !== undefined) return `text:${clip(part.text, 120)}`
  if (part.functionCall) return `call:${part.functionCall.name}`
  if (part.functionResponse) return `resp:${part.functionResponse.name}`
  if (part.inlineData) return `inline:${part.inlineData.mimeType}`
  return `other:${Object.keys(part).join(',')}`
}

export function startFakeGateway(port: number, logPath?: string): { records: FakeRecord[], setTag(tag: string): void, close(): void } {
  const records: FakeRecord[] = []
  let tag = 'start'
  let n = 0
  const invokedFor = new Set<string>()
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      n += 1
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: Body | null = null
      try { body = raw ? JSON.parse(raw) as Body : null } catch { body = null }
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
      const match = /\/v1beta\/models\/([^:/]+):([A-Za-z]+)$/.exec(url.pathname)
      const model = match ? decodeURIComponent(match[1]) : null
      const action = match ? match[2] : null
      const tools = (body?.tools ?? []).flatMap((tool) => tool.functionDeclarations ?? []).map((entry) => entry.name)
      const contents = body?.contents ?? []
      const lastContent = contents[contents.length - 1]
      const record: FakeRecord = {
        tag, n, method: req.method ?? '', path: url.pathname, model, action,
        bearer: /^Bearer probe-fake-key-/.test(String(req.headers.authorization ?? '')),
        thinking: body?.generationConfig?.thinkingConfig?.thinkingLevel ?? body?.generationConfig?.thinkingConfig?.thinkingBudget ?? null,
        toolNames: tools,
        last: (lastContent?.parts ?? []).map(describe).join(' | '),
      }
      records.push(record)
      if (logPath) fs.appendFileSync(logPath, `${JSON.stringify(record)}\n`)

      function send(status: number, payload: unknown, type = 'application/json'): void {
        const data = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))
        res.writeHead(status, { 'Content-Type': type, 'Content-Length': data.length })
        res.end(data)
      }
      function answer(parts: unknown[]): void {
        const chunk = { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }, modelVersion: model }
        if (action === 'streamGenerateContent') {
          if (url.searchParams.has('alt')) return send(200, `data: ${JSON.stringify(chunk)}\r\n\r\n`, 'text/event-stream')
          return send(200, [chunk])
        }
        return send(200, chunk)
      }

      if (req.method === 'GET' && /\/models\/?$/.test(url.pathname)) {
        return send(200, {
          object: 'list',
          data: groupModels.map((id) => ({ id, object: 'model', owned_by: 'relay' })),
          models: groupModels.map((id) => ({ name: `models/${id}`, displayName: id, supportedGenerationMethods: ['generateContent', 'streamGenerateContent'] })),
        })
      }
      if (!match) return send(404, { error: { code: 404, message: 'not found in fake', status: 'NOT_FOUND' } })
      if (action === 'countTokens') return send(200, { totalTokens: 10 })
      if (model && /image|banana|imagen/i.test(model)) {
        record.note = 'image request answered with a 1x1 PNG'
        return answer([{ text: 'here is the image' }, { inlineData: { mimeType: 'image/png', data: png } }])
      }
      const wantsImage = contents.some((content) => (content.parts ?? []).some((part) => typeof part.text === 'string' && /apple|苹果/i.test(part.text)))
      const answered = (lastContent?.parts ?? []).some((part) => part.functionResponse)
      if (n > 60 || answered || !wantsImage) return answer([{ text: 'pong' }])
      if (tools.includes('generate_image')) {
        record.note = 'answered with generate_image call'
        return answer([{ functionCall: { name: 'generate_image', args: { Prompt: 'A red apple on a white table', ImageName: 'probe-apple', AspectRatio: '1:1' } }, thoughtSignature: 'cHJvYmU=' }])
      }
      if (tools.includes('invoke_subagent') && !invokedFor.has(tag)) {
        invokedFor.add(tag)
        record.note = 'answered with invoke_subagent image-generator call'
        return answer([{ functionCall: { name: 'invoke_subagent', args: { Model: 'inherit', Prompt: '生成一张红苹果的图片', Role: 'Built-in Image Generator', TypeName: 'image-generator' } }, thoughtSignature: 'cHJvYmU=' }])
      }
      return answer([{ text: 'no image tool' }])
    })
  })
  server.listen(port, '127.0.0.1')
  return {
    records,
    setTag(next: string) { tag = next },
    close() { server.close() },
  }
}

export function summarize(records: FakeRecord[], tag: string): string {
  const lines = records.filter((record) => record.tag === tag).map((record) => {
    const parts = [`${record.method} ${record.path}`, `bearer=${record.bearer}`]
    if (record.thinking !== null) parts.push(`thinking=${String(record.thinking)}`)
    if (record.toolNames.length) parts.push(`tools=${record.toolNames.length}${record.toolNames.includes('generate_image') ? '+generate_image' : ''}${record.toolNames.includes('invoke_subagent') ? '+invoke_subagent' : ''}`)
    if (record.note) parts.push(`note=${record.note}`)
    return parts.join(' ')
  })
  return lines.length ? [...new Set(lines)].join('\n    ') : '(nothing reached the fake gateway)'
}
