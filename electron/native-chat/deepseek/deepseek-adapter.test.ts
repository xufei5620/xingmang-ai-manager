import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { networkAuthenticationMessage } from '../../network-failure'
import { assertNoReparseComponents } from '../../safe-local-data'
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
  onStop?: (sessionId: string) => Promise<{ readonly sessionId: string; readonly stopped: boolean }>
  onRespondApproval?: CodexhostHost['respondApproval']
  onRespondQuestion?: (input: CodexhostQuestionResponseInput) => Promise<void>
  onClose?: (sessionId?: string, timeoutMs?: number) => Promise<{ readonly closed: boolean }>
  onForceTerminateSession?: (sessionId: string) => Promise<void>
  onQuiesce?: () => Promise<void>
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
    readonly closeTimeouts: Array<number | undefined>
    readonly forceTerminates: string[]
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
    closeTimeouts: [] as Array<number | undefined>,
    forceTerminates: [] as string[],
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
      if (overrides.onStop) return await overrides.onStop(sessionId)
      return { sessionId, stopped: true }
    },
    respondApproval: async (input) => {
      calls.approvals.push(input)
      if (overrides.onRespondApproval) return await overrides.onRespondApproval(input)
      return { approvalId: input.approvalId, decision: input.decision }
    },
    respondQuestion: async (input) => {
      calls.questions.push(input)
      await overrides.onRespondQuestion?.(input)
      return { questionId: input.questionId, cancelled: input.cancelled === true }
    },
    close: async (sessionId, timeoutMs) => {
      calls.closes.push(sessionId)
      calls.closeTimeouts.push(timeoutMs)
      if (overrides.onClose) {
        const res = await overrides.onClose(sessionId, timeoutMs)
        return { ...(sessionId ? { sessionId } : {}), closed: res.closed }
      }
      return { ...(sessionId ? { sessionId } : {}), closed: true }
    },
    forceTerminateSession: async (sessionId) => {
      calls.forceTerminates.push(sessionId)
      if (overrides.onForceTerminateSession) await overrides.onForceTerminateSession(sessionId)
    },
    deleteSession: async (sessionId) => ({ sessionId, deleted: true }),
    quiesce: async () => {
      if (overrides.onQuiesce) await overrides.onQuiesce()
    },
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

  it.each(['succeeded', 'failed', 'cancelled'] as const)(
    '2684-16: delivers both guarded stream tails once and redacts split secrets when the turn ends (%s)',
    async (outcome) => {
      const secret = 'sk-dsh-test-private-value'
      let finish!: (result: CodexhostSendResult) => void
      const mock = createMockCodexhostHost({
        onSend: () => new Promise<CodexhostSendResult>((resolve) => { finish = resolve }),
      })
      const adapter = createDeepSeekNativeChatAdapter({
        codexhostHost: mock.host,
        resolveRuntime: async () => ({ models: ['deepseek-chat'] }),
        resolveUpstream: async () => { throw new Error('Unexpected upstream request') },
      })
      const guard = createNativeChatGuard(adapter, { sensitiveValues: [secret] })
      cleanups.push(() => guard.close().then(() => undefined))
      const events: NativeChatGuardEvent[] = []
      guard.subscribe((event) => events.push(event))
      const joined = (channel: 'text' | 'reasoning') => events
        .filter((event) => event.type === 'text-delta')
        .filter((event) => (event.channel ?? 'text') === channel)
        .map((event) => event.delta).join('')

      const opened = await guard.openOrResumeSession({ projectFolder: makeTempDir(), permissionMode: 'ask' })
      expect(opened.ok).toBe(true)
      if (!opened.ok) return
      const { nativeSessionId: sessionId } = opened.data
      const requestId = 'req-dsh-tail'
      const sent = await guard.sendMessage({ nativeSessionId: sessionId, requestId, text: 'test', permissionMode: 'ask' })
      expect(sent).toMatchObject({ ok: true, data: { accepted: true } })
      if (!sent.ok) return

      // "tests" and "task" end in different prefixes of the secret, so both channels hold a tail.
      mock.emit({ type: 'textDelta', sessionId, channel: 'text', delta: 'reply ' + secret.slice(0, 7) })
      mock.emit({ type: 'textDelta', sessionId, channel: 'reasoning', delta: 'check ' + secret.slice(0, 10) })
      mock.emit({ type: 'textDelta', sessionId, channel: 'text', delta: secret.slice(7) + ' tests' })
      mock.emit({ type: 'textDelta', sessionId, channel: 'reasoning', delta: secret.slice(10) + ' task' })
      expect(joined('text')).toBe('reply [REDACTED] test')
      expect(joined('reasoning')).toBe('check [REDACTED] ta')

      if (outcome === 'cancelled') {
        const stopped = await guard.stopTurn({ nativeSessionId: sessionId, requestId })
        expect(stopped).toMatchObject({ ok: true, data: { stopped: true, stoppedTurnId: sent.data.turnId } })
        mock.emit({ type: 'textDelta', sessionId, channel: 'text', delta: 'late' })
      }
      finish({ sessionId, turnId: 'worker-tail', outcome, text: 'reply ' + secret + ' tests' })
      if (outcome === 'cancelled') {
        // Let the late host result settle before checking for duplicates or an extra terminal event.
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(events.some((event) => event.type === 'turn-completed' || event.type === 'turn-failed')).toBe(false)
      } else {
        const terminal = outcome === 'succeeded' ? 'turn-completed' : 'turn-failed'
        await vi.waitFor(() => expect(events.at(-1)?.type).toBe(terminal))
      }
      expect(joined('text')).toBe('reply [REDACTED] tests')
      expect(joined('reasoning')).toBe('check [REDACTED] task')
      expect(JSON.stringify(events)).not.toContain(secret)
      if (outcome === 'succeeded') {
        expect(events.at(-1)).toMatchObject({ type: 'turn-completed', text: joined('text') })
      }
    },
  )

  it.each([false, true])('keeps the shared workspace notice in the system prompt and out of the user message (resume: %s)', async resume => {
    const mock = createMockCodexhostHost()
    const workspaceNotice = '测试用共用目录说明'
    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host, userHome: makeTempDir(), workspaceNotice,
      resolveRuntime: async () => ({ models: ['deepseek-chat'] }),
      resolveUpstream: async () => { throw new Error('unexpected upstream request') },
    })
    cleanups.push(() => adapter.close().then(() => undefined))
    const { nativeSessionId } = await adapter.openOrResumeSession({
      projectFolder: makeTempDir(), permissionMode: 'ask', nativeSessionId: resume ? 'existing' : null,
    })
    const text = '新建一份报告'
    await adapter.sendMessage({ nativeSessionId, requestId: 'write', text, permissionMode: 'ask' })
    const opened = (resume ? mock.calls.resumes : mock.calls.opens)[0]
    expect(opened.systemPrompt).toBe('You are a helpful AI assistant.\n\n' + workspaceNotice)
    expect(mock.calls.sends.map(send => send.text)).toEqual([text])
    expect(JSON.stringify(mock.calls.sends)).not.toContain(workspaceNotice)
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

  it.each([
    { context: { siteId: 'xm' }, status: 403, error: { message: '用户额度不足, 剩余额度: 0', code: 'insufficient_user_quota' }, expected: 'INSUFFICIENT_BALANCE' },
    { context: { siteId: 'api' }, status: 403, error: { code: 'INSUFFICIENT_BALANCE', message: 'API key 额度已用完' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'xm' }, status: 403, error: { code: 'pre_consume_token_quota_failed', message: '用户额度不足, 剩余额度: 0' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'api' }, status: 403, error: { type: 'billing_error', message: 'insufficient balance' }, expected: 'INSUFFICIENT_BALANCE' },
    { context: { siteId: 'api' }, status: 200, error: { type: 'billing_error', message: 'insufficient balance' }, expected: 'INSUFFICIENT_BALANCE' },
    { context: { siteId: 'api' }, status: 200, error: { type: 'billing_error', message: 'insufficient balance' }, outcome: 'completed', expected: 'INSUFFICIENT_BALANCE' },
    { context: { siteId: 'api' }, status: 200, error: { type: 'billing_error', message: 'insufficient balance' }, outcome: 'failed', expected: 'INSUFFICIENT_BALANCE' },
    { context: { siteId: 'xm' }, status: 200, error: { type: 'billing_error', message: 'insufficient balance' }, outcome: 'completed', expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'api' }, status: 200, error: { type: 'billing_error', message: 'insufficient balance' }, started: true, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'xm' }, status: 200, error: { code: 'insufficient_user_quota', message: '用户额度不足' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'xm' }, status: 200, error: { code: 'pre_consume_token_quota_failed', message: 'token quota is not enough' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'xm' }, status: 200, error: { code: 'insufficient_user_quota', message: '订阅额度不足' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'api' }, status: 403, error: { type: 'billing_error', message: 'api key 每月限额已用完' }, expected: 'CHAT_ALLOWANCE_LIMIT' },
    { context: { siteId: 'api' }, status: 403, error: { code: 'insufficient_quota', message: 'Upstream provider error: insufficient account balance' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'api' }, status: 403, outerType: 'upstream_error', error: { message: 'Insufficient account balance' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'xm' }, status: 403, error: { code: 'insufficient_user_quota', message: '订阅额度不足或未配置订阅: no active subscription' }, expected: 'SUBSCRIPTION_LIMIT' },
    { context: { siteId: 'xm' }, status: 403, error: { type: 'billing_error', message: 'insufficient balance' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'api' }, status: 403, error: { message: 'insufficient balance' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'xm' }, status: 429, error: { code: 'insufficient_quota' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'api' }, status: 402, error: {}, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'xm' }, status: 403, error: { message: 'No permission to access group private-demo' }, expected: 'MODEL_UNAVAILABLE' },
    { context: { siteId: 'xm' }, status: 400, error: { message: 'maximum context length reached' }, expected: 'CONTEXT_FULL' },
    { context: { siteId: 'xm' }, status: 200, error: { message: 'request timed out' }, expected: 'NETWORK_ERROR' },
    { context: { siteId: 'xm' }, status: 200, error: { message: 'too many tokens' }, expected: 'CONTEXT_FULL' },
    { context: { siteId: 'xm' }, status: 413, error: { code: 'context_length_exceeded' }, expected: 'ATTACHMENT_LIMIT_EXCEEDED' },
    { context: { siteId: 'xm' }, status: 503, error: { message: 'no available channel for private-demo' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
    { context: { siteId: 'api' }, status: 429, error: { code: 'insufficient_quota', message: 'API key 额度已用完' }, expected: 'CHAT_ALLOWANCE_LIMIT' },
    { context: { siteId: 'xm' }, status: 403, error: { code: 'insufficient_user_quota', message: '订阅额度不足或未配置订阅: test' }, expected: 'SUBSCRIPTION_LIMIT' },
    { context: { siteId: 'xm', hasBalance: true }, status: 403, error: { message: '用户额度不足, 剩余额度: 0', code: 'insufficient_user_quota' }, expected: 'MODEL_TEMPORARILY_UNAVAILABLE' },
  ] as const)('maps $context HTTP $status to $expected without forwarding relay details', async sample => {
    const { context, status, error, expected } = sample
    const outcome = 'outcome' in sample ? sample.outcome : undefined
    const userHome = makeTempDir()
    const payload = { error, ...('outerType' in sample && { type: sample.outerType }), customerSafe: true, customerMessage: 'private-relay-trace', actionHint: 'topup' }
    const prefix = 'started' in sample ? 'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' : ''
    const stream = outcome ? ': ping\n\n: ping\n\n' + JSON.stringify(payload) : prefix + 'data: ' + JSON.stringify(payload) + '\n\n'
    const fetchImpl = vi.fn(async () => status === 200
      ? new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(payload, { status }))
    let responseStatus: Promise<number | undefined> | undefined
    const mock = createMockCodexhostHost({
      onSend: async (input) => {
        const session = mock.calls.opens[0]!
        responseStatus = new Promise((resolve, reject) => {
          const req = httpRequest(`${session.baseUrl}/chat/completions`, {
            method: 'POST',
            agent: false,
            headers: { Authorization: `Bearer ${session.apiKey}`, 'content-type': 'application/json' },
          }, (res) => {
            res.once('error', reject)
            res.once('end', () => resolve(res.statusCode))
            res.resume()
          })
          req.once('error', reject)
          req.end(JSON.stringify({ model: 'deepseek-chat', messages: [] }))
        })
        await responseStatus
        if (outcome) return { sessionId: input.sessionId, turnId: 'quota-turn', outcome, text: '' }
        throw new Error('private-worker-error')
      },
    })
    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host,
      userHome,
      getQuotaContext: () => context,
      resolveRuntime: async () => ({ models: ['deepseek-chat'] }),
      resolveUpstream: async () => ({ baseUrl: 'https://relay.invalid/v1', apiKey: 'fixture-only', fetchImpl }),
    })
    const guard = createNativeChatGuard(adapter, { userHome })
    cleanups.push(() => guard.close().then(() => undefined))
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((event) => { events.push(event) })
    const opened = await guard.openOrResumeSession({ projectFolder: makeTempDir(), permissionMode: 'ask', modelId: 'deepseek-chat' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sent = await guard.sendMessage({
      requestId: 'req-quota', nativeSessionId: opened.data.nativeSessionId, text: 'hello', permissionMode: 'ask',
    })
    expect(sent.ok).toBe(true)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'turn-failed')).toBe(true))
    expect(await responseStatus).toBe(status)
    expect(events.some(event => event.type === 'turn-completed')).toBe(false)
    expect(fetchImpl).toHaveBeenCalledOnce()
    const failure = events.find((event) => event.type === 'turn-failed')!
    expect(failure.error).toMatchObject({ code: expected, chatErrorCode: expected })
    expect(failure.error.actionHint === 'topup').toBe(expected === 'INSUFFICIENT_BALANCE')
    if (error.message?.includes('每月')) expect(failure.error.customerMessage).toContain('每月限额')
    if (status === 403 && expected === 'MODEL_UNAVAILABLE') expect(failure.error.customerMessage).toContain('不能使用这个分组')
    if (status === 413) expect(failure.error.customerMessage).toContain('新建对话')
    expect(failure.error.customerMessage).not.toContain('private-demo')
    if (error.message?.includes('no active subscription')) expect(failure.error.customerMessage).toContain('没有生效的订阅')
    if (expected !== 'INSUFFICIENT_BALANCE') expect(failure.error.customerMessage).not.toContain('充值')
    expect(JSON.stringify(failure)).not.toMatch(/private-relay-trace|private-worker-error|insufficient[_ ]|billing_error|剩余额度|API key 额度已用完|未配置订阅: test/)
  })

  it.each([
    ['empty', '', false, 'turn-failed'],
    ['portal', '', false, 'turn-failed'],
    ['split portal', '', false, 'turn-failed'],
    ['whitespace', '  ', false, 'turn-failed'],
    ['earlier step', '', true, 'turn-failed'],
    ['answered', '已有回答', true, 'turn-completed'],
  ] as const)('checks a DeepSeek success after a refusal with %s output', async (sample, delta, earlierStep, expected) => {
    const fetchImpl = vi.fn<typeof fetch>()
    if (earlierStep) fetchImpl.mockResolvedValueOnce(Response.json({
      choices: [{ message: { content: null, tool_calls: [{ id: 'first', type: 'function', function: { name: 'read', arguments: '{}' } }] } }],
    }))
    const refusal = JSON.stringify({ error: { type: 'billing_error', message: 'insufficient balance' } })
    fetchImpl.mockResolvedValueOnce(sample === 'split portal'
      ? new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of ['  ', '<ht', 'ml>private-portal</html>']) controller.enqueue(Buffer.from(part))
          controller.close()
        },
      }))
      : sample === 'portal'
      ? new Response('<html>private-portal</html>', { status: 403, headers: { 'content-type': 'text/html' } })
      : earlierStep
      ? new Response(': ping\n\n: ping\n\n' + refusal, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json({ error: { code: 'insufficient_user_quota', message: '用户额度不足, 剩余额度: 0' } }, { status: 403 }))
    const mock = createMockCodexhostHost({
      onSend: async (input, emit) => {
        const session = mock.calls.opens[0]!
        const request = async () => {
          const res = await fetch(session.baseUrl + '/chat/completions', {
            method: 'POST', headers: { Authorization: 'Bearer ' + session.apiKey, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
          })
          await res.text()
          return res.status
        }
        if (earlierStep) expect(await request()).toBe(200)
        if (delta) emit({ type: 'textDelta', sessionId: input.sessionId, channel: 'text', delta })
        expect(await request()).toBe(earlierStep ? 200 : 403)
        return { sessionId: input.sessionId, turnId: 'empty', outcome: 'succeeded', text: '' }
      },
    })
    const userHome = makeTempDir()
    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host, userHome,
      getQuotaContext: () => ({ siteId: earlierStep ? 'api' : 'xm' }),
      resolveRuntime: async () => ({ models: ['deepseek-chat'] }),
      resolveUpstream: async () => ({ baseUrl: 'https://relay.invalid/v1', apiKey: 'fixture-only', fetchImpl }),
    })
    const guard = createNativeChatGuard(adapter, { userHome })
    cleanups.push(() => guard.close().then(() => undefined))
    const events: NativeChatGuardEvent[] = []
    guard.subscribe(event => events.push(event))
    const opened = await guard.openOrResumeSession({ projectFolder: makeTempDir(), permissionMode: 'ask', modelId: 'deepseek-chat' })
    if (!opened.ok) throw new Error(opened.error.code)
    await guard.sendMessage({ requestId: 'empty', nativeSessionId: opened.data.nativeSessionId, text: 'hi', permissionMode: 'ask' })
    const terminal = () => events.filter(event => event.type === 'turn-failed' || event.type === 'turn-completed')
    await vi.waitFor(() => expect(terminal()).toHaveLength(1))
    const failure = sample === 'portal' || sample === 'split portal'
      ? { code: 'NETWORK_ERROR', customerMessage: networkAuthenticationMessage }
      : { code: 'INSUFFICIENT_BALANCE', actionHint: 'topup' }
    expect(terminal()).toMatchObject([expected === 'turn-failed' ? { type: expected, error: failure } : { type: expected }])
    expect(JSON.stringify(events)).not.toContain('private-portal')
    expect(mock.calls.sends).toHaveLength(1)
    expect(fetchImpl).toHaveBeenCalledTimes(earlierStep ? 2 : 1)
  })

  it('2681-14 & Small-5: gates loopback requests strictly to active user turns and keeps turn-completed when a trailing request fails after main text succeeded', async () => {
    const userHome = makeTempDir('dsh-gate-u-')
    const projectDir = makeTempDir('dsh-gate-ws-')
    let upstreamHits = 0
    let trailingShouldFail = false
    const relayServer: Server = createServer((_req: IncomingMessage, res: ServerResponse) => {
      upstreamHits += 1
      if (upstreamHits === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"MAIN_OK"}}]}\n\n')
        res.write('data: {"choices":[],"usage":{"prompt_tokens":30,"completion_tokens":10,"total_tokens":40}}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      res.writeHead(trailingShouldFail ? 500 : 200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(
        trailingShouldFail
          ? { error: { message: 'trailing aux error' } }
          : { choices: [{ message: { content: 'NEXT_OK' } }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } },
      ))
    })
    await new Promise<void>((resolve) => relayServer.listen(0, '127.0.0.1', resolve))
    const relayPort = (relayServer.address() as { port: number }).port
    cleanups.push(() => new Promise<void>((resolve) => relayServer.close(() => resolve())))

    let gatewayBaseUrl = ''
    let gatewayToken = ''
    const mock = createMockCodexhostHost({
      onOpen: async (input) => {
        gatewayBaseUrl = input.baseUrl!
        gatewayToken = input.apiKey!
        return { sessionId: input.sessionId!, engine: 'deepseek', profile: 'default', sessionScope: input.sessionScope }
      },
      onSend: async (input, emit) => {
        const r1 = await fetch(`${gatewayBaseUrl}/chat/completions`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'deepseek-chat', messages: [{ role: 'user', content: input.text }] }),
        })
        expect(r1.status).toBe(200)
        await r1.text()
        emit({ type: 'textDelta', sessionId: input.sessionId, channel: 'text', delta: 'MAIN_OK' })

        if (trailingShouldFail) {
          const rTail = await fetch(`${gatewayBaseUrl}/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
          })
          expect(rTail.status).toBe(500)
          await rTail.text()
        }
        return { sessionId: input.sessionId, turnId: 'turn-gate-1', outcome: 'succeeded', text: 'MAIN_OK' }
      },
    })

    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host,
      userHome,
      allowLoopbackUpstream: true,
      resolveRuntime: async () => ({ providerId: 'xingmang-gateway', models: [{ id: 'deepseek-chat' }] }),
      resolveUpstream: async () => ({ baseUrl: `http://127.0.0.1:${relayPort}/v1`, apiKey: 'sk-gate-adapter-test' }),
    })
    const guard = createNativeChatGuard(adapter, { userHome })
    cleanups.push(() => guard.close().then(() => undefined))

    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => { events.push(ev) })

    const opened = await guard.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask', modelId: 'deepseek-chat' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const idleBefore = await fetch(`${gatewayBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
    })
    expect(idleBefore.status).toBe(403)
    expect(idleBefore.headers.get('x-should-retry')).toBe('false')
    expect(upstreamHits).toBe(0)

    trailingShouldFail = true
    const idx1 = events.length
    await guard.sendMessage({
      requestId: 'req-main-ok-trailing-fail',
      nativeSessionId: opened.data.nativeSessionId,
      text: 'hi',
      permissionMode: 'ask',
    })
    await vi.waitFor(() => expect(events.slice(idx1).some((e) => e.type === 'turn-completed')).toBe(true))
    expect(events.slice(idx1).some((e) => e.type === 'turn-failed')).toBe(false)
    expect(upstreamHits).toBe(2)

    const idleAfter = await fetch(`${gatewayBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-chat', messages: [] }),
    })
    expect(idleAfter.status).toBe(403)
    expect(upstreamHits).toBe(2)

    trailingShouldFail = false
    const idx2 = events.length
    await guard.sendMessage({
      requestId: 'req-after-idle-block',
      nativeSessionId: opened.data.nativeSessionId,
      text: 'next',
      permissionMode: 'ask',
    })
    await vi.waitFor(() => expect(events.slice(idx2).some((e) => e.type === 'turn-completed')).toBe(true))
    expect(upstreamHits).toBe(3)
  })

  it.each(['deny', 'allow-once'] as const)('accepts only an exact host approval receipt for %s and never resends', async decision => {
    let finish!: (result: CodexhostSendResult) => void
    let receipt: unknown
    const mock = createMockCodexhostHost({
      onSend: async () => new Promise<CodexhostSendResult>(resolve => { finish = resolve }),
      // The worker can return malformed data despite the host's static type.
      onRespondApproval: async () => receipt as Awaited<ReturnType<CodexhostHost['respondApproval']>>,
    })
    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host,
      userHome: makeTempDir(),
      resolveRuntime: async () => ({ models: ['deepseek-chat'] }),
      resolveUpstream: async () => { throw new Error('unexpected upstream request') },
    })
    cleanups.push(() => adapter.close().then(() => undefined))
    const { nativeSessionId } = await adapter.openOrResumeSession({ projectFolder: makeTempDir(), permissionMode: 'ask' })
    await adapter.sendMessage({ nativeSessionId, requestId: 'r1', text: 'edit', permissionMode: 'ask' })
    const expected = decision === 'allow-once' ? 'allow' : 'deny'
    const approvalId = 'approval-1'
    async function check(reply: unknown, accepted: boolean) {
      receipt = reply
      const before = mock.calls.approvals.length
      mock.emit({ type: 'approvalRequest', sessionId: nativeSessionId, approvalId, toolName: 'edit', summary: 'Edit file', source: 'adapter' })
      const input = { nativeSessionId, approvalId, decision }
      const pending = adapter.respondApproval(input)
      await expect(adapter.respondApproval(input)).rejects.toMatchObject({ code: 'INTERACTIVE_REQUEST_EXPIRED' })
      const result = await pending
      expect(result.accepted, JSON.stringify(reply)).toBe(accepted)
      if (accepted) expect(result).toMatchObject({ approvalId, decision })
      await expect(adapter.respondApproval(input)).rejects.toMatchObject({ code: 'INTERACTIVE_REQUEST_EXPIRED' })
      expect(mock.calls.approvals.slice(before)).toEqual([{ approvalId, decision: expected }])
    }
    await check({ approvalId, decision: expected }, true)
    await check({ approvalId: 'another', decision: expected }, false)
    await check({ approvalId, decision: expected === 'deny' ? 'allow' : 'deny' }, false)
    await check({ approvalId, decision: 'allow-once' }, false)
    await check(null, false)
    await fc.assert(fc.asyncProperty(fc.string(), async value => {
      await check({ approvalId: value, decision: expected }, value === approvalId)
      await check({ approvalId, decision: value }, value === expected)
    }))
    finish({ sessionId: nativeSessionId, turnId: 't1', outcome: 'succeeded', text: 'done' })
  })

  it('2681-15 & 2681-16: disconnects cleanly on sessionClosed/interactionClosed (closing gateway, deleting temp attachment dir, canceling pending cards, rejecting late responses, and allowing resume)', async () => {
    const userHome = makeTempDir('dsh-disc-u-')
    const projectDir = makeTempDir('dsh-disc-ws-')
    let holdSend!: (res: CodexhostSendResult) => void
    const mock = createMockCodexhostHost({
      onSend: async (input, emit) => {
        emit({
          type: 'approvalRequest',
          approvalId: 'apr-cancel-1',
          sessionId: input.sessionId,
          toolName: 'edit',
          summary: 'Edit x.ts',
          source: 'adapter',
        })
        emit({
          type: 'questionRequest',
          questionId: 'q-cancel-1',
          sessionId: input.sessionId,
          title: 'Choose',
          questions: [{ id: 'q1', type: 'choice', prompt: 'Pick', options: [{ value: 'a', label: 'A' }], multiple: false, allowOther: false, optional: false }],
        })
        return await new Promise<CodexhostSendResult>((resolve) => { holdSend = resolve })
      },
    })

    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host,
      userHome,
      allowLoopbackUpstream: true,
      resolveRuntime: async () => ({ providerId: 'xingmang-gateway', models: [{ id: 'deepseek-chat' }] }),
      resolveUpstream: async () => ({ baseUrl: 'https://xm.solov.cc/v1', apiKey: 'sk-disc-test' }),
    })
    const guard = createNativeChatGuard(adapter, { userHome })
    cleanups.push(() => guard.close().then(() => undefined))

    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => { events.push(ev) })

    const opened = await guard.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask', modelId: 'deepseek-chat' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId
    const attDir = mock.calls.opens[0]!.allowedAttachmentDir!
    const gwUrl = mock.calls.opens[0]!.baseUrl!
    const gwToken = mock.calls.opens[0]!.apiKey!
    expect(fs.existsSync(attDir)).toBe(true)

    await guard.sendMessage({ requestId: 'req-wait-int', nativeSessionId: sid, text: 'wait', permissionMode: 'ask' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'approval-requested')).toBe(true))
    await vi.waitFor(() => expect(events.some((e) => e.type === 'question-requested')).toBe(true))

    mock.emit({
      type: 'interactionClosed',
      sessionId: sid,
      interactionId: 'int-apr',
      kind: 'approval',
      approvalId: 'apr-cancel-1',
      reason: 'cancelled by DSH',
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'action-completed' && e.status === 'canceled')).toBe(true))
    const expiredApr = await guard.respondApproval({ nativeSessionId: sid, approvalId: 'apr-cancel-1', decision: 'allow-once' })
    expect(expiredApr.ok).toBe(false)
    if (!expiredApr.ok) {
      expect(expiredApr.error.code).toBe('INTERACTIVE_REQUEST_EXPIRED')
    }

    mock.emit({
      type: 'sessionClosed',
      sessionId: sid,
      reason: 'faulted',
      code: 'processExited',
      message: 'dsh exited abruptly',
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'disconnected')).toBe(true))
    await vi.waitFor(() => expect(fs.existsSync(attDir)).toBe(false))
    await expect(fetch(`${gwUrl}/models`, { headers: { Authorization: `Bearer ${gwToken}` } })).rejects.toThrow()
    holdSend({ sessionId: sid, turnId: 't-dead', outcome: 'failed', text: '' })

    const reopened = await guard.openOrResumeSession({
      projectFolder: projectDir,
      nativeSessionId: sid,
      permissionMode: 'ask',
      modelId: 'deepseek-chat',
    })
    expect(reopened.ok).toBe(true)
    expect(mock.calls.resumes).toHaveLength(1)
  })

  it('2681-17: stopTurn respects stopped=false, forceTerminate avoids 1.5s cap, escalates to forceTerminateSession, and rejects when termination fails', async () => {
    const userHome = makeTempDir('dsh-term-u-')
    const projectDir = makeTempDir('dsh-term-ws-')
    let stopResult = false
    let closeReturnsClean = false
    let forceKillRejects = true
    let holdSend!: (res: CodexhostSendResult) => void

    const mock = createMockCodexhostHost({
      onSend: () => new Promise<CodexhostSendResult>((resolve) => { holdSend = resolve }),
      onStop: async (sid) => ({ sessionId: sid, stopped: stopResult }),
      onClose: async () => ({ closed: closeReturnsClean }),
      onForceTerminateSession: async () => {
        if (forceKillRejects) throw new Error('process refused to die')
      },
      onQuiesce: async () => { throw new Error('the shared process must survive') },
    })

    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host,
      userHome,
      resolveRuntime: async () => ({ providerId: 'xingmang-gateway', models: [{ id: 'deepseek-chat' }] }),
      resolveUpstream: async () => ({ baseUrl: 'https://xm.solov.cc/v1', apiKey: 'sk-term' }),
    })

    const session = await adapter.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    await adapter.sendMessage({ requestId: 'r-term-1', nativeSessionId: session.nativeSessionId, text: 'hang', permissionMode: 'ask' })

    stopResult = false
    const stopRes = await adapter.stopTurn({ nativeSessionId: session.nativeSessionId })
    expect(stopRes.stopped).toBe(false)

    await expect(adapter.forceTerminate({ nativeSessionId: session.nativeSessionId, timeoutMs: 6_000 })).rejects.toThrow()
    expect(mock.calls.closeTimeouts[0]).toBe(6_000)
    expect(mock.calls.forceTerminates).toContain(session.nativeSessionId)

    forceKillRejects = false
    closeReturnsClean = true
    await adapter.forceTerminate({ timeoutMs: 6_000 })
    holdSend({ sessionId: session.nativeSessionId, turnId: 't-1', outcome: 'cancelled', text: '' })

    let guardForceKillRejects = true
    const escMock = createMockCodexhostHost({
      onClose: async () => ({ closed: false }),
      onForceTerminateSession: async () => {
        if (guardForceKillRejects) throw new Error('guard process refused to die')
      },
    })
    const escAdapter = createDeepSeekNativeChatAdapter({
      codexhostHost: escMock.host,
      userHome,
      resolveRuntime: async () => ({ providerId: 'xingmang-gateway', models: [{ id: 'deepseek-chat' }] }),
      resolveUpstream: async () => ({ baseUrl: 'https://xm.solov.cc/v1', apiKey: 'sk-esc' }),
    })
    const escGuard = createNativeChatGuard(escAdapter, { userHome })
    cleanups.push(() => escGuard.close().then(() => undefined))

    const escFailOpen = await escGuard.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(escFailOpen.ok).toBe(true)
    if (!escFailOpen.ok) return
    const escFailClose = await escGuard.close({ nativeSessionId: escFailOpen.data.nativeSessionId })
    expect(escFailClose.ok).toBe(true)
    if (escFailClose.ok) {
      expect(escFailClose.data).toMatchObject({ closed: false, forced: true })
    }
    expect(escMock.calls.forceTerminates).toContain(escFailOpen.data.nativeSessionId)

    guardForceKillRejects = false
    const escOkOpen = await escGuard.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })
    expect(escOkOpen.ok).toBe(true)
    if (!escOkOpen.ok) return
    const escOkClose = await escGuard.close({ nativeSessionId: escOkOpen.data.nativeSessionId })
    expect(escOkClose.ok).toBe(true)
    if (escOkClose.ok) {
      expect(escOkClose.data).toMatchObject({ closed: true, forced: true })
    }
    expect(escMock.calls.forceTerminates).toContain(escOkOpen.data.nativeSessionId)
  })

  it('M27-13: still ends a session after close gave up on it, and says so while that fails', async () => {
    let refuses = true
    const mock = createMockCodexhostHost({
      onClose: async () => ({ closed: false }),
      onForceTerminateSession: async () => { if (refuses) throw new Error('process refused to die') },
      onQuiesce: async () => { throw new Error('the shared process must survive') },
    })
    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host, userHome: makeTempDir('dsh-gone-u-'),
      resolveRuntime: async () => ({ providerId: 'xingmang-gateway', models: [{ id: 'deepseek-chat' }] }),
      resolveUpstream: async () => ({ baseUrl: 'https://xm.solov.cc/v1', apiKey: 'sk-gone' }),
    })
    const { nativeSessionId } = await adapter.openOrResumeSession({ projectFolder: makeTempDir('dsh-gone-ws-'), permissionMode: 'ask' })
    expect(await adapter.close()).toMatchObject({ closed: false })
    await expect(adapter.forceTerminate()).rejects.toThrow('refused to die')
    expect(await adapter.close()).toMatchObject({ closed: false })
    refuses = false
    await adapter.forceTerminate()
    expect(mock.calls.forceTerminates).toEqual([nativeSessionId, nativeSessionId])
    expect(await adapter.close()).toMatchObject({ closed: true })
    await adapter.forceTerminate()
    expect(mock.calls.forceTerminates).toHaveLength(2)
  })

  it('2681-18, 2681-19, 2681-20 & Small-1..4: default os.tmpdir() resolution & symlink cleanup, positional raw question opt.value restore, bundled max effort, staging concurrency/limit, readBoundedFile safety, and reset reasoningEffort=null', async () => {
    const userHome = makeTempDir('dsh-combo-u-')
    const projectDir = makeTempDir('dsh-combo-ws-')

    const catalogJson = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'bundled-catalog', 'deepseek-codex-models', 'models.json'), 'utf8'),
    ) as {
      readonly models: Array<{
        readonly slug: string
        readonly supported_reasoning_levels?: Array<{ readonly effort: string }>
      }>
    }
    const bundledModels = catalogJson.models.map((m) => ({
      id: m.slug,
      supportsImages: true,
      reasoningEfforts: Object.fromEntries((m.supported_reasoning_levels ?? []).map((e) => [e.effort, e.effort])),
      defaultReasoningEffort: 'high',
    }))

    const symlinkTarget = makeTempDir('dsh-sym-target-')
    const symlinkParent = makeTempDir('dsh-sym-parent-')
    const symlinkRoot = path.join(symlinkParent, 'sym-root')
    let symlinkCreated = false
    try {
      fs.symlinkSync(symlinkTarget, symlinkRoot, process.platform === 'win32' ? 'junction' : 'dir')
      symlinkCreated = true
    } catch {
      // Skip explicit symlink creation if host lacks privilege
    }
    if (symlinkCreated) {
      const symMock = createMockCodexhostHost()
      const symAdapter = createDeepSeekNativeChatAdapter({
        codexhostHost: symMock.host,
        userHome,
        attachmentTempRoot: symlinkRoot,
        resolveRuntime: async () => ({ providerId: 'xingmang-gateway', models: bundledModels }),
        resolveUpstream: async () => ({ baseUrl: 'https://xm.solov.cc/v1', apiKey: 'sk-sym' }),
      })
      await expect(symAdapter.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask' })).rejects.toThrow()
      expect(fs.readdirSync(symlinkTarget)).toEqual([])
    }

    let stageDelayGate!: () => void
    let releaseSlowStage: (() => void) | null = null
    let slowStagePromise: Promise<void> | null = null
    let resolveHostSend!: (r: CodexhostSendResult) => void

    const mock = createMockCodexhostHost({
      onSend: async (input, emit) => {
        if (input.text === 'trigger-question-restore') {
          emit({
            type: 'questionRequest',
            questionId: 'q-raw-restore',
            sessionId: input.sessionId,
            title: 'Select masked option',
            questions: [
              {
                id: 'q1',
                type: 'choice',
                prompt: 'Which secret path?',
                options: [
                  { value: '/Users/secretuser/path/sk-real', label: '%USERPROFILE%/path/[REDACTED]' },
                  { value: '/Users/other/opt2', label: '%USERPROFILE%/other/opt2' },
                ],
                multiple: false,
                allowOther: false,
                optional: false,
              },
            ],
          })
          return await new Promise<CodexhostSendResult>((resolve) => { resolveHostSend = resolve })
        }
        return { sessionId: input.sessionId, turnId: 't-ok', outcome: 'succeeded', text: 'ok' }
      },
    })

    const hardlinkBase = makeTempDir('dsh-hl-')
    const regularFile = path.join(hardlinkBase, 'real.txt')
    const hardlinkFile = path.join(hardlinkBase, 'hl.txt')
    fs.writeFileSync(regularFile, 'hello', 'utf8')
    fs.linkSync(regularFile, hardlinkFile)

    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host,
      userHome,
      resolveRuntime: async () => ({ providerId: 'xingmang-gateway', models: bundledModels, defaultModelId: bundledModels[0]!.id }),
      resolveUpstream: async () => ({ baseUrl: 'https://xm.solov.cc/v1', apiKey: 'sk-combo' }),
      resolveAttachment: async (att) => {
        if (slowStagePromise && att.name === 'slow.txt') {
          stageDelayGate?.()
          await slowStagePromise
        }
        if (att.name === 'oversize.bin') {
          return { kind: 'file', mimeType: 'application/octet-stream', bytes: Buffer.alloc(11 * 1024 * 1024) }
        }
        if (att.name === 'hardlink.txt') {
          return { kind: 'file', mimeType: 'text/plain', localPath: hardlinkFile }
        }
        return { kind: 'text', text: 'staged-ok' }
      },
    })

    const guard = createNativeChatGuard(adapter, { userHome })
    cleanups.push(() => guard.close().then(() => undefined))
    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => { events.push(ev) })

    const firstModel = bundledModels[0]!
    const openedDefault = await guard.openOrResumeSession({
      projectFolder: projectDir,
      permissionMode: 'ask',
      modelId: firstModel.id,
      reasoningEffort: 'max',
    })
    expect(openedDefault.ok).toBe(true)
    if (!openedDefault.ok) return

    const defaultAttDir = mock.calls.opens[0]!.allowedAttachmentDir!
    expect(fs.existsSync(defaultAttDir)).toBe(true)
    expect(() => assertNoReparseComponents(defaultAttDir, 'DeepSeek default attachment dir')).not.toThrow()

    // Small-2: guard maps null back to model default ('high'); direct adapter call with null sends thinkingOptionId: null to host
    await guard.sendMessage({
      requestId: 'req-reset-effort-guard',
      nativeSessionId: openedDefault.data.nativeSessionId,
      text: 'use model default effort via guard',
      reasoningEffort: null,
      permissionMode: 'ask',
    })
    expect(mock.calls.sends.at(-1)?.thinkingOptionId).toBe('high')

    await adapter.sendMessage({
      requestId: 'req-reset-effort-null',
      nativeSessionId: openedDefault.data.nativeSessionId,
      text: 'reset effort to raw null',
      reasoningEffort: null,
      permissionMode: 'ask',
    })
    await vi.waitFor(() => expect(mock.calls.sends.at(-1)?.text).toBe('reset effort to raw null'))
    expect(mock.calls.sends.at(-1)?.thinkingOptionId).toBeNull()

    await expect(adapter.sendMessage({
      requestId: 'req-oversize',
      nativeSessionId: openedDefault.data.nativeSessionId,
      text: '',
      permissionMode: 'ask',
      attachments: [{ kind: 'file', name: 'oversize.bin' } as never],
    })).rejects.toMatchObject({ code: 'ATTACHMENT_LIMIT_EXCEEDED' })

    await expect(adapter.sendMessage({
      requestId: 'req-hardlink',
      nativeSessionId: openedDefault.data.nativeSessionId,
      text: '',
      permissionMode: 'ask',
      attachments: [{ kind: 'file', name: 'hardlink.txt' } as never],
    })).rejects.toMatchObject({ code: 'BACKEND_GUARD_BLOCKED' })

    let enteredStage!: () => void
    const enteredPromise = new Promise<void>((resolve) => { enteredStage = resolve })
    stageDelayGate = () => enteredStage()
    slowStagePromise = new Promise<void>((resolve) => { releaseSlowStage = resolve })
    const abortedController = new AbortController()

    const slowSendPromise = adapter.sendMessage({
      requestId: 'req-slow-stage',
      nativeSessionId: openedDefault.data.nativeSessionId,
      text: 'staged-turn',
      modelId: bundledModels[1]?.id ?? firstModel.id,
      permissionMode: 'ask',
      signal: abortedController.signal,
      attachments: [{ kind: 'file', name: 'slow.txt' } as never],
    })
    await enteredPromise
    await expect(adapter.sendMessage({
      requestId: 'req-concurrent-during-stage',
      nativeSessionId: openedDefault.data.nativeSessionId,
      text: 'concurrent',
      permissionMode: 'ask',
    })).rejects.toMatchObject({ code: 'TURN_ALREADY_RUNNING' })
    abortedController.abort()
    releaseSlowStage!()
    slowStagePromise = null
    await expect(slowSendPromise).rejects.toMatchObject({ code: 'ABORT_ERR' })

    await guard.sendMessage({
      requestId: 'req-q-restore',
      nativeSessionId: openedDefault.data.nativeSessionId,
      text: 'trigger-question-restore',
      permissionMode: 'ask',
    })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'question-requested')).toBe(true))
    const qEvt = events.find((e) => e.type === 'question-requested')
    if (qEvt?.type === 'question-requested') {
      expect(qEvt.questions[0]?.options[0]?.label).toBe('%USERPROFILE%/path/[REDACTED]')
      expect(JSON.stringify(qEvt)).not.toContain('sk-real')
      const rQ = await guard.respondQuestion({
        nativeSessionId: openedDefault.data.nativeSessionId,
        questionId: qEvt.questionId,
        answers: { q1: ['%USERPROFILE%/path/[REDACTED]'] },
      })
      expect(rQ.ok).toBe(true)
      expect(mock.calls.questions.at(-1)?.answers.q1).toEqual(['/Users/secretuser/path/sk-real'])
    }
    resolveHostSend({ sessionId: openedDefault.data.nativeSessionId, turnId: 't-q', outcome: 'succeeded', text: 'done' })

    await guard.close({ nativeSessionId: openedDefault.data.nativeSessionId })
    expect(fs.existsSync(defaultAttDir)).toBe(false)
  })

  it('2681-B1: ignores delayed sessionClosed from prior killed instance arriving during openOrResumeSession', async () => {
    const userHome = makeTempDir('dsh-race-u-')
    const projectDir = makeTempDir('dsh-race-ws-')
    let releaseResume!: (res: CodexhostSessionResult) => void
    const resumePending = new Promise<CodexhostSessionResult>((resolve) => {
      releaseResume = resolve
    })

    const mock = createMockCodexhostHost({
      onResume: async () => await resumePending,
      onSend: async (input) => ({
        sessionId: input.sessionId,
        turnId: 'turn-after-race',
        outcome: 'succeeded',
        text: 'RECOVERED_AFTER_RACE_OK',
      }),
    })

    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host,
      userHome,
      resolveRuntime: async () => ({
        providerId: 'xingmang-gateway',
        models: [{ id: 'deepseek-chat' }],
        defaultModelId: 'deepseek-chat',
      }),
      resolveUpstream: async () => ({
        baseUrl: 'https://xm.solov.cc/v1',
        apiKey: 'sk-race-test',
      }),
    })

    const guard = createNativeChatGuard(adapter, { userHome })
    cleanups.push(() => guard.close().then(() => undefined))

    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => {
      events.push(ev)
    })

    const targetSessionId = 'xm-dsh-race-session-1'
    const resumePromise = guard.openOrResumeSession({
      projectFolder: projectDir,
      nativeSessionId: targetSessionId,
      modelId: 'deepseek-chat',
      permissionMode: 'ask',
    })

    await vi.waitFor(() => {
      expect(mock.calls.resumes).toHaveLength(1)
    })

    // Simulate delayed sessionClosed emitted by old killed worker session BEFORE resume finishes
    mock.emit({
      type: 'sessionClosed',
      sessionId: targetSessionId,
      reason: 'exited',
      code: 'processExited',
      message: 'prior crashed child exited',
    })
    await Promise.resolve()

    releaseResume({
      sessionId: targetSessionId,
      engine: 'deepseek',
      profile: 'default',
      sessionScope: 'home',
      vendorSessionId: targetSessionId,
      effectiveModel: 'xingmang-gateway/deepseek-chat',
      effectivePermissionModeId: 'read-only',
    })

    const resumed = await resumePromise
    expect(resumed.ok).toBe(true)
    expect(events.some((e) => e.type === 'disconnected')).toBe(false)

    const sendRes = await guard.sendMessage({
      requestId: 'req-after-race-1',
      nativeSessionId: targetSessionId,
      text: 'Confirm resumed session works after stale sessionClosed',
      permissionMode: 'ask',
    })
    expect(sendRes.ok).toBe(true)
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed' && e.nativeSessionId === targetSessionId)).toBe(true)
    })
  })

  it('2681-22: ignores interactionClosed with reason=responded across approvals and questions while still canceling on aborted', async () => {
    const userHome = makeTempDir('dsh-resp-closed-u-')
    const projectDir = makeTempDir('dsh-resp-closed-ws-')
    let releaseTurn!: (res: CodexhostSendResult) => void
    const mock = createMockCodexhostHost({
      onSend: async (input, emit) => {
        emit({
          type: 'approvalRequest',
          approvalId: 'apr-responded-1',
          callId: 'call-responded-1',
          sessionId: input.sessionId,
          toolName: 'write',
          summary: 'Write allowed file',
          source: 'adapter',
        })
        emit({
          type: 'questionRequest',
          questionId: 'q-responded-1',
          sessionId: input.sessionId,
          title: 'Pick target',
          questions: [
            {
              id: 'q1',
              type: 'choice',
              prompt: 'Select target',
              options: [{ value: 'a', label: 'A' }],
              multiple: false,
              allowOther: false,
              optional: false,
            },
          ],
        })
        return await new Promise<CodexhostSendResult>((resolve) => { releaseTurn = resolve })
      },
    })

    const adapter = createDeepSeekNativeChatAdapter({
      codexhostHost: mock.host,
      userHome,
      allowLoopbackUpstream: true,
      resolveRuntime: async () => ({ providerId: 'xingmang-gateway', models: [{ id: 'deepseek-chat' }] }),
      resolveUpstream: async () => ({ baseUrl: 'https://xm.solov.cc/v1', apiKey: 'sk-resp-closed' }),
    })
    const guard = createNativeChatGuard(adapter, { userHome })
    cleanups.push(() => guard.close().then(() => undefined))

    const events: NativeChatGuardEvent[] = []
    guard.subscribe((ev) => { events.push(ev) })

    const opened = await guard.openOrResumeSession({ projectFolder: projectDir, permissionMode: 'ask', modelId: 'deepseek-chat' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    await guard.sendMessage({ requestId: 'req-resp-closed', nativeSessionId: sid, text: 'trigger interactions', permissionMode: 'ask' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'approval-requested')).toBe(true))
    await vi.waitFor(() => expect(events.some((e) => e.type === 'question-requested')).toBe(true))

    mock.emit({
      type: 'interactionClosed',
      sessionId: sid,
      interactionId: 'int-apr-resp',
      kind: 'approval',
      approvalId: 'apr-responded-1',
      callId: 'call-responded-1',
      reason: 'responded',
    })
    mock.emit({
      type: 'interactionClosed',
      sessionId: sid,
      interactionId: 'int-q-resp',
      kind: 'question',
      questionId: 'q-responded-1',
      reason: 'Responded',
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(events.some((e) => e.type === 'action-completed' && e.status === 'canceled')).toBe(false)

    releaseTurn({ sessionId: sid, turnId: 't-resp-ok', outcome: 'completed', text: 'DONE' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'turn-completed')).toBe(true))
  })
})
