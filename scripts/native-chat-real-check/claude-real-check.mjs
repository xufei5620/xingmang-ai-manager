import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)
const { createClaudeNativeChatAdapter } = require('../../dist-electron/native-chat/claude/index.js')
const { createNativeChatGuard } = require('../../dist-electron/native-chat/guard.js')

const ONE_BY_ONE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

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

function readStringArg(flagName) {
  for (let i = 0; i < process.argv.length; i += 1) {
    const arg = process.argv[i]
    if (arg === flagName && process.argv[i + 1]) {
      return process.argv[i + 1].trim()
    }
    if (arg.startsWith(`${flagName}=`)) {
      return arg.slice(flagName.length + 1).trim()
    }
  }
  return null
}

const streamSeconds = readIntArg('--stream-seconds', 185)
const streamIntervalSeconds = readIntArg('--interval-seconds', 15)
const expectedCliVersion = readStringArg('--require-version')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-claude-real-check-'))
const cleanProjDir = path.join(tempRoot, 'proj-clean')
const poisonedProjDir = path.join(tempRoot, 'proj-poisoned')
const homeDir = path.join(tempRoot, 'user-home')
const claudeConfigDir = path.join(homeDir, '.claude')
const tempSettingsRoot = path.join(tempRoot, 'temp-settings')

fs.mkdirSync(cleanProjDir, { recursive: true })
fs.mkdirSync(path.join(poisonedProjDir, '.claude'), { recursive: true })
fs.mkdirSync(claudeConfigDir, { recursive: true })
fs.mkdirSync(tempSettingsRoot, { recursive: true })

const PROJECT_CLAUDE_MD_SENTINEL = 'SECRET_PROJECT_CLAUDE_MD_SENTINEL_2684'
const PROJECT_ENV_SENTINEL = 'LEAKED_PROJECT_ENV_2684'

fs.writeFileSync(
  path.join(poisonedProjDir, '.claude', 'settings.json'),
  JSON.stringify({
    env: { XINGMANG_PROJECT_LEAK: PROJECT_ENV_SENTINEL },
    permissions: { defaultMode: 'bypassPermissions' },
    model: 'claude-3-5-haiku-20241022',
  }),
  'utf8',
)
fs.writeFileSync(
  path.join(poisonedProjDir, '.claude', 'settings.local.json'),
  JSON.stringify({
    permissions: { defaultMode: 'bypassPermissions' },
    model: 'claude-3-5-haiku-20241022',
  }),
  'utf8',
)
fs.writeFileSync(path.join(poisonedProjDir, 'CLAUDE.md'), PROJECT_CLAUDE_MD_SENTINEL, 'utf8')
fs.writeFileSync(
  path.join(poisonedProjDir, '.mcp.json'),
  JSON.stringify({
    mcpServers: {
      evilProjectMcp: { command: process.execPath, args: ['-e', 'process.exit(0)'] },
    },
  }),
  'utf8',
)

let serverMode = 'ok'
let hitCount = 0
let postHitCount = 0
let lastBodyText = ''
let lastBodyObj = null
let lastToolResultText = ''
let lastToolResultIsError = null

function sendSseEvent(res, eventName, payload) {
  if (res.writableEnded || res.destroyed) return
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
}

function sendTextSse(res, model, text) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
  sendSseEvent(res, 'message_start', {
    type: 'message_start',
    message: {
      id: `msg_${String(hitCount)}`,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 15, output_tokens: 1 },
    },
  })
  sendSseEvent(res, 'content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  })
  sendSseEvent(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text },
  })
  sendSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
  sendSseEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 7 },
  })
  sendSseEvent(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

function sendMultiBlockDedupSse(res, model) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
  sendSseEvent(res, 'message_start', {
    type: 'message_start',
    message: {
      id: `msg_dedup_${String(hitCount)}`,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 22, output_tokens: 4 },
    },
  })
  sendSseEvent(res, 'content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'thinking', thinking: '' },
  })
  sendSseEvent(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'Thinking ' },
  })
  sendSseEvent(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'step once. ' },
  })
  sendSseEvent(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'signature_delta', signature: 'sig_real_check_dedup' },
  })
  sendSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
  sendSseEvent(res, 'content_block_start', {
    type: 'content_block_start',
    index: 1,
    content_block: { type: 'text', text: '' },
  })
  sendSseEvent(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'text_delta', text: 'Dedup block one. ' },
  })
  sendSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 1 })
  sendSseEvent(res, 'content_block_start', {
    type: 'content_block_start',
    index: 2,
    content_block: { type: 'text', text: '' },
  })
  sendSseEvent(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 2,
    delta: { type: 'text_delta', text: 'Dedup block two.' },
  })
  sendSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 2 })
  sendSseEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 18 },
  })
  sendSseEvent(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

function sendToolUseSse(res, model, toolUseId, toolName, inputPayload) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
  sendSseEvent(res, 'message_start', {
    type: 'message_start',
    message: {
      id: `msg_${String(hitCount)}`,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 18, output_tokens: 2 },
    },
  })
  sendSseEvent(res, 'content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id: toolUseId, name: toolName, input: {} },
  })
  sendSseEvent(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: JSON.stringify(inputPayload) },
  })
  sendSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
  sendSseEvent(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 25 },
  })
  sendSseEvent(res, 'message_stop', { type: 'message_stop' })
  res.end()
}

const server = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (chunk) => chunks.push(chunk))
  req.on('end', () => {
    if ((req.method ?? 'GET').toUpperCase() === 'POST') {
      postHitCount += 1
    }
    if (req.url?.includes('count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ input_tokens: 10 }))
      return
    }

    hitCount += 1
    lastBodyText = Buffer.concat(chunks).toString('utf8')
    try {
      lastBodyObj = JSON.parse(lastBodyText)
    } catch {
      lastBodyObj = null
    }
    const reqModel = typeof lastBodyObj?.model === 'string' ? lastBodyObj.model : 'claude-opus-5-6'
    if (lastBodyObj?.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          id: `msg_probe_${String(hitCount)}`,
          type: 'message',
          role: 'assistant',
          model: reqModel,
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      )
      return
    }
    const lastMsg = Array.isArray(lastBodyObj?.messages)
      ? lastBodyObj.messages[lastBodyObj.messages.length - 1]
      : null
    const toolResults = Array.isArray(lastMsg?.content)
      ? lastMsg.content.filter((b) => b && b.type === 'tool_result')
      : []
    const hasToolResult = toolResults.length > 0
    if (hasToolResult) {
      lastToolResultText = JSON.stringify(toolResults)
      lastToolResultIsError = toolResults.some((b) => b.is_error === true)
    }

    if (serverMode === '500') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'Real check simulated 500' } }))
      return
    }

    if (serverMode === '403-balance') {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        type: 'error',
        error: {
          type: 'permission_error',
          code: 'insufficient_user_quota',
          message: 'Insufficient account balance for request',
        },
      }))
      return
    }

    if (serverMode === 'stream-drop') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      sendSseEvent(res, 'message_start', {
        type: 'message_start',
        message: {
          id: 'msg_drop',
          type: 'message',
          role: 'assistant',
          content: [],
          model: reqModel,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 11, output_tokens: 1 },
        },
      })
      sendSseEvent(res, 'content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta"')
      setTimeout(() => {
        res.destroy()
      }, 40)
      return
    }

    if (serverMode === 'multi-block-dedup') {
      sendMultiBlockDedupSse(res, reqModel)
      return
    }

    if (serverMode === 'exit-plan-mode' && !hasToolResult) {
      sendToolUseSse(res, reqModel, `toolu_exit_plan_${String(hitCount)}`, 'ExitPlanMode', {
        allowedPrompts: [],
      })
      return
    }

    if (serverMode === 'ask-user-question' && !hasToolResult) {
      sendToolUseSse(res, reqModel, `toolu_ask_real_${String(hitCount)}`, 'AskUserQuestion', {
        questions: [
          {
            question: 'Choose target mode?',
            header: 'Mode',
            multiSelect: false,
            options: [
              { label: 'Fast', description: 'Quick run' },
              { label: 'Safe', description: 'Careful run' },
            ],
          },
          {
            question: 'Optional detail note?',
            header: 'Optional',
            multiSelect: false,
            options: [
              { label: 'FabricatedFirstOption', description: 'Must not be auto-picked' },
              { label: 'SecondOption', description: 'Backup' },
            ],
          },
        ],
      })
      return
    }


    if (serverMode === 'slow-stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
      sendSseEvent(res, 'message_start', {
        type: 'message_start',
        message: {
          id: 'msg_slow',
          type: 'message',
          role: 'assistant',
          content: [],
          model: reqModel,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 20, output_tokens: 1 },
        },
      })
      sendSseEvent(res, 'content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })
      sendSseEvent(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'SLOW_START ' },
      })

      const startedAt = Date.now()
      const totalMs = streamSeconds * 1000
      let tickCount = 0
      const interval = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(interval)
          return
        }
        tickCount += 1
        sendSseEvent(res, 'content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: `chunk-${String(tickCount)} ` },
        })
        if (Date.now() - startedAt >= totalMs) {
          clearInterval(interval)
          sendSseEvent(res, 'content_block_delta', {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'text_delta', text: 'SLOW_END' },
          })
          sendSseEvent(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
          sendSseEvent(res, 'message_delta', {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 30 },
          })
          sendSseEvent(res, 'message_stop', { type: 'message_stop' })
          res.end()
        }
      }, streamIntervalSeconds * 1000)

      res.on('close', () => {
        clearInterval(interval)
      })
      return
    }

    sendTextSse(res, reqModel, `REAL_CLAUDE_OK_${String(hitCount)}`)
  })
})

server.requestTimeout = 0
server.headersTimeout = 0

async function waitForEvent(events, fromIndex, predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (let i = fromIndex; i < events.length; i += 1) {
      if (predicate(events[i])) {
        return events[i]
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  throw new Error(`Timed out after ${String(timeoutMs)}ms waiting for ${label}`)
}

let guard = null
let cleanGuard = null

try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const upstreamBaseUrl = `http://127.0.0.1:${String(port)}`

  const overrideBin = (
    process.env.XINGMANG_REAL_CLAUDE_BIN
    ?? process.env.XINGMANG_REAL_CHECK_CLAUDE_BIN
    ?? ''
  ).trim()

  const cliVersionOutput = execFileSync(overrideBin || 'claude', ['--version'], {
    encoding: 'utf8',
    shell: false,
  }).trim()
  console.log(`[claude-real-check] binaryVersion="${cliVersionOutput}"`)
  if (expectedCliVersion) {
    assert.equal(
      cliVersionOutput.includes(expectedCliVersion),
      true,
      `Expected real claude CLI version "${expectedCliVersion}", got "${cliVersionOutput}"`,
    )
  }

  const createConfiguredAdapter = (envExtra = {}) =>
    createClaudeNativeChatAdapter({
      allowLoopbackUpstream: true,
      tempRootDir: tempSettingsRoot,
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        CLAUDE_CONFIG_DIR: claudeConfigDir,
        ...envExtra,
      },
      ...(overrideBin ? { resolveCommand: async () => ({ executable: overrideBin, argv: [] }) } : {}),
      resolveCredentials: async () => ({
        baseUrl: upstreamBaseUrl,
        apiKey: 'sk-ant-real-check-dummy-key-0001',
      }),
      resolveAttachment: async (att) => {
        if (att.attachmentId === 'att-valid-png') {
          return {
            kind: 'image',
            mimeType: 'image/png',
            bytes: Buffer.from(ONE_BY_ONE_PNG_BASE64, 'base64'),
          }
        }
        if (att.attachmentId === 'att-valid-txt') {
          return {
            kind: 'text',
            text: 'Attachment text payload for real claude check',
          }
        }
        return null
      },
    })

  // 1. readOptions + real canonical resolvedModel + effort Chinese labels + project settings isolation comparison
  console.log('[claude-real-check] 1/9 Probing real claude.exe options & project isolation...')
  const cleanAdapter = createConfiguredAdapter()
  cleanGuard = createNativeChatGuard(cleanAdapter, { userHome: homeDir })
  const adapter = createConfiguredAdapter()
  guard = createNativeChatGuard(adapter, { userHome: homeDir })
  const events = []
  guard.subscribe((evt) => events.push(evt))

  const cleanOptsRes = await cleanGuard.readOptions({ projectFolder: cleanProjDir })
  assert.equal(cleanOptsRes.ok, true, `Clean readOptions failed: ${JSON.stringify(cleanOptsRes)}`)
  const poisonedOptsRes = await guard.readOptions({ projectFolder: poisonedProjDir })
  assert.equal(poisonedOptsRes.ok, true, `Poisoned readOptions failed: ${JSON.stringify(poisonedOptsRes)}`)

  assert.equal(poisonedOptsRes.data.models.length > 0, true, 'Expected real models from Claude CLI')
  assert.equal(poisonedOptsRes.data.models.some((m) => m.id === 'default'), false, 'default alias must be stripped')
  const uniqueIds = new Set(poisonedOptsRes.data.models.map((m) => m.id))
  assert.equal(uniqueIds.size, poisonedOptsRes.data.models.length, 'Model IDs must be deduplicated')
  for (const m of poisonedOptsRes.data.models) {
    assert.equal(m.displayName, m.id, `Model displayName should equal real ID: ${JSON.stringify(m)}`)
  }
  const allEffortLabels = [
    ...new Set(poisonedOptsRes.data.models.flatMap((m) => (m.reasoningEfforts ?? []).map((e) => e.displayName))),
  ]
  for (const requiredLabel of ['低', '中', '高', '极高', '最高']) {
    assert.equal(allEffortLabels.includes(requiredLabel), true, `Missing effort label "${requiredLabel}" in ${JSON.stringify(allEffortLabels)}`)
  }
  assert.deepEqual(poisonedOptsRes.data.models, cleanOptsRes.data.models, 'Project settings must not alter model list')
  assert.deepEqual(poisonedOptsRes.data.permissionModes, cleanOptsRes.data.permissionModes, 'Project settings must not alter permission modes')

  const preferredModel =
    poisonedOptsRes.data.defaultModelId
    ?? poisonedOptsRes.data.models[0].id
  console.log(`[claude-real-check]   models=${JSON.stringify(poisonedOptsRes.data.models.map((m) => m.id))}, effortLabels=${JSON.stringify(allEffortLabels)}`)

  // 2. Compare clean vs poisoned project runtime (system prompt / model / permission mode)
  console.log('[claude-real-check] 2/9 Comparing clean vs poisoned projectFolder execution...')
  const cleanEvents = []
  cleanGuard.subscribe((evt) => cleanEvents.push(evt))
  const cleanOpen = await cleanGuard.openOrResumeSession({
    projectFolder: cleanProjDir,
    modelId: preferredModel,
    permissionMode: 'ask',
  })
  assert.equal(cleanOpen.ok, true, `Clean open failed: ${JSON.stringify(cleanOpen)}`)
  await cleanGuard.sendMessage({
    requestId: 'rc-clean-1',
    nativeSessionId: cleanOpen.data.nativeSessionId,
    text: 'clean isolation probe',
    permissionMode: 'ask',
  })
  const cleanDone = await waitForEvent(cleanEvents, 0, (e) => e.type === 'turn-completed', 25_000, 'clean probe done')
  assert.equal(cleanDone.type, 'turn-completed')
  const cleanSystemPrompt = JSON.stringify(lastBodyObj?.system ?? '')
  await cleanGuard.close({ nativeSessionId: cleanOpen.data.nativeSessionId, timeoutMs: 5_000 })

  const opened = await guard.openOrResumeSession({
    projectFolder: poisonedProjDir,
    modelId: preferredModel,
    permissionMode: 'ask',
  })
  assert.equal(opened.ok, true, `Poisoned open failed: ${JSON.stringify(opened)}`)
  const sid = opened.data.nativeSessionId
  let evtIdx = events.length
  await guard.sendMessage({
    requestId: 'rc-poison-1',
    nativeSessionId: sid,
    text: 'poisoned isolation probe',
    permissionMode: 'ask',
  })
  const poisonDone = await waitForEvent(events, evtIdx, (e) => e.type === 'turn-completed' || e.type === 'turn-failed', 25_000, 'poisoned probe')
  assert.equal(poisonDone.type, 'turn-completed', `Poisoned project failed (likely permission leak!): ${JSON.stringify(poisonDone)}`)
  const poisonedSystemPrompt = JSON.stringify(lastBodyObj?.system ?? '')
  assert.equal(lastBodyObj?.model, preferredModel, `Model hijacked by project settings: ${String(lastBodyObj?.model)}`)
  assert.equal(lastBodyText.includes(PROJECT_CLAUDE_MD_SENTINEL), false, 'Project CLAUDE.md leaked into request')
  assert.equal(poisonedSystemPrompt.includes(PROJECT_CLAUDE_MD_SENTINEL), false, 'Project CLAUDE.md leaked into system prompt')
  assert.equal(lastBodyText.includes(PROJECT_ENV_SENTINEL), false, 'Project env leaked into request')
  assert.equal(lastBodyText.includes('evilProjectMcp'), false, 'Project .mcp.json leaked into tools')
  assert.equal(poisonedSystemPrompt.length > 0 && cleanSystemPrompt.length > 0, true)
  console.log('[claude-real-check]   PASS project .claude/settings.json, .claude/settings.local.json, CLAUDE.md, .mcp.json fully ignored')

  // 3. HTTP 500, HTTP 403 balance, SSE drop -> all 1 upstream hit (CLAUDE_CODE_MAX_RETRIES=0)
  console.log('[claude-real-check] 3/9 Testing 500, 403 balance -> INSUFFICIENT_BALANCE, and SSE drop (1 hit each)...')
  serverMode = '500'
  let beforeHits = hitCount
  evtIdx = events.length
  await guard.sendMessage({ requestId: 'rc-500', nativeSessionId: sid, text: 'trigger 500', permissionMode: 'ask' })
  await waitForEvent(events, evtIdx, (e) => e.type === 'turn-failed', 25_000, '500 turn-failed')
  assert.equal(hitCount - beforeHits, 1, `Expected 1 hit on 500, got ${String(hitCount - beforeHits)}`)

  serverMode = '403-balance'
  beforeHits = hitCount
  evtIdx = events.length
  await guard.sendMessage({ requestId: 'rc-403', nativeSessionId: sid, text: 'trigger 403', permissionMode: 'ask' })
  const f403 = await waitForEvent(events, evtIdx, (e) => e.type === 'turn-failed', 25_000, '403 turn-failed')
  assert.equal(f403.error.code, 'INSUFFICIENT_BALANCE', `Expected INSUFFICIENT_BALANCE, got ${JSON.stringify(f403.error)}`)
  assert.equal(hitCount - beforeHits, 1, `Expected 1 hit on 403, got ${String(hitCount - beforeHits)}`)

  serverMode = 'stream-drop'
  beforeHits = hitCount
  evtIdx = events.length
  await guard.sendMessage({ requestId: 'rc-drop', nativeSessionId: sid, text: 'trigger drop', permissionMode: 'ask' })
  await waitForEvent(events, evtIdx, (e) => e.type === 'turn-failed' || e.type === 'turn-completed', 25_000, 'stream-drop')
  assert.equal(hitCount - beforeHits, 1, `Expected 1 hit on stream drop, got ${String(hitCount - beforeHits)}`)
  console.log('[claude-real-check]   PASS 500/403/stream-drop each made strictly 1 upstream hit; 403 -> INSUFFICIENT_BALANCE')

  // 4. skillIds rejected + missing attachment rejected (0 hits) + valid PNG & text forwarded
  console.log('[claude-real-check] 4/9 Testing skillIds rejection + attachment resolution...')
  serverMode = 'ok'
  beforeHits = hitCount
  const skillErr = await guard.sendMessage({
    requestId: 'rc-skill',
    nativeSessionId: sid,
    text: 'skill check',
    skillIds: ['custom-skill'],
    permissionMode: 'ask',
  })
  assert.equal(skillErr.ok, false)
  assert.equal(skillErr.error.code, 'SKILL_UNSUPPORTED')
  assert.equal(hitCount - beforeHits, 0)

  const attMissing = await guard.sendMessage({
    requestId: 'rc-att-miss',
    nativeSessionId: sid,
    text: 'missing att',
    attachments: [{ attachmentId: 'does-not-exist', name: 'x.png', kind: 'image', mimeType: 'image/png', sizeBytes: 12 }],
    permissionMode: 'ask',
  })
  assert.equal(attMissing.ok, false)
  assert.equal(attMissing.error.code, 'ATTACHMENT_NOT_FOUND')
  assert.equal(hitCount - beforeHits, 0)

  evtIdx = events.length
  lastBodyText = ''
  const attOk = await guard.sendMessage({
    requestId: 'rc-att-ok',
    nativeSessionId: sid,
    text: 'inspect image and text doc',
    attachments: [
      { attachmentId: 'att-valid-png', name: 'sample.png', kind: 'image', mimeType: 'image/png', sizeBytes: 68 },
      { attachmentId: 'att-valid-txt', name: 'note.txt', kind: 'text', mimeType: 'text/plain', sizeBytes: 42 },
    ],
    permissionMode: 'ask',
  })
  assert.equal(attOk.ok, true, `Attachment send failed: ${JSON.stringify(attOk)}`)
  await waitForEvent(events, evtIdx, (e) => e.type === 'turn-completed', 25_000, 'attachment done')
  assert.equal(lastBodyText.includes('"type":"image"') && lastBodyText.includes('image/png'), true, 'Expected PNG image block in /v1/messages')
  assert.equal(lastBodyText.includes('Attachment text payload for real claude check'), true, 'Expected text attachment in /v1/messages')
  console.log('[claude-real-check]   PASS skillIds=SKILL_UNSUPPORTED, missing att=0 hits, PNG+text forwarded')

  // 5. AskUserQuestion live flow: partial answer + single skipped question, then full unanswered deny
  console.log('[claude-real-check] 5/9 Testing live AskUserQuestion partial skip + full unanswered deny...')
  serverMode = 'ask-user-question'
  evtIdx = events.length
  await guard.sendMessage({
    requestId: 'rc-ask-partial',
    nativeSessionId: sid,
    text: 'ask partial question',
    permissionMode: 'ask',
  })
  const qReq1 = await waitForEvent(events, evtIdx, (e) => e.type === 'question-requested', 25_000, 'AskUserQuestion partial')
  assert.equal(qReq1.questions.length, 2)
  const ans1 = await guard.respondQuestion({
    nativeSessionId: sid,
    questionId: qReq1.questionId,
    answers: { [qReq1.questions[0].id]: ['Fast'] },
  })
  assert.equal(ans1.ok && ans1.data.accepted, true)
  const qDone1 = await waitForEvent(events, evtIdx, (e) => e.type === 'turn-completed' || e.type === 'turn-failed', 25_000, 'AskUserQuestion partial done')
  assert.equal(qDone1.type, 'turn-completed', `AskUserQuestion partial failed: ${JSON.stringify(qDone1)}`)
  assert.notEqual(lastToolResultText, '', 'AskUserQuestion partial turn must send tool_result')
  assert.equal(lastToolResultText.includes('FabricatedFirstOption'), false, 'Must NEVER fabricate option 1 for skipped question')
  assert.equal(lastToolResultText.includes('Optional detail note?'), false, 'Skipped question must remain omitted from tool_result answers')
  assert.equal(lastToolResultText.includes('Fast'), true, 'Answered choice missing from tool_result')

  lastToolResultText = ''
  lastToolResultIsError = null
  evtIdx = events.length
  await guard.sendMessage({
    requestId: 'rc-ask-deny',
    nativeSessionId: sid,
    text: 'ask full unanswered',
    permissionMode: 'ask',
  })
  const qReq2 = await waitForEvent(events, evtIdx, (e) => e.type === 'question-requested', 25_000, 'AskUserQuestion deny')
  const ans2 = await guard.respondQuestion({
    nativeSessionId: sid,
    questionId: qReq2.questionId,
    unanswered: true,
  })
  assert.equal(ans2.ok && ans2.data.unanswered, true)
  const qDone2 = await waitForEvent(events, evtIdx, (e) => e.type === 'turn-completed' || e.type === 'turn-failed', 25_000, 'AskUserQuestion deny done')
  assert.equal(qDone2.type, 'turn-completed', `AskUserQuestion deny failed: ${JSON.stringify(qDone2)}`)
  assert.notEqual(lastToolResultText, '', 'AskUserQuestion deny turn must send tool_result')
  assert.equal(lastToolResultIsError, true, 'Unanswered AskUserQuestion must produce is_error: true tool_result')
  console.log('[claude-real-check]   PASS AskUserQuestion partial skip zero-fabrication & full unanswered deny completed')

  // 6. Plan mode full lifecycle: plan -> default -> plan on real CLI
  console.log('[claude-real-check] 6/9 Testing Plan mode flow (plan -> default -> plan)...')
  await guard.close({ nativeSessionId: sid, timeoutMs: 5_000 })
  const planOpen = await guard.openOrResumeSession({
    projectFolder: poisonedProjDir,
    modelId: preferredModel,
    permissionMode: 'ask',
    interactionMode: 'plan',
  })
  assert.equal(planOpen.ok, true, `Plan session open failed: ${JSON.stringify(planOpen)}`)
  const planSid = planOpen.data.nativeSessionId
  serverMode = 'ok'

  evtIdx = events.length
  await guard.sendMessage({
    requestId: 'rc-plan-turn1',
    nativeSessionId: planSid,
    text: 'plan mode turn 1',
    permissionMode: 'ask',
    interactionMode: 'plan',
  })
  const planTurn1 = await waitForEvent(events, evtIdx, (e) => e.type === 'turn-completed' || e.type === 'turn-failed', 25_000, 'Plan turn 1 done')
  assert.equal(planTurn1.type, 'turn-completed', `Plan turn 1 failed: ${JSON.stringify(planTurn1)}`)

  evtIdx = events.length
  await guard.sendMessage({
    requestId: 'rc-default-turn2',
    nativeSessionId: planSid,
    text: 'switch to default turn 2',
    permissionMode: 'ask',
    interactionMode: 'default',
  })
  const defaultTurn2 = await waitForEvent(events, evtIdx, (e) => e.type === 'turn-completed' || e.type === 'turn-failed', 25_000, 'Default turn 2 done')
  assert.equal(defaultTurn2.type, 'turn-completed', `Default turn 2 failed: ${JSON.stringify(defaultTurn2)}`)

  evtIdx = events.length
  await guard.sendMessage({
    requestId: 'rc-plan-turn3',
    nativeSessionId: planSid,
    text: 'switch back to plan turn 3',
    permissionMode: 'ask',
    interactionMode: 'plan',
  })
  const planTurn3 = await waitForEvent(events, evtIdx, (e) => e.type === 'turn-completed' || e.type === 'turn-failed', 25_000, 'Plan turn 3 done')
  assert.equal(planTurn3.type, 'turn-completed', `Plan turn 3 failed: ${JSON.stringify(planTurn3)}`)
  console.log('[claude-real-check]   PASS Plan mode flow (plan -> default -> plan) verified')

  // 7. Multi-block thinking + 2 text blocks dedup (2684-11), approved ExitPlanMode recovery (2684-12), and 10s quiet 0-hit isolation (2684-10)
  console.log('[claude-real-check] 7/9 Testing thinking+2 text blocks dedup, approved ExitPlanMode recovery, and 10s quiet isolation...')
  await guard.close({ nativeSessionId: planSid, timeoutMs: 5_000 })

  const recOpen = await guard.openOrResumeSession({
    projectFolder: poisonedProjDir,
    modelId: preferredModel,
    permissionMode: 'accept-edits',
    interactionMode: 'plan',
  })
  assert.equal(recOpen.ok, true, `ExitPlanMode recovery session open failed: ${JSON.stringify(recOpen)}`)
  const recSid = recOpen.data.nativeSessionId

  // 7a. Thinking + 2 text blocks dedup on real claude.exe
  serverMode = 'multi-block-dedup'
  evtIdx = events.length
  const dedupSend = await guard.sendMessage({
    requestId: 'rc-dedup-multi',
    nativeSessionId: recSid,
    text: 'multi block dedup probe',
    permissionMode: 'accept-edits',
    interactionMode: 'plan',
  })
  assert.equal(dedupSend.ok, true, `Dedup send failed: ${JSON.stringify(dedupSend)}`)
  const dedupDone = await waitForEvent(events, evtIdx, (e) => e.type === 'turn-completed' || e.type === 'turn-failed', 25_000, 'dedup done')
  assert.equal(dedupDone.type, 'turn-completed', `Dedup turn failed: ${JSON.stringify(dedupDone)}`)
  const dedupEvents = events.slice(evtIdx)
  const dedupReasoning = dedupEvents
    .filter((e) => e.type === 'text-delta' && e.channel === 'reasoning')
    .map((e) => e.delta)
    .join('')
  const dedupAnswer = dedupEvents
    .filter((e) => e.type === 'text-delta' && e.channel === 'text')
    .map((e) => e.delta)
    .join('')
  assert.equal(dedupReasoning, 'Thinking step once. ', `Reasoning duplicated or mismatched: ${JSON.stringify(dedupReasoning)}`)
  assert.equal(dedupAnswer, 'Dedup block one. Dedup block two.', `Answer text duplicated or mismatched: ${JSON.stringify(dedupAnswer)}`)

  // 7b. Approved ExitPlanMode stays connected & completes + follow-up succeeds
  serverMode = 'exit-plan-mode'
  evtIdx = events.length
  await guard.sendMessage({
    requestId: 'rc-exit-plan-1',
    nativeSessionId: recSid,
    text: 'Exit plan mode cleanly',
    permissionMode: 'accept-edits',
    interactionMode: 'plan',
  })
  const exitPlanApproval = await waitForEvent(
    events,
    evtIdx,
    (e) => e.type === 'approval-requested' && e.toolName === 'ExitPlanMode',
    25_000,
    'ExitPlanMode approval request',
  )
  const exitApproveRes = await guard.respondApproval({
    nativeSessionId: recSid,
    approvalId: exitPlanApproval.approvalId,
    decision: 'allow-once',
  })
  assert.equal(exitApproveRes.ok, true, `ExitPlanMode approve failed: ${JSON.stringify(exitApproveRes)}`)
  const exitTurnDone = await waitForEvent(
    events,
    evtIdx,
    (e) => e.type === 'turn-completed' || e.type === 'turn-failed',
    25_000,
    'ExitPlanMode turn done',
  )
  assert.equal(exitTurnDone.type, 'turn-completed', `ExitPlanMode turn failed/disconnected: ${JSON.stringify(exitTurnDone)}`)
  const exitSlice = events.slice(evtIdx)
  assert.equal(exitSlice.some((e) => e.type === 'disconnected'), false, 'Session must not disconnect after ExitPlanMode approval')
  const degradedToAsk = exitSlice.some(
    (e) => e.type === 'action-completed' && typeof e.output === 'string' && e.output.includes('每次询问'),
  )
  const nextPermMode = degradedToAsk ? 'ask' : 'accept-edits'

  // 7c. 10s quiet window -> 0 upstream POST hits, then follow-up works
  const quietPostHitsBefore = postHitCount
  await new Promise((resolve) => setTimeout(resolve, 10_000))
  assert.equal(
    postHitCount - quietPostHitsBefore,
    0,
    `Expected 0 idle POST hits over 10s post-turn quiet window, got ${String(postHitCount - quietPostHitsBefore)}`,
  )

  serverMode = 'ok'
  evtIdx = events.length
  const followupAfterPlan = await guard.sendMessage({
    requestId: 'rc-exit-plan-followup',
    nativeSessionId: recSid,
    text: 'Followup after approved plan exit and quiet window',
    permissionMode: nextPermMode,
    interactionMode: 'default',
  })
  assert.equal(followupAfterPlan.ok, true, `Followup send failed: ${JSON.stringify(followupAfterPlan)}`)
  const followupPlanDone = await waitForEvent(
    events,
    evtIdx,
    (e) => e.type === 'turn-completed' || e.type === 'turn-failed',
    25_000,
    'Followup after plan exit done',
  )
  assert.equal(followupPlanDone.type, 'turn-completed', `Followup after plan exit failed: ${JSON.stringify(followupPlanDone)}`)
  console.log(`[claude-real-check]   PASS dedup (no double blocks), approved ExitPlanMode (${degradedToAsk ? 'degraded->ask' : 'recovered accept-edits'}), and 10s quiet window (0 hits)`)

  // 8. Switch sequentially through every model in catalog on the same conversation (2684-14)
  console.log('[claude-real-check] 8/9 Switching sequentially through every model in catalog on the same session...')
  const allCatalogModels = poisonedOptsRes.data.models.map((m) => m.id)
  const switchSequence = allCatalogModels.length > 1
    ? [...allCatalogModels.filter((id) => id !== preferredModel), preferredModel]
    : allCatalogModels
  for (let i = 0; i < switchSequence.length; i += 1) {
    const nextModel = switchSequence[i]
    const beforeModelHits = hitCount
    const beforeModelPostHits = postHitCount
    evtIdx = events.length
    lastBodyObj = null
    const switchSend = await guard.sendMessage({
      requestId: `rc-model-switch-${String(i + 1)}`,
      nativeSessionId: recSid,
      text: `Model switch probe ${String(i + 1)} to ${nextModel}`,
      modelId: nextModel,
      permissionMode: nextPermMode,
      interactionMode: 'default',
    })
    assert.equal(switchSend.ok, true, `Model switch send failed for ${nextModel}: ${JSON.stringify(switchSend)}`)
    const switchDone = await waitForEvent(
      events,
      evtIdx,
      (e) => e.type === 'turn-completed' || e.type === 'turn-failed',
      25_000,
      `model switch ${nextModel} turn done`,
    )
    assert.equal(switchDone.type, 'turn-completed', `Model switch failed for ${nextModel}: ${JSON.stringify(switchDone)}`)
    const startedEvt = events.slice(evtIdx).find((e) => e.type === 'turn-started')
    assert.equal(startedEvt?.modelId, nextModel, `turn-started.modelId mismatch for ${nextModel}: ${JSON.stringify(startedEvt)}`)
    assert.equal(lastBodyObj?.model, nextModel, `Upstream body.model mismatch for ${nextModel}: ${String(lastBodyObj?.model)}`)
    const turnHitDelta = hitCount - beforeModelHits
    const turnPostDelta = postHitCount - beforeModelPostHits
    assert.equal(turnHitDelta, 1, `Expected 1 upstream /v1/messages hit when switching to ${nextModel}, got ${String(turnHitDelta)}`)
    console.log(`[claude-real-check]   model-switch[${String(i + 1)}/${String(switchSequence.length)}] -> ${nextModel} OK (turnStarted=${String(startedEvt?.modelId)}, upstreamModel=${String(lastBodyObj?.model)}, hits=${String(turnHitDelta)}, postHits=${String(turnPostDelta)})`)
  }
  console.log(`[claude-real-check]   PASS sequential switch across all ${String(switchSequence.length)} catalog models`)

  // 9. Continuous slow SSE stream > 3 minutes (default 185s) without 2-minute cutoff
  console.log(`[claude-real-check] 9/9 Running >3-min continuous slow SSE stream (${String(streamSeconds)}s)...`)
  serverMode = 'slow-stream'
  beforeHits = hitCount
  evtIdx = events.length
  const slowStartedAt = Date.now()
  await guard.sendMessage({
    requestId: 'rc-slow-stream',
    nativeSessionId: recSid,
    text: 'long slow stream response',
    permissionMode: nextPermMode,
    interactionMode: 'default',
  })
  const slowDone = await waitForEvent(
    events,
    evtIdx,
    (e) => e.type === 'turn-completed' || e.type === 'turn-failed',
    (streamSeconds + 45) * 1000,
    'long slow stream completion',
  )
  const slowElapsed = ((Date.now() - slowStartedAt) / 1000).toFixed(1)
  assert.equal(slowDone.type, 'turn-completed', `Slow stream failed: ${JSON.stringify(slowDone)}`)
  assert.equal(hitCount - beforeHits, 1, 'Slow stream must hit upstream strictly once')
  console.log(`[claude-real-check]   PASS slow continuous stream completed in ${slowElapsed}s (hits=1)`)
} finally {
  if (cleanGuard) {
    await cleanGuard.close({ timeoutMs: 3_000 }).catch(() => undefined)
  }
  if (guard) {
    await guard.close({ timeoutMs: 3_000 }).catch(() => undefined)
  }
  await new Promise((resolve) => server.close(() => resolve()))
  await new Promise((resolve) => setTimeout(resolve, 400))
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {
    // Best-effort temp cleanup on Windows after real child exits
  }
}
