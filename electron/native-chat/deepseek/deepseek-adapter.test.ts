import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  CodexhostApprovalDecisionInput,
  CodexhostCheckInput,
  CodexhostCheckResult,
  CodexhostHost,
  CodexhostHostEvent,
  CodexhostOpenInput,
  CodexhostQuestionResponseInput,
  CodexhostResumeInput,
  CodexhostSendInput,
  CodexhostSendResult,
  CodexhostSessionResult,
} from '../../codexhost-host'
import { createNativeChatGuard } from '../guard'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  type NativeChatGuardEvent,
} from '../types'
import {
  DEEPSEEK_PERMISSION_BOUNDARIES,
  createDeepSeekNativeChatAdapter,
} from './index'

const tempDirs: string[] = []

function makeTempDir(prefix = 'dsh-adapter-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createMockCodexhostHost(overrides: {
  onCheck?: (input: CodexhostCheckInput) => Promise<CodexhostCheckResult>
  onOpen?: (input: CodexhostOpenInput) => Promise<CodexhostSessionResult>
  onResume?: (input: CodexhostResumeInput) => Promise<CodexhostSessionResult>
  onSend?: (input: CodexhostSendInput, emit: (ev: CodexhostHostEvent) => void) => Promise<CodexhostSendResult>
  onStop?: (sessionId: string) => Promise<void>
  onRespondApproval?: (input: CodexhostApprovalDecisionInput) => Promise<void>
  onRespondQuestion?: (input: CodexhostQuestionResponseInput) => Promise<void>
  onClose?: (sessionId?: string) => Promise<{ readonly closed: boolean }>
} = {}): {
  readonly host: CodexhostHost
  readonly emit: (ev: CodexhostHostEvent) => void
  readonly calls: {
    readonly checks: CodexhostCheckInput[]
    readonly opens: CodexhostOpenInput[]
    readonly resumes: CodexhostResumeInput[]
    readonly sends: CodexhostSendInput[]
    readonly stops: string[]
    readonly approvals: CodexhostApprovalDecisionInput[]
    readonly questions: CodexhostQuestionResponseInput[]
    readonly closes: Array<string | undefined>
  }
} {
  const listeners = new Set<(ev: CodexhostHostEvent) => void>()
  const emit = (ev: CodexhostHostEvent) => {
    for (const l of [...listeners]) l(ev)
  }
  const calls = {
    checks: [] as CodexhostCheckInput[],
    opens: [] as CodexhostOpenInput[],
    resumes: [] as CodexhostResumeInput[],
    sends: [] as CodexhostSendInput[],
    stops: [] as string[],
    approvals: [] as CodexhostApprovalDecisionInput[],
    questions: [] as CodexhostQuestionResponseInput[],
    closes: [] as Array<string | undefined>,
  }

  const host: CodexhostHost = {
    bundlePath: 'mock-worker.cjs',
    getState: () => ({ status: 'ready', pid: 12345, activeSessions: [], lastError: null }),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    ping: async () => ({ ok: true, pid: 12345, uptimeMs: 10, activeSessions: 0, latencyMs: 1 }),
    check: async (input) => {
      calls.checks.push(input)
      if (overrides.onCheck) return await overrides.onCheck(input)
      return {
        engine: 'deepseek',
        status: 'ready',
        models: input.models?.map((m) => `xingmang-gateway/${m.id}`) ?? ['xingmang-gateway/deepseek-chat'],
      }
    },
    open: async (input) => {
      calls.opens.push(input)
      if (overrides.onOpen) return await overrides.onOpen(input)
      return {
        sessionId: input.sessionId ?? 'sess-open-1',
        engine: 'deepseek',
        profile: 'default',
        sessionScope: input.sessionScope,
        vendorSessionId: 'vendor-dsh-1',
        effectiveModel: input.model ? `xingmang-gateway/${input.model}` : undefined,
        effectiveThinkingOptionId: input.thinkingOptionId,
        effectivePermissionModeId: input.permissionMode,
      }
    },
    resume: async (input) => {
      calls.resumes.push(input)
      if (overrides.onResume) return await overrides.onResume(input)
      return {
        sessionId: input.sessionId,
        engine: 'deepseek',
        profile: 'default',
        sessionScope: input.sessionScope,
        vendorSessionId: input.nativeSessionId ?? input.sessionId,
        effectiveModel: input.model ? `xingmang-gateway/${input.model}` : undefined,
        effectiveThinkingOptionId: input.thinkingOptionId,
        effectivePermissionModeId: input.permissionMode,
      }
    },
    send: async (input) => {
      calls.sends.push(input)
      if (overrides.onSend) return await overrides.onSend(input, emit)
      return {
        sessionId: input.sessionId,
        turnId: 'worker-turn-1',
        outcome: 'succeeded',
        text: 'ok',
      }
    },
    stop: async (sessionId) => {
      calls.stops.push(sessionId)
      await overrides.onStop?.(sessionId)
      return { sessionId, stopped: true }
    },
    respondApproval: async (input) => {
      calls.approvals.push(input)
      await overrides.onRespondApproval?.(input)
      return { approvalId: input.approvalId, decision: input.decision }
    },
    respondQuestion: async (input) => {
      calls.questions.push(input)
      await overrides.onRespondQuestion?.(input)
      return { questionId: input.questionId, cancelled: input.cancelled === true }
    },
    close: async (sessionId) => {
      calls.closes.push(sessionId)
      if (overrides.onClose) {
        const res = await overrides.onClose(sessionId)
        return { ...(sessionId ? { sessionId } : {}), closed: res.closed }
      }
      return { ...(sessionId ? { sessionId } : {}), closed: true }
    },
    deleteSession: async (sessionId) => ({ sessionId, deleted: true }),
    quiesce: async () => undefined,
    suspendForQuit: async () => undefined,
    resumeAfterAbortedQuit: () => undefined,
    dispose: async () => undefined,
  }

  return { host, emit, calls }
}

describe('DeepSeek native chat adapter (CodexhostHost bridge)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => undefined)
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('readOptions returns genuine model efforts, contextWindowTokens=null when omitted, ask/accept-edits/full-access, and permission boundaries', async () => {
    const mock = createMockCodexhostHost()
    const userHome = makeTempDir('dsh-home-')
    const projectDir = makeTempDir('dsh-proj-')

    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host,
      userHome,
      resolveRuntime: async () => ({
        providerId: 'xingmang-gateway',
        models: [
          {
            id: 'deepseek-chat',
            displayName: 'DeepSeek Chat',
            supportsImages: false,
            reasoningEfforts: false,
          },
          {
            id: 'deepseek-reasoner',
            displayName: 'DeepSeek Reasoner',
            supportsImages: true,
            reasoningEfforts: { off: null, low: 'low', high: 'high' },
            defaultReasoningEffort: 'high',
          },
        ],
        defaultModelId: 'deepseek-reasoner',
      }),
      resolveUpstream: async () => {
        throw new Error('readOptions must never call resolveUpstream')
      },
    })

    const guard = createNativeChatGuard(adapter, { userHome })
    cleanups.push(() => guard.close().then(() => undefined))

    const optsRes = await guard.readOptions({ projectFolder: projectDir })
    expect(optsRes.ok).toBe(true)
    if (!optsRes.ok) return

    expect(optsRes.data.providerId).toBe('deepseek')
    expect(optsRes.data.defaultModelId).toBe('deepseek-reasoner')
    expect(optsRes.data.contextWindowTokens).toBeNull()
    expect(optsRes.data.permissionModes).toEqual(['ask', 'accept-edits', 'full-access'])
    expect(optsRes.data.defaultPermissionMode).toBe('ask')
    expect(optsRes.data.supportsPlanMode).toBe(false)
    expect(optsRes.data.permissionBoundaries).toEqual(DEEPSEEK_PERMISSION_BOUNDARIES)
    for (const boundary of optsRes.data.permissionBoundaries ?? []) {
      expect(boundary.unconstrainedWarning).toBe(DEFAULT_UNCONSTRAINED_READ_WARNING)
    }
    const chatModel = optsRes.data.models.find((m) => m.id === 'deepseek-chat')
    expect(chatModel?.supportsReasoningEffort).toBe(false)
    const reasonerModel = optsRes.data.models.find((m) => m.id === 'deepseek-reasoner')
    expect(reasonerModel?.supportsReasoningEffort).toBe(true)
    expect(reasonerModel?.reasoningEfforts?.map((e) => e.id)).toEqual(['off', 'low', 'high'])
  })

  it('bridges ask->read-only, reasoning deltas, real usage, approval args, question answers/skip without fabricated defaults, and stages multimodal attachments', async () => {
    let pendingSendResolve: ((res: CodexhostSendResult) => void) | null = null
    const userHome = makeTempDir('dsh-u-')
    const projectDir = makeTempDir('dsh-ws-')
    const attRoot = makeTempDir('dsh-att-root-')
    const realUpstreamSecret = 'sk-relay-secret-never-leak-9988'

    const mock = createMockCodexhostHost({
      onSend: async (_input, emit) => {
        emit({
          type: 'textDelta',
          sessionId: _input.sessionId,
          channel: 'reasoning',
          delta: 'first analyze carefully',
        })
        emit({
          type: 'textDelta',
          sessionId: _input.sessionId,
          channel: 'text',
          delta: 'Done!',
        })
        emit({
          type: 'approvalRequest',
          approvalId: 'apr-host-1',
          sessionId: _input.sessionId,
          toolName: 'edit',
          callId: 'call-1',
          arguments: { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' },
          summary: 'edit: src/a.ts',
          source: 'adapter',
        })
        emit({
          type: 'questionRequest',
          questionId: 'q-host-1',
          sessionId: _input.sessionId,
          title: '确认分支',
          questions: [
            {
              id: 'q1',
              type: 'choice',
              prompt: '选择目标格式',
              options: [
                { value: 'JSON', label: 'JSON' },
                { value: 'YAML', label: 'YAML' },
              ],
              multiple: false,
              allowOther: false,
              optional: false,
            },
          ],
        })
        emit({
          type: 'usage',
          sessionId: _input.sessionId,
          usage: { inputTokens: 0, outputTokens: 0 },
        })
        emit({
          type: 'usage',
          sessionId: _input.sessionId,
          usage: { inputTokens: 150, outputTokens: 60 },
        })
        return await new Promise<CodexhostSendResult>((resolve) => {
          pendingSendResolve = resolve
        })
      },
    })

    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host,
      userHome,
      attachmentTempRoot: attRoot,
      allowLoopbackUpstream: true,
      resolveRuntime: async () => ({
        providerId: 'xingmang-gateway',
        models: [
          {
            id: 'deepseek-reasoner',
            supportsImages: true,
            reasoningEfforts: { off: null, high: 'high' },
          },
        ],
        defaultModelId: 'deepseek-reasoner',
      }),
      resolveUpstream: async () => ({
        baseUrl: 'https://xm.solov.cc/v1',
        apiKey: realUpstreamSecret,
      }),
      resolveAttachment: async (att) => {
        if (att.kind === 'image') {
          return {
            kind: 'image',
            mimeType: 'image/png',
            bytes: Buffer.from('fake-png-bytes'),
          }
        }
        return {
          kind: 'file',
          mimeType: 'text/plain',
          text: 'hello spec text',
        }
      },
    })

    const guard = createNativeChatGuard(adapter, { userHome })
    cleanups.push(() => guard.close().then(() => undefined))

    const guardEvents: NativeChatGuardEvent[] = []
    guard.subscribe((e) => { guardEvents.push(e) })

    const openRes = await guard.openOrResumeSession({
      projectFolder: projectDir,
      modelId: 'deepseek-reasoner',
      reasoningEffort: 'high',
      permissionMode: 'ask',
    })
    expect(openRes.ok).toBe(true)
    if (!openRes.ok) return

    expect(mock.calls.opens[0]?.permissionMode).toBe('read-only')
    expect(mock.calls.opens[0]?.apiKey?.startsWith('xm-lb-')).toBe(true)
    expect(mock.calls.opens[0]?.apiKey).not.toBe(realUpstreamSecret)
    expect(mock.calls.opens[0]?.allowedAttachmentDir).toBeTruthy()
    const sessionAttDir = mock.calls.opens[0]!.allowedAttachmentDir!

    // Skill requests must fail explicitly with SKILL_UNSUPPORTED
    const skillErr = await guard.sendMessage({
      requestId: 'req-skill-reject',
      nativeSessionId: openRes.data.nativeSessionId,
      text: 'use skill',
      permissionMode: 'ask',
      skillIds: ['some-skill'],
    })
    expect(skillErr.ok).toBe(false)
    if (!skillErr.ok) {
      expect(skillErr.error.code).toBe('SKILL_UNSUPPORTED')
    }

    const sendRes = await guard.sendMessage({
      requestId: 'req-turn-1',
      nativeSessionId: openRes.data.nativeSessionId,
      text: 'analyze screenshot and spec',
      permissionMode: 'ask',
      attachments: [
        { attachmentId: 'att-img', name: 'screen.png', kind: 'image', mimeType: 'image/png', sizeBytes: 14 },
        { attachmentId: 'att-doc', name: 'spec.txt', kind: 'text', mimeType: 'text/plain', sizeBytes: 15 },
      ],
    })
    expect(sendRes.ok).toBe(true)

    await vi.waitFor(() => {
      expect(guardEvents.some((e) => e.type === 'approval-requested')).toBe(true)
      expect(guardEvents.some((e) => e.type === 'question-requested')).toBe(true)
    })

    // Attachments must be staged inside allowedAttachmentDir
    expect(mock.calls.sends[0]?.attachments).toHaveLength(2)
    expect(mock.calls.sends[0]?.attachments?.[0]).toMatchObject({ type: 'image', mimeType: 'image/png' })
    expect(mock.calls.sends[0]?.attachments?.[1]).toMatchObject({ type: 'file', mimeType: 'text/plain' })
    const imgPath = (mock.calls.sends[0]?.attachments?.[0] as { path: string }).path
    expect(imgPath.startsWith(sessionAttDir)).toBe(true)
    expect(fs.existsSync(imgPath)).toBe(true)

    // Reasoning delta and real usage (all-zero filtered out)
    expect(guardEvents.some((e) => e.type === 'text-delta' && e.channel === 'reasoning' && e.delta === 'first analyze carefully')).toBe(true)
    const usageEvents = guardEvents.filter((e) => e.type === 'usage')
    expect(usageEvents).toHaveLength(1)
    expect(usageEvents[0]).toMatchObject({ type: 'usage', usage: { inputTokens: 150, outputTokens: 60 } })

    const apprEvent = guardEvents.find((e) => e.type === 'approval-requested')
    expect(apprEvent).toMatchObject({
      type: 'approval-requested',
      toolName: 'edit',
      arguments: { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' },
    })

    await guard.respondApproval({
      nativeSessionId: openRes.data.nativeSessionId,
      approvalId: 'apr-host-1',
      decision: 'allow-once',
    })
    expect(mock.calls.approvals[0]).toMatchObject({ approvalId: 'apr-host-1', decision: 'allow' })

    // Skipping a real DSH question (worker emits optional: false) forwards unanswered/cancelled with empty answers (never fabricates defaults)
    const skipRes = await guard.respondQuestion({
      nativeSessionId: openRes.data.nativeSessionId,
      questionId: 'q-host-1',
      unanswered: true,
    })
    expect(skipRes).toMatchObject({
      ok: true,
      data: {
        questionId: 'q-host-1',
        accepted: true,
        unanswered: true,
      },
    })
    expect(mock.calls.questions[0]).toEqual({
      questionId: 'q-host-1',
      answers: {},
      cancelled: true,
    })

    pendingSendResolve!({
      sessionId: openRes.data.nativeSessionId,
      turnId: 'worker-turn-1',
      outcome: 'succeeded',
      text: 'Done!',
      usage: { inputTokens: 150, outputTokens: 60 },
    })

    await vi.waitFor(() => {
      expect(guardEvents.some((e) => e.type === 'turn-completed')).toBe(true)
    })

    await guard.close({ nativeSessionId: openRes.data.nativeSessionId })
    expect(fs.existsSync(sessionAttDir)).toBe(false)
  })

  it('supports resuming official DSH sessions via nativeSessionId and maps 403/500 errors without retry', async () => {
    const userHome = makeTempDir('dsh-resume-u-')
    const projectDir = makeTempDir('dsh-resume-ws-')
    let sendHits = 0

    const mock = createMockCodexhostHost({
      onSend: async () => {
        sendHits += 1
        throw new Error('HTTP 500 Internal Server Error')
      },
    })

    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host,
      userHome,
      allowLoopbackUpstream: true,
      resolveRuntime: async () => ({
        providerId: 'xingmang-gateway',
        models: [{ id: 'deepseek-chat' }],
      }),
      resolveUpstream: async () => ({
        baseUrl: 'https://xm.solov.cc/v1',
        apiKey: 'sk-test-resume',
      }),
    })

    const guard = createNativeChatGuard(adapter, { userHome })
    cleanups.push(() => guard.close().then(() => undefined))

    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => { events.push(ev) })

    const resumed = await guard.openOrResumeSession({
      projectFolder: projectDir,
      nativeSessionId: 'official-dsh-cli-session-99',
      permissionMode: 'accept-edits',
      modelId: 'deepseek-chat',
    })
    expect(resumed.ok).toBe(true)
    if (!resumed.ok) return
    expect(resumed.data.resumed).toBe(true)
    expect(mock.calls.resumes).toHaveLength(1)
    expect(mock.calls.resumes[0]).toMatchObject({
      sessionId: 'official-dsh-cli-session-99',
      nativeSessionId: 'official-dsh-cli-session-99',
      sessionScope: 'home',
      permissionMode: 'workspace-write',
    })

    const sendRes = await guard.sendMessage({
      requestId: 'req-err-1',
      nativeSessionId: resumed.data.nativeSessionId,
      text: 'trigger failure',
      permissionMode: 'accept-edits',
    })
    expect(sendRes.ok).toBe(true)

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-failed')).toBe(true)
    })
    expect(sendHits).toBe(1)
    const failEvt = events.find((e) => e.type === 'turn-failed')
    expect(failEvt?.type === 'turn-failed' && failEvt.error.code).toBe('PROVIDER_RESPONSE_FAILED')
  })
})
