import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface FakeCodexScenario {
  readonly models?: ReadonlyArray<{
    readonly model: string
    readonly displayName?: string
    readonly isDefault?: boolean
    readonly inputModalities?: readonly string[]
    readonly contextWindowTokens?: number | null
    readonly defaultReasoningEffort?: string
    readonly supportedReasoningEfforts?: ReadonlyArray<{ readonly reasoningEffort: string; readonly description?: string }>
  }>
  readonly configModel?: string
  readonly configEffort?: string
  readonly configContextWindow?: number
  readonly configServers?: Record<string, object>
  readonly resumeExpectedProvider?: string
  readonly resumeError?: { readonly code: number; readonly message: string }
  readonly forkError?: { readonly code: number; readonly message: string }
  readonly forkThreadId?: string | null
  readonly forkedFromId?: string | null
  readonly resumeCwd?: string | null
  readonly omitResumeModel?: boolean
  readonly openOverridePermission?: Record<string, unknown>
  readonly skipSettingsUpdatedOnTurn?: boolean
  readonly turnSettingsOverride?: Record<string, unknown>
  readonly hangInterrupt?: boolean
  readonly ignoreSigterm?: boolean
  readonly ignoreSigkill?: boolean
  readonly exitUnexpectedlyOnTurn?: { readonly stderr: string; readonly code?: number }
  readonly hitGatewayOnTurn?: boolean
  readonly approvalSequence?: ReadonlyArray<{
    readonly method:
      | 'item/commandExecution/requestApproval'
      | 'item/fileChange/requestApproval'
      | 'execCommandApproval'
      | 'applyPatchApproval'
      | 'item/permissions/requestApproval'
      | 'mcpServer/elicitation/request'
      | 'item/tool/requestUserInput'
    readonly params: Record<string, unknown>
    readonly notificationsBefore?: ReadonlyArray<{ readonly method: string; readonly params: Record<string, unknown> }>
  }>
  /** The item the final message belongs to. The streamed words come under msg_1. */
  readonly finalMessageId?: string
  readonly streamDeltas?: ReadonlyArray<{ readonly channel: 'text' | 'reasoning'; readonly delta: string }>
  readonly finalMessage?: string
  readonly exitAfterStream?: boolean
  readonly waitForInterrupt?: { readonly lateText?: string }
  readonly streamGatewayTokenSplit?: boolean
  readonly emitActionItem?: boolean
  readonly protocolUsage?: Record<string, unknown>
  readonly failTurnError?: Record<string, unknown>
  readonly postTurnLoopbackPing?: boolean
  readonly spawnSubagentTurn?: { readonly subThreadId?: string; readonly subTurnId?: string }
  readonly searchBeforeTurnComplete?: boolean
  readonly refuseSteer?: boolean
  /** What `skills/list` answers with. `null`: this version does not know the request. */
  readonly skills?: ReadonlyArray<Record<string, unknown>> | null
  /** `skills/list` is asked and never answered. */
  readonly holdSkills?: boolean
}

export function writeFakeCodexCliScript(dir: string, logFilePath: string, scenario: FakeCodexScenario): string {
  const scenarioPath = path.join(dir, 'fake-codex-scenario.json')
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario), 'utf8')

  const scriptPath = path.join(dir, 'fake-codex-app-server.mjs')
  const scriptSource = `'use strict'
import fs from 'node:fs'
import readline from 'node:readline'

const argv = process.argv.slice(2)
const scenario = JSON.parse(fs.readFileSync(${JSON.stringify(scenarioPath)}, 'utf8'))
const logPath = ${JSON.stringify(logFilePath)}

function appendLog(entry) {
  fs.appendFileSync(logPath, JSON.stringify(entry) + '\\n', 'utf8')
}

function readConfigFlag(keyPrefix) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '-c' && typeof argv[i + 1] === 'string') {
      const pair = argv[i + 1]
      if (pair.startsWith(keyPrefix + '=')) {
        const rhs = pair.slice(keyPrefix.length + 1)
        try { return JSON.parse(rhs) } catch { return rhs }
      }
    }
  }
  return null
}

function findGatewayBaseUrl(providerName) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '-c' && typeof argv[i + 1] === 'string') {
      const pair = argv[i + 1]
      if (pair.includes('.base_url=')) {
        const rhs = pair.slice(pair.indexOf('=') + 1)
        try { return JSON.parse(rhs) } catch { return rhs }
      }
    }
  }
  return null
}

const activeModelProvider = readConfigFlag('model_provider')
const gatewayBaseUrl = findGatewayBaseUrl(activeModelProvider)

appendLog({
  type: 'boot',
  argv,
  cwd: process.cwd(),
  activeModelProvider,
  gatewayBaseUrl,
  hasOpenAiEnv: Object.keys(process.env).some((k) => k.toLowerCase().startsWith('openai_')),
  loopbackTokenPresent: Boolean(process.env.XINGMANG_CODEX_LOOPBACK_TOKEN),
  envValuesJoinedCheck: Object.values(process.env).join('\\n'),
})

if (scenario.ignoreSigterm) {
  process.on('SIGTERM', () => {
    appendLog({ type: 'sigterm-ignored' })
  })
}
if (scenario.ignoreSigkill) {
  // Note: SIGKILL cannot be caught on POSIX; on Windows/test harness we log marker and block stdin exit
  process.stdin.resume()
}

let nextServerId = 1
const pendingServerReplies = new Map()
let activeThreadId = 'thr_fake_1'
let activeTurnCounter = 0
let startedCwd = process.cwd()

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

function sendServerRequest(method, params) {
  const id = 'srv-' + String(nextServerId++)
  return new Promise((resolve) => {
    pendingServerReplies.set(id, resolve)
    send({ id, method, params })
  })
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

rl.on('line', async (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let msg
  try { msg = JSON.parse(trimmed) } catch { return }

  if (msg.id !== undefined && !msg.method) {
    const resolver = pendingServerReplies.get(String(msg.id))
    if (resolver) {
      pendingServerReplies.delete(String(msg.id))
      resolver(msg.result)
    }
    return
  }

  const { id, method, params } = msg
  if (method === 'initialized') {
    appendLog({ type: 'initialized' })
    return
  }

  if (method === 'initialize') {
    appendLog({ type: 'initialize', params })
    send({ id, result: { userAgent: 'codex-fake/1.0.0' } })
    return
  }

  if (method === 'model/list') {
    const models = scenario.models ?? [
      {
        model: 'gpt-5',
        displayName: 'GPT-5',
        isDefault: true,
        inputModalities: ['text', 'image'],
        defaultReasoningEffort: 'medium',
        supportedReasoningEfforts: [
          { reasoningEffort: 'low', description: 'Low' },
          { reasoningEffort: 'medium', description: 'Medium' },
          { reasoningEffort: 'high', description: 'High' },
        ],
      },
      {
        model: 'o3-text',
        displayName: 'o3 Text',
        isDefault: false,
        inputModalities: ['text'],
        supportedReasoningEfforts: [],
      },
    ]
    send({ id, result: { data: models, nextCursor: null } })
    return
  }

  if (method === 'config/read') {
    send({
      id,
      result: {
        config: {
          ...(scenario.configModel ? { model: scenario.configModel } : {}),
          ...(scenario.configEffort ? { model_reasoning_effort: scenario.configEffort } : {}),
          ...(scenario.configServers ? { mcp_servers: scenario.configServers } : {}),
          ...(scenario.configContextWindow ? { model_context_window: scenario.configContextWindow } : {}),
        },
      },
    })
    return
  }

  if (method === 'skills/list') {
    appendLog({ type: 'skills/list', params })
    if (scenario.holdSkills) return
    if (scenario.skills === null) send({ id, error: { code: -32601, message: 'method not found' } })
    else send({ id, result: { data: [{ cwd: params?.cwds?.[0] ?? null, skills: scenario.skills ?? [], errors: [] }] } })
    return
  }

  if (method === 'thread/start') {
    appendLog({ type: 'thread/start', params })
    activeThreadId = 'thr_' + String(Date.now())
    if (typeof params?.cwd === 'string') startedCwd = params.cwd
    send({
      id,
      result: {
        thread: {
          id: activeThreadId,
          cwd: params?.cwd ?? startedCwd,
          modelProvider: activeModelProvider,
          model: params?.model ?? null,
        },
        cwd: params?.cwd ?? startedCwd,
        model: params?.model ?? null,
        modelProvider: activeModelProvider,
        approvalPolicy: params?.approvalPolicy,
        approvalsReviewer: params?.approvalsReviewer,
        sandbox: {
          type: params?.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite',
          writableRoots: [params?.cwd ?? startedCwd],
          networkAccess: params?.sandbox === 'danger-full-access',
        },
        ...(scenario.openOverridePermission ?? {}),
      },
    })
    return
  }

  if (method === 'thread/list') appendLog({ type: method, params })

  if (method === 'thread/resume' || method === 'thread/fork') {
    appendLog({ type: method, params, activeModelProvider })
    const fork = method === 'thread/fork'
    const error = fork ? scenario.forkError : scenario.resumeError
    if (error) {
      send({ id, error })
      return
    }
    if (scenario.resumeExpectedProvider && activeModelProvider !== scenario.resumeExpectedProvider) {
      send({
        id,
        error: {
          code: -32600,
          message: 'model_provider "' + scenario.resumeExpectedProvider + '" is required for this thread',
          data: { type: 'modelProviderNotConfigured' },
        },
      })
      return
    }
    activeThreadId = fork
      ? (scenario.forkThreadId === undefined ? 'thr_fork' : scenario.forkThreadId)
      : params?.threadId || activeThreadId
    const resumeCwd = scenario.resumeCwd === undefined ? startedCwd : scenario.resumeCwd
    const resumeModel = scenario.omitResumeModel ? undefined : (params?.model ?? 'gpt-5')
    send({
      id,
      result: {
        thread: {
          id: activeThreadId,
          ...(fork ? { forkedFromId: scenario.forkedFromId === undefined ? params.threadId : scenario.forkedFromId } : {}),
          ...(resumeCwd ? { cwd: resumeCwd } : {}),
          modelProvider: activeModelProvider,
          ...(resumeModel !== undefined ? { model: resumeModel } : {}),
        },
        ...(resumeCwd ? { cwd: resumeCwd } : {}),
        ...(resumeModel !== undefined ? { model: resumeModel } : {}),
        modelProvider: activeModelProvider,
        approvalPolicy: params?.approvalPolicy,
        approvalsReviewer: params?.approvalsReviewer,
        sandbox: {
          type: params?.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'workspaceWrite',
          writableRoots: [],
          networkAccess: params?.sandbox === 'danger-full-access',
        },
        ...(scenario.openOverridePermission ?? {}),
      },
    })
    return
  }

  if (method === 'turn/steer') {
    appendLog({ type: 'turn/steer', params })
    if (scenario.refuseSteer) send({ id, error: { code: -32600, message: 'no active turn to steer' } })
    else send({ id, result: { turnId: params?.expectedTurnId } })
    return
  }

  if (method === 'turn/start') {
    appendLog({ type: 'turn/start', params })
    const turnId = 'turn_' + String(++activeTurnCounter)

    if (scenario.exitUnexpectedlyOnTurn) {
      send({ id, result: { turn: { id: turnId } } })
      process.stderr.write(scenario.exitUnexpectedlyOnTurn.stderr)
      setTimeout(() => process.exit(scenario.exitUnexpectedlyOnTurn.code ?? 1), 20)
      return
    }

    if (!scenario.skipSettingsUpdatedOnTurn) {
      const defaultThreadSettings = {
        cwd: startedCwd,
        approvalPolicy: params?.approvalPolicy ?? 'on-request',
        approvalsReviewer: params?.approvalsReviewer ?? 'user',
        sandboxPolicy: params?.sandboxPolicy ?? {
          type: 'workspaceWrite',
          writableRoots: [],
          networkAccess: false,
        },
        model: params?.model ?? null,
        effort: params?.effort ?? null,
        ...(scenario.turnSettingsOverride ?? {}),
      }
      send({
        method: 'thread/settings/updated',
        params: {
          threadId: activeThreadId,
          threadSettings: defaultThreadSettings,
        },
      })
    }

    send({
      method: 'turn/started',
      params: {
        threadId: activeThreadId,
        turn: {
          id: turnId,
        },
      },
    })
    send({ id, result: { turn: { id: turnId } } })

    if (scenario.turnSettingsOverride) {
      return
    }

    setImmediate(async () => {
      if (scenario.hitGatewayOnTurn && gatewayBaseUrl && process.env.XINGMANG_CODEX_LOOPBACK_TOKEN) {
        try {
          const gwRes = await fetch(gatewayBaseUrl + '/responses', {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + process.env.XINGMANG_CODEX_LOOPBACK_TOKEN,
              'content-type': 'application/json',
            },
            body: JSON.stringify({ model: params?.model ?? 'gpt-5', stream: true, input: 'hi' }),
          })
          await gwRes.text()
        } catch (err) {
          appendLog({ type: 'gateway-fetch-error', error: String(err) })
          if (scenario.hangInterrupt) {
            return
          }
          send({
            method: 'turn/completed',
            params: {
              threadId: activeThreadId,
              turn: { id: turnId, status: 'failed', error: { message: String(err) } },
            },
          })
          return
        }
      }

      if (scenario.approvalSequence) {
        for (const reqItem of scenario.approvalSequence) {
          for (const notification of reqItem.notificationsBefore ?? []) {
            send({ method: notification.method, params: { threadId: activeThreadId, turnId, ...notification.params } })
          }
          const reply = await sendServerRequest(reqItem.method, {
            threadId: activeThreadId,
            turnId,
            ...reqItem.params,
          })
          appendLog({ type: 'approval-reply', method: reqItem.method, reply })
        }
      }

      if (scenario.emitActionItem) {
        send({
          method: 'item/started',
          params: {
            threadId: activeThreadId,
            turnId,
            item: { id: 'cmd_1', type: 'commandExecution', command: 'echo hello', cwd: process.cwd() },
          },
        })
        send({
          method: 'item/completed',
          params: {
            threadId: activeThreadId,
            turnId,
            item: { id: 'cmd_1', type: 'commandExecution', status: 'completed', aggregatedOutput: 'hello\\n' },
          },
        })
      }

      if (scenario.streamDeltas) {
        for (const chunk of scenario.streamDeltas) {
          send({
            method: chunk.channel === 'reasoning' ? 'item/reasoning/textDelta' : 'item/agentMessage/delta',
            params: { threadId: activeThreadId, turnId, itemId: 'msg_1', delta: chunk.delta },
          })
        }
      } else if (!scenario.streamGatewayTokenSplit) {
        send({
          method: 'item/reasoning/textDelta',
          params: { threadId: activeThreadId, turnId, itemId: 'rsn_1', delta: 'thinking...' },
        })
        send({
          method: 'item/agentMessage/delta',
          params: { threadId: activeThreadId, turnId, itemId: 'msg_1', delta: 'final answer' },
        })
      }

      if (scenario.finalMessage) {
        send({
          method: 'item/completed',
          params: { threadId: activeThreadId, turnId, item: { id: scenario.finalMessageId ?? 'msg_last', type: 'agentMessage', text: scenario.finalMessage } },
        })
      }

      if (scenario.streamGatewayTokenSplit) {
        const tok = process.env.XINGMANG_CODEX_LOOPBACK_TOKEN || ''
        const parts = ['prefix xm ', tok.slice(0, 2), tok.slice(2, 7), tok.slice(7), ' suffix s']
        for (const part of parts) {
          if (!part) continue
          send({
            method: 'item/agentMessage/delta',
            params: { threadId: activeThreadId, turnId, itemId: 'msg_tok', delta: part },
          })
        }
      }

      if (scenario.protocolUsage) {
        send({
          method: 'thread/tokenUsage/updated',
          params: {
            threadId: activeThreadId,
            turnId,
            tokenUsage: scenario.protocolUsage,
          },
        })
      }

      if (scenario.exitAfterStream) {
        process.stdout.end(() => process.exit(1))
        return
      }
      if (scenario.waitForInterrupt) return
      if (scenario.failTurnError) {
        send({
          method: 'turn/completed',
          params: {
            threadId: activeThreadId,
            turn: { id: turnId, status: 'failed', error: scenario.failTurnError },
          },
        })
        return
      }

      if (scenario.searchBeforeTurnComplete && gatewayBaseUrl && process.env.XINGMANG_CODEX_LOOPBACK_TOKEN) {
        try {
          const searchRes = await fetch(gatewayBaseUrl + '/alpha/search', {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + process.env.XINGMANG_CODEX_LOOPBACK_TOKEN,
              'content-type': 'application/json',
              'x-client-request-id': 'codex-search-1',
            },
            body: JSON.stringify({ query: 'latest docs' }),
          })
          const searchBody = await searchRes.text()
          appendLog({ type: 'alpha-search-result', status: searchRes.status, body: searchBody })
        } catch (err) {
          appendLog({ type: 'alpha-search-error', error: String(err) })
        }
      }

      if (scenario.spawnSubagentTurn) {
        const subThreadId = scenario.spawnSubagentTurn.subThreadId || 'thr_sub_1'
        const subTurnId = scenario.spawnSubagentTurn.subTurnId || 'turn_sub_1'
        send({
          method: 'thread/started',
          params: {
            thread: {
              id: subThreadId,
              parentThreadId: activeThreadId,
              modelProvider: activeModelProvider,
              cwd: startedCwd,
            },
          },
        })
        send({
          method: 'item/started',
          params: {
            threadId: activeThreadId,
            turnId,
            item: {
              id: 'collab_1',
              type: 'collabAgentToolCall',
              tool: 'spawnAgent',
              status: 'inProgress',
              senderThreadId: activeThreadId,
              receiverThreadIds: [subThreadId],
            },
          },
        })
        send({
          method: 'turn/started',
          params: {
            threadId: subThreadId,
            turn: { id: subTurnId },
          },
        })
      }

      if (!scenario.hangInterrupt) {
        send({
          method: 'turn/completed',
          params: { threadId: activeThreadId, turn: { id: turnId, status: 'completed' } },
        })
      }

      if (scenario.postTurnLoopbackPing && gatewayBaseUrl && process.env.XINGMANG_CODEX_LOOPBACK_TOKEN) {
        setTimeout(async () => {
          try {
            const pingRes = await fetch(gatewayBaseUrl + '/responses', {
              method: 'POST',
              headers: {
                Authorization: 'Bearer ' + process.env.XINGMANG_CODEX_LOOPBACK_TOKEN,
                'content-type': 'application/json',
              },
              body: JSON.stringify({ model: params?.model ?? 'gpt-5', input: 'autonomous background goal ping' }),
            })
            const pingBody = await pingRes.text()
            appendLog({ type: 'post-turn-gateway-ping', status: pingRes.status, body: pingBody })
          } catch (err) {
            appendLog({ type: 'post-turn-gateway-ping-error', error: String(err) })
          }
        }, 50)
      }
    })
    return
  }

  if (method === 'turn/interrupt') {
    appendLog({ type: 'turn/interrupt', params })
    if (scenario.hangInterrupt) {
      return
    }
    const interruptThreadId = params?.threadId || activeThreadId
    if (scenario.waitForInterrupt?.lateText) {
      send({
        method: 'item/agentMessage/delta',
        params: { threadId: interruptThreadId, turnId: params?.turnId, delta: scenario.waitForInterrupt.lateText },
      })
    }
    send({ id, result: {} })
    send({
      method: 'turn/completed',
      params: {
        threadId: interruptThreadId,
        turn: { id: params?.turnId || 'turn_1', status: 'interrupted' },
      },
    })
    return
  }

  send({ id, error: { code: -32601, message: 'method not found: ' + method } })
})
`
  fs.writeFileSync(scriptPath, scriptSource, 'utf8')
  return scriptPath
}

export function createTempWorkDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}
