import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { createCodexNativeChatAdapter } = require('../../dist-electron/native-chat/codex/index.js')
const { createNativeChatGuard } = require('../../dist-electron/native-chat/guard.js')

const ONE_BY_ONE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

function readIntArg(flagName, fallback) {
  for (let i = 0; i < process.argv.length; i += 1) {
    const arg = process.argv[i]
    if (arg === flagName && process.argv[i + 1]) {
      const n = Number(process.argv[i + 1])
      if (Number.isFinite(n) && n > 0) return Math.floor(n)
    } else if (arg.startsWith(`${flagName}=`)) {
      const n = Number(arg.slice(flagName.length + 1))
      if (Number.isFinite(n) && n > 0) return Math.floor(n)
    }
  }
  return fallback
}

const streamSeconds = readIntArg('--stream-seconds', 185)
const streamIntervalSeconds = readIntArg('--interval-seconds', 15)

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-codex-real-check-'))
const projDir = path.join(tempRoot, 'proj')
const wrongDir = path.join(tempRoot, 'wrong-proj')
const homeDir = path.join(tempRoot, 'user-home')
const codexHomeDir = path.join(homeDir, '.codex')
const assetDir = path.join(tempRoot, 'trusted-assets')
const pngPath = path.join(assetDir, 'sample.png')

fs.mkdirSync(projDir, { recursive: true })
fs.mkdirSync(wrongDir, { recursive: true })
fs.mkdirSync(codexHomeDir, { recursive: true })
fs.mkdirSync(assetDir, { recursive: true })
fs.writeFileSync(pngPath, Buffer.from(ONE_BY_ONE_PNG_BASE64, 'base64'))

let serverMode = 'ok'
let hitCount = 0
let lastBodyText = ''
let slowStreamText = 'LONG_STREAM_START '

function writeSseEvent(res, name, payload) {
  if (res.writableEnded || res.destroyed) return
  res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`)
}

function sendCompleteSse(res, finalText) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  writeSseEvent(res, 'response.created', {
    type: 'response.created',
    response: { id: 'resp_ok', status: 'in_progress' },
  })
  writeSseEvent(res, 'response.output_item.added', {
    type: 'response.output_item.added',
    output_index: 0,
    item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
  })
  writeSseEvent(res, 'response.content_part.added', {
    type: 'response.content_part.added',
    item_id: 'msg_1',
    output_index: 0,
    content_index: 0,
    part: { type: 'output_text', text: '' },
  })
  writeSseEvent(res, 'response.output_text.delta', {
    type: 'response.output_text.delta',
    item_id: 'msg_1',
    output_index: 0,
    content_index: 0,
    delta: finalText,
  })
  writeSseEvent(res, 'response.content_part.done', {
    type: 'response.content_part.done',
    item_id: 'msg_1',
    output_index: 0,
    content_index: 0,
    part: { type: 'output_text', text: finalText },
  })
  writeSseEvent(res, 'response.output_item.done', {
    type: 'response.output_item.done',
    output_index: 0,
    item: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: finalText }],
    },
  })
  writeSseEvent(res, 'response.completed', {
    type: 'response.completed',
    response: {
      id: 'resp_ok',
      status: 'completed',
      output: [
        {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: finalText }],
        },
      ],
      usage: { input_tokens: 42, output_tokens: 9, total_tokens: 51 },
    },
  })
  res.end()
}

const server = http.createServer((req, res) => {
  hitCount += 1
  const chunks = []
  req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
  req.on('end', () => {
    lastBodyText = Buffer.concat(chunks).toString('utf8')
    const mode = serverMode

    if (mode === '500') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'Injected 500 server failure', type: 'server_error' } }))
      return
    }
    if (mode === '403-balance') {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: '余额不足，请前往充值', type: 'billing_error' } }))
      return
    }
    if (mode === 'stream-drop') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      writeSseEvent(res, 'response.created', {
        type: 'response.created',
        response: { id: 'resp_drop', status: 'in_progress' },
      })
      writeSseEvent(res, 'response.output_item.added', {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'msg_drop', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
      })
      writeSseEvent(res, 'response.content_part.added', {
        type: 'response.content_part.added',
        item_id: 'msg_drop',
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '' },
      })
      writeSseEvent(res, 'response.output_text.delta', {
        type: 'response.output_text.delta',
        item_id: 'msg_drop',
        output_index: 0,
        content_index: 0,
        delta: 'partial-before-drop',
      })
      setTimeout(() => {
        res.socket?.destroy()
      }, 40)
      return
    }
    if (mode === 'slow-stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      writeSseEvent(res, 'response.created', {
        type: 'response.created',
        response: { id: 'resp_slow', status: 'in_progress' },
      })
      writeSseEvent(res, 'response.output_item.added', {
        type: 'response.output_item.added',
        output_index: 0,
        item: { id: 'msg_slow', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
      })
      writeSseEvent(res, 'response.content_part.added', {
        type: 'response.content_part.added',
        item_id: 'msg_slow',
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '' },
      })

      const started = Date.now()
      const targetMs = streamSeconds * 1000
      const stepMs = Math.max(1000, Math.min(streamIntervalSeconds * 1000, Math.max(1000, Math.floor(targetMs / 2))))
      slowStreamText = 'LONG_STREAM_START'
      let stepIdx = 0

      const pushChunk = (delta) => {
        slowStreamText += delta
        writeSseEvent(res, 'response.output_text.delta', {
          type: 'response.output_text.delta',
          item_id: 'msg_slow',
          output_index: 0,
          content_index: 0,
          delta,
        })
      }

      pushChunk(' [t=0s]')
      const timer = setInterval(() => {
        const elapsed = Date.now() - started
        if (req.socket.destroyed || res.destroyed) {
          clearInterval(timer)
          return
        }
        stepIdx += 1
        if (elapsed < targetMs) {
          const sec = Math.floor(elapsed / 1000)
          pushChunk(` [tick-${String(stepIdx)}:${String(sec)}s]`)
          console.log(`[codex-real-check] slow-stream heartbeat ${String(sec)}s / ${String(streamSeconds)}s`)
          return
        }
        clearInterval(timer)
        pushChunk(' [LONG_STREAM_DONE]')
        writeSseEvent(res, 'response.content_part.done', {
          type: 'response.content_part.done',
          item_id: 'msg_slow',
          output_index: 0,
          content_index: 0,
          part: { type: 'output_text', text: slowStreamText },
        })
        writeSseEvent(res, 'response.output_item.done', {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            id: 'msg_slow',
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [{ type: 'output_text', text: slowStreamText }],
          },
        })
        writeSseEvent(res, 'response.completed', {
          type: 'response.completed',
          response: {
            id: 'resp_slow',
            status: 'completed',
            output: [
              {
                id: 'msg_slow',
                type: 'message',
                role: 'assistant',
                content: [{ type: 'output_text', text: slowStreamText }],
              },
            ],
            usage: { input_tokens: 100, output_tokens: 64, total_tokens: 164 },
          },
        })
        res.end()
      }, stepMs)
      timer.unref?.()
      res.on('close', () => clearInterval(timer))
      return
    }

    sendCompleteSse(res, `REAL_CODEX_OK_${mode}`)
  })
})

async function waitForEvent(events, fromIndex, predicate, timeoutMs, label) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    for (let i = fromIndex; i < events.length; i += 1) {
      const candidate = events[i]
      if (predicate(candidate)) return candidate
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  const seenTypes = events.slice(fromIndex).map((e) => e.type)
  throw new Error(
    `Timed out waiting for event (${label}) after ${String(timeoutMs)}ms; seen=${JSON.stringify(seenTypes)}`,
  )
}

let guard = null
try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const upstreamBaseUrl = `http://127.0.0.1:${String(port)}/v1`

  const overrideBin = process.env.XINGMANG_REAL_CHECK_CODEX_BIN?.trim()
  const adapter = createCodexNativeChatAdapter({
    userHome: homeDir,
    isPackaged: true,
    allowLoopbackUpstream: true,
    requestTimeoutMs: 30_000,
    ...(overrideBin ? { resolveCommand: async () => ({ executable: overrideBin, argv: [] }) } : {}),
    resolveUpstream: async () => ({
      baseUrl: upstreamBaseUrl,
      apiKey: 'sk-real-check-dummy-upstream-key-0001',
      allowLoopbackUpstream: true,
    }),
    resolveAttachment: async (att) => {
      if (att.attachmentId === 'att-valid-png') {
        return { kind: 'image', mimeType: 'image/png', localPath: pngPath }
      }
      return null
    },
  })

  guard = createNativeChatGuard(adapter)
  const events = []
  guard.subscribe((evt) => events.push(evt))

  // 1. readOptions + effort Chinese labels
  console.log('[codex-real-check] 1/7 Probing real codex capabilities...')
  const optsRes = await guard.readOptions({ projectFolder: projDir })
  assert.equal(optsRes.ok, true, `readOptions failed: ${JSON.stringify(optsRes)}`)
  assert.deepEqual(optsRes.data.permissionModes, ['ask', 'full-access'])
  const allEffortLabels = optsRes.data.models.flatMap((m) => (m.reasoningEfforts ?? []).map((e) => e.displayName))
  assert.equal(allEffortLabels.includes('Extra High'), false, 'Found unlocalized Extra High effort label')
  const preferredModel = optsRes.data.models.find((m) => m.supportsImages)?.id ?? optsRes.data.models[0]?.id ?? 'gpt-5'
  console.log(`[codex-real-check]   model=${preferredModel}, effortLabelsSample=${JSON.stringify([...new Set(allEffortLabels)])}`)

  // 2. Open session in ask mode
  console.log('[codex-real-check] 2/7 Opening real codex session (ask mode)...')
  const opened = await guard.openOrResumeSession({
    projectFolder: projDir,
    modelId: preferredModel,
    permissionMode: 'ask',
  })
  assert.equal(opened.ok, true, `openOrResumeSession failed: ${JSON.stringify(opened)}`)
  const sid = opened.data.nativeSessionId
  console.log(`[codex-real-check]   opened nativeSessionId=${sid}, permissionMode=${opened.data.permissionMode}`)

  // 3. Upstream 500 -> single request only (request_max_retries=0)
  console.log('[codex-real-check] 3/7 Testing HTTP 500 single-attempt (0 retries)...')
  serverMode = '500'
  let beforeHits = hitCount
  let evtIdx = events.length
  const s500 = await guard.sendMessage({ requestId: 'rc-500', nativeSessionId: sid, text: 'trigger 500' })
  assert.equal(s500.ok, true)
  await waitForEvent(events, evtIdx, (e) => e.type === 'turn-failed', 25_000, '500 turn-failed')
  assert.equal(hitCount - beforeHits, 1, `Expected 1 upstream hit on 500, got ${String(hitCount - beforeHits)}`)
  console.log(`[codex-real-check]   PASS 500 upstream hits=${String(hitCount - beforeHits)}`)

  // 4. Upstream 403 balance error -> INSUFFICIENT_BALANCE + 1 hit
  console.log('[codex-real-check] 4/7 Testing HTTP 403 balance error -> INSUFFICIENT_BALANCE (0 retries)...')
  serverMode = '403-balance'
  beforeHits = hitCount
  evtIdx = events.length
  const s403 = await guard.sendMessage({ requestId: 'rc-403', nativeSessionId: sid, text: 'trigger 403' })
  assert.equal(s403.ok, true)
  const f403 = await waitForEvent(events, evtIdx, (e) => e.type === 'turn-failed', 25_000, '403 turn-failed')
  assert.equal(f403.error.code, 'INSUFFICIENT_BALANCE', `Expected INSUFFICIENT_BALANCE, got ${JSON.stringify(f403.error)}`)
  assert.equal(hitCount - beforeHits, 1, `Expected 1 upstream hit on 403, got ${String(hitCount - beforeHits)}`)
  console.log(`[codex-real-check]   PASS 403 mapped=${f403.error.code}, upstream hits=${String(hitCount - beforeHits)}`)

  // 5. Mid-stream drop -> 1 hit (stream_max_retries=0)
  console.log('[codex-real-check] 5/7 Testing mid-stream SSE drop single-attempt (0 retries)...')
  serverMode = 'stream-drop'
  beforeHits = hitCount
  evtIdx = events.length
  const sDrop = await guard.sendMessage({ requestId: 'rc-drop', nativeSessionId: sid, text: 'trigger stream drop' })
  assert.equal(sDrop.ok, true)
  await waitForEvent(
    events,
    evtIdx,
    (e) => e.type === 'turn-failed' || e.type === 'turn-completed',
    25_000,
    'stream-drop settle',
  )
  assert.equal(hitCount - beforeHits, 1, `Expected 1 upstream hit on stream drop, got ${String(hitCount - beforeHits)}`)
  console.log(`[codex-real-check]   PASS stream-drop upstream hits=${String(hitCount - beforeHits)}`)

  // 6. Missing attachment rejected with 0 upstream hits + valid PNG attachment reaches server + resume cwd check
  console.log('[codex-real-check] 6/7 Testing attachment resolver (missing blocked, valid PNG forwarded) + cwd check...')
  beforeHits = hitCount
  const badAttRes = await guard.sendMessage({
    requestId: 'rc-bad-att',
    nativeSessionId: sid,
    text: 'missing att',
    attachments: [{ attachmentId: 'att-does-not-exist', name: 'bad.png', kind: 'image', sizeBytes: 10 }],
  })
  assert.equal(badAttRes.ok, false)
  assert.equal(badAttRes.error.code, 'ATTACHMENT_NOT_FOUND')
  assert.equal(hitCount - beforeHits, 0, 'Missing attachment must make 0 upstream calls')

  serverMode = 'ok'
  beforeHits = hitCount
  evtIdx = events.length
  lastBodyText = ''
  const goodAttRes = await guard.sendMessage({
    requestId: 'rc-good-att',
    nativeSessionId: sid,
    text: 'describe attached png',
    attachments: [{ attachmentId: 'att-valid-png', name: 'sample.png', kind: 'image', sizeBytes: 68 }],
  })
  assert.equal(goodAttRes.ok, true, `Valid PNG attachment send failed: ${JSON.stringify(goodAttRes)}`)
  await waitForEvent(events, evtIdx, (e) => e.type === 'turn-completed', 25_000, 'attachment turn-completed')
  assert.equal(hitCount - beforeHits, 1)
  assert.equal(
    lastBodyText.includes('data:image/png;base64,') || lastBodyText.includes('input_image'),
    true,
    'Expected image payload in upstream Responses body',
  )
  console.log('[codex-real-check]   PASS attachment missing=0 hits, valid PNG forwarded to upstream')

  // 7. Continuous slow SSE stream > 3 minutes (default 185s) without 2-minute cutoff
  console.log(`[codex-real-check] 7/7 Running >3-min continuous slow stream (${String(streamSeconds)}s)...`)
  serverMode = 'slow-stream'
  beforeHits = hitCount
  evtIdx = events.length
  const streamStartAt = Date.now()
  const sLong = await guard.sendMessage({ requestId: 'rc-long-stream', nativeSessionId: sid, text: 'slow response' })
  assert.equal(sLong.ok, true)
  const longDone = await waitForEvent(
    events,
    evtIdx,
    (e) => e.type === 'turn-completed' || e.type === 'turn-failed',
    (streamSeconds + 45) * 1000,
    'long stream completion',
  )
  const elapsedSec = ((Date.now() - streamStartAt) / 1000).toFixed(1)
  assert.equal(longDone.type, 'turn-completed', `Long stream failed: ${JSON.stringify(longDone)}`)
  assert.equal(hitCount - beforeHits, 1)
  console.log(`[codex-real-check]   PASS slow continuous stream completed in ${elapsedSec}s (hits=1)`)

  // 8. Close and verify thread/resume cwd match + mismatch rejection
  const closed1 = await guard.close({ nativeSessionId: sid, timeoutMs: 5_000 })
  assert.equal(closed1.ok && closed1.data.closed, true)

  const wrongResume = await guard.openOrResumeSession({
    projectFolder: wrongDir,
    nativeSessionId: sid,
    permissionMode: 'ask',
  })
  assert.equal(wrongResume.ok, false)
  assert.equal(wrongResume.error.code, 'INVALID_INPUT')

  const okResume = await guard.openOrResumeSession({
    projectFolder: projDir,
    nativeSessionId: sid,
    permissionMode: 'ask',
  })
  assert.equal(okResume.ok, true, `Same-folder resume failed: ${JSON.stringify(okResume)}`)
  assert.equal(okResume.data.resumed, true)
  assert.equal(fs.existsSync(path.join(codexHomeDir, 'config.toml')), false, 'Must never write config.toml')
  assert.equal(fs.existsSync(path.join(codexHomeDir, 'auth.json')), false, 'Must never write auth.json')
  console.log('[codex-real-check]   PASS thread/resume same-cwd allowed, wrong-cwd rejected, 0 config writes')
} finally {
  if (guard) {
    await guard.close({ timeoutMs: 3_000 }).catch(() => undefined)
  }
  await new Promise((resolve) => server.close(() => resolve()))
  await new Promise((resolve) => setTimeout(resolve, 350))
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    // Best-effort temp cleanup on Windows after real child exits
  }
}
