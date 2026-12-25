import fs from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'

export interface FakeDshTurnBehavior {
  readonly emitThought?: string
  readonly emitAction?: {
    readonly toolCallId: string
    readonly kind: string
    readonly name: string
    readonly title: string
    readonly rawInput?: unknown
    readonly output?: string
  }
  readonly requestPermission?: {
    readonly toolCallId: string
    readonly name: string
    readonly title: string
    readonly rawInput?: unknown
    readonly includeAllowAlways?: boolean
  }
  readonly crashOnPrompt?: {
    readonly stderr?: string
    readonly exitCode?: number
  }
}

export interface FakeDshScenario {
  readonly captureDir?: string
  readonly sessionId?: string
  readonly advertisePermissionOption?: boolean
  readonly initialPermissionValue?: string
  readonly forcePermissionValue?: string
  readonly supportPlan?: boolean
  readonly writeSessionFile?: boolean
  readonly hangOnCancel?: boolean
  readonly hangOnClose?: boolean
  readonly crashAfterPrompt?: {
    readonly delayMs?: number
    readonly stderr?: string
    readonly exitCode?: number
  }
  readonly turns?: readonly FakeDshTurnBehavior[]
  readonly resumeTurns?: readonly FakeDshTurnBehavior[]
}

export interface FakeDshCapture {
  readonly childPid: number
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly patchRows: readonly unknown[]
  readonly acpMethods: readonly string[]
  readonly initializedParams: readonly unknown[]
  readonly sessionStartParams: readonly unknown[]
  readonly setConfigCalls: ReadonlyArray<{ readonly configId: string; readonly value: unknown }>
  readonly cancelCount: number
  readonly permissionResponses: readonly unknown[]
}

const FAKE_DSH_SCRIPT = `
import fs from 'node:fs'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

function getArg(flag) {
  const idx = process.argv.indexOf(flag)
  return idx !== -1 && idx + 1 < process.argv.length ? process.argv[idx + 1] : null
}

const scenarioPath = getArg('--scenario')
const patchPath = getArg('--patch')
const scenario = scenarioPath ? JSON.parse(fs.readFileSync(scenarioPath, 'utf8')) : {}
const patchRows = patchPath ? JSON.parse(fs.readFileSync(patchPath, 'utf8')) : []

let sessionsDir = null
let customProvider = null
for (const row of patchRows) {
  if (row && row.id === 'session-persistence-jsonl' && row.config && row.config.root) {
    sessionsDir = row.config.root
  }
  if (row && Array.isArray(row.insert)) {
    for (const item of row.insert) {
      if (item && item.name === '@deepseek-ai/dsh-llm-pi-ai/provider' && item.config) {
        customProvider = item.config
      }
    }
  }
}

const acpMethods = []
const initializedParams = []
const sessionStartParams = []
const setConfigCalls = []
const permissionResponses = []
let cancelCount = 0

const startedStamp = String(Date.now()).padStart(15, '0') + '-' + String(process.hrtime.bigint()).padStart(20, '0')
const captureFile = scenario.captureDir
  ? path.join(scenario.captureDir, startedStamp + '-' + String(process.pid) + '.json')
  : null

function saveCapture() {
  if (!captureFile) return
  try {
    fs.writeFileSync(
      captureFile,
      JSON.stringify({
        childPid: process.pid,
        argv: process.argv,
        cwd: process.cwd(),
        env: process.env,
        patchRows,
        acpMethods,
        initializedParams,
        sessionStartParams,
        setConfigCalls,
        cancelCount,
        permissionResponses,
      }, null, 2),
      'utf8',
    )
  } catch {
    // ignore
  }
}
saveCapture()

function writeRpc(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

const providerId = customProvider?.provider || 'xingmang-deepseek'
const listedModels = Array.isArray(customProvider?.models) && customProvider.models.length > 0
  ? customProvider.models.map((m) => m.id)
  : ['deepseek-flash', 'deepseek-v4-pro']

let currentModel = JSON.stringify([providerId, listedModels[0]])
let currentEffort = ''
let currentPermission = scenario.initialPermissionValue || 'workspace-write'
let currentMode = 'default'
let activeSessionId = scenario.sessionId || 'dsh-sess-' + String(process.pid)
let isResumedSession = false
let promptCount = 0
let activePrompt = null
let outgoingRpcId = 1000
const pendingOutgoing = new Map()

function buildConfigOptions() {
  const modelChoices = listedModels.map((m) => ({
    value: JSON.stringify([providerId, m]),
    name: m,
  }))
  const parsedModel = (() => {
    try { return JSON.parse(currentModel)[1] } catch { return currentModel }
  })()
  const effortChoices = parsedModel === 'deepseek-v4-pro'
    ? [
        { value: '', name: 'Provider default' },
        { value: 'low', name: 'Low' },
        { value: 'max', name: 'Max' },
      ]
    : [
        { value: '', name: 'Provider default' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ]

  const opts = [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: [{ group: providerId, name: providerId, options: modelChoices }],
    },
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      category: 'thought_level',
      type: 'select',
      currentValue: currentEffort,
      options: effortChoices,
    },
  ]

  if (scenario.advertisePermissionOption) {
    opts.push({
      id: 'permission_mode',
      name: 'Permission Mode',
      category: 'permission',
      type: 'select',
      currentValue: currentPermission,
      options: [
        { value: 'read-only', name: 'Read only' },
        { value: 'workspace-write', name: 'Workspace write' },
        { value: 'danger-full-access', name: 'Full access' },
      ],
    })
  }
  return opts
}

function buildModes() {
  if (!scenario.supportPlan) return null
  return {
    currentModeId: currentMode,
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
    ],
  }
}

function sendUpdate(update) {
  writeRpc({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: activeSessionId, update },
  })
}

function requestPermission(req) {
  const id = ++outgoingRpcId
  const options = [
    { optionId: 'opt-allow-once', name: 'Allow once', kind: 'allow_once' },
    ...(req.includeAllowAlways ? [{ optionId: 'opt-allow-always', name: 'Allow always', kind: 'allow_always' }] : []),
    { optionId: 'opt-reject-once', name: 'Reject once', kind: 'reject_once' },
  ]
  return new Promise((resolve) => {
    pendingOutgoing.set(id, resolve)
    writeRpc({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId: activeSessionId,
        toolCall: {
          toolCallId: req.toolCallId,
          name: req.name,
          title: req.title,
          kind: 'execute',
          rawInput: req.rawInput,
        },
        options,
      },
    })
  })
}

async function handlePrompt(rpcId, params) {
  const turnIdx = promptCount++
  const turnList = isResumedSession && Array.isArray(scenario.resumeTurns)
    ? scenario.resumeTurns
    : scenario.turns
  const turnBehavior = (Array.isArray(turnList) && turnList[turnIdx]) || {}

  if (turnBehavior.crashOnPrompt) {
    if (turnBehavior.crashOnPrompt.stderr) {
      process.stderr.write(turnBehavior.crashOnPrompt.stderr)
    }
    process.exit(turnBehavior.crashOnPrompt.exitCode ?? 1)
  }

  const abortController = new AbortController()
  let cancelled = false
  let resolved = false
  const finishPrompt = (resultOrErr) => {
    if (resolved) return
    resolved = true
    activePrompt = null
    if (resultOrErr.error) {
      writeRpc({ jsonrpc: '2.0', id: rpcId, error: resultOrErr.error })
    } else {
      writeRpc({ jsonrpc: '2.0', id: rpcId, result: resultOrErr.result })
    }
  }

  activePrompt = {
    cancel() {
      cancelled = true
      abortController.abort()
      finishPrompt({ result: { stopReason: 'cancelled' } })
    },
  }

  try {
    if (turnBehavior.emitThought) {
      sendUpdate({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: turnBehavior.emitThought },
      })
    }

    if (turnBehavior.emitAction) {
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: turnBehavior.emitAction.toolCallId,
        kind: turnBehavior.emitAction.kind,
        name: turnBehavior.emitAction.name,
        title: turnBehavior.emitAction.title,
        status: 'in_progress',
        rawInput: turnBehavior.emitAction.rawInput,
      })
      sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: turnBehavior.emitAction.toolCallId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: turnBehavior.emitAction.output || 'done' } }],
      })
    }

    if (turnBehavior.requestPermission) {
      sendUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: turnBehavior.requestPermission.toolCallId,
        kind: 'execute',
        name: turnBehavior.requestPermission.name,
        title: turnBehavior.requestPermission.title,
        status: 'pending',
        rawInput: turnBehavior.requestPermission.rawInput,
      })
      const reply = await requestPermission(turnBehavior.requestPermission)
      permissionResponses.push(reply)
      saveCapture()
      const selected = reply?.outcome?.outcome === 'selected' && reply?.outcome?.optionId === 'opt-allow-once'
      sendUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: turnBehavior.requestPermission.toolCallId,
        status: selected ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text: selected ? 'approved-and-ran' : 'denied' } }],
      })
      if (!selected) {
        finishPrompt({ result: { stopReason: 'refusal' } })
        return
      }
    }

    const tokenEnvName = customProvider?.apiKeyEnv || 'XINGMANG_DSH_LOOPBACK_TOKEN'
    const token = process.env[tokenEnvName] || ''
    const baseURL = customProvider?.baseURL
    if (!baseURL) {
      throw new Error('Missing loopback baseURL in patch')
    }
    const parsedModel = (() => {
      try { return JSON.parse(currentModel)[1] } catch { return currentModel }
    })()

    const response = await fetch(baseURL + '/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: parsedModel,
        stream: true,
        messages: params.prompt || [],
      }),
      signal: abortController.signal,
    })

    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      finishPrompt({
        error: { code: -32603, message: 'HTTP ' + String(response.status) + ': ' + errText },
      })
      return
    }

    const contentType = response.headers.get('content-type') || ''
    if (contentType.includes('text/event-stream') && response.body) {
      const reader = response.body.getReader()
      const dec = new StringDecoder('utf8')
      let buf = ''
      while (!cancelled) {
        const chunk = await reader.read()
        if (chunk.done) break
        buf += dec.write(chunk.value)
        let nl = buf.indexOf('\\n')
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (line.startsWith('data:')) {
            const raw = line.slice(5).trim()
            if (raw && raw !== '[DONE]') {
              try {
                const parsed = JSON.parse(raw)
                const delta = parsed?.choices?.[0]?.delta
                if (delta && typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
                  sendUpdate({
                    sessionUpdate: 'agent_thought_chunk',
                    content: { type: 'text', text: delta.reasoning_content },
                  })
                }
                if (delta && typeof delta.content === 'string' && delta.content) {
                  sendUpdate({
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: delta.content },
                  })
                }
              } catch {
                // ignore
              }
            }
          }
          nl = buf.indexOf('\\n')
        }
      }
    } else {
      const json = await response.json().catch(() => ({}))
      const content = json?.choices?.[0]?.message?.content
      if (typeof content === 'string' && content) {
        sendUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: content },
        })
      }
    }

    if (!cancelled) {
      finishPrompt({ result: { stopReason: 'end_turn' } })
      if (scenario.crashAfterPrompt) {
        setTimeout(() => {
          if (scenario.crashAfterPrompt.stderr) {
            process.stderr.write(scenario.crashAfterPrompt.stderr)
          }
          process.exit(scenario.crashAfterPrompt.exitCode ?? 1)
        }, scenario.crashAfterPrompt.delayMs ?? 15)
      }
    }
  } catch (err) {
    if (!cancelled && !scenario.hangOnCancel) {
      finishPrompt({
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      })
    }
  }
}

async function handleMessage(msg) {
  if (msg.method === undefined && msg.id !== undefined) {
    const resolver = pendingOutgoing.get(msg.id)
    if (resolver) {
      pendingOutgoing.delete(msg.id)
      resolver(msg.result)
    }
    return
  }

  if (typeof msg.method !== 'string') return
  acpMethods.push(msg.method)

  if (msg.method === 'initialize') {
    initializedParams.push(msg.params)
    saveCapture()
    writeRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {} } },
        agentInfo: { name: 'dsh', version: '0.3.0-rc.4' },
      },
    })
    return
  }

  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    sessionStartParams.push({ method: msg.method, params: msg.params })
    if (msg.method === 'session/resume') {
      isResumedSession = true
      if (msg.params?.sessionId) {
        activeSessionId = msg.params.sessionId
      }
    }
    if (sessionsDir && scenario.writeSessionFile) {
      fs.mkdirSync(sessionsDir, { recursive: true })
      fs.writeFileSync(path.join(sessionsDir, activeSessionId + '.jsonl'), '{"type":"session"}\\n', 'utf8')
    }
    saveCapture()
    writeRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        configOptions: buildConfigOptions(),
        ...(buildModes() ? { modes: buildModes() } : {}),
      },
    })
    return
  }

  if (msg.method === 'session/set_config_option') {
    const configId = msg.params?.configId
    const value = msg.params?.value
    setConfigCalls.push({ configId, value })
    if (configId === 'model') {
      currentModel = value
      currentEffort = ''
    } else if (configId === 'reasoning_effort') {
      currentEffort = value
    } else if (configId === 'permission_mode') {
      currentPermission = scenario.forcePermissionValue || value
    }
    saveCapture()
    writeRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions: buildConfigOptions() },
    })
    return
  }

  if (msg.method === 'session/set_mode') {
    currentMode = msg.params?.modeId || 'default'
    saveCapture()
    writeRpc({
      jsonrpc: '2.0',
      id: msg.id,
      result: {},
    })
    return
  }

  if (msg.method === 'session/prompt') {
    saveCapture()
    void handlePrompt(msg.id, msg.params || {})
    return
  }

  if (msg.method === 'session/cancel') {
    cancelCount += 1
    saveCapture()
    if (!scenario.hangOnCancel && activePrompt) {
      activePrompt.cancel()
    }
    return
  }

  if (msg.id !== undefined) {
    writeRpc({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: 'Method not found: ' + msg.method },
    })
  }
}

const stdinDecoder = new StringDecoder('utf8')
let stdinBuf = ''
process.stdin.on('data', (chunk) => {
  stdinBuf += typeof chunk === 'string' ? chunk : stdinDecoder.write(chunk)
  let nl = stdinBuf.indexOf('\\n')
  while (nl !== -1) {
    const line = stdinBuf.slice(0, nl).trim()
    stdinBuf = stdinBuf.slice(nl + 1)
    if (line) {
      try {
        void handleMessage(JSON.parse(line))
      } catch {
        // ignore
      }
    }
    nl = stdinBuf.indexOf('\\n')
  }
})

process.stdin.on('end', () => {
  if (!scenario.hangOnClose) {
    process.exit(0)
  }
})

if (scenario.hangOnClose) {
  setInterval(() => {}, 1000)
}
`

export interface FakeDshFixture {
  readonly rootDir: string
  readonly scriptPath: string
  readonly captureDir: string
  readonly dshHome: string
  readonly sessionsDirectory: string
  readonly userHome: string
  readonly userSessionsDir: string
  writeScenario(name: string, scenario: FakeDshScenario): string
  readCaptures(): FakeDshCapture[]
  cleanup(): Promise<void>
}

export function createFakeDshFixture(): FakeDshFixture {
  const realTmp = fs.realpathSync.native(os.tmpdir())
  const rootDir = fs.mkdtempSync(path.join(realTmp, 'xingmang-fake-dsh-'))
  const scriptPath = path.join(rootDir, 'fake-dsh-acp.mjs')
  const captureDir = path.join(rootDir, 'captures')
  const dshHome = path.join(rootDir, 'dsh-home')
  const sessionsDirectory = path.join(rootDir, 'shared-sessions')
  const userHome = path.join(rootDir, 'user-home')
  const userSessionsDir = path.join(userHome, '.dsh', 'sessions')

  fs.mkdirSync(captureDir, { recursive: true })
  fs.mkdirSync(dshHome, { recursive: true })
  fs.mkdirSync(sessionsDirectory, { recursive: true })
  fs.mkdirSync(userSessionsDir, { recursive: true })
  fs.writeFileSync(scriptPath, FAKE_DSH_SCRIPT, 'utf8')

  return {
    rootDir,
    scriptPath,
    captureDir,
    dshHome,
    sessionsDirectory,
    userHome,
    userSessionsDir,
    writeScenario(name: string, scenario: FakeDshScenario): string {
      const filePath = path.join(rootDir, `scenario-${name}.json`)
      fs.writeFileSync(filePath, JSON.stringify({ ...scenario, captureDir }, null, 2), 'utf8')
      return filePath
    },
    readCaptures(): FakeDshCapture[] {
      if (!fs.existsSync(captureDir)) return []
      return fs
        .readdirSync(captureDir)
        .filter((f) => f.endsWith('.json'))
        .sort()
        .map((f) => JSON.parse(fs.readFileSync(path.join(captureDir, f), 'utf8')) as FakeDshCapture)
    },
    async cleanup(): Promise<void> {
      await fs.promises.rm(rootDir, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}

export interface FakeRelayServerHandle {
  readonly baseUrl: string
  readonly requests: Array<{
    readonly url: string | undefined
    readonly authorization: string | undefined
    readonly body: unknown
    readonly aborted: boolean
  }>
  close(): Promise<void>
}

export async function startFakeRelayHttpServer(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
    state: { aborted: boolean },
    index: number,
  ) => void | Promise<void>,
): Promise<FakeRelayServerHandle> {
  const requests: FakeRelayServerHandle['requests'] = []
  let reqCount = 0
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    const state = { aborted: false }
    req.on('aborted', () => {
      state.aborted = true
    })
    res.on('close', () => {
      if (!res.writableEnded) state.aborted = true
    })
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let parsed: unknown = raw
      try {
        parsed = raw ? JSON.parse(raw) : undefined
      } catch {
        // keep raw
      }
      const idx = reqCount++
      requests.push({
        url: req.url,
        authorization: req.headers.authorization,
        body: parsed,
        get aborted() {
          return state.aborted
        },
      })
      void handler(req, res, parsed, state, idx)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Failed to start fake relay server')
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
    requests,
    async close() {
      server.closeAllConnections?.()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
