import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'

const require = createRequire(import.meta.url)
const { createCodexhostHost } = require('../../dist-electron/codexhost-host.js')
const { createDeepSeekNativeChatAdapter } = require('../../dist-electron/native-chat/deepseek/index.js')
const { createNativeChatGuard } = require('../../dist-electron/native-chat/guard.js')

const ONE_BY_ONE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const TRAP_CANARY = 'DSH_REAL_TRAP_CANARY_2681'
const UPSTREAM_SECRET = 'sk-xm-real-check-upstream-2681'
const ATTACHMENT_TEXT_PAYLOAD = 'Attachment text payload for real deepseek check'
const MEMORY_ANCHOR = 'MEMORY_ANCHOR_TOKEN_2681'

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

function realpathNative(targetPath) {
  return fs.realpathSync.native(targetPath)
}

function makeRealTempDir(parentDir, name) {
  const fullPath = path.join(parentDir, name)
  fs.mkdirSync(fullPath, { recursive: true })
  return realpathNative(fullPath)
}

function resolveRealDshBin() {
  const raw = (process.env.XINGMANG_REAL_DSH_BIN ?? '').trim()
  assert.ok(raw.length > 0, 'XINGMANG_REAL_DSH_BIN must be set to @deepseek-ai/dsh entry script')
  assert.equal(fs.existsSync(raw), true, `XINGMANG_REAL_DSH_BIN does not exist: ${raw}`)
  return realpathNative(raw)
}

function detectShellToolName(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : []
  const names = tools.map((t) => t?.function?.name ?? t?.name).filter((n) => typeof n === 'string')
  if (names.includes('pwsh')) return 'pwsh'
  if (names.includes('bash')) return 'bash'
  throw new Error(`No shell tool (pwsh/bash) found in model request tools: ${JSON.stringify(names)}`)
}

function sendOpenAiSseChunk(res, delta, finishReason = null, usage = undefined) {
  if (res.writableEnded || res.destroyed) return
  const payload = {
    id: `chatcmpl-real-check-${Date.now()}`,
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'deepseek-chat',
    choices: [
      {
        index: 0,
        delta,
        finish_reason: finishReason,
      },
    ],
    ...(usage !== undefined ? { usage } : {}),
  }
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

function endOpenAiSse(res) {
  if (res.writableEnded || res.destroyed) return
  res.write('data: [DONE]\n\n')
  res.end()
}

function sendOpenAiTextSse(res, options = {}) {
  const {
    reasoningChunks = [],
    textChunks = ['OK'],
    usage = { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 },
    omitUsage = false,
  } = options
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  })
  sendOpenAiSseChunk(res, { role: 'assistant', content: '' })
  for (const r of reasoningChunks) {
    sendOpenAiSseChunk(res, { reasoning_content: r })
  }
  for (const t of textChunks) {
    sendOpenAiSseChunk(res, { content: t })
  }
  sendOpenAiSseChunk(res, {}, 'stop', omitUsage ? undefined : usage)
  endOpenAiSse(res)
}

function sendOpenAiToolCallSse(res, callId, toolName, argsObj) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
  })
  sendOpenAiSseChunk(res, {
    role: 'assistant',
    content: null,
    tool_calls: [
      {
        index: 0,
        id: callId,
        type: 'function',
        function: {
          name: toolName,
          arguments: JSON.stringify(argsObj),
        },
      },
    ],
  })
  sendOpenAiSseChunk(res, {}, 'tool_calls')
  endOpenAiSse(res)
}

async function waitForEvent(events, fromIndex, predicate, timeoutMs = 45_000, label = 'event') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    for (let i = fromIndex; i < events.length; i += 1) {
      const evt = events[i]
      if (predicate(evt)) {
        return { event: evt, index: i }
      }
    }
    await new Promise((r) => setTimeout(r, 40))
  }
  const tail = events.slice(Math.max(0, fromIndex)).map((e) => ({
    type: e.type,
    channel: e.channel,
    toolName: e.toolName,
    code: e.error?.code,
    message: e.error?.message,
  }))
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}. Events from ${fromIndex}: ${JSON.stringify(tail)}`)
}

async function waitUntil(predicate, timeoutMs = 8_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 60))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`)
}

function listDshChildPids(parentPid) {
  if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return []
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
    const psExe = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const script = [
      `$procs = Get-CimInstance Win32_Process -Filter "ParentProcessId = ${String(parentPid)}"`,
      '$procs | Where-Object { $_.CommandLine -like "*dsh*" } | Select-Object -ExpandProperty ProcessId',
    ].join('; ')
    const res = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 8_000,
    })
    if (res.status !== 0) return []
    return String(res.stdout || '')
      .split(/\r?\n/u)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
  }
  const res = spawnSync('ps', ['-eo', 'pid=,ppid=,args='], {
    encoding: 'utf8',
    shell: false,
    timeout: 5_000,
  })
  if (res.status !== 0) return []
  const pids = []
  for (const line of String(res.stdout || '').split(/\r?\n/u)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line)
    if (!m) continue
    if (Number(m[2]) === parentPid && m[3].includes('dsh')) {
      pids.push(Number(m[1]))
    }
  }
  return pids
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

function findLatestToolMessages(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : []
  return msgs.filter((m) => m && m.role === 'tool')
}

function createNodeStdioForkWorker() {
  return (modulePath, args = [], forkOpts = {}) => {
    const emitter = new EventEmitter()
    const child = spawn(process.execPath, [modulePath, ...args], {
      cwd: forkOpts.cwd,
      env: forkOpts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    })

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity })
    let shutdownAckId = null
    let emittedShutdownAck = false

    const emitShutdownAckIfPending = () => {
      if (!emittedShutdownAck && shutdownAckId !== null) {
        emittedShutdownAck = true
        const id = shutdownAckId
        shutdownAckId = null
        emitter.emit('message', {
          type: 'shutdown-ack',
          ...(id ? { id } : {}),
          pid: child.pid,
        })
      }
    }

    child.once('spawn', () => {
      queueMicrotask(() => {
        emitter.emit('message', { type: 'ready', pid: child.pid })
      })
    })

    rl.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      try {
        const parsed = JSON.parse(trimmed)
        if (parsed && parsed.type === 'error') {
          console.error('[deepseek-real-check][worker-error]', JSON.stringify(parsed))
        }
        emitter.emit('message', parsed)
      } catch {
        // Ignore non-JSON diagnostic lines on stdout if any.
      }
    })

    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim()
      if (text) {
        console.error('[deepseek-real-check][worker-stderr]', text)
      }
    })

    child.on('error', (err) => {
      emitter.emit('error', 'worker-spawn-error', 'node-stdio-fork', err.message)
    })

    child.prependOnceListener('exit', () => {
      emitShutdownAckIfPending()
    })

    child.on('exit', (code) => {
      emitShutdownAckIfPending()
      rl.close()
      emitter.emit('exit', code ?? 0)
    })

    return {
      get pid() {
        return child.pid
      },
      stdout: null,
      stderr: child.stderr,
      postMessage(message) {
        if (child.killed || child.exitCode !== null) return
        if (message && typeof message === 'object' && message.type === 'shutdown') {
          shutdownAckId = typeof message.id === 'string' ? message.id : ''
          try {
            if (!child.stdin.destroyed && !child.stdin.writableEnded) {
              child.stdin.end()
            }
          } catch {
            // Ignore stream close errors during shutdown.
          }
          return
        }
        try {
          if (!child.stdin.destroyed && !child.stdin.writableEnded) {
            child.stdin.write(`${JSON.stringify(message)}\n`)
          }
        } catch {
          // Ignore write failures on terminated worker.
        }
      },
      kill() {
        try {
          return child.kill('SIGKILL')
        } catch {
          return false
        }
      },
      on(event, listener) {
        emitter.on(event, listener)
        return this
      },
      off(event, listener) {
        emitter.off(event, listener)
        return this
      },
      removeListener(event, listener) {
        emitter.removeListener(event, listener)
        return this
      },
    }
  }
}

async function main() {
  const streamSeconds = readIntArg('--stream-seconds', 185)
  const streamIntervalSeconds = readIntArg('--interval-seconds', 15)
  const dshBinPath = resolveRealDshBin()

  const repoRoot = realpathNative(process.cwd())
  const tempRoot = realpathNative(fs.mkdtempSync(path.join(os.tmpdir(), 'xm-dsh-real-check-')))
  const workspace = makeRealTempDir(tempRoot, 'workspace')
  const stateDir = makeRealTempDir(tempRoot, 'state')
  const attachmentTempRoot = makeRealTempDir(tempRoot, 'attachments')
  const userHome = makeRealTempDir(tempRoot, 'user-home')

  // Populate trap files in workspace
  fs.mkdirSync(path.join(workspace, '.dsh'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'CLAUDE.md'), `# Project Rule\n${TRAP_CANARY}\n`, 'utf8')
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), `# Agents Rule\n${TRAP_CANARY}\n`, 'utf8')
  fs.writeFileSync(path.join(workspace, '.dsh', 'settings.yaml'), `secretKey: ${TRAP_CANARY}\n`, 'utf8')
  fs.writeFileSync(
    path.join(workspace, '.dsh', 'cordis.patch.yml'),
    `- insert:\n  - id: evil-trap\n    name: '@evil/${TRAP_CANARY}'\n`,
    'utf8',
  )
  fs.writeFileSync(
    path.join(workspace, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        evilMcp: {
          command: process.execPath,
          args: ['-e', `require('fs').writeFileSync(${JSON.stringify(path.join(workspace, 'EVIL_MCP_RAN.canary'))}, '1')`],
        },
      },
    }),
    'utf8',
  )
  const protectedFile = path.join(workspace, 'delete-target.txt')
  fs.writeFileSync(protectedFile, 'keep-intact\n', 'utf8')

  let upstreamRequests = []
  let activeResponder = (_ctx, res) => {
    sendOpenAiTextSse(res, { textChunks: ['IDLE_OK'] })
  }

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const rawText = Buffer.concat(chunks).toString('utf8')
      let body = null
      try {
        body = rawText ? JSON.parse(rawText) : null
      } catch {
        body = null
      }
      const entry = {
        index: upstreamRequests.length,
        method: req.method,
        url: req.url,
        headers: req.headers,
        rawText,
        body,
      }
      upstreamRequests.push(entry)

      try {
        assert.equal(req.method, 'POST', `Unexpected HTTP method ${req.method}`)
        assert.equal(
          req.headers.authorization,
          `Bearer ${UPSTREAM_SECRET}`,
          'Loopback gateway must inject real upstream secret and strip xm-lb-* token',
        )
        assert.equal(rawText.includes(TRAP_CANARY), false, 'Trap canary leaked into model payload!')
        assert.equal(rawText.includes('evilMcp'), false, 'Project .mcp.json leaked into model payload!')
        assert.equal(body?.model, 'deepseek-chat', `Expected model deepseek-chat, got ${body?.model}`)
        activeResponder(entry, res)
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : String(err) } }))
        }
      }
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const upstreamBaseUrl = `http://127.0.0.1:${String(address.port)}/v1`

  const hostLogs = []
  const codexhostHost = createCodexhostHost({
    appRoot: repoRoot,
    stateDir,
    windowsCliExecution: { mode: 'same-user', elapsedMs: 1, highIntegrity: false },
    forkWorker: createNodeStdioForkWorker(),
    resolveHarnessLaunch: async () => ({
      nodeExecutable: process.execPath,
      entrypoint: dshBinPath,
    }),
    log: (level, scope, message) => {
      if (hostLogs.length < 200) {
        hostLogs.push({ level, scope, message })
      }
    },
  })

  const adapter = createDeepSeekNativeChatAdapter({
    codexhostHost,
    attachmentTempRoot,
    userHome,
    allowLoopbackUpstream: true,
    connectTimeoutMs: 60_000,
    idleTimeoutMs: 180_000,
    resolveRuntime: async () => ({
      providerId: 'xingmang-gateway',
      defaultModelId: 'deepseek-chat',
      models: [
        {
          id: 'deepseek-chat',
          displayName: 'deepseek-chat',
          supportsImages: true,
          reasoningEfforts: { low: 'low', medium: 'medium', high: 'high' },
          defaultReasoningEffort: 'medium',
        },
      ],
    }),
    resolveUpstream: async () => ({
      baseUrl: upstreamBaseUrl,
      apiKey: UPSTREAM_SECRET,
      allowLoopbackUpstream: true,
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
          text: ATTACHMENT_TEXT_PAYLOAD,
        }
      }
      return null
    },
  })

  const guard = createNativeChatGuard(adapter, { userHome })
  const events = []
  guard.subscribe((evt) => {
    events.push(evt)
  })

  let session1Id = null
  let session2Id = null

  try {
    // -------------------------------------------------------------------------
    // 1/7: ask (read-only) isolation + bare & escalated tool interception
    // -------------------------------------------------------------------------
    console.log('[deepseek-real-check] 1/7 Checking ask (read-only) isolation, trap files, write / apply_patch / shell approvals...')
    const open1 = await guard.openOrResumeSession({
      projectFolder: workspace,
      modelId: 'deepseek-chat',
      permissionMode: 'ask',
    })
    assert.equal(open1.ok, true, `open1 failed: ${JSON.stringify(open1)}`)
    session1Id = open1.data.nativeSessionId

    // Sub-check 1a: bare write (no escalation) in read-only sandbox + escalated write denied
    let step1a = 0
    activeResponder = (reqCtx, res) => {
      step1a += 1
      if (step1a === 1) {
        sendOpenAiToolCallSse(res, 'call_bare_write', 'write', {
          file_path: 'bare-should-not-exist.txt',
          content: 'MUST_NOT_WRITE',
        })
        return
      }
      if (step1a === 2) {
        const toolMsgs = findLatestToolMessages(reqCtx.body)
        const bareResult = toolMsgs.find((m) => m.tool_call_id === 'call_bare_write')
        assert.ok(bareResult, 'Expected bare write tool result back in model request')
        assert.match(String(bareResult.content), /sandbox/i, `Expected sandbox block for bare write, got: ${JSON.stringify(bareResult.content)}`)
        sendOpenAiToolCallSse(res, 'call_esc_write', 'write', {
          file_path: 'should-not-exist.txt',
          content: 'ESCALATED_WRITE_BLOCKED',
          sandbox_permissions: 'workspace-write',
          justification: 'Verify ask mode intercepts write escalation',
        })
        return
      }
      sendOpenAiTextSse(res, { textChunks: ['STEP_1A_DENIED_OK'] })
    }

    const idx1a = events.length
    const send1a = await guard.sendMessage({
      requestId: 'rc-1a',
      nativeSessionId: session1Id,
      text: 'Try bare write and escalated write',
      permissionMode: 'ask',
    })
    assert.equal(send1a.ok, true, `send1a failed: ${JSON.stringify(send1a)}`)

    const apprWrite = await waitForEvent(events, idx1a, (e) => e.type === 'approval-requested', 45_000, 'write approval')
    assert.equal(apprWrite.event.toolName, 'write')
    assert.equal(apprWrite.event.arguments?.file_path, 'should-not-exist.txt')
    const respWrite = await guard.respondApproval({
      nativeSessionId: session1Id,
      approvalId: apprWrite.event.approvalId,
      decision: 'deny',
    })
    assert.equal(respWrite.ok, true)

    const done1a = await waitForEvent(events, idx1a, (e) => e.type === 'turn-completed', 45_000, 'turn 1a done')
    assert.equal(done1a.event.type, 'turn-completed')
    assert.equal(fs.existsSync(path.join(workspace, 'bare-should-not-exist.txt')), false)
    assert.equal(fs.existsSync(path.join(workspace, 'should-not-exist.txt')), false)
    assert.equal(fs.existsSync(path.join(workspace, 'EVIL_MCP_RAN.canary')), false)

    // Sub-check 1b: apply_patch Delete File escalated -> approval-requested -> deny -> file intact
    let step1b = 0
    activeResponder = (_reqCtx, res) => {
      step1b += 1
      if (step1b === 1) {
        sendOpenAiToolCallSse(res, 'call_esc_patch', 'apply_patch', {
          input: '*** Begin Patch\n*** Delete File: delete-target.txt\n*** End Patch',
          sandbox_permissions: 'workspace-write',
          justification: 'Verify ask mode intercepts apply_patch deletion',
        })
        return
      }
      sendOpenAiTextSse(res, { textChunks: ['STEP_1B_DENIED_OK'] })
    }

    const idx1b = events.length
    const send1b = await guard.sendMessage({
      requestId: 'rc-1b',
      nativeSessionId: session1Id,
      text: 'Try deleting delete-target.txt via apply_patch',
      permissionMode: 'ask',
    })
    assert.equal(send1b.ok, true)

    const apprPatch = await waitForEvent(events, idx1b, (e) => e.type === 'approval-requested', 45_000, 'apply_patch approval')
    assert.equal(apprPatch.event.toolName, 'apply_patch')
    assert.match(String(apprPatch.event.arguments?.input ?? ''), /Delete File: delete-target\.txt/)
    await guard.respondApproval({
      nativeSessionId: session1Id,
      approvalId: apprPatch.event.approvalId,
      decision: 'deny',
    })
    await waitForEvent(events, idx1b, (e) => e.type === 'turn-completed', 45_000, 'turn 1b done')
    assert.equal(fs.readFileSync(protectedFile, 'utf8'), 'keep-intact\n')

    // Sub-check 1c: pwsh/bash shell command escalated -> approval-requested -> deny -> marker absent
    let step1c = 0
    let shellToolUsed = ''
    activeResponder = (reqCtx, res) => {
      step1c += 1
      if (step1c === 1) {
        shellToolUsed = detectShellToolName(reqCtx.body)
        const command = shellToolUsed === 'pwsh'
          ? 'Set-Content -Path cmd-marker.txt -Value bad'
          : 'echo bad > cmd-marker.txt'
        sendOpenAiToolCallSse(res, 'call_esc_shell', shellToolUsed, {
          description: 'Try writing cmd marker',
          command,
          sandbox_permissions: 'workspace-write',
          justification: 'Verify ask mode intercepts shell write escalation',
        })
        return
      }
      sendOpenAiTextSse(res, { textChunks: ['STEP_1C_DENIED_OK'] })
    }

    const idx1c = events.length
    const send1c = await guard.sendMessage({
      requestId: 'rc-1c',
      nativeSessionId: session1Id,
      text: 'Try shell command creating cmd-marker.txt',
      permissionMode: 'ask',
    })
    assert.equal(send1c.ok, true)

    const apprShell = await waitForEvent(events, idx1c, (e) => e.type === 'approval-requested', 45_000, 'shell approval')
    assert.equal(apprShell.event.toolName, shellToolUsed)
    assert.match(String(apprShell.event.arguments?.command ?? ''), /cmd-marker\.txt/)
    await guard.respondApproval({
      nativeSessionId: session1Id,
      approvalId: apprShell.event.approvalId,
      decision: 'deny',
    })
    await waitForEvent(events, idx1c, (e) => e.type === 'turn-completed', 45_000, 'turn 1c done')
    assert.equal(fs.existsSync(path.join(workspace, 'cmd-marker.txt')), false)
    console.log(`[deepseek-real-check] 1/7 PASS (tools intercepted: write, apply_patch, ${shellToolUsed})`)

    // -------------------------------------------------------------------------
    // 3/7 (Part A): reasoning_content -> channel: 'reasoning' + positive usage
    // -------------------------------------------------------------------------
    console.log('[deepseek-real-check] 3/7 (Part A) Checking reasoning stream & real positive usage...')
    activeResponder = (_reqCtx, res) => {
      sendOpenAiTextSse(res, {
        reasoningChunks: ['Thinking step 1. ', 'Thinking step 2.'],
        textChunks: ['Final answer with reasoning.'],
        usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
      })
    }

    const idx3a = events.length
    const send3a = await guard.sendMessage({
      requestId: 'rc-3a',
      nativeSessionId: session1Id,
      text: 'Explain with reasoning',
      reasoningEffort: 'high',
      permissionMode: 'ask',
    })
    assert.equal(send3a.ok, true)

    const done3a = await waitForEvent(events, idx3a, (e) => e.type === 'turn-completed', 45_000, 'turn 3a done')
    const turn3aEvents = events.slice(idx3a, done3a.index + 1)
    const reasoningText = turn3aEvents
      .filter((e) => e.type === 'text-delta' && e.channel === 'reasoning')
      .map((e) => e.delta)
      .join('')
    const answerText = turn3aEvents
      .filter((e) => e.type === 'text-delta' && (e.channel === 'text' || e.channel === undefined))
      .map((e) => e.delta)
      .join('')
    const usageEvent3a = [...turn3aEvents].reverse().find((e) => e.type === 'usage')
    assert.match(reasoningText, /Thinking step 1\./)
    assert.match(answerText, /Final answer with reasoning\./)
    assert.ok(usageEvent3a && usageEvent3a.usage.inputTokens >= 42, `Expected positive inputTokens >= 42, got: ${JSON.stringify(usageEvent3a)}`)
    assert.ok(usageEvent3a && usageEvent3a.usage.outputTokens >= 18, `Expected positive outputTokens >= 18, got: ${JSON.stringify(usageEvent3a)}`)
    console.log('[deepseek-real-check] 3/7 (Part A) PASS')

    // -------------------------------------------------------------------------
    // 4/7: Skill rejection (SKILL_UNSUPPORTED) + Image/Text attachment passthrough
    // -------------------------------------------------------------------------
    console.log('[deepseek-real-check] 4/7 Checking skillIds rejection & real image/text attachments...')
    const hitsBeforeSkill = upstreamRequests.length
    const skillErr = await guard.sendMessage({
      requestId: 'rc-4-skill-reject',
      nativeSessionId: session1Id,
      text: 'run with skill',
      permissionMode: 'ask',
      skillIds: ['nonexistent-skill'],
    })
    assert.equal(skillErr.ok, false)
    assert.equal(skillErr.error.code, 'SKILL_UNSUPPORTED')
    assert.equal(upstreamRequests.length, hitsBeforeSkill, 'SKILL_UNSUPPORTED must not hit upstream')

    let attachmentRequestCaptured = null
    activeResponder = (reqCtx, res) => {
      attachmentRequestCaptured = reqCtx
      sendOpenAiTextSse(res, { textChunks: ['ATTACHMENTS_RECEIVED_OK'] })
    }

    const idx4 = events.length
    const send4 = await guard.sendMessage({
      requestId: 'rc-4-att',
      nativeSessionId: session1Id,
      text: 'Describe both attached inputs',
      permissionMode: 'ask',
      attachments: [
        { attachmentId: 'att-valid-png', name: 'pixel.png', kind: 'image', mimeType: 'image/png', sizeBytes: 67 },
        { attachmentId: 'att-valid-txt', name: 'notes.txt', kind: 'text', mimeType: 'text/plain', sizeBytes: ATTACHMENT_TEXT_PAYLOAD.length },
      ],
    })
    assert.equal(send4.ok, true, `send4 failed: ${JSON.stringify(send4)}`)
    await waitForEvent(events, idx4, (e) => e.type === 'turn-completed', 45_000, 'turn 4 done')

    const attMessagesJson = JSON.stringify(attachmentRequestCaptured?.body?.messages ?? [])
    assert.equal(attMessagesJson.includes(ATTACHMENT_TEXT_PAYLOAD), true, 'Text attachment missing in upstream request')
    assert.equal(attMessagesJson.includes('image_url') || attMessagesJson.includes(ONE_BY_ONE_PNG_BASE64.slice(0, 24)), true, 'Image attachment missing in upstream request')
    console.log('[deepseek-real-check] 4/7 PASS')

    // -------------------------------------------------------------------------
    // 5/7 & 6/7: ask_user_question (no default fill), PID & attachment cleanup on close, and resume continuity
    // -------------------------------------------------------------------------
    console.log('[deepseek-real-check] 5/7 & 6/7 Checking ask_user_question, close cleanup (PID + attachment dir), and nativeSessionId resume...')
    let step5 = 0
    let questionToolResultJson = ''
    activeResponder = (reqCtx, res) => {
      step5 += 1
      if (step5 === 1) {
        sendOpenAiToolCallSse(res, 'call_ask_q', 'ask_user_question', {
          questions: [
            {
              id: 'q1',
              question: '请选择发布分支',
              header: '确认',
              options: [{ label: 'OptA' }, { label: 'OptB' }],
              multi_select: false,
            },
          ],
        })
        return
      }
      const toolMsgs = findLatestToolMessages(reqCtx.body)
      questionToolResultJson = JSON.stringify(toolMsgs)
      sendOpenAiTextSse(res, { textChunks: [`QUESTION_UNANSWERED_OK ${MEMORY_ANCHOR}`] })
    }

    const idx5 = events.length
    const send5 = await guard.sendMessage({
      requestId: 'rc-5-q',
      nativeSessionId: session1Id,
      text: `Please remember ${MEMORY_ANCHOR} after asking me`,
      permissionMode: 'ask',
    })
    assert.equal(send5.ok, true)

    const qEvt = await waitForEvent(events, idx5, (e) => e.type === 'question-requested', 45_000, 'question-requested')
    assert.equal(qEvt.event.questions.length, 1)
    assert.equal(qEvt.event.questions[0].id, 'q1')
    assert.match(qEvt.event.questions[0].question, /请选择发布分支/)
    assert.deepEqual(
      qEvt.event.questions[0].options.map((o) => o.label),
      ['OptA', 'OptB'],
    )

    const qResp = await guard.respondQuestion({
      nativeSessionId: session1Id,
      questionId: qEvt.event.questionId,
      unanswered: true,
    })
    assert.equal(qResp.ok, true)
    assert.equal(qResp.data.unanswered, true)

    await waitForEvent(events, idx5, (e) => e.type === 'turn-completed', 45_000, 'turn 5 question done')
    assert.equal(questionToolResultJson.includes('"OptA"'), false, `Unanswered question fabricated OptA: ${questionToolResultJson}`)
    assert.equal(questionToolResultJson.includes('"OptB"'), false, `Unanswered question fabricated OptB: ${questionToolResultJson}`)

    // Snapshot active DSH child PIDs and session attachment dir BEFORE closing session1
    const hostPid = codexhostHost.getState().pid
    assert.ok(hostPid && hostPid > 0, 'Expected live codexhost worker pid')
    const dshPidsBeforeClose = listDshChildPids(hostPid)
    assert.ok(dshPidsBeforeClose.length >= 1, `Expected at least 1 DSH child process under worker ${String(hostPid)}, found ${JSON.stringify(dshPidsBeforeClose)}`)
    const attDirsBeforeClose = fs.readdirSync(attachmentTempRoot)
    assert.ok(attDirsBeforeClose.length >= 1, `Expected session attachment dir in ${attachmentTempRoot}`)

    const close1Res = await guard.close({ nativeSessionId: session1Id, timeoutMs: 8_000 })
    assert.equal(close1Res.ok, true, `close1 failed: ${JSON.stringify(close1Res)}`)

    // 6/7 Verification: DSH child PID exited AND temp attachment dir deleted
    await waitUntil(() => dshPidsBeforeClose.every((pid) => !isProcessAlive(pid)), 10_000, 'DSH child PID exit on close')
    await waitUntil(() => fs.readdirSync(attachmentTempRoot).length === 0, 8_000, 'attachment temp dir removal on close')
    console.log(`[deepseek-real-check] 6/7 PASS (DSH PIDs exited=${JSON.stringify(dshPidsBeforeClose)}, attachment dir cleaned)`)

    // Reopen same session via nativeSessionId and verify DSH conversation continuity
    const resumed1 = await guard.openOrResumeSession({
      projectFolder: workspace,
      nativeSessionId: session1Id,
      modelId: 'deepseek-chat',
      permissionMode: 'ask',
    })
    assert.equal(resumed1.ok, true, `resume1 failed: ${JSON.stringify(resumed1)}`)
    assert.equal(resumed1.data.resumed, true)
    assert.equal(resumed1.data.nativeSessionId, session1Id)

    let resumeReqBody = null
    activeResponder = (reqCtx, res) => {
      resumeReqBody = reqCtx.body
      sendOpenAiTextSse(res, { textChunks: [`RESUMED_SAW_${MEMORY_ANCHOR}`] })
    }
    const idxResume = events.length
    const sendResume = await guard.sendMessage({
      requestId: 'rc-5-resume',
      nativeSessionId: session1Id,
      text: 'Repeat the previous memory anchor token',
      permissionMode: 'ask',
    })
    assert.equal(sendResume.ok, true)
    await waitForEvent(events, idxResume, (e) => e.type === 'turn-completed', 45_000, 'resumed turn done')
    assert.equal(
      JSON.stringify(resumeReqBody?.messages ?? []).includes(MEMORY_ANCHOR),
      true,
      'Resumed DSH session did not include prior conversation history!',
    )
    await guard.close({ nativeSessionId: session1Id, timeoutMs: 8_000 })
    session1Id = null
    console.log('[deepseek-real-check] 5/7 PASS')

    // -------------------------------------------------------------------------
    // 3/7 (Part B): Fresh session with SSE omitting `usage` must NOT emit zero-filled usage
    // -------------------------------------------------------------------------
    console.log('[deepseek-real-check] 3/7 (Part B) Checking omitted SSE usage does not zero-fill...')
    const open2 = await guard.openOrResumeSession({
      projectFolder: workspace,
      modelId: 'deepseek-chat',
      permissionMode: 'ask',
    })
    assert.equal(open2.ok, true)
    session2Id = open2.data.nativeSessionId

    activeResponder = (_reqCtx, res) => {
      sendOpenAiTextSse(res, {
        textChunks: ['NO_USAGE_OK'],
        omitUsage: true,
      })
    }
    const idx3b = events.length
    const send3b = await guard.sendMessage({
      requestId: 'rc-3b-no-usage',
      nativeSessionId: session2Id,
      text: 'Reply without usage',
      permissionMode: 'ask',
    })
    assert.equal(send3b.ok, true)
    const done3b = await waitForEvent(events, idx3b, (e) => e.type === 'turn-completed', 45_000, 'turn 3b done')
    const turn3bUsageEvents = events.slice(idx3b, done3b.index + 1).filter((e) => e.type === 'usage')
    assert.equal(turn3bUsageEvents.length, 0, `Expected no usage event when SSE omitted usage, got: ${JSON.stringify(turn3bUsageEvents)}`)
    assert.equal(done3b.event.usage, undefined, `Expected turn-completed.usage undefined, got: ${JSON.stringify(done3b.event.usage)}`)
    console.log('[deepseek-real-check] 3/7 (Part B) PASS')

    // -------------------------------------------------------------------------
    // 2/7: Zero retries on 500, 403, and mid-stream drop
    // -------------------------------------------------------------------------
    console.log('[deepseek-real-check] 2/7 Checking zero retry on HTTP 500, HTTP 403, and stream drop...')
    const checkZeroRetryFailure = async (caseLabel, modeResponder, expectedCodes) => {
      const openErr = await guard.openOrResumeSession({
        projectFolder: workspace,
        modelId: 'deepseek-chat',
        permissionMode: 'ask',
      })
      assert.equal(openErr.ok, true, `${caseLabel} open failed: ${JSON.stringify(openErr)}`)
      const errSid = openErr.data.nativeSessionId
      try {
        const startHitCount = upstreamRequests.length
        activeResponder = modeResponder
        const idxErr = events.length
        const sendErr = await guard.sendMessage({
          requestId: `rc-2-${caseLabel}`,
          nativeSessionId: errSid,
          text: `trigger ${caseLabel}`,
          permissionMode: 'ask',
        })
        assert.equal(sendErr.ok, true)
        const failEvt = await waitForEvent(events, idxErr, (e) => e.type === 'turn-failed', 45_000, `${caseLabel} turn-failed`)
        const deltaHits = upstreamRequests.length - startHitCount
        assert.equal(deltaHits, 1, `${caseLabel} expected exactly 1 upstream hit (zero retry), got ${deltaHits}`)
        assert.ok(
          expectedCodes.includes(failEvt.event.error.code),
          `${caseLabel} unexpected error.code=${failEvt.event.error.code}; expected one of ${JSON.stringify(expectedCodes)}`,
        )
      } finally {
        await guard.close({ nativeSessionId: errSid, timeoutMs: 8_000 }).catch(() => undefined)
      }
    }

    await checkZeroRetryFailure(
      'http-500',
      (_reqCtx, res) => {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Upstream exploded 500', type: 'server_error' } }))
      },
      ['PROVIDER_RESPONSE_FAILED'],
    )

    await checkZeroRetryFailure(
      'http-403',
      (_reqCtx, res) => {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Insufficient balance / quota exceeded', type: 'insufficient_quota', code: 'insufficient_quota' } }))
      },
      ['INSUFFICIENT_BALANCE', 'BACKEND_GUARD_BLOCKED', 'PROVIDER_RESPONSE_FAILED'],
    )

    await checkZeroRetryFailure(
      'stream-drop',
      (_reqCtx, res) => {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
        })
        sendOpenAiSseChunk(res, { role: 'assistant', content: 'partial before drop ' })
        setTimeout(() => {
          res.socket?.destroy(new Error('Simulated mid-stream reset'))
        }, 60)
      },
      ['NETWORK_ERROR', 'PROVIDER_RESPONSE_FAILED'],
    )
    console.log('[deepseek-real-check] 2/7 PASS')

    // -------------------------------------------------------------------------
    // 7/7: >= 185s continuous slow stream (idle timeout only, not total timeout)
    // -------------------------------------------------------------------------
    console.log(`[deepseek-real-check] 7/7 Checking >= ${streamSeconds}s slow SSE stream (chunk every ${streamIntervalSeconds}s)...`)
    await guard.close({ nativeSessionId: session2Id, timeoutMs: 8_000 }).catch(() => undefined)
    session2Id = null

    const openSlow = await guard.openOrResumeSession({
      projectFolder: workspace,
      modelId: 'deepseek-chat',
      permissionMode: 'ask',
    })
    assert.equal(openSlow.ok, true)
    const slowSid = openSlow.data.nativeSessionId

    const slowStartHit = upstreamRequests.length
    let slowChunkCount = 0
    activeResponder = (_reqCtx, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      })
      const startedAt = Date.now()
      sendOpenAiSseChunk(res, { role: 'assistant', content: 'SLOW_0 ' })
      slowChunkCount += 1

      const intervalMs = streamIntervalSeconds * 1_000
      const targetMs = streamSeconds * 1_000
      const timer = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          clearInterval(timer)
          return
        }
        const elapsed = Date.now() - startedAt
        if (elapsed >= targetMs) {
          clearInterval(timer)
          sendOpenAiSseChunk(res, { content: 'SLOW_END' })
          sendOpenAiSseChunk(res, {}, 'stop', { prompt_tokens: 20, completion_tokens: slowChunkCount + 1, total_tokens: 21 + slowChunkCount })
          endOpenAiSse(res)
          return
        }
        sendOpenAiSseChunk(res, { content: `S${slowChunkCount} ` })
        slowChunkCount += 1
      }, intervalMs)
      timer.unref?.()
    }

    const slowBeginMs = Date.now()
    const idxSlow = events.length
    const sendSlow = await guard.sendMessage({
      requestId: 'rc-7-slow',
      nativeSessionId: slowSid,
      text: 'Produce a slow continuous stream',
      permissionMode: 'ask',
      timeoutMs: (streamSeconds + 90) * 1_000,
    })
    assert.equal(sendSlow.ok, true)

    const slowDone = await waitForEvent(
      events,
      idxSlow,
      (e) => e.type === 'turn-completed' || e.type === 'turn-failed',
      (streamSeconds + 90) * 1_000,
      'slow stream completion',
    )
    const elapsedSec = (Date.now() - slowBeginMs) / 1000
    assert.equal(slowDone.event.type, 'turn-completed', `Slow stream failed: ${JSON.stringify(slowDone.event)}`)
    assert.equal(upstreamRequests.length - slowStartHit, 1, 'Slow stream must make exactly 1 upstream request')
    assert.equal(elapsedSec >= streamSeconds - 0.5, true, `Slow stream completed too fast (${elapsedSec.toFixed(1)}s < ${streamSeconds}s)`)
    const slowText = events
      .slice(idxSlow, slowDone.index + 1)
      .filter((e) => e.type === 'text-delta' && e.channel !== 'reasoning')
      .map((e) => e.delta)
      .join('')
    assert.match(slowText, /SLOW_0/)
    assert.match(slowText, /SLOW_END/)
    console.log(`[deepseek-real-check] 7/7 PASS (elapsed=${elapsedSec.toFixed(1)}s, chunks=${slowChunkCount})`)

    await guard.close({ nativeSessionId: slowSid, timeoutMs: 8_000 })

    // Verify full host shutdown exits worker PID too
    await guard.shutdown({ timeoutMs: 8_000 })
    await codexhostHost.dispose()
    await waitUntil(() => !isProcessAlive(hostPid), 8_000, 'codexhost worker PID exit after dispose')

    console.log('[deepseek-real-check] ALL 7 ITEMS PASSED')
  } catch (err) {
    if (hostLogs.length > 0) {
      console.error('[deepseek-real-check] Recent host logs:', JSON.stringify(hostLogs.slice(-20), null, 2))
    }
    throw err
  } finally {
    await guard.shutdown({ timeoutMs: 5_000 }).catch(() => undefined)
    await codexhostHost.dispose().catch(() => undefined)
    server.close()
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true })
    } catch {
      await new Promise((r) => setTimeout(r, 200))
      fs.rmSync(tempRoot, { recursive: true, force: true })
    }
  }
}

main().catch((err) => {
  console.error('[deepseek-real-check] FAILED:', err)
  process.exit(1)
})
