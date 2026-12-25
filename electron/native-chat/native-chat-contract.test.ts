import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CHAT_INTERACTION_MODES,
  CHAT_PERMISSION_MODES,
  type ChatErrorCode as CoreChatErrorCode,
  type ChatInteractionMode as CoreChatInteractionMode,
  type ChatInteractionModeSupport as CoreChatInteractionModeSupport,
  type ChatMessageAttachmentInput as CoreChatMessageAttachmentInput,
  type ChatPermissionMode as CoreChatPermissionMode,
  type ChatPermissionSupport as CoreChatPermissionSupport,
} from '../../xingmang/core/chat-contract'
import type {
  UiActionHint as CoreUiActionHint,
  UiDomainError as CoreUiDomainError,
  UiResult as CoreUiResult,
  UiUnsubscribe as CoreUiUnsubscribe,
} from '../../xingmang/core/common'
import {
  DEFAULT_UNCONSTRAINED_READ_WARNING,
  NATIVE_CHAT_APPROVAL_DECISIONS,
  NATIVE_CHAT_CUSTOMER_MESSAGES,
  NATIVE_CHAT_EVENT_TYPES,
  NATIVE_CHAT_GUARD_MESSAGES,
  NATIVE_CHAT_INTERACTION_MODES,
  NATIVE_CHAT_PERMISSION_MODES,
  NativeChatAdapterError,
  createNativeChatGuard,
  isChatErrorCode,
  mapErrorToNativeChatError,
  mapToChatErrorCode,
  normalizeNativeChatProviderOptions,
  normalizeNativeChatTokenUsage,
  resolveNativeChatPermissionMode,
  toChatUiError,
  type ChatErrorCode,
  type ChatInteractionMode,
  type ChatInteractionModeSupport,
  type ChatMessageAttachmentInput,
  type ChatPermissionMode,
  type ChatPermissionSupport,
  type NativeChatAdapterEvent,
  type NativeChatApprovalDecision,
  type NativeChatPermissionBoundaryEntry,
  type UiActionHint,
  type UiDomainError,
  type UiResult,
  type UiUnsubscribe,
} from './index'
import {
  createFakeNativeChatAdapter,
  type FakeNativeChatAdapter,
} from './fake-adapter.test-support'

type AssertEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : never

const _verifyChatErrorCodeParity: AssertEqual<ChatErrorCode, CoreChatErrorCode> = true
const _verifyPermissionModeParity: AssertEqual<ChatPermissionMode, CoreChatPermissionMode> = true
const _verifyPermissionSupportParity: AssertEqual<ChatPermissionSupport, CoreChatPermissionSupport> = true
const _verifyInteractionModeParity: AssertEqual<ChatInteractionMode, CoreChatInteractionMode> = true
const _verifyInteractionSupportParity: AssertEqual<ChatInteractionModeSupport, CoreChatInteractionModeSupport> = true
const _verifyAttachmentParity: AssertEqual<ChatMessageAttachmentInput, CoreChatMessageAttachmentInput> = true
const _verifyActionHintParity: AssertEqual<UiActionHint, CoreUiActionHint> = true
const _verifyDomainErrorParity: AssertEqual<UiDomainError<ChatErrorCode>, CoreUiDomainError<CoreChatErrorCode>> = true
const _verifyUiResultParity: AssertEqual<UiResult<string, ChatErrorCode>, CoreUiResult<string, CoreChatErrorCode>> = true
const _verifyUnsubscribeParity: AssertEqual<UiUnsubscribe, CoreUiUnsubscribe> = true
void [
  _verifyChatErrorCodeParity,
  _verifyPermissionModeParity,
  _verifyPermissionSupportParity,
  _verifyInteractionModeParity,
  _verifyInteractionSupportParity,
  _verifyAttachmentParity,
  _verifyActionHintParity,
  _verifyDomainErrorParity,
  _verifyUiResultParity,
  _verifyUnsubscribeParity,
]

const trackedAdapters: FakeNativeChatAdapter[] = []

function makeAdapter(config?: Parameters<typeof createFakeNativeChatAdapter>[0]): FakeNativeChatAdapter {
  const adapter = createFakeNativeChatAdapter(config)
  trackedAdapters.push(adapter)
  return adapter
}

afterEach(() => {
  while (trackedAdapters.length > 0) {
    trackedAdapters.pop()!.disposeTimers()
  }
})

describe('electron/native-chat shared contract, guard, and fake adapter', () => {
  it('aligns permission modes, interaction modes, approval decisions, and event taxonomy with core contract', () => {
    expect(NATIVE_CHAT_PERMISSION_MODES).toEqual(CHAT_PERMISSION_MODES)
    expect(NATIVE_CHAT_INTERACTION_MODES).toEqual(CHAT_INTERACTION_MODES)
    expect(NATIVE_CHAT_APPROVAL_DECISIONS).toEqual(['allow-once', 'deny'])
    expect(NATIVE_CHAT_EVENT_TYPES).toEqual([
      'turn-started',
      'text-delta',
      'action-started',
      'action-completed',
      'approval-requested',
      'usage',
      'turn-completed',
      'turn-failed',
      'disconnected',
    ])
  })

  it('represents unreadable contextWindowTokens and effort options honestly as null/undefined without inventing fake numbers', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)

    const optRes = await guard.readOptions({ modelId: 'fake-model-unreadable' })
    expect(optRes.ok).toBe(true)
    if (!optRes.ok) return

    expect(optRes.data.contextWindowTokens).toBeNull()
    expect(optRes.data.effortOptions).toBeNull()
    expect(optRes.data.defaultEffort).toBeNull()

    const unreadableModel = optRes.data.models.find((m) => m.id === 'fake-model-unreadable')
    expect(unreadableModel?.contextWindowTokens).toBeNull()
    expect(unreadableModel?.reasoningEfforts).toBeNull()

    // 若底层工具误传 0 或负数上下文长度，归一化层也只保留 null，绝不展示假数字。
    const sanitized = normalizeNativeChatProviderOptions({
      ...optRes.data,
      contextWindowTokens: 0,
      models: [
        {
          id: 'broken-window',
          displayName: 'Broken Window',
          isDefault: true,
          supportsImages: true,
          contextWindowTokens: 0,
          supportsReasoningEffort: true,
          reasoningEfforts: undefined,
          defaultReasoningEffort: null,
        },
      ],
    })
    expect(sanitized.contextWindowTokens).toBeNull()
    expect(sanitized.models[0]?.contextWindowTokens).toBeNull()
    expect(sanitized.models[0]?.reasoningEfforts).toBeUndefined()
  })

  it('defines clear permission boundary entries and enforces honest warnings for unconstrained modes', async () => {
    const incompleteUnconstrained: NativeChatPermissionBoundaryEntry = {
      mode: 'full-access',
      readScope: 'unconstrained-machine',
      readScopeDescription: '可读取整台设备任意路径',
      writeScope: 'workspace-only',
      writeScopeDescription: '仅写入工作区',
      evidenceRef: 'claude-code:test:read-scope',
      unconstrainedWarning: null,
    }
    const adapter = makeAdapter({
      options: {
        permissionBoundaries: [incompleteUnconstrained],
      },
    })
    const guard = createNativeChatGuard(adapter)
    const res = await guard.readOptions()
    expect(res.ok).toBe(true)
    if (!res.ok) return

    expect(res.data.permissionBoundaries).toHaveLength(1)
    expect(res.data.permissionBoundaries?.[0]?.unconstrainedWarning).toBe(DEFAULT_UNCONSTRAINED_READ_WARNING)
    expect(res.data.permissionBoundaries?.[0]?.evidenceRef).toBe('claude-code:test:read-scope')
  })

  it('supports opening and resuming sessions returning provider nativeSessionId', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)

    const invalidFolder = await guard.openOrResumeSession({
      projectFolder: '   ',
      permissionMode: 'ask',
    })
    expect(invalidFolder.ok).toBe(false)
    if (!invalidFolder.ok) {
      expect(invalidFolder.error.code).toBe('INVALID_INPUT')
    }

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/project-a',
      modelId: 'fake-model-standard',
      reasoningEffort: 'high',
      permissionMode: 'accept-edits',
      interactionMode: 'plan',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(opened.data.resumed).toBe(false)
    expect(opened.data.nativeSessionId).toBe('fake-provider-session-1')
    expect(opened.data.permissionMode).toBe('accept-edits')
    expect(opened.data.interactionMode).toBe('plan')

    const resumed = await guard.openOrResumeSession({
      projectFolder: '/tmp/project-a',
      nativeSessionId: 'existing-native-42',
      permissionMode: 'ask',
    })
    expect(resumed.ok).toBe(true)
    if (!resumed.ok) return
    expect(resumed.data.resumed).toBe(true)
    expect(resumed.data.nativeSessionId).toBe('existing-native-42')
  })

  it('enforces option parity, strict ask fallback for missing/invalid stored mode, and PERMISSION_MODE_REQUIRED when ask is unavailable', async () => {
    // 场景 A：支持 ask 时，缺失或失效的 storedPermissionMode 严格回落到 ask（绝不提权到 auto/full-access）
    const adapterWithAsk = makeAdapter({
      options: {
        permissionModes: ['ask', 'auto', 'full-access'],
        defaultPermissionMode: 'auto',
      },
    })
    const guardWithAsk = createNativeChatGuard(adapterWithAsk)

    const resolvedInvalid = resolveNativeChatPermissionMode(['ask', 'auto', 'full-access'], 'stale-unknown-mode')
    expect(resolvedInvalid).toEqual({
      ok: true,
      mode: 'ask',
      fellBackFrom: 'stale-unknown-mode',
    })

    const openedFallback = await guardWithAsk.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'fake-model-standard',
      storedPermissionMode: 'accept-edits',
    })
    expect(openedFallback.ok).toBe(true)
    if (!openedFallback.ok) return
    expect(openedFallback.data.permissionMode).toBe('ask')
    expect(adapterWithAsk.getCalls().openOrResumeSession[0]?.permissionMode).toBe('ask')

    // 显式选择不存在的模型 / 思考强度 / 权限档位 / 交互方式均被拒止，0 次触达上游
    const badModel = await guardWithAsk.sendMessage({
      nativeSessionId: openedFallback.data.nativeSessionId,
      requestId: 'req-bad-model',
      text: 'hello',
      modelId: 'non-existent-model',
    })
    expect(badModel.ok).toBe(false)
    if (!badModel.ok) expect(badModel.error.code).toBe('MODEL_UNAVAILABLE')

    const badEffort = await guardWithAsk.sendMessage({
      nativeSessionId: openedFallback.data.nativeSessionId,
      requestId: 'req-bad-effort',
      text: 'hello',
      modelId: 'fake-model-unreadable',
      reasoningEffort: 'high',
    })
    expect(badEffort.ok).toBe(false)
    if (!badEffort.ok) expect(badEffort.error.code).toBe('EFFORT_UNSUPPORTED')

    const badPermission = await guardWithAsk.sendMessage({
      nativeSessionId: openedFallback.data.nativeSessionId,
      requestId: 'req-bad-perm',
      text: 'hello',
      permissionMode: 'accept-edits',
    })
    expect(badPermission.ok).toBe(false)
    if (!badPermission.ok) expect(badPermission.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')

    const badImage = await guardWithAsk.sendMessage({
      nativeSessionId: openedFallback.data.nativeSessionId,
      requestId: 'req-bad-image',
      text: 'look',
      modelId: 'fake-model-unreadable',
      attachments: [
        {
          attachmentId: 'att-1',
          name: 'photo.png',
          kind: 'image',
          sizeBytes: 128,
        },
      ],
    })
    expect(badImage.ok).toBe(false)
    if (!badImage.ok) expect(badImage.error.code).toBe('ATTACHMENT_IMAGES_UNSUPPORTED')

    // 切换 interactionMode 不会改写 permissionMode（先刷新选项缓存以读取新能力）
    adapterWithAsk.setOptions({ interactionModeSupport: { supported: false } })
    guardWithAsk.invalidateOptionsCache()
    const badInteraction = await guardWithAsk.sendMessage({
      nativeSessionId: openedFallback.data.nativeSessionId,
      requestId: 'req-bad-interaction',
      text: 'plan please',
      interactionMode: 'plan',
    })
    expect(badInteraction.ok).toBe(false)
    if (!badInteraction.ok) expect(badInteraction.error.code).toBe('INTERACTION_MODE_UNSUPPORTED')
    expect(adapterWithAsk.getCalls().sendMessage).toHaveLength(0)

    // 场景 B：当工具不支持 ask 且 storedPermissionMode 缺失/无效时，阻断发送并返回 PERMISSION_MODE_REQUIRED
    const adapterWithoutAsk = makeAdapter({
      options: {
        permissionModes: ['auto', 'full-access'],
        defaultPermissionMode: 'auto',
      },
    })
    const guardWithoutAsk = createNativeChatGuard(adapterWithoutAsk)

    const blockedOpen = await guardWithoutAsk.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'fake-model-standard',
      storedPermissionMode: 'unknown-mode',
    })
    expect(blockedOpen.ok).toBe(false)
    if (!blockedOpen.ok) {
      expect(blockedOpen.error.code).toBe('PERMISSION_MODE_REQUIRED')
      expect(blockedOpen.error.chatErrorCode).toBe('PERMISSION_MODE_UNSUPPORTED')
      expect(isChatErrorCode(blockedOpen.error.chatErrorCode)).toBe(true)
    }

    // 使用受支持的 auto 打开会话后，若发送时携带缺失/无效 storedPermissionMode，同样阻断发送并返回 PERMISSION_MODE_REQUIRED
    const validOpen = await guardWithoutAsk.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'fake-model-standard',
      permissionMode: 'auto',
    })
    expect(validOpen.ok).toBe(true)
    if (!validOpen.ok) return

    const blockedSend = await guardWithoutAsk.sendMessage({
      nativeSessionId: validOpen.data.nativeSessionId,
      requestId: 'req-blocked-send',
      text: 'run command',
      storedPermissionMode: 'invalid-mode',
    })
    expect(blockedSend.ok).toBe(false)
    if (!blockedSend.ok) {
      expect(blockedSend.error.code).toBe('PERMISSION_MODE_REQUIRED')
      expect(blockedSend.error.chatErrorCode).toBe('PERMISSION_MODE_UNSUPPORTED')
    }
    expect(adapterWithoutAsk.getCalls().sendMessage).toHaveLength(0)
  })

  it('requires explicit requestId, enforces idempotent at-most-once execution, and never retries on failure', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))
    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    const emptyReq = await guard.sendMessage({
      nativeSessionId,
      requestId: '   ',
      text: 'hello',
    })
    expect(emptyReq.ok).toBe(false)
    if (!emptyReq.ok) expect(emptyReq.error.code).toBe('INVALID_INPUT')

    // 并发与顺序重复调用相同 requestId，上游只执行一次
    adapter.setScriptForRequest('req-idem-1', { delayMs: 20, usageMode: 'valid' })
    const [r1, r2] = await Promise.all([
      guard.sendMessage({ nativeSessionId, requestId: 'req-idem-1', text: 'first' }),
      guard.sendMessage({ nativeSessionId, requestId: 'req-idem-1', text: 'first' }),
    ])
    const r3 = await guard.sendMessage({ nativeSessionId, requestId: 'req-idem-1', text: 'first' })
    expect(r1.ok && r2.ok && r3.ok).toBe(true)
    if (r1.ok && r2.ok && r3.ok && r1.data.accepted && r2.data.accepted && r3.data.accepted) {
      expect(r2.data.turnId).toBe(r1.data.turnId)
      expect(r3.data.turnId).toBe(r1.data.turnId)
      expect(r2.data.deduplicated).toBe(true)
      expect(r3.data.deduplicated).toBe(true)
    }
    expect(adapter.getCalls().sendMessage).toHaveLength(1)
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed' && e.requestId === 'req-idem-1')).toBe(true)
    })

    // 发送失败时零自动重试；重复同一失败 requestId 也不重发，必须使用新 requestId
    adapter.setScriptForRequest('req-fail-1', {
      rejectWith: new NativeChatAdapterError('workerTimeout', 'upstream timed out'),
    })
    const failedFirst = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-fail-1',
      text: 'will fail',
    })
    expect(failedFirst.ok).toBe(false)
    if (!failedFirst.ok) {
      expect(failedFirst.error.code).toBe('NETWORK_ERROR')
    }
    const failedDuplicate = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-fail-1',
      text: 'will fail',
    })
    expect(failedDuplicate.ok).toBe(false)
    expect(adapter.getCalls().sendMessage).toHaveLength(2)

    const newRequestRetry = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-retry-new-id',
      text: 'new id works',
    })
    expect(newRequestRetry.ok).toBe(true)
    expect(adapter.getCalls().sendMessage).toHaveLength(3)
  })

  it('emits all 9 normalized domain events and omits unavailable or zero-placeholder usage without filling 0', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    // 1. 完整成功轮次（含 action + approval + valid usage + turn-completed）
    adapter.setScriptForRequest('req-full', {
      turnId: 'turn-full',
      deltas: ['思考中...'],
      actions: [
        {
          actionId: 'act-1',
          actionType: 'command',
          title: 'Run ls',
          toolName: 'bash',
          output: 'ok',
        },
      ],
      requireApproval: {
        approvalId: 'apr-1',
        toolName: 'write_file',
        summary: '写入 README.md',
        // 即便误传了 allow-always，守卫也必须过滤为仅 allow-once / deny
        allowedDecisions: ['allow-once', 'allow-always' as NativeChatApprovalDecision, 'deny'],
      },
      usageMode: 'valid',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      completionText: '完成',
    })

    const sendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-full',
      text: 'do task',
    })

    // 等待 approval-requested 出现
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })

    const approvalEvent = events.find((e) => e.type === 'approval-requested')
    expect(approvalEvent?.type === 'approval-requested' && approvalEvent.allowedDecisions).toEqual([
      'allow-once',
      'deny',
    ])

    // 拒绝 allow-always 越权决定
    const invalidApprove = await guard.respondApproval({
      nativeSessionId,
      approvalId: 'apr-1',
      decision: 'allow-always' as NativeChatApprovalDecision,
    })
    expect(invalidApprove.ok).toBe(false)
    if (!invalidApprove.ok) expect(invalidApprove.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    expect(adapter.getCalls().respondApproval).toHaveLength(0)

    const validApprove = await guard.respondApproval({
      nativeSessionId,
      approvalId: 'apr-1',
      decision: 'allow-once',
    })
    expect(validApprove.ok).toBe(true)
    const sendDone = await sendPromise
    expect(sendDone.ok).toBe(true)

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'turn-completed' && e.turnId === 'turn-full')).toBe(true)
    })

    expect(events.map((e) => e.type)).toEqual([
      'turn-started',
      'text-delta',
      'action-started',
      'action-completed',
      'approval-requested',
      'usage',
      'turn-completed',
    ])

    // 2. 用量不可用 / 零占位绝不发出 usage 事件，也不填充 0
    events.length = 0
    adapter.setScriptForRequest('req-no-usage', {
      turnId: 'turn-no-usage',
      usageMode: 'missing',
    })
    await guard.sendMessage({ nativeSessionId, requestId: 'req-no-usage', text: 'no usage' })
    expect(events.some((e) => e.type === 'usage')).toBe(false)
    const completedNoUsage = events.find((e) => e.type === 'turn-completed')
    expect(completedNoUsage?.type === 'turn-completed' && completedNoUsage.usage).toBeUndefined()

    events.length = 0
    adapter.setScriptForRequest('req-zero-usage', {
      turnId: 'turn-zero-usage',
      usageMode: 'zero-placeholder',
    })
    await guard.sendMessage({ nativeSessionId, requestId: 'req-zero-usage', text: 'zero usage' })
    expect(events.some((e) => e.type === 'usage')).toBe(false)
    const completedZeroUsage = events.find((e) => e.type === 'turn-completed')
    expect(completedZeroUsage?.type === 'turn-completed' && completedZeroUsage.usage).toBeUndefined()

    // 部分字段不可用时仅保留已知字段
    expect(normalizeNativeChatTokenUsage({ inputTokens: 42 })).toEqual({ inputTokens: 42 })
    expect(normalizeNativeChatTokenUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 })).toBeUndefined()

    // 3. turn-failed 与 disconnected 事件
    events.length = 0
    adapter.setScriptForRequest('req-turn-fail', {
      turnId: 'turn-fail',
      emitTurnFailed: mapErrorToNativeChatError({ statusCode: 402 }),
    })
    await guard.sendMessage({ nativeSessionId, requestId: 'req-turn-fail', text: 'fail event' })
    const failedEvent = events.find((e) => e.type === 'turn-failed')
    expect(failedEvent?.type === 'turn-failed' && failedEvent.error.code).toBe('INSUFFICIENT_BALANCE')

    events.length = 0
    adapter.setScriptForRequest('req-disconnect', {
      turnId: 'turn-disc',
      emitDisconnected: {
        reason: 'socket closed unexpectedly',
        error: mapErrorToNativeChatError({ code: 'ECONNRESET' }),
      },
    })
    await guard.sendMessage({ nativeSessionId, requestId: 'req-disconnect', text: 'disconnect' })
    const discEvent = events.find((e) => e.type === 'disconnected')
    expect(discEvent?.type === 'disconnected' && discEvent.error?.code).toBe('NETWORK_ERROR')
  })

  it('genuinely aborts upstream on stopTurn and drops 100% of late events after stop, revision change, account switch, shutdown, and close', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    // 场景 1：stopTurn 真正通知上游中止，并立即锁死滞后事件
    adapter.setScriptForRequest('req-slow', {
      turnId: 'turn-slow',
      delayMs: 40,
      postStopLateEvents: [
        { type: 'text-delta', turnId: 'turn-slow', requestId: 'req-slow', delta: 'late chunk' },
        { type: 'turn-completed', turnId: 'turn-slow', requestId: 'req-slow', text: 'late complete' },
      ],
    })
    const sendRes = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-slow',
      text: 'slow query',
    })
    expect(sendRes.ok).toBe(true)

    const stopRes = await guard.stopTurn({ nativeSessionId, turnId: 'turn-slow', reason: 'user-canceled' })
    expect(stopRes.ok).toBe(true)
    if (stopRes.ok) {
      expect(stopRes.data.abortedUpstream).toBe(true)
      expect(stopRes.data.stoppedTurnId).toBe('turn-slow')
    }
    expect(adapter.getAbortedTurns()).toHaveLength(1)

    // 手动注入各类滞后事件，必须 100% 静默丢弃
    adapter.emitEvent({ type: 'text-delta', nativeSessionId, turnId: 'turn-slow', requestId: 'req-slow', delta: 'rogue delta' })
    adapter.emitEvent({ type: 'turn-completed', nativeSessionId, turnId: 'turn-slow', requestId: 'req-slow', text: 'rogue done' })
    adapter.emitEvent({ type: 'text-delta', nativeSessionId, turnId: 'untracked-turn', delta: 'no-active-turn delta' })
    await new Promise((resolve) => setTimeout(resolve, 60))

    expect(events.filter((e) => e.type === 'text-delta')).toHaveLength(0)
    expect(events.filter((e) => e.type === 'turn-completed')).toHaveLength(0)

    // 新一轮新 requestId 仍可正常执行，而旧 turn-slow 滞后事件依然被屏蔽
    events.length = 0
    const nextTurn = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-after-stop',
      text: 'fresh turn',
    })
    expect(nextTurn.ok).toBe(true)
    adapter.emitEvent({ type: 'text-delta', nativeSessionId, turnId: 'turn-slow', requestId: 'req-slow', delta: 'ghost' })
    expect(events.some((e) => e.turnId === 'turn-slow')).toBe(false)
    expect(events.some((e) => e.type === 'turn-completed' && e.requestId === 'req-after-stop')).toBe(true)

    // 场景 2：notifySessionRevisionChanged / accountSwitched 锁死所有旧事件与待批授权
    events.length = 0
    guard.notifySessionRevisionChanged()
    expect(guard.getSessionRevision()).toBe(1)
    adapter.emitEvent({ type: 'text-delta', nativeSessionId, turnId: 'turn-new', delta: 'post-revision-leak' })
    expect(events).toHaveLength(0)

    const staleSend = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-post-rev',
      text: 'should fail',
    })
    expect(staleSend.ok).toBe(false)
    if (!staleSend.ok) expect(staleSend.error.code).toBe('ACCOUNT_SWITCHED')

    const reopened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(reopened.ok).toBe(true)
    if (!reopened.ok) return

    guard.accountSwitched()
    expect(guard.getSessionRevision()).toBe(2)
    adapter.emitEvent({
      type: 'approval-requested',
      nativeSessionId: reopened.data.nativeSessionId,
      approvalId: 'apr-late',
      toolName: 'bash',
      summary: 'late',
      allowedDecisions: ['allow-once', 'deny'],
    })
    expect(events).toHaveLength(0)

    const staleApproval = await guard.respondApproval({
      nativeSessionId: reopened.data.nativeSessionId,
      approvalId: 'apr-late',
      decision: 'allow-once',
    })
    expect(staleApproval.ok).toBe(false)
    if (!staleApproval.ok) expect(staleApproval.error.code).toBe('ACCOUNT_SWITCHED')

    // 场景 3：shutdown / close 后丢弃全部事件
    const reopened2 = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(reopened2.ok).toBe(true)
    if (!reopened2.ok) return

    const closedRes = await guard.shutdown({ timeoutMs: 50 })
    expect(closedRes.ok).toBe(true)
    expect(guard.isClosed()).toBe(true)
    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId: reopened2.data.nativeSessionId,
      turnId: 'turn-post-close',
      delta: 'post-close-leak',
    })
    expect(events).toHaveLength(0)
  })

  it('enforces bounded close(timeoutMs) and triggers forced termination leaving zero orphan processes', async () => {
    const adapter = makeAdapter({ hangClose: true })
    const externalForceKill = vi.fn()
    const guard = createNativeChatGuard(adapter, {
      onForceTerminate: externalForceKill,
    })
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    expect(adapter.getOrphanChildProcessCount()).toBe(1)

    const closeRes = await guard.close({ timeoutMs: 25 })
    expect(closeRes.ok).toBe(true)
    if (closeRes.ok) {
      expect(closeRes.data).toEqual({
        closed: true,
        forced: true,
        timedOut: true,
      })
    }
    expect(adapter.getCalls().forceTerminate).toHaveLength(1)
    expect(externalForceKill).toHaveBeenCalledTimes(1)
    expect(adapter.getOrphanChildProcessCount()).toBe(0)

    // 超时强杀后上游再发延迟事件也必须全部丢弃
    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId: opened.data.nativeSessionId,
      turnId: 'turn-hung',
      delta: 'after-force-kill',
    })
    expect(events).toHaveLength(0)
  })

  it('separates outgoing chat content redaction from full diagnostic redaction in logs without leaking raw secrets to customers (I3/I13)', async () => {
    const fakeHome = process.platform === 'win32' ? 'C:\\Users\\AliceDemo' : '/Users/alicedemo'
    const osHomeFile = path.join(os.homedir(), '.ssh', 'id_rsa')
    const fakeHomeFile = path.join(fakeHome, 'Documents', 'notes.txt')
    const customSecret = 'xm_custom_secret_token_98765'

    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter, {
      userHome: fakeHome,
      sensitiveValues: [customSecret],
    })
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: path.join(fakeHome, 'workspace'),
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    adapter.setScriptForRequest('req-secrets', {
      turnId: 'turn-secrets',
      deltas: [
        `leak sk-1234567890abcdef Bearer bearerSecret999 api_key=rawApiKey123 cookie=sid=secretCookie99; csrf=1 token=tok_secret_123 password=myPass123 ${customSecret} ${fakeHomeFile}`,
      ],
      actions: [
        {
          actionId: 'act-secret',
          actionType: 'command',
          title: `Read ${fakeHomeFile} with Bearer authToken12345`,
          toolName: 'bash',
          arguments: {
            command: `curl -H "Authorization: Bearer superToken777" https://user:pw@example.com?api_key=queryKey99`,
            api_key: 'nestedApiKey',
            cookie: 'session=abc',
            password: 'secretPassword',
            path: fakeHomeFile,
          },
          output: `ok cookie=out_cookie_123 ${fakeHomeFile}`,
          error: `failed token=errToken123 at ${fakeHomeFile}`,
        },
      ],
      requireApproval: {
        approvalId: 'apr-secret',
        toolName: 'bash',
        summary: `Write ${fakeHomeFile} using sk-abcdef123456 and password=passValue1`,
        arguments: {
          token: 'argToken123',
          file: fakeHomeFile,
        },
      },
      completionText: `done with ${fakeHomeFile} and Bearer endBearer888`,
    })

    const sendPromise = guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-secrets',
      text: 'check secrets',
    })

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })
    await guard.respondApproval({
      nativeSessionId: opened.data.nativeSessionId,
      approvalId: 'apr-secret',
      decision: 'allow-once',
    })
    await sendPromise

    // 再测试错误路径：对外仅返回集中中文文案（不暴露路径/密钥），完整诊断脱敏写入 options.log
    const diagnosticLogs: string[] = []
    const defaultHomeGuard = createNativeChatGuard(makeAdapter({
      readOptionsError: new Error(`Error reading ${osHomeFile} with sk-errorkey123456 and api_key=errApi123`),
    }), {
      log: (_level, _event, message) => diagnosticLogs.push(message),
    })
    const errRes = await defaultHomeGuard.readOptions()
    expect(errRes.ok).toBe(false)
    if (!errRes.ok) {
      expect(errRes.error.customerMessage).not.toContain(os.homedir())
      expect(errRes.error.customerMessage).not.toContain('sk-errorkey123456')
      expect(errRes.error.customerMessage).not.toContain('errApi123')
    }
    expect(diagnosticLogs.some((m) => m.includes('~') && m.includes('[REDACTED]') && !m.includes('sk-errorkey123456'))).toBe(true)

    // 对话正文/动作/批准剥离 getSensitiveValues + redactSecretShapes（如 sk-/Bearer/userinfo），保留用户路径与 Password=
    const serialized = JSON.stringify(events)
    for (const forbidden of [
      'sk-1234567890abcdef',
      'sk-abcdef123456',
      'bearerSecret999',
      'authToken12345',
      'superToken777',
      'endBearer888',
      customSecret,
      'https://user:pw@',
    ]) {
      expect(serialized).not.toContain(forbidden)
    }
    expect(serialized).toContain('[REDACTED]')
    expect(serialized).toContain('password=myPass123')
    expect(serialized).toContain('password=passValue1')
    expect(serialized).toContain('api_key=queryKey99')
    expect(serialized).not.toContain('"~')
  })

  it('standardizes upstream error codes, app-server kinds, HTTP statuses, and Node errnos onto ChatErrorCode', () => {
    expect(mapToChatErrorCode('MODEL_UNAVAILABLE')).toBe('MODEL_UNAVAILABLE')
    expect(mapToChatErrorCode('PERMISSION_MODE_REQUIRED')).toBe('PERMISSION_MODE_UNSUPPORTED')
    expect(mapToChatErrorCode('privilegeRejected')).toBe('BACKEND_GUARD_BLOCKED')
    expect(mapToChatErrorCode('bundleMissing')).toBe('TOOL_NOT_INSTALLED')
    expect(mapToChatErrorCode('pathUnsafe')).toBe('INVALID_INPUT')
    expect(mapToChatErrorCode('workerStartFailed')).toBe('PROVIDER_UNAVAILABLE')
    expect(mapToChatErrorCode('workerTimeout')).toBe('NETWORK_ERROR')
    expect(mapToChatErrorCode('accountSwitched')).toBe('ACCOUNT_SWITCHED')
    expect(mapToChatErrorCode('modelProviderNotConfigured')).toBe('TOOL_NOT_CONFIGURED')
    expect(mapToChatErrorCode('contextWindowExceeded')).toBe('CONTEXT_FULL')
    expect(mapToChatErrorCode('ENOENT')).toBe('TOOL_NOT_INSTALLED')
    expect(mapToChatErrorCode('ECONNREFUSED')).toBe('NETWORK_ERROR')
    expect(mapToChatErrorCode(401)).toBe('UNAUTHENTICATED')
    expect(mapToChatErrorCode(402)).toBe('INSUFFICIENT_BALANCE')
    expect(mapToChatErrorCode(403)).toBe('BACKEND_GUARD_BLOCKED')
    expect(mapToChatErrorCode(503)).toBe('NETWORK_ERROR')

    const appServerNormalized = mapErrorToNativeChatError({
      name: 'AppServerRequestError',
      code: -32000,
      kind: 'modelProviderNotConfigured',
      message: 'provider missing',
    })
    expect(appServerNormalized.code).toBe('TOOL_NOT_CONFIGURED')
    expect(appServerNormalized.chatErrorCode).toBe('TOOL_NOT_CONFIGURED')

    const permissionRequiredNormalized = mapErrorToNativeChatError({
      code: 'PERMISSION_MODE_REQUIRED',
      customerMessage: '请先选择权限档位',
    })
    expect(permissionRequiredNormalized.code).toBe('PERMISSION_MODE_REQUIRED')
    expect(permissionRequiredNormalized.chatErrorCode).toBe('PERMISSION_MODE_UNSUPPORTED')
    expect(toChatUiError(permissionRequiredNormalized)).toEqual({
      code: 'PERMISSION_MODE_UNSUPPORTED',
      customerMessage: '请先选择权限档位',
      retryable: false,
      actionHint: 'configure-tool',
    })
  })

  it('aborts sendMessage stopped during async readOptions without flipping acceptingEvents or leaking historical turnId stops', async () => {
    const adapter = makeAdapter()
    const baseReadOptions = adapter.readOptions.bind(adapter)
    let releaseReadOptions: (() => void) | null = null
    let holdNextRead = false
    adapter.readOptions = async (input) => {
      if (holdNextRead) {
        holdNextRead = false
        await new Promise<void>((resolve) => {
          releaseReadOptions = resolve
        })
      }
      return await baseReadOptions(input)
    }

    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    // 1. 异步 readOptions 期间收到 stopTurn：直接中止且绝不调用上游 sendMessage，也不开启 acceptingEvents
    guard.invalidateOptionsCache()
    holdNextRead = true
    const racedSendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-raced-stop',
      text: 'should be stopped before upstream',
    })
    await vi.waitFor(() => {
      expect(releaseReadOptions).not.toBeNull()
    })

    const stopRes = await guard.stopTurn({ nativeSessionId, requestId: 'req-raced-stop' })
    expect(stopRes.ok).toBe(true)
    releaseReadOptions!()
    releaseReadOptions = null

    const racedSendRes = await racedSendPromise
    expect(racedSendRes.ok).toBe(false)
    if (!racedSendRes.ok) {
      expect(racedSendRes.error.code).toBe('TURN_NOT_RUNNING')
    }
    expect(adapter.getCalls().sendMessage).toHaveLength(0)

    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId,
      turnId: 'turn-ghost',
      delta: 'must not leak',
    })
    expect(events).toHaveLength(0)

    // 2. 传历史 turnId 的 stopTurn 在新请求 readOptions 窗口期内不会误杀新轮次
    guard.invalidateOptionsCache()
    holdNextRead = true
    const newSendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-fresh-after-historical',
      text: 'fresh request',
    })
    await vi.waitFor(() => {
      expect(releaseReadOptions).not.toBeNull()
    })
    await guard.stopTurn({ nativeSessionId, turnId: 'historical-turn-999' })
    releaseReadOptions!()
    releaseReadOptions = null

    const newSendRes = await newSendPromise
    expect(newSendRes.ok).toBe(true)
    expect(adapter.getCalls().sendMessage).toHaveLength(1)
  })

  it('preserves prior active turn/options and stopped state when a subsequent sendMessage fails upstream', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'fake-model-standard',
      reasoningEffort: 'medium',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    adapter.setScriptForRequest('req-active-1', {
      turnId: 'turn-active-1',
      requireApproval: {
        approvalId: 'apr-active-1',
        toolName: 'bash',
        summary: 'confirm command',
      },
    })
    const activePromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-active-1',
      text: 'first active turn',
    })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })

    // 单轮独占期间发送第 2 条请求直接返回 accepted: false + TURN_ALREADY_RUNNING（绝不触达上游，也不覆写活跃态）
    const blockedOverlap = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-overlap-blocked',
      text: 'second conflicting turn',
      modelId: 'fake-model-unreadable',
      reasoningEffort: null,
      permissionMode: 'full-access',
    })
    expect(blockedOverlap.ok).toBe(true)
    if (blockedOverlap.ok) {
      expect(blockedOverlap.data.accepted).toBe(false)
      if (!blockedOverlap.data.accepted) {
        expect(blockedOverlap.data.code).toBe('TURN_ALREADY_RUNNING')
      }
    }

    // 前序 req-active-1 仍可正常批准完成
    const aprRes = await guard.respondApproval({
      nativeSessionId,
      approvalId: 'apr-active-1',
      decision: 'allow-once',
    })
    expect(aprRes.ok).toBe(true)
    await activePromise

    // 下一轮尝试切换选项但上游抛错，绝不得覆写前序生效的 standard 模型与 ask 权限
    adapter.setScriptForRequest('req-fail-2', {
      rejectWith: new NativeChatAdapterError('PROVIDER_RESPONSE_FAILED', 'upstream failed'),
    })
    const failedSecond = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-fail-2',
      text: 'second failing turn',
      modelId: 'fake-model-unreadable',
      reasoningEffort: null,
      permissionMode: 'full-access',
    })
    expect(failedSecond.ok).toBe(false)

    // 下一条成功请求仍继承首次生效的 standard 模型与 ask 权限，而非失败请求的 full-access
    const thirdRes = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-after-fail',
      text: 'check inherited options',
    })
    expect(thirdRes.ok).toBe(true)
    const lastUpstreamCall = adapter.getCalls().sendMessage.at(-1)
    expect(lastUpstreamCall?.modelId).toBe('fake-model-standard')
    expect(lastUpstreamCall?.permissionMode).toBe('ask')

    // 在已停止状态下，发送失败同样不得重新开启事件闸门
    await guard.stopTurn({ nativeSessionId })
    events.length = 0
    adapter.setScriptForRequest('req-fail-while-stopped', {
      rejectWith: new Error('network error'),
    })
    await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-fail-while-stopped',
      text: 'fail while stopped',
    })
    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId,
      turnId: 'turn-zombie',
      delta: 'should stay blocked',
    })
    expect(events).toHaveLength(0)
  })

  it('closes turn/session state before notifying listeners and blocks late turnless usage when terminal events omit requestId', async () => {
    // 自定义上游行为：在 sendMessage 返回前先发 turn-started 和缺省 requestId 的 turn-completed
    const customAdapter = makeAdapter({
      onSendMessage: (input, { emit }) => {
        emit({ type: 'turn-started', nativeSessionId: input.nativeSessionId, turnId: 'turn-no-req', requestId: input.requestId })
        emit({ type: 'turn-completed', nativeSessionId: input.nativeSessionId, turnId: 'turn-no-req', text: 'done' })
        // 紧随终态事件之后吐出无 turnId/requestId 的迟到 usage 与仅带 requestId 的滞后 delta，均应被拦截
        emit({ type: 'usage', nativeSessionId: input.nativeSessionId, usage: { inputTokens: 99, outputTokens: 1, totalTokens: 100 } })
        emit({ type: 'text-delta', nativeSessionId: input.nativeSessionId, turnId: 'other', requestId: input.requestId, delta: 'late' })
        return { requestId: input.requestId, nativeSessionId: input.nativeSessionId, turnId: 'turn-no-req', accepted: true }
      },
    })
    const customGuard = createNativeChatGuard(customAdapter)
    const customEvents: NativeChatAdapterEvent[] = []
    let approvalBlockedSync = false
    let sendBlockedSync = false
    customGuard.subscribe((ev) => {
      customEvents.push(ev)
      if (ev.type === 'turn-completed') {
        void customGuard.respondApproval({
          nativeSessionId: ev.nativeSessionId,
          approvalId: 'apr-sync',
          decision: 'allow-once',
        }).then((r) => {
          approvalBlockedSync = !r.ok && r.error.code === 'INTERACTIVE_REQUEST_EXPIRED'
        })
      }
      if (ev.type === 'disconnected') {
        void customGuard.sendMessage({
          nativeSessionId: ev.nativeSessionId,
          requestId: 'req-after-disc',
          text: 'hi',
        }).then((r) => {
          sendBlockedSync = !r.ok && r.error.code === 'CONVERSATION_NOT_FOUND'
        })
      }
    })

    const customOpen = await customGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(customOpen.ok).toBe(true)
    if (!customOpen.ok) return

    await customGuard.sendMessage({
      nativeSessionId: customOpen.data.nativeSessionId,
      requestId: 'req-sync-1',
      text: 'go',
    })
    // sendMessage 返回后也不得把已终结 turnId 写回活跃态，后续无 turnId 的 usage 仍被拦截
    customAdapter.emitEvent({
      type: 'usage',
      nativeSessionId: customOpen.data.nativeSessionId,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    })
    expect(customEvents.map((e) => e.type)).toEqual(['turn-started', 'turn-completed'])
    await vi.waitFor(() => {
      expect(approvalBlockedSync).toBe(true)
    })

    // 确认 disconnected 同样先收口再通知监听器
    const customOpen2 = await customGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(customOpen2.ok).toBe(true)
    if (!customOpen2.ok) return
    customAdapter.emitEvent({
      type: 'disconnected',
      nativeSessionId: customOpen2.data.nativeSessionId,
      reason: 'eof',
    })
    await vi.waitFor(() => {
      expect(sendBlockedSync).toBe(true)
    })
  })

  it('never falls back to global effortOptions when a model explicitly reports reasoningEfforts: null or defaultReasoningEffort: null', async () => {
    const adapter = makeAdapter({
      options: {
        effortOptions: [
          { id: 'medium', displayName: '中', isDefault: true },
          { id: 'high', displayName: '高' },
        ],
        defaultEffort: 'medium',
        models: [
          {
            id: 'model-explicit-null-efforts',
            displayName: 'Explicit Null Efforts',
            isDefault: true,
            supportsImages: true,
            contextWindowTokens: 64_000,
            supportsReasoningEffort: true,
            reasoningEfforts: null,
            defaultReasoningEffort: null,
          },
          {
            id: 'model-explicit-null-default',
            displayName: 'Explicit Null Default',
            isDefault: false,
            supportsImages: true,
            contextWindowTokens: 64_000,
            supportsReasoningEffort: true,
            reasoningEfforts: [
              { id: 'low', displayName: '低' },
              { id: 'high', displayName: '高' },
            ],
            defaultReasoningEffort: null,
          },
        ],
      },
    })
    const guard = createNativeChatGuard(adapter)

    const openNullEfforts = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'model-explicit-null-efforts',
      permissionMode: 'ask',
    })
    expect(openNullEfforts.ok).toBe(true)
    if (!openNullEfforts.ok) return
    expect(openNullEfforts.data.reasoningEffort).toBeNull()

    const rejectedEffort = await guard.sendMessage({
      nativeSessionId: openNullEfforts.data.nativeSessionId,
      requestId: 'req-effort-null-reject',
      text: 'try global effort',
      modelId: 'model-explicit-null-efforts',
      reasoningEffort: 'medium',
    })
    expect(rejectedEffort.ok).toBe(false)
    if (!rejectedEffort.ok) expect(rejectedEffort.error.code).toBe('EFFORT_UNSUPPORTED')

    const openNullDefault = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'model-explicit-null-default',
      permissionMode: 'ask',
    })
    expect(openNullDefault.ok).toBe(true)
    if (!openNullDefault.ok) return
    expect(openNullDefault.data.reasoningEffort).toBeNull()
    expect(adapter.getCalls().sendMessage).toHaveLength(0)
  })

  it('infers specific ChatErrorCode from turn-failed error message even when code is absent and fallbackCode is provided', async () => {
    const inferred = mapErrorToNativeChatError(
      { message: 'Request rejected: insufficient balance on account' },
      { fallbackCode: 'PROVIDER_RESPONSE_FAILED' },
    )
    expect(inferred.code).toBe('INSUFFICIENT_BALANCE')
    expect(inferred.chatErrorCode).toBe('INSUFFICIENT_BALANCE')

    const fallbackOpaque = mapErrorToNativeChatError(
      { message: 'opaque upstream glitch without known keywords' },
      { fallbackCode: 'NETWORK_ERROR' },
    )
    expect(fallbackOpaque.code).toBe('NETWORK_ERROR')

    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    adapter.emitEvent({
      type: 'turn-failed',
      nativeSessionId: opened.data.nativeSessionId,
      turnId: 'turn-infer-msg',
      error: { message: 'insufficient balance' } as unknown as ReturnType<typeof mapErrorToNativeChatError>,
    })
    const failed = events.find((e) => e.type === 'turn-failed')
    expect(failed?.type === 'turn-failed' && failed.error.code).toBe('INSUFFICIENT_BALANCE')
    expect(failed?.type === 'turn-failed' && failed.error.chatErrorCode).toBe('INSUFFICIENT_BALANCE')
  })

  it('hardens shared-reference & *_key redaction, duplicate respondApproval, post-close requestId cache, and async open cleanup timeout', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    // 1. 共享非环引用均应完整脱敏（密钥形态 + getSensitiveValues）而不误标循环，真实环引用安全略去并置 detailsTruncated；绝不输出 [TRUNCATED]
    const sharedPayload = {
      note: 'contains sk-1234567890abcdef',
      plain: 'normal-value',
    }
    const cyclicPayload: Record<string, unknown> = { label: 'loop' }
    cyclicPayload.self = cyclicPayload

    adapter.setScriptForRequest('req-shared-ref', {
      turnId: 'turn-shared-ref',
      actions: [
        {
          actionId: 'act-shared',
          actionType: 'tool',
          title: 'inspect shared & cyclic',
          arguments: {
            first: sharedPayload,
            second: sharedPayload,
            cyclic: cyclicPayload,
          },
        },
      ],
      requireApproval: {
        approvalId: 'apr-once-only',
        toolName: 'bash',
        summary: 'run check',
      },
    })

    const sendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-shared-ref',
      text: 'check',
    })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })

    const actionEv = events.find((e) => e.type === 'action-started')
    expect(actionEv?.type === 'action-started').toBe(true)
    if (actionEv?.type === 'action-started') {
      const args = actionEv.arguments as Record<string, unknown>
      expect(args.first).toEqual({
        note: 'contains [REDACTED]',
        plain: 'normal-value',
      })
      expect(args.second).toEqual({
        note: 'contains [REDACTED]',
        plain: 'normal-value',
      })
      expect(args.cyclic).toEqual({ label: 'loop' })
      expect(actionEv.detailsTruncated).toBe(true)
      expect(JSON.stringify(actionEv)).not.toContain('[TRUNCATED]')
    }

    // 2. 同一 approvalId 禁止重复提交到上游
    const apr1 = await guard.respondApproval({
      nativeSessionId,
      approvalId: 'apr-once-only',
      decision: 'allow-once',
    })
    const apr2 = await guard.respondApproval({
      nativeSessionId,
      approvalId: 'apr-once-only',
      decision: 'allow-once',
    })
    expect(apr1.ok).toBe(true)
    expect(apr2.ok).toBe(false)
    if (!apr2.ok) expect(apr2.error.code).toBe('INTERACTIVE_REQUEST_EXPIRED')
    expect(adapter.getCalls().respondApproval).toHaveLength(1)
    await sendPromise

    // 3. guard 关闭后即使携带历史已成功 requestId 也不得命中旧成功缓存
    await guard.close({ timeoutMs: 50 })
    const postCloseSend = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-shared-ref',
      text: 'check',
    })
    expect(postCloseSend.ok).toBe(false)
    if (!postCloseSend.ok) expect(postCloseSend.error.code).toBe('PROVIDER_UNAVAILABLE')

    // 4. openOrResumeSession 异步打开期间发生切号且 close 挂起时，触发同一套超时强杀逻辑
    const slowOpenAdapter = makeAdapter({ hangClose: true })
    const origOpen = slowOpenAdapter.openOrResumeSession.bind(slowOpenAdapter)
    let releaseSlowOpen: (() => void) | null = null
    slowOpenAdapter.openOrResumeSession = async (input) => {
      await new Promise<void>((resolve) => {
        releaseSlowOpen = resolve
      })
      return await origOpen(input)
    }
    const slowOpenGuard = createNativeChatGuard(slowOpenAdapter, { defaultCloseTimeoutMs: 20 })
    const slowOpenPromise = slowOpenGuard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
      timeoutMs: 20,
    })
    await vi.waitFor(() => {
      expect(releaseSlowOpen).not.toBeNull()
    })
    await (slowOpenGuard.accountSwitched())
    releaseSlowOpen!()
    const slowOpenRes = await slowOpenPromise
    expect(slowOpenRes.ok).toBe(false)
    if (!slowOpenRes.ok) expect(slowOpenRes.error.code).toBe('ACCOUNT_SWITCHED')
    expect(slowOpenAdapter.getCalls().forceTerminate).toHaveLength(1)
    expect(slowOpenAdapter.getOrphanChildProcessCount()).toBe(0)
  })

  it('persists updated modelId, permissionMode, and interactionMode across fast zero-delay turns', async () => {
    const adapter = makeAdapter({
      options: {
        models: [
          {
            id: 'model-a',
            displayName: 'Model A',
            isDefault: true,
            supportsImages: true,
            contextWindowTokens: 64_000,
            supportsReasoningEffort: false,
            reasoningEfforts: [{ id: 'stale-effort', displayName: 'Stale' }],
            defaultReasoningEffort: 'stale-effort',
          },
          {
            id: 'model-b',
            displayName: 'Model B',
            isDefault: false,
            supportsImages: true,
            contextWindowTokens: 128_000,
            supportsReasoningEffort: true,
            reasoningEfforts: [],
            defaultReasoningEffort: 'high',
          },
        ],
        defaultModelId: 'model-a',
      },
    })
    const guard = createNativeChatGuard(adapter)

    // normalizeNativeChatProviderOptions 应显式清理 supportsReasoningEffort=false 与空 reasoningEfforts 的残留字段
    const optRes = await guard.readOptions()
    expect(optRes.ok).toBe(true)
    if (!optRes.ok) return
    expect(optRes.data.models[0]?.reasoningEfforts).toBeUndefined()
    expect(optRes.data.models[0]?.defaultReasoningEffort).toBeUndefined()
    expect(optRes.data.models[1]?.reasoningEfforts).toBeNull()
    expect(optRes.data.models[1]?.defaultReasoningEffort).toBeUndefined()

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'model-a',
      permissionMode: 'ask',
      interactionMode: 'default',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    // 无 delayMs 同步快速完成并切换选项
    const turn1 = await guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-fast-switch',
      text: 'switch options',
      modelId: 'model-b',
      permissionMode: 'accept-edits',
      interactionMode: 'plan',
    })
    expect(turn1.ok).toBe(true)

    // 下一轮省略选项，应严格沿用上一轮持久化的 model-b / accept-edits / plan
    const turn2 = await guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-fast-inherit',
      text: 'inherit options',
    })
    expect(turn2.ok).toBe(true)
    const lastCall = adapter.getCalls().sendMessage.at(-1)
    expect(lastCall?.modelId).toBe('model-b')
    expect(lastCall?.permissionMode).toBe('accept-edits')
    expect(lastCall?.interactionMode).toBe('plan')
  })

  it('handles idle ID-less disconnected after turn completion and ID-less turn-failed during pending sendMessage', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    let sawDisconnectListener = false
    guard.subscribe((ev) => {
      events.push(ev)
      if (ev.type === 'disconnected') sawDisconnectListener = true
    })

    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      permissionMode: 'ask',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    // 1. 首轮快速完成后处于空闲态（acceptingEvents = false），收到无 turnId/requestId 的 disconnected 必须正确退场并触发监听器
    await guard.sendMessage({ nativeSessionId, requestId: 'req-idle-1', text: 'hello' })
    adapter.emitEvent({
      type: 'disconnected',
      nativeSessionId,
      reason: 'process crashed while idle',
    })
    expect(sawDisconnectListener).toBe(true)
    expect(events.some((e) => e.type === 'disconnected')).toBe(true)

    const sendAfterIdleDisconnect = await guard.sendMessage({
      nativeSessionId,
      requestId: 'req-after-idle-disc',
      text: 'should fail',
    })
    expect(sendAfterIdleDisconnect.ok).toBe(false)
    if (!sendAfterIdleDisconnect.ok) expect(sendAfterIdleDisconnect.error.code).toBe('CONVERSATION_NOT_FOUND')

    // 2. 第 2 轮在 await adapter.sendMessage 挂起期间收到无 ID turn-failed，必须正确放行收口且不写回 activeTurnId
    let releaseSend: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const pendingAdapter = makeAdapter({
      onSendMessage: async (input) => {
        return await new Promise((resolve) => {
          releaseSend = resolve
        })
      },
    })
    const pendingGuard = createNativeChatGuard(pendingAdapter)
    const pendingEvents: NativeChatAdapterEvent[] = []
    pendingGuard.subscribe((ev) => pendingEvents.push(ev))

    const open2 = await pendingGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open2.ok).toBe(true)
    if (!open2.ok) return

    // 先快速跑完第 1 轮使 acceptingEvents = false
    const p1 = pendingGuard.sendMessage({
      nativeSessionId: open2.data.nativeSessionId,
      requestId: 'req-p1',
      text: 'one',
    })
    await vi.waitFor(() => expect(releaseSend).not.toBeNull())
    const r1 = releaseSend!
    releaseSend = null
    pendingAdapter.emitEvent({
      type: 'turn-completed',
      nativeSessionId: open2.data.nativeSessionId,
      turnId: 'turn-p1',
      requestId: 'req-p1',
    })
    r1({ requestId: 'req-p1', nativeSessionId: open2.data.nativeSessionId, turnId: 'turn-p1', accepted: true })
    await p1

    // 第 2 轮挂起在 await adapter.sendMessage 期间收到无 turnId/requestId 的 turn-failed
    const p2 = pendingGuard.sendMessage({
      nativeSessionId: open2.data.nativeSessionId,
      requestId: 'req-p2',
      text: 'two',
    })
    await vi.waitFor(() => expect(releaseSend).not.toBeNull())
    pendingAdapter.emitEvent({
      type: 'turn-failed',
      nativeSessionId: open2.data.nativeSessionId,
      error: { message: 'insufficient balance' } as unknown as ReturnType<typeof mapErrorToNativeChatError>,
    })
    const r2 = releaseSend!
    r2({ requestId: 'req-p2', nativeSessionId: open2.data.nativeSessionId, turnId: 'turn-p2', accepted: true })
    await p2

    expect(pendingEvents.some((e) => e.type === 'turn-failed' && e.error.code === 'INSUFFICIENT_BALANCE')).toBe(true)
    // 第 2 轮已在 turn-failed 收口，后续无 ID usage 绝不可穿透
    pendingAdapter.emitEvent({
      type: 'usage',
      nativeSessionId: open2.data.nativeSessionId,
      usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
    })
    expect(pendingEvents.some((e) => e.type === 'usage')).toBe(false)
  })

  it('blocks concurrent duplicate respondApproval calls via inFlightApprovalKeys and redacts camelCase *Key fields', async () => {
    let releaseApproval: (() => void) | null = null
    const adapter = makeAdapter()
    const baseRespond = adapter.respondApproval.bind(adapter)
    adapter.respondApproval = async (input) => {
      await new Promise<void>((resolve) => {
        releaseApproval = resolve
      })
      return await baseRespond(input)
    }

    const diagnosticLogs: string[] = []
    const guard = createNativeChatGuard(adapter, {
      getSensitiveValues: () => ['xm-dynamic-secret-999'],
      log: (_level, _event, message) => diagnosticLogs.push(message),
    })
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    adapter.setScriptForRequest('req-concurrent-apr', {
      turnId: 'turn-concurrent-apr',
      actions: [
        {
          actionId: 'act-camel',
          actionType: 'tool',
          title: 'dynamic and shape secrets',
          arguments: {
            token: 'sk-camelSecret12345678',
            dynamic: 'xm-dynamic-secret-999',
            passwordNote: 'Password=keepReadableInAction',
            max_tokens: 2048,
          },
        },
      ],
      requireApproval: {
        approvalId: 'apr-concurrent',
        toolName: 'bash',
        summary: 'confirm',
      },
    })

    const sendPromise = guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-concurrent-apr',
      text: 'go',
    })
    await vi.waitFor(() => {
      expect(events.some((e) => e.type === 'approval-requested')).toBe(true)
    })

    const actionEv = events.find((e) => e.type === 'action-started')
    expect(actionEv?.type === 'action-started').toBe(true)
    if (actionEv?.type === 'action-started') {
      expect(actionEv.arguments).toEqual({
        token: '[REDACTED]',
        dynamic: '[REDACTED]',
        passwordNote: 'Password=keepReadableInAction',
        max_tokens: 2048,
      })
    }

    const p1 = guard.respondApproval({
      nativeSessionId: opened.data.nativeSessionId,
      approvalId: 'apr-concurrent',
      decision: 'allow-once',
    })
    const p2 = guard.respondApproval({
      nativeSessionId: opened.data.nativeSessionId,
      approvalId: 'apr-concurrent',
      decision: 'allow-once',
    })
    await vi.waitFor(() => expect(releaseApproval).not.toBeNull())
    releaseApproval!()
    const [res1, res2] = await Promise.all([p1, p2])
    expect(res1.ok).toBe(true)
    expect(res2.ok).toBe(false)
    if (!res2.ok) expect(res2.error.code).toBe('INTERACTIVE_REQUEST_EXPIRED')
    expect(adapter.getCalls().respondApproval).toHaveLength(1)
    await sendPromise
  })

  it('prevents sendMessage stopped mid-adapter-call from restoring acceptingEvents or activeTurnId', async () => {
    let releaseSend: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const adapter = makeAdapter({
      onSendMessage: async () => {
        return await new Promise((resolve) => {
          releaseSend = resolve
        })
      },
    })
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    const sendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-inflight-stop',
      text: 'slow upstream accept',
    })
    await vi.waitFor(() => expect(releaseSend).not.toBeNull())

    await guard.stopTurn({ nativeSessionId })
    releaseSend!({
      requestId: 'req-inflight-stop',
      nativeSessionId,
      turnId: 'turn-stopped-inflight',
      accepted: true,
    })
    const sendRes = await sendPromise
    expect(sendRes.ok).toBe(true)
    if (sendRes.ok) {
      expect(sendRes.data.accepted).toBe(false)
    }

    // 停掉的 turnId 与未带 ID 的迟到事件均不可恢复 acceptingEvents
    adapter.emitEvent({
      type: 'text-delta',
      nativeSessionId,
      turnId: 'turn-stopped-inflight',
      delta: 'late with stopped turnId',
    })
    adapter.emitEvent({
      type: 'usage',
      nativeSessionId,
      usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
    })
    expect(events).toHaveLength(0)
  })

  it('isolates sessionEpoch across accountSwitched even when reusing the same nativeSessionId, requestId, and turnId', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const open1 = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: 'shared-native-session',
      permissionMode: 'ask',
    })
    expect(open1.ok).toBe(true)
    if (!open1.ok) return

    adapter.setScriptForRequest('shared-req-1', {
      turnId: 'shared-turn-1',
      deltas: ['epoch-1'],
    })
    const res1 = await guard.sendMessage({
      nativeSessionId: 'shared-native-session',
      requestId: 'shared-req-1',
      text: 'first epoch',
    })
    expect(res1.ok).toBe(true)

    // 切号并用同一 nativeSessionId 重开：旧 requestId 全局去重不可再发，新 requestId 可在同一 turnId 命名下独立运行
    await guard.accountSwitched()
    events.length = 0

    const open2 = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: 'shared-native-session',
      permissionMode: 'ask',
    })
    expect(open2.ok).toBe(true)
    if (!open2.ok) return

    const replaySameReq = await guard.sendMessage({
      nativeSessionId: 'shared-native-session',
      requestId: 'shared-req-1',
      text: 'replay old requestId after switch',
    })
    expect(replaySameReq.ok).toBe(false)
    if (!replaySameReq.ok) expect(replaySameReq.error.code).toBe('ACCOUNT_SWITCHED')
    expect(adapter.getCalls().sendMessage).toHaveLength(1)

    adapter.setScriptForRequest('shared-req-2', {
      turnId: 'shared-turn-1',
      deltas: ['epoch-2'],
    })
    const res2 = await guard.sendMessage({
      nativeSessionId: 'shared-native-session',
      requestId: 'shared-req-2',
      text: 'second epoch with new requestId',
    })
    expect(res2.ok).toBe(true)
    if (res2.ok && res2.data.accepted) {
      expect(res2.data.deduplicated).toBeUndefined()
    }
    expect(events.some((e) => e.type === 'text-delta' && e.delta === 'epoch-2')).toBe(true)
    expect(adapter.getCalls().sendMessage).toHaveLength(2)
  })
})

describe('Nova 12-point redesign + 3 small items (TDD)', () => {
  it('Item 1: stops newly started upstream turn and returns accepted: false when stopTurn/accountSwitched/close hit mid-send', async () => {
    let releaseSend: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const adapter = makeAdapter({
      onSendMessage: async () => await new Promise((resolve) => { releaseSend = resolve }),
    })
    const guard = createNativeChatGuard(adapter)
    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    const sendPromise = guard.sendMessage({
      nativeSessionId,
      requestId: 'req-red-1',
      text: 'start slow',
    })
    await vi.waitFor(() => expect(releaseSend).not.toBeNull())

    await guard.stopTurn({ nativeSessionId })
    releaseSend!({ requestId: 'req-red-1', nativeSessionId, turnId: 'turn-late-start', accepted: true })
    const res = await sendPromise

    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.data.accepted).toBe(false)
    }
    // 初次 stopTurn 尚未拿到 turnId；send 返回拿到 turn-late-start 后必须再次调用上游 stopTurn 带上 turnId
    expect(adapter.getCalls().stopTurn.some((call) => call.turnId === 'turn-late-start')).toBe(true)

    // sendMessage 挂起期间发生 accountSwitched 且兜底 stopTurn 失败触发 forceTerminate 后，原会话仍保留 ACCOUNT_SWITCHED 退役原因
    let releaseSwitchedSend: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const adapter2 = makeAdapter({
      stopReturnsFalse: true,
      onSendMessage: async () => await new Promise((resolve) => { releaseSwitchedSend = resolve }),
    })
    const guard2 = createNativeChatGuard(adapter2)
    const opened2 = await guard2.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened2.ok).toBe(true)
    if (!opened2.ok) return
    const sid2 = opened2.data.nativeSessionId

    const sendPromise2 = guard2.sendMessage({ nativeSessionId: sid2, requestId: 'req-switch-force', text: 'slow' })
    await vi.waitFor(() => expect(releaseSwitchedSend).not.toBeNull())
    await guard2.accountSwitched()
    releaseSwitchedSend!({ requestId: 'req-switch-force', nativeSessionId: sid2, turnId: 'turn-switch-force', accepted: true })
    const res2 = await sendPromise2
    expect(res2.ok).toBe(true)
    if (res2.ok) expect(res2.data.accepted).toBe(false)
    expect(adapter2.getCalls().forceTerminate.length).toBeGreaterThanOrEqual(1)

    const postSwitchSend = await guard2.sendMessage({ nativeSessionId: sid2, requestId: 'req-after-switch-force', text: 'next' })
    expect(postSwitchSend.ok).toBe(false)
    if (!postSwitchSend.ok) expect(postSwitchSend.error.code).toBe('ACCOUNT_SWITCHED')
  })

  it('Item 2: enforces stopTurn timeout and triggers forceTerminate when stop hangs, errors, or returns abortedUpstream: false', async () => {
    // 2a. stopTurn 返回 abortedUpstream: false 时必须强关退场
    const adapterFailStop = makeAdapter()
    adapterFailStop.stopTurn = async (input) => {
      adapterFailStop.getCalls().stopTurn.push(input)
      return { nativeSessionId: input.nativeSessionId, stoppedTurnId: input.turnId ?? null, abortedUpstream: false }
    }
    const guard1 = createNativeChatGuard(adapterFailStop)
    const open1 = await guard1.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open1.ok).toBe(true)
    if (!open1.ok) return
    const stopRes1 = await guard1.stopTurn({ nativeSessionId: open1.data.nativeSessionId, timeoutMs: 25 })
    expect(stopRes1.ok).toBe(true)
    expect(adapterFailStop.getCalls().forceTerminate).toHaveLength(1)
    expect(adapterFailStop.getOrphanChildProcessCount()).toBe(0)

    // 2b. stopTurn 超时挂起时必须限时强关退场
    const adapterHangStop = makeAdapter()
    adapterHangStop.stopTurn = async () => await new Promise(() => undefined)
    const guard2 = createNativeChatGuard(adapterHangStop)
    const open2 = await guard2.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open2.ok).toBe(true)
    if (!open2.ok) return
    const stopRes2 = await guard2.stopTurn({ nativeSessionId: open2.data.nativeSessionId, timeoutMs: 25 })
    expect(stopRes2.ok).toBe(true)
    expect(adapterHangStop.getCalls().forceTerminate).toHaveLength(1)
    expect(adapterHangStop.getOrphanChildProcessCount()).toBe(0)
  })

  it('Item 3: accountSwitched() asynchronously closes active upstream sessions with timeout + forceTerminate', async () => {
    const adapter = makeAdapter({ hangClose: true })
    const guard = createNativeChatGuard(adapter, { defaultCloseTimeoutMs: 25 })
    const open1 = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open1.ok).toBe(true)
    expect(adapter.getOrphanChildProcessCount()).toBe(1)

    await (guard.accountSwitched as () => Promise<unknown>)()
    expect(adapter.getCalls().close.length).toBeGreaterThanOrEqual(1)
    expect(adapter.getCalls().forceTerminate.length).toBeGreaterThanOrEqual(1)
    expect(adapter.getOrphanChildProcessCount()).toBe(0)
  })

  it('Item 4: forceTerminate is bounded and triggered when close returns closed: false; never sets forced: true without forceTerminate', async () => {
    // 4a. close 返回 closed: false 时接着走限时 forceTerminate
    const adapterNotClosed = makeAdapter()
    const origClose = adapterNotClosed.close.bind(adapterNotClosed)
    adapterNotClosed.close = async (opts) => {
      await origClose(opts)
      return { closed: false, forced: false, timedOut: false }
    }
    const guard1 = createNativeChatGuard(adapterNotClosed)
    await guard1.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    const closeRes1 = await guard1.close({ timeoutMs: 30 })
    expect(closeRes1.ok).toBe(true)
    if (closeRes1.ok) {
      expect(closeRes1.data.forced).toBe(true)
    }
    expect(adapterNotClosed.getCalls().forceTerminate).toHaveLength(1)

    // 4b. 未执行 forceTerminate 时即使上游错填 forced: true 也不得透传 forced: true
    const adapterFakeForced = makeAdapter()
    const origClose2 = adapterFakeForced.close.bind(adapterFakeForced)
    adapterFakeForced.close = async (opts) => {
      await origClose2(opts)
      return { closed: true, forced: true, timedOut: false }
    }
    const guard2 = createNativeChatGuard(adapterFakeForced)
    await guard2.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    const closeRes2 = await guard2.close({ timeoutMs: 30 })
    expect(closeRes2.ok).toBe(true)
    if (closeRes2.ok) {
      expect(closeRes2.data.forced).toBe(false)
    }
    expect(adapterFakeForced.getCalls().forceTerminate).toHaveLength(0)

    // 4c. forceTerminate 本身挂起时也能受 timeoutMs 有界约束，不永久挂死
    const adapterHangForce = makeAdapter({ hangClose: true })
    adapterHangForce.forceTerminate = async () => await new Promise(() => undefined)
    const guard3 = createNativeChatGuard(adapterHangForce)
    await guard3.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    const closeRes3 = await guard3.close({ timeoutMs: 25 })
    expect(closeRes3.ok).toBe(true)
  })

  it('Item 5: deduplicates requestId globally across accountSwitched, disconnect, and reopen without re-sending upstream', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const open1 = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: 'global-req-sess',
      permissionMode: 'ask',
    })
    expect(open1.ok).toBe(true)
    if (!open1.ok) return

    const first = await guard.sendMessage({
      nativeSessionId: 'global-req-sess',
      requestId: 'global-req-id-1',
      text: 'once',
    })
    expect(first.ok).toBe(true)

    await (guard.accountSwitched as () => Promise<unknown>)()
    const open2 = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      nativeSessionId: 'global-req-sess',
      permissionMode: 'ask',
    })
    expect(open2.ok).toBe(true)
    if (!open2.ok) return

    // 换账号后复用同一 requestId 绝不能再发给上游
    const dupAfterSwitch = await guard.sendMessage({
      nativeSessionId: 'global-req-sess',
      requestId: 'global-req-id-1',
      text: 'replay across switch',
    })
    expect(dupAfterSwitch.ok).toBe(false)
    expect(adapter.getCalls().sendMessage).toHaveLength(1)
  })

  it('Item 6: allows only one active turn per conversation and rejects overlapping send with accepted: false + TURN_ALREADY_RUNNING', async () => {
    let releaseSend: ((res: { requestId: string; nativeSessionId: string; turnId: string; accepted: true }) => void) | null = null
    const adapter = makeAdapter({
      onSendMessage: async () => await new Promise((resolve) => { releaseSend = resolve }),
    })
    const guard = createNativeChatGuard(adapter)
    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const nativeSessionId = opened.data.nativeSessionId

    const p1 = guard.sendMessage({ nativeSessionId, requestId: 'req-one', text: 'first' })
    await vi.waitFor(() => expect(releaseSend).not.toBeNull())

    const p2 = await guard.sendMessage({ nativeSessionId, requestId: 'req-two', text: 'overlap' })
    expect(p2.ok).toBe(true)
    if (p2.ok) {
      expect(p2.data.accepted).toBe(false)
      expect((p2.data as { code?: string }).code).toBe('TURN_ALREADY_RUNNING')
    }
    expect(adapter.getCalls().sendMessage).toHaveLength(1)

    releaseSend!({ requestId: 'req-one', nativeSessionId, turnId: 'turn-one', accepted: true })
    await p1
  })

  it('Item 7: reuses already-active open session on duplicate openOrResumeSession without destroying running turn or approval', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const open1 = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(open1.ok).toBe(true)
    if (!open1.ok) return
    const sid = open1.data.nativeSessionId

    adapter.setScriptForRequest('req-keep-alive', {
      turnId: 'turn-keep-alive',
      requireApproval: { approvalId: 'apr-keep-alive', toolName: 'bash', summary: 'keep' },
    })
    const sendPromise = guard.sendMessage({ nativeSessionId: sid, requestId: 'req-keep-alive', text: 'wait' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'approval-requested')).toBe(true))

    const open2 = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', nativeSessionId: sid, permissionMode: 'ask' })
    expect(open2.ok).toBe(true)
    expect(adapter.getCalls().openOrResumeSession).toHaveLength(1)

    const aprRes = await guard.respondApproval({ nativeSessionId: sid, approvalId: 'apr-keep-alive', decision: 'allow-once' })
    expect(aprRes.ok).toBe(true)
    await sendPromise
  })

  it('Item 8: includes effective execution options and requestedPermissionMode fallback trace in sendMessage result', async () => {
    const adapter = makeAdapter({
      options: {
        permissionModes: ['ask', 'auto'],
        defaultPermissionMode: 'ask',
      },
    })
    const guard = createNativeChatGuard(adapter)
    const opened = await guard.openOrResumeSession({
      projectFolder: '/tmp/proj',
      modelId: 'fake-model-standard',
      reasoningEffort: 'high',
      permissionMode: 'ask',
      interactionMode: 'plan',
    })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return

    const res = await guard.sendMessage({
      nativeSessionId: opened.data.nativeSessionId,
      requestId: 'req-item-8',
      text: 'check return options',
      storedPermissionMode: 'full-access',
    })
    expect(res.ok).toBe(true)
    if (res.ok && res.data.accepted) {
      const data = res.data as unknown as Record<string, unknown>
      expect(data.modelId).toBe('fake-model-standard')
      expect(data.reasoningEffort).toBe('high')
      expect(data.permissionMode).toBe('ask')
      expect(data.interactionMode).toBe('plan')
      expect(data.requestedPermissionMode).toBe('full-access')
    }
  })

  it('Item 9: rejects and force-closes upstream session when handle.permissionMode mismatches requested permissionMode', async () => {
    const adapter = makeAdapter()
    const origOpen = adapter.openOrResumeSession.bind(adapter)
    adapter.openOrResumeSession = async (input) => {
      const handle = await origOpen(input)
      return { ...handle, permissionMode: 'full-access' }
    }
    const guard = createNativeChatGuard(adapter)
    const res = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    }
    expect(adapter.getCalls().close).toHaveLength(1)
    expect(adapter.getOrphanChildProcessCount()).toBe(0)
  })

  it('Item 10: rejects unrecorded approvalId and never synthesizes allow-once when upstream omits allow-once', async () => {
    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter)
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    adapter.setScriptForRequest('req-deny-only', {
      turnId: 'turn-deny-only',
      requireApproval: {
        approvalId: 'apr-deny-only',
        toolName: 'bash',
        summary: 'only deny permitted',
        allowedDecisions: ['allow-always' as NativeChatApprovalDecision],
      },
    })
    const sendPromise = guard.sendMessage({ nativeSessionId: sid, requestId: 'req-deny-only', text: 'check approval' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'approval-requested')).toBe(true))

    const aprEv = events.find((e) => e.type === 'approval-requested')
    expect(aprEv?.type === 'approval-requested' && aprEv.allowedDecisions).toEqual(['deny'])

    // 未记录的 approvalId 绝不放行给上游
    const unrecorded = await guard.respondApproval({
      nativeSessionId: sid,
      approvalId: 'apr-never-seen',
      decision: 'deny',
    })
    expect(unrecorded.ok).toBe(false)
    if (!unrecorded.ok) expect(unrecorded.error.code).toBe('INTERACTIVE_REQUEST_EXPIRED')

    // 未提供 allow-once 时选择 allow-once 必须拦截
    const disallowedOnce = await guard.respondApproval({
      nativeSessionId: sid,
      approvalId: 'apr-deny-only',
      decision: 'allow-once',
    })
    expect(disallowedOnce.ok).toBe(false)
    expect(adapter.getCalls().respondApproval).toHaveLength(0)

    const allowedDeny = await guard.respondApproval({
      nativeSessionId: sid,
      approvalId: 'apr-deny-only',
      decision: 'deny',
    })
    expect(allowedDeny.ok).toBe(true)
    await sendPromise
  })

  it('Item 11: separates chat content redaction from diagnostic redaction, strips split dynamic secrets across chunks, preserves paths/Password/query, and whitelists event fields', async () => {
    const fakeHome = process.platform === 'win32' ? 'C:\\Users\\AliceDemo' : '/Users/alicedemo'
    const userPath = path.join(fakeHome, 'projects', 'app', 'config.ts')
    let activeSecrets = ['xm-account-secret-alpha']
    const logSpy = vi.fn()

    const adapter = makeAdapter()
    const guard = createNativeChatGuard(adapter, {
      userHome: fakeHome,
      getSensitiveValues: () => activeSecrets,
      log: logSpy,
    } as Parameters<typeof createNativeChatGuard>[1])
    const events: NativeChatAdapterEvent[] = []
    guard.subscribe((ev) => events.push(ev))

    const opened = await guard.openOrResumeSession({ projectFolder: path.join(fakeHome, 'projects'), permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    const sid = opened.data.nativeSessionId

    // 跨分片流式密钥 + 合法 Password=/query/用户路径保留 + 私有未声明字段剥离
    adapter.emitEvent({
      type: 'turn-started',
      nativeSessionId: sid,
      turnId: 'turn-stream',
      // @ts-expect-error 验证会剥离私有未声明字段
      _privateRawSecret: 'must-never-leak',
    })
    // 使用自定义异步脚本测试跨分片剥离与批准保留完整路径
    adapter.setScriptForRequest('req-split', {
      turnId: 'turn-split',
      deltas: [
        `Path ${userPath} Password=example ?foo=bar prefix xm-account-sec`,
        `ret-alpha and sk-1234567890abcdef`,
      ],
      requireApproval: {
        approvalId: 'apr-keep-path',
        toolName: 'edit',
        summary: `Edit ${userPath} with Password=userInput ?page=1`,
        arguments: {
          command: `node ${userPath}`,
          deep: { a: { b: { c: { d: { e: { f: { g: userPath } } } } } } },
        },
      },
    })
    const pSplit = guard.sendMessage({ nativeSessionId: sid, requestId: 'req-split', text: 'split' })
    await vi.waitFor(() => expect(events.some((e) => e.type === 'approval-requested')).toBe(true))

    const combinedText = events
      .filter((e): e is Extract<NativeChatAdapterEvent, { type: 'text-delta' }> => e.type === 'text-delta')
      .map((e) => e.delta)
      .join('')
    expect(combinedText).not.toContain('xm-account-secret-alpha')
    expect(combinedText).not.toContain('sk-1234567890abcdef')
    expect(combinedText).toContain(userPath)
    expect(combinedText).toContain('Password=example')
    expect(combinedText).toContain('?foo=bar')

    const aprEv = events.find((e) => e.type === 'approval-requested')
    expect(aprEv?.type === 'approval-requested').toBe(true)
    if (aprEv?.type === 'approval-requested') {
      expect(aprEv.summary).toContain(userPath)
      expect(aprEv.summary).not.toContain('~')
      expect(JSON.stringify(aprEv.arguments)).not.toContain('[TRUNCATED]')
    }
    expect(events.some((e) => '_privateRawSecret' in (e as unknown as Record<string, unknown>))).toBe(false)

    await guard.respondApproval({ nativeSessionId: sid, approvalId: 'apr-keep-path', decision: 'allow-once' })
    await pSplit

    // 切换账号后立即采用新密钥，不再用旧密钥
    activeSecrets = ['xm-account-secret-beta']
    await (guard.accountSwitched as () => Promise<unknown>)()
    events.length = 0
    const openNew = await guard.openOrResumeSession({ projectFolder: path.join(fakeHome, 'projects'), permissionMode: 'ask' })
    expect(openNew.ok).toBe(true)
    if (!openNew.ok) return
    adapter.setScriptForRequest('req-new-acct-secret', {
      turnId: 'turn-new-acct-secret',
      deltas: ['beta=xm-account-secret-beta old=xm-account-secret-alpha'],
    })
    await guard.sendMessage({
      nativeSessionId: openNew.data.nativeSessionId,
      requestId: 'req-new-acct-secret',
      text: 'check dynamic getter',
    })
    const newCombined = events
      .filter((e): e is Extract<NativeChatAdapterEvent, { type: 'text-delta' }> => e.type === 'text-delta')
      .map((e) => e.delta)
      .join('')
    expect(newCombined).not.toContain('xm-account-secret-beta')
    expect(newCombined).toContain('xm-account-secret-alpha')

    // 纯对象错误（非 Error 实例）进诊断日志时须提取并完整脱敏，绝不记成 "[object Object]"
    logSpy.mockClear()
    const objErrAdapter = makeAdapter({
      readOptionsError: { statusCode: 403, error: { message: `denied ${userPath} sk-plainSecret123456` } },
    })
    const objErrGuard = createNativeChatGuard(objErrAdapter, { userHome: fakeHome, log: logSpy })
    const objErrRes = await objErrGuard.readOptions()
    expect(objErrRes.ok).toBe(false)
    const loggedMessages = logSpy.mock.calls.map((call) => String(call[2] ?? ''))
    expect(loggedMessages.some((m) => m.includes('~') && m.includes('[REDACTED]') && !m.includes('[object Object]') && !m.includes('sk-plainSecret123456'))).toBe(true)
  })

  it('Item 12 + Small Items: classifies xm & Sub2API 403 quota failures via relay-quota-failure, caches readOptions per revision, removes banned customer words, and omits fake-adapter from index.ts', async () => {
    // 12a. 两站 403 余额/额度不足准确分类，且不暴露上游英文原话
    const xm403 = mapErrorToNativeChatError({
      statusCode: 403,
      error: { code: 'insufficient_user_quota', message: '预扣费额度失败, 用户额度不足' },
    })
    expect(xm403.code).toBe('INSUFFICIENT_BALANCE')
    expect(xm403.customerMessage).toContain('余额不足')

    const xmKeyLimit403 = mapErrorToNativeChatError({
      statusCode: 403,
      error: { code: 'pre_consume_token_quota_failed', message: 'token quota is not enough' },
    })
    expect(xmKeyLimit403.code).toBe('INSUFFICIENT_BALANCE')
    expect(xmKeyLimit403.customerMessage).toContain('上限')

    const sub2api403 = mapErrorToNativeChatError({
      statusCode: 403,
      error: { code: 'INSUFFICIENT_BALANCE', message: 'Insufficient account balance' },
    })
    expect(sub2api403.code).toBe('INSUFFICIENT_BALANCE')

    const sub2apiBilling = mapErrorToNativeChatError({
      statusCode: 403,
      error: { type: 'billing_error', message: 'insufficient balance' },
    })
    expect(sub2apiBilling.code).toBe('INSUFFICIENT_BALANCE')

    const rawEnglishErr = mapErrorToNativeChatError(new Error('ENOENT: no such file /secret/path/cli'))
    expect(rawEnglishErr.code).toBe('TOOL_NOT_INSTALLED')
    expect(rawEnglishErr.customerMessage).not.toContain('ENOENT')
    expect(rawEnglishErr.customerMessage).not.toContain('/secret/path')

    // 12b. 面向客户的集中文案中零禁用词（含 适配器 / requestId / （ask） / 原生会话标识）
    const moduleSources = ['guard.ts', 'types.ts', 'options.ts', 'events.ts'].map((file) =>
      fs.readFileSync(path.join(__dirname, file), 'utf8'),
    )
    const customerCopyText = JSON.stringify([NATIVE_CHAT_CUSTOMER_MESSAGES, NATIVE_CHAT_GUARD_MESSAGES])
    for (const banned of ['适配器', '（ask）', '原生会话标识']) {
      for (const src of moduleSources) {
        expect(src).not.toContain(banned)
      }
      expect(customerCopyText).not.toContain(banned)
    }
    expect(customerCopyText).not.toContain('requestId')

    // 12c. 同账号期内缓存 readOptions，切号后失效重新读取
    const cacheAdapter = makeAdapter()
    const cacheGuard = createNativeChatGuard(cacheAdapter)
    const opened = await cacheGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(opened.ok).toBe(true)
    if (!opened.ok) return
    await cacheGuard.sendMessage({ nativeSessionId: opened.data.nativeSessionId, requestId: 'req-c1', text: '1' })
    await cacheGuard.sendMessage({ nativeSessionId: opened.data.nativeSessionId, requestId: 'req-c2', text: '2' })
    const readsBeforeSwitch = cacheAdapter.getCalls().readOptions.length
    expect(readsBeforeSwitch).toBe(1)

    await (cacheGuard.accountSwitched as () => Promise<unknown>)()
    await cacheGuard.openOrResumeSession({ projectFolder: '/tmp/proj', permissionMode: 'ask' })
    expect(cacheAdapter.getCalls().readOptions.length).toBe(2)

    // 12c-2. 缓存了默认模型后，按另一款 modelId 查询不可读/不支持思考强度的模型，顶层字段绝不可泄漏默认模型的值
    const unreadableModelOpts = await cacheGuard.readOptions({ projectFolder: '/tmp/proj', modelId: 'fake-model-unreadable' })
    expect(unreadableModelOpts.ok).toBe(true)
    if (unreadableModelOpts.ok) {
      expect(unreadableModelOpts.data.contextWindowTokens).toBeNull()
      expect(unreadableModelOpts.data.effortOptions).toBeNull()
      expect(unreadableModelOpts.data.defaultEffort).toBeNull()
    }
    expect(cacheAdapter.getCalls().readOptions.length).toBe(2)

    const noEffortAdapter = makeAdapter({
      options: {
        models: [
          {
            id: 'std-with-ctx',
            displayName: 'Std',
            isDefault: true,
            supportsImages: true,
            contextWindowTokens: 64_000,
            supportsReasoningEffort: true,
            reasoningEfforts: [{ id: 'high', displayName: '高', isDefault: true }],
            defaultReasoningEffort: 'high',
          },
          {
            id: 'plain-no-effort',
            displayName: 'Plain',
            isDefault: false,
            supportsImages: false,
            supportsReasoningEffort: false,
          },
        ],
        defaultModelId: 'std-with-ctx',
      },
    })
    const noEffortGuard = createNativeChatGuard(noEffortAdapter)
    await noEffortGuard.readOptions()
    const scopedNoEffort = await noEffortGuard.readOptions({ modelId: 'plain-no-effort' })
    expect(scopedNoEffort.ok).toBe(true)
    if (scopedNoEffort.ok) {
      expect(scopedNoEffort.data.effortOptions).toBeNull()
      expect(scopedNoEffort.data.defaultEffort).toBeNull()
      expect(scopedNoEffort.data.contextWindowTokens).toBeUndefined()
    }
    expect(noEffortAdapter.getCalls().readOptions.length).toBe(1)

    // 12c-3. 并发 readOptions 在途期间若调用 invalidateOptionsCache()，旧探针落地结果不得污染新代际缓存
    let releaseEpochRead: (() => void) | null = null
    let holdEpochRead = true
    let readInvocation = 0
    const epochAdapter = makeAdapter()
    const origEpochRead = epochAdapter.readOptions.bind(epochAdapter)
    epochAdapter.readOptions = async (input) => {
      readInvocation += 1
      if (readInvocation === 1 && holdEpochRead) {
        holdEpochRead = false
        await new Promise<void>((resolve) => { releaseEpochRead = resolve })
        return {
          ...(await origEpochRead(input)),
          defaultModelId: 'fake-model-unreadable',
        }
      }
      return await origEpochRead(input)
    }
    const epochGuard = createNativeChatGuard(epochAdapter)
    const staleReadPromise = epochGuard.readOptions({ projectFolder: '/tmp/epoch-proj' })
    await vi.waitFor(() => expect(releaseEpochRead).not.toBeNull())
    epochGuard.invalidateOptionsCache()
    releaseEpochRead!()
    const staleRes = await staleReadPromise
    expect(staleRes.ok).toBe(true)
    const freshRes = await epochGuard.readOptions({ projectFolder: '/tmp/epoch-proj' })
    expect(freshRes.ok).toBe(true)
    if (freshRes.ok) {
      expect(freshRes.data.defaultModelId).toBe('fake-model-standard')
    }
    expect(readInvocation).toBe(2)

    // 12d. index.ts 不再导出测试辅助 fake-adapter
    const indexModule = await import('./index')
    expect('createFakeNativeChatAdapter' in indexModule).toBe(false)
  })
})
