import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CHAT_BUILTIN_DEFAULT_PROVIDER_ID,
  CHAT_INTERACTION_MODES,
  CHAT_PERMISSION_MODES,
  CHAT_SYSTEM_OPEN_ALLOWED_EXTENSIONS,
  MOCK_UI_SCENARIOS,
  UI_BACKEND_CAPABILITY_MATRIX,
  UI_BACKEND_CONTRACT_VERSION,
  UI_BACKEND_METHOD_IDS,
  createMockUiBackend,
  isSafeSystemOpenFileName,
  type BillingDomainEvent,
  type ChatContextUsage,
  type ChatDomainEvent,
  type ChatInteractiveRequest,
  type ChatMessageRecord,
  type ChatTurnFileChanges,
  type SubscriptionPaymentInput,
} from '../xingmang/core'

const repoRoot = path.resolve(__dirname, '..')
const coreDir = path.join(repoRoot, 'xingmang', 'core')

function walkCoreTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkCoreTsFiles(abs))
    } else if (entry.name.endsWith('.ts')) {
      out.push(abs)
    }
  }
  return out
}

describe('xingmang/core M1-01 PR1 contracts and mocks', () => {
  it('stays completely pure and free of credential, cost-estimate, color, or banned customer wording', () => {
    const forbiddenPatterns: ReadonlyArray<{ label: string; re: RegExp }> = [
      {
        label: 'credential identifier',
        re: /\b(?:apiKey|accessToken|refreshToken|cookie|password|secret|authorization)\b/i,
      },
      {
        label: 'cost or spend-cap identifier',
        re: /\b(?:maxSpend|spendCap|estimatedCost|estimatedFee|costEstimate)\b/i,
      },
      { label: 'layout color property', re: /\bcolor\b/i },
      {
        label: 'banned customer/internal term',
        re: /sub2api|\bnew-?api\b|solov|\bPATH\b|\bnpm\b|\btoml\b|环境变量|站点|(?<![A-Za-z])key(?![A-Za-z])/i,
      },
    ]

    const files = walkCoreTsFiles(coreDir)
    expect(files.length).toBeGreaterThanOrEqual(9)
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8')
      const rel = path.relative(repoRoot, file).replaceAll('\\', '/')
      for (const rule of forbiddenPatterns) {
        expect(rule.re.test(content), `${rel} matched ${rule.label}`).toBe(false)
      }
    }
  })

  it('keeps interactionMode orthogonal to permissionMode and rejects unsupported providers', async () => {
    expect(UI_BACKEND_CONTRACT_VERSION).toBe(1)
    expect(CHAT_PERMISSION_MODES).toEqual(['ask', 'accept-edits', 'auto', 'full-access'])
    expect(CHAT_INTERACTION_MODES).toEqual(['default', 'plan'])

    const backend = createMockUiBackend({ scenario: 'ready' })
    const listRes = await backend.chat.listProviders({ includeUnverified: true })
    expect(listRes.ok).toBe(true)
    if (!listRes.ok) return

    const claude = listRes.data.providers.find((p) => p.id === 'claude')
    const codex = listRes.data.providers.find((p) => p.id === 'codex')
    const grok = listRes.data.providers.find((p) => p.id === 'grok')
    const dsh = listRes.data.providers.find((p) => p.id === 'dsh')
    expect(claude?.interactionModeSupport).toEqual({
      supported: true,
      modes: ['default', 'plan'],
      defaultMode: 'default',
    })
    expect(codex?.interactionModeSupport.supported).toBe(true)
    expect(grok?.interactionModeSupport).toEqual({ supported: false })
    expect(dsh?.interactionModeSupport).toEqual({ supported: false })

    const created = await backend.chat.createConversation({
      providerId: 'claude',
      permissionMode: 'full-access',
      interactionMode: 'default',
      projectLabel: 'project-alpha',
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.data.permissionMode).toBe('full-access')
    expect(created.data.interactionMode).toBe('default')
    expect(created.data.projectLabel).toBe('project-alpha')

    const updated = await backend.chat.updateConversationOptions({
      conversationId: created.data.conversationId,
      interactionMode: 'plan',
    })
    expect(updated.ok).toBe(true)
    if (!updated.ok) return
    expect(updated.data.selectedInteractionMode).toBe('plan')
    expect(updated.data.selectedPermissionMode).toBe('full-access')

    const backToDefault = await backend.chat.updateConversationOptions({
      conversationId: created.data.conversationId,
      interactionMode: 'default',
    })
    expect(backToDefault.ok).toBe(true)
    if (!backToDefault.ok) return
    expect(backToDefault.data.selectedInteractionMode).toBe('default')
    expect(backToDefault.data.selectedPermissionMode).toBe('full-access')

    const unsupportedCreate = await backend.chat.createConversation({
      providerId: 'dsh',
      interactionMode: 'plan',
    })
    expect(unsupportedCreate.ok).toBe(false)
    if (!unsupportedCreate.ok) {
      expect(unsupportedCreate.error.code).toBe('INTERACTION_MODE_UNSUPPORTED')
    }
  })

  it('does not mark a preview answer read without its original login', async () => {
    const { chat } = createMockUiBackend()
    const status = await chat.getConversationStatus({ providerId: 'codex' })
    if (!status.ok) throw new Error(status.error.code)
    const { conversationId, answeredAt, readSessionId } = status.data.items[0]
    expect(readSessionId).toBeTruthy()
    expect(await chat.markConversationRead({ conversationId, answeredAt, readSessionId: 'old-session' }))
      .toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(await chat.markConversationRead({ conversationId, answeredAt, readSessionId })).toMatchObject({ data: { marked: true } })
  })

  it('keeps preview read receipts tied to the displayed answer and account', async () => {
    let clock = '2026-12-28T01:00:00.000Z'
    const backend = createMockUiBackend({ now: () => new Date(clock), turnStepDelayMs: 1000 })
    const { chat } = backend
    const conversationId = 'conv-ready-codex'
    const events: ChatDomainEvent[] = []
    chat.subscribe(event => {
      if (event.type === 'conversation-status-changed') events.push(event)
    })
    async function current() {
      const result = await chat.getConversationStatus({ providerId: 'codex' })
      if (!result.ok) throw new Error(result.error.code)
      return result.data.items[0]
    }
    expect(await current()).toMatchObject({ nativeState: 'unknown', canOpenInNativeApp: false, unread: false })
    const send = () => chat.sendMessage({ conversationId, clientRequestId: randomUUID(), text: '检查清单' })
    expect(await send()).toMatchObject({ data: { accepted: true } })
    expect(await current()).toMatchObject({ nativeState: 'closed', answeredAt: null, unread: false })
    clock = '2026-12-28T01:01:00.000Z'
    await backend.flushTurns()
    const first = { conversationId, answeredAt: clock, readSessionId: (await current()).readSessionId }
    expect(await current()).toEqual({
      ...first, providerId: 'codex', nativeState: 'unknown', canOpenInNativeApp: true, readAt: null, unread: true,
    })
    expect(await chat.openInNativeApp({ conversationId })).toMatchObject({ data: { opened: true } })
    expect(await chat.markConversationRead(first)).toMatchObject({ data: { marked: true } })
    expect(events).toEqual([{ type: 'conversation-status-changed', conversationId, sessionRevision: backend.getSessionRevision() }])
    expect(await current()).toMatchObject({ readAt: clock, unread: false })
    events.length = 0
    expect(await send()).toMatchObject({ data: { accepted: true } })
    expect(await current()).toMatchObject({ ...first, canOpenInNativeApp: false, unread: false })
    clock = '2026-12-28T01:02:00.000Z'
    await backend.flushTurns()
    expect(await chat.markConversationRead(first)).toMatchObject({ data: { marked: false } })
    expect(await current()).toMatchObject({ answeredAt: clock, readAt: first.answeredAt, unread: true })
    backend.setPlatform('linux')
    expect(await current()).toMatchObject({ canOpenInNativeApp: false })
    backend.setSiteId('api')
    expect(await chat.markConversationRead({ ...first, answeredAt: clock })).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect((await current()).conversationId).not.toBe(conversationId)
    expect(await current()).toMatchObject({ answeredAt: null, readAt: null, unread: false })
    expect(events).toEqual([])
  })

  it('uses only completed preview answers, and distinguishes two replies in the same clock tick', async () => {
    const createdAt = '2026-12-28T08:12:13.000Z'
    const backend = createMockUiBackend({ now: () => new Date(createdAt) })
    const { chat } = backend
    const conversationId = 'conv-ready-claude'
    const reply = { messageId: 'm1', turnId: 't1', role: 'assistant', content: '会议摘要', createdAt, status: 'completed' } as const
    backend.mockChat.seedMessagesAndFileChanges(conversationId, [
      reply,
      { ...reply, messageId: 'm2', turnId: 't2', status: 'stopped', createdAt: '2026-12-28T09:00:00.000Z' },
    ])
    const result = await chat.getConversationStatus({ providerId: 'claude' })
    if (!result.ok) throw new Error(result.error.code)
    const previous = { conversationId, answeredAt: createdAt, readSessionId: result.data.items[0].readSessionId }
    expect(await chat.markConversationRead(previous)).toMatchObject({ data: { marked: true } })
    const sent = await chat.sendMessage({ conversationId, clientRequestId: randomUUID(), text: '新一轮总结' })
    expect(sent).toMatchObject({ data: { accepted: true } })
    await backend.flushTurns()
    expect(await chat.markConversationRead(previous)).toMatchObject({ data: { marked: false } })
    const latest = await chat.getConversationStatus({ query: '新一轮总结' })
    expect(latest.ok && latest.data.items).toEqual([
      expect.objectContaining({ conversationId, canOpenInNativeApp: false, unread: true }),
    ])
    const older = await chat.getConversationStatus({ query: '会议摘要' })
    expect(older.ok && older.data.items).toEqual([])
  })

  it('rejects invalid preview status requests and keeps tool attention independent of filtering', async () => {
    const { chat } = createMockUiBackend({ scenario: 'awaiting-answer' })
    const result = await chat.getConversationStatus({ providerId: 'dsh', query: '不匹配' })
    if (!result.ok) throw new Error(result.error.code)
    expect(result.data.items).toEqual([])
    expect(result.data.tools.find(tool => tool.providerId === 'claude')).toMatchObject({
      installed: true, desktopInstalled: true, attention: { kind: 'pending', conversationId: 'conv-await-permission' },
    })
    const missing = await createMockUiBackend({ scenario: 'tool-not-installed' }).chat.getConversationStatus()
    expect(missing.ok && missing.data.tools).toMatchObject([
      { providerId: 'codex', installed: false, desktopInstalled: false },
      { providerId: 'claude', installed: false, desktopInstalled: false },
      { providerId: 'dsh', installed: false, desktopInstalled: null },
    ])
    const unknown = await createMockUiBackend({ scenario: 'no-deepseek', platform: 'linux' }).chat.getConversationStatus()
    expect(unknown.ok && unknown.data.tools).toMatchObject([
      { providerId: 'codex', installed: true, desktopInstalled: null },
      { providerId: 'claude', installed: true, desktopInstalled: null },
      { providerId: 'dsh', installed: null, desktopInstalled: null },
    ])
    expect(await chat.getConversationStatus({ providerId: 'grok' })).toMatchObject({ error: { code: 'UNSUPPORTED' } })
    for (const query of ['\n', 'a'.repeat(201)]) {
      expect(await chat.getConversationStatus({ query })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
    for (const input of [
      { conversationId: '../bad', answeredAt: null },
      { conversationId: 'conv-await-permission', answeredAt: '2026-02-29T10:00:00.000Z' },
      { conversationId: 'conv-await-permission', answeredAt: null, userId: 7 },
    ]) {
      expect(await chat.markConversationRead({ ...input, readSessionId: 'login-1' })).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }
  })

  it('2620-1: supports global defaultProvider read/write, catalog sync, view-scoped fallback, and missing provider notices', async () => {
    const backend = createMockUiBackend({ scenario: 'ready' })
    const events: ChatDomainEvent[] = []
    const unsub = backend.chat.subscribe((ev) => events.push(ev))

    const initialDefault = await backend.chat.getDefaultProvider()
    expect(initialDefault.ok).toBe(true)
    if (!initialDefault.ok) return
    expect(initialDefault.data.defaultProviderId).toBe(CHAT_BUILTIN_DEFAULT_PROVIDER_ID)
    expect(initialDefault.data.missingNotice).toBeNull()

    const setCodex = await backend.chat.setDefaultProvider({ providerId: 'codex' })
    expect(setCodex.ok).toBe(true)
    if (!setCodex.ok) return
    expect(setCodex.data.defaultProviderId).toBe('codex')
    expect(setCodex.data.missingNotice).toBeNull()

    expect(events.some((e) => e.type === 'default-provider-changed' && e.snapshot.defaultProviderId === 'codex')).toBe(true)
    expect(events.some((e) => e.type === 'providers-changed' && e.snapshot.defaultProviderId === 'codex')).toBe(true)

    const rereadDefault = await backend.chat.getDefaultProvider()
    const rereadCatalog = await backend.chat.listProviders()
    expect(rereadDefault.ok && rereadDefault.data.defaultProviderId).toBe('codex')
    expect(rereadCatalog.ok && rereadCatalog.data.defaultProviderId).toBe('codex')
    expect(rereadCatalog.ok && rereadCatalog.data.missingDefaultProviderNotice).toBeNull()

    const missingProviderRes = await backend.chat.setDefaultProvider({ providerId: 'non-existent-provider' })
    expect(missingProviderRes.ok).toBe(false)
    if (!missingProviderRes.ok) {
      expect(missingProviderRes.error.code).toBe('PROVIDER_UNAVAILABLE')
    }

    events.length = 0
    backend.setRemovedProviders(['codex'])

    const fallbackEvent = events.find((e) => e.type === 'providers-changed')
    expect(fallbackEvent?.type).toBe('providers-changed')
    if (fallbackEvent?.type === 'providers-changed') {
      expect(fallbackEvent.snapshot.defaultProviderId).toBe('dsh')
      expect(fallbackEvent.snapshot.missingDefaultProviderNotice).toMatchObject({
        field: 'provider',
        previousValue: 'codex',
        fallbackValue: 'dsh',
      })
    }

    const fallbackRead = await backend.chat.getDefaultProvider()
    expect(fallbackRead.ok).toBe(true)
    if (fallbackRead.ok) {
      expect(fallbackRead.data.defaultProviderId).toBe('dsh')
      expect(fallbackRead.data.missingNotice).toMatchObject({
        field: 'provider',
        previousValue: 'codex',
        fallbackValue: 'dsh',
      })
    }

    // 首页五家清单中未完成接入的工具（grok / antigravity）暂不可设为默认；移除可用三家后绝不自动回落至不可用项
    const rejectGrokDefault = await backend.chat.setDefaultProvider({ providerId: 'grok' })
    const rejectAgyDefault = await backend.chat.setDefaultProvider({ providerId: 'antigravity' })
    expect(!rejectGrokDefault.ok && rejectGrokDefault.error.code).toBe('PROVIDER_UNAVAILABLE')
    expect(!rejectAgyDefault.ok && rejectAgyDefault.error.code).toBe('PROVIDER_UNAVAILABLE')

    const freshNoReady = createMockUiBackend({ scenario: 'ready' })
    const noReadyEvents: ChatDomainEvent[] = []
    freshNoReady.chat.subscribe((ev) => noReadyEvents.push(ev))
    freshNoReady.setRemovedProviders(['dsh', 'codex', 'claude'])

    const onlyUnavailEvent = noReadyEvents.find((e) => e.type === 'providers-changed')
    expect(onlyUnavailEvent?.type).toBe('providers-changed')
    if (onlyUnavailEvent?.type === 'providers-changed') {
      expect(onlyUnavailEvent.snapshot.providers.map((p) => p.id)).toEqual(['grok', 'antigravity'])
      expect(onlyUnavailEvent.snapshot.defaultProviderId).toBeNull()
    }
    const onlyUnavailList = await freshNoReady.chat.listProviders()
    const onlyUnavailDef = await freshNoReady.chat.getDefaultProvider()
    expect(onlyUnavailList.ok && onlyUnavailList.data.providers.map((p) => p.id)).toEqual(['grok', 'antigravity'])
    expect(onlyUnavailList.ok && onlyUnavailList.data.defaultProviderId).toBeNull()
    expect(onlyUnavailDef.ok && onlyUnavailDef.data.defaultProviderId).toBeNull()

    freshNoReady.setRemovedProviders(['dsh', 'codex', 'claude', 'grok', 'antigravity'])
    const allEmptyList = await freshNoReady.chat.listProviders({ includeUnverified: true })
    const allEmptyDef = await freshNoReady.chat.getDefaultProvider({ includeUnverified: true })
    expect(allEmptyList.ok && allEmptyList.data.providers).toEqual([])
    expect(allEmptyList.ok && allEmptyList.data.defaultProviderId).toBeNull()
    expect(allEmptyDef.ok && allEmptyDef.data.defaultProviderId).toBeNull()

    const staleBackend = createMockUiBackend({ scenario: 'stale-defaults' })
    const staleDefault = await staleBackend.chat.getDefaultProvider()
    expect(staleDefault.ok).toBe(true)
    if (staleDefault.ok) {
      expect(staleDefault.data.defaultProviderId).toBe('dsh')
      expect(staleDefault.data.missingNotice?.field).toBe('provider')
      expect(staleDefault.data.missingNotice?.previousValue).toBe('legacy-provider')
    }

    staleBackend.setRemovedProviders(['dsh', 'codex', 'claude'])
    const staleNoReady = await staleBackend.chat.getDefaultProvider()
    expect(staleNoReady.ok).toBe(true)
    if (staleNoReady.ok) {
      expect(staleNoReady.data.defaultProviderId).toBeNull()
      expect(staleNoReady.data.missingNotice?.fallbackValue).toBeNull()
      expect(staleNoReady.data.missingNotice?.customerMessage).toContain('且当前暂无可用的默认工具')
    }

    staleBackend.setRemovedProviders(['dsh', 'codex', 'claude', 'grok', 'antigravity'])
    const staleAllRemoved = await staleBackend.chat.getDefaultProvider({ includeUnverified: true })
    expect(staleAllRemoved.ok).toBe(true)
    if (staleAllRemoved.ok) {
      expect(staleAllRemoved.data.defaultProviderId).toBeNull()
      expect(staleAllRemoved.data.missingNotice?.fallbackValue).toBeNull()
      expect(staleAllRemoved.data.missingNotice?.customerMessage).toContain('且当前暂无可用的默认工具')
    }
    unsub()
  })

  it('2620-2: merges only explicit fields in updateDefaults and clears nullable overrides uniformly', async () => {
    const backend = createMockUiBackend({ scenario: 'stale-defaults' })
    const events: ChatDomainEvent[] = []
    const unsubscribe = backend.chat.subscribe((ev) => events.push(ev))

    const initial = await backend.chat.getDefaults({ providerId: 'claude' })
    expect(initial.ok).toBe(true)
    if (!initial.ok) return
    expect(initial.data.permissionMode).toBe('ask')
    expect(initial.data.missingNotices.map((n) => n.field).sort()).toEqual([
      'interactionMode',
      'model',
      'permissionMode',
      'reasoningEffort',
    ])

    // 仅更新 interactionMode，未传字段必须保持原过期值及失效提醒
    const partialUpdate = await backend.chat.updateDefaults({
      providerId: 'claude',
      interactionMode: 'plan',
    })
    expect(partialUpdate.ok).toBe(true)
    if (!partialUpdate.ok) return
    expect(partialUpdate.data.interactionMode).toBe('plan')
    expect(partialUpdate.data.missingNotices.map((n) => n.field).sort()).toEqual([
      'model',
      'permissionMode',
      'reasoningEffort',
    ])

    const ev = [...events].reverse().find((e) => e.type === 'defaults-changed')
    expect(ev?.type).toBe('defaults-changed')
    if (ev?.type === 'defaults-changed') {
      expect(ev.defaults.interactionMode).toBe('plan')
      expect(ev.defaults.missingNotices.map((n) => n.field).sort()).toEqual([
        'model',
        'permissionMode',
        'reasoningEffort',
      ])
    }

    const rereadPartial = await backend.chat.getDefaults({ providerId: 'claude' })
    expect(rereadPartial.ok && rereadPartial.data.missingNotices.map((n) => n.field).sort()).toEqual([
      'model',
      'permissionMode',
      'reasoningEffort',
    ])

    // 统一 null 清除语义：先设置非默认自定义值，再逐一传 null 清除并验证绝不报成功却保留旧值
    const customSet = await backend.chat.updateDefaults({
      providerId: 'claude',
      modelId: 'claude-opus-4-6',
      reasoningEffort: 'low',
      permissionMode: 'full-access',
      interactionMode: 'plan',
    })
    expect(customSet.ok).toBe(true)
    if (!customSet.ok) return
    expect(customSet.data.modelId).toBe('claude-opus-4-6')
    expect(customSet.data.reasoningEffort).toBe('low')
    expect(customSet.data.permissionMode).toBe('full-access')
    expect(customSet.data.interactionMode).toBe('plan')
    expect(customSet.data.missingNotices).toEqual([])

    const clearPermAndInter = await backend.chat.updateDefaults({
      providerId: 'claude',
      permissionMode: null,
      interactionMode: null,
    })
    expect(clearPermAndInter.ok).toBe(true)
    if (!clearPermAndInter.ok) return
    expect(clearPermAndInter.data.permissionMode).toBe('ask')
    expect(clearPermAndInter.data.interactionMode).toBe('default')

    const clearModelAndEffort = await backend.chat.updateDefaults({
      providerId: 'claude',
      modelId: null,
      reasoningEffort: null,
    })
    expect(clearModelAndEffort.ok).toBe(true)
    if (!clearModelAndEffort.ok) return
    expect(clearModelAndEffort.data.modelId).toBe('claude-sonnet-4-6')
    expect(clearModelAndEffort.data.reasoningEffort).toBe('medium')

    unsubscribe()
  })

  it('2620-3 & 2620-4: enforces strict sessionRevision lease, observable running turns, exact turnId stop, and zero stale side effects', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', turnStepDelayMs: 40 })
    const events: ChatDomainEvent[] = []
    const unsub = backend.chat.subscribe((ev) => events.push(ev))

    // 1. 进行中状态可观测 & 错误 turnId 不能停止
    const idleStop = await backend.chat.stopTurn({ conversationId: 'conv-ready-claude' })
    expect(idleStop.ok).toBe(false)
    if (!idleStop.ok) {
      expect(idleStop.error.code).toBe('TURN_NOT_RUNNING')
    }

    let stateSeenInTurnStarted: string | null = null
    const probeUnsub = backend.chat.subscribe((ev) => {
      if (ev.type === 'turn-started') {
        expect(ev.sessionRevision).toBe(1)
        stateSeenInTurnStarted = 'captured'
      }
    })

    const sendRes = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: 'conv-ready-claude',
      text: '开始可观测的流式轮次',
    })
    probeUnsub()
    expect(stateSeenInTurnStarted).toBe('captured')
    expect(sendRes.ok).toBe(true)
    if (!sendRes.ok || !sendRes.data.accepted) return
    const activeTurnId = sendRes.data.turnId

    const midDetail = await backend.chat.getConversation({ conversationId: 'conv-ready-claude' })
    expect(midDetail.ok).toBe(true)
    if (midDetail.ok) {
      expect(midDetail.data.runState).toBe('running')
      expect(midDetail.data.activeTurnId).toBe(activeTurnId)
    }

    const wrongStop = await backend.chat.stopTurn({
      conversationId: 'conv-ready-claude',
      turnId: 'wrong-turn-id',
    })
    expect(wrongStop.ok).toBe(false)
    if (!wrongStop.ok) {
      expect(wrongStop.error.code).toBe('TURN_MISMATCH')
    }
    const stillRunning = await backend.chat.getConversation({ conversationId: 'conv-ready-claude' })
    expect(stillRunning.ok && stillRunning.data.runState).toBe('running')

    // 正确 turnId 停止后只有唯一终态 turn-stopped，此后 flushTurns 与延迟等待均无 message-delta / turn-completed
    const eventsBeforeStopCount = events.length
    const validStop = await backend.chat.stopTurn({
      conversationId: 'conv-ready-claude',
      turnId: activeTurnId,
    })
    expect(validStop.ok).toBe(true)
    if (validStop.ok) {
      expect(validStop.data.stoppedTurnId).toBe(activeTurnId)
      expect(validStop.data.runState).toBe('idle')
    }

    await backend.flushTurns()
    await new Promise((r) => setTimeout(r, 90))
    const eventsAfterStop = events.slice(eventsBeforeStopCount)
    expect(eventsAfterStop.map((e) => e.type)).toEqual(['turn-stopped', 'conversation-updated'])

    // 再发一轮，验证 flushTurns 能推进完结
    const run2 = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: 'conv-ready-claude',
      text: '完整跑完第二轮',
    })
    expect(run2.ok && run2.data.accepted).toBe(true)
    await backend.flushTurns()
    const doneDetail = await backend.chat.getConversation({ conversationId: 'conv-ready-claude' })
    expect(doneDetail.ok && doneDetail.data.runState).toBe('idle')
    expect(doneDetail.ok && doneDetail.data.activeTurnId).toBeNull()
    expect(doneDetail.ok && doneDetail.data.messages.some((m) => m.role === 'assistant' && m.status === 'completed')).toBe(true)

    // 2. 停止、切号、退出后过期交互请求 / 旧对话操作全部失效且零副作用零事件
    backend.setScenario('awaiting-answer')
    const revBeforeActions = backend.getSessionRevision()
    const awaitPermList = await backend.chat.listConversations({ providerId: 'claude' })
    expect(awaitPermList.ok).toBe(true)
    if (!awaitPermList.ok) return
    const awaitPermConvId = awaitPermList.data.items[0]!.conversationId
    const awaitPermDetail = await backend.chat.getConversation({ conversationId: awaitPermConvId })
    expect(awaitPermDetail.ok).toBe(true)
    if (!awaitPermDetail.ok || !awaitPermDetail.data.pendingRequest) return
    const permReq = awaitPermDetail.data.pendingRequest
    expect(permReq.sessionRevision).toBe(revBeforeActions)

    // 停止待确认轮次后，再用原 requestId 回答必须失败且零副作用
    const stoppedAwaiting = await backend.chat.stopTurn({ conversationId: awaitPermConvId, turnId: permReq.turnId })
    expect(stoppedAwaiting.ok).toBe(true)
    events.length = 0
    const staleAfterStop = await backend.chat.respondInteractiveRequest({
      kind: 'permission',
      conversationId: awaitPermConvId,
      requestId: permReq.requestId,
      decision: 'allow-once',
    })
    expect(staleAfterStop.ok).toBe(false)
    if (!staleAfterStop.ok) {
      expect(staleAfterStop.error.code).toBe('INTERACTIVE_REQUEST_EXPIRED')
    }
    expect(events).toEqual([])

    // 获取 question 待确认请求并在切号后重试
    const awaitQList = await backend.chat.listConversations({ providerId: 'codex' })
    expect(awaitQList.ok).toBe(true)
    if (!awaitQList.ok) return
    const qConvId = awaitQList.data.items[0]!.conversationId
    const qDetail = await backend.chat.getConversation({ conversationId: qConvId })
    expect(qDetail.ok && qDetail.data.pendingRequest?.kind === 'question').toBe(true)
    if (!qDetail.ok || !qDetail.data.pendingRequest) return
    const staleQReq = qDetail.data.pendingRequest

    // 切号：sessionRevision 必须严格递增，且旧账号 conversationId / requestId 拒绝并零事件
    backend.switchAccount({ siteId: 'xm', userId: 20002, sessionRevision: 1 })
    expect(backend.getSessionRevision()).toBeGreaterThan(revBeforeActions)
    const revAfterSwitch = backend.getSessionRevision()
    expect(events.some((e) => e.type === 'account-scope-reset' && e.sessionRevision === revAfterSwitch)).toBe(true)

    events.length = 0
    const staleRespondAfterSwitch = await backend.chat.respondInteractiveRequest({
      kind: 'question',
      conversationId: qConvId,
      requestId: staleQReq.requestId,
      answers: { 'target-module': ['对话接入'] },
      sessionRevision: staleQReq.sessionRevision,
    })
    expect(staleRespondAfterSwitch.ok).toBe(false)
    if (!staleRespondAfterSwitch.ok) {
      expect(staleRespondAfterSwitch.error.code).toBe('ACCOUNT_SWITCHED')
    }
    expect(events).toEqual([])

    // 退出登录同样递增 sessionRevision 并使在途/旧操作零副作用失效
    backend.switchAccount(null)
    expect(backend.getSessionRevision()).toBeGreaterThan(revAfterSwitch)
    events.length = 0
    const respondAfterLogout = await backend.chat.respondInteractiveRequest({
      kind: 'question',
      conversationId: qConvId,
      requestId: staleQReq.requestId,
      answers: { 'target-module': ['对话接入'] },
    })
    expect(respondAfterLogout.ok).toBe(false)
    if (!respondAfterLogout.ok) {
      expect(respondAfterLogout.error.code).toBe('UNAUTHENTICATED')
    }
    expect(events).toEqual([])

    unsub()
  })

  it('2620-5: validates required/single-select question answers, updates contextUsage after first reply, and forks distinct CLI refs', async () => {
    const backend = createMockUiBackend({ scenario: 'awaiting-answer' })
    const qList = await backend.chat.listConversations({ providerId: 'codex' })
    expect(qList.ok).toBe(true)
    if (!qList.ok) return
    const qConvId = qList.data.items[0]!.conversationId
    const qDetail = await backend.chat.getConversation({ conversationId: qConvId })
    expect(qDetail.ok && qDetail.data.pendingRequest?.kind === 'question').toBe(true)
    if (!qDetail.ok || !qDetail.data.pendingRequest || qDetail.data.pendingRequest.kind !== 'question') return

    const req = qDetail.data.pendingRequest
    expect(qDetail.data.contextUsage).toEqual({ status: 'unknown', reason: 'before-first-reply' })

    // 空答必填单选必须报错并保留待答问题
    const emptyAnswer = await backend.chat.respondInteractiveRequest({
      kind: 'question',
      conversationId: qConvId,
      requestId: req.requestId,
      answers: { 'target-module': [] },
    })
    expect(emptyAnswer.ok).toBe(false)
    if (!emptyAnswer.ok) {
      expect(emptyAnswer.error.code).toBe('INVALID_INPUT')
    }
    const stillWaiting1 = await backend.chat.getConversation({ conversationId: qConvId })
    expect(stillWaiting1.ok && stillWaiting1.data.runState).toBe('awaiting-answer')
    expect(stillWaiting1.ok && stillWaiting1.data.hasPendingRequest).toBe(true)

    // 单选多答必须报错并保留待答问题
    const multiAnswer = await backend.chat.respondInteractiveRequest({
      kind: 'question',
      conversationId: qConvId,
      requestId: req.requestId,
      answers: { 'target-module': ['对话接入', '充值订阅'] },
    })
    expect(multiAnswer.ok).toBe(false)
    if (!multiAnswer.ok) {
      expect(multiAnswer.error.code).toBe('INVALID_INPUT')
    }
    const stillWaiting2 = await backend.chat.getConversation({ conversationId: qConvId })
    expect(stillWaiting2.ok && stillWaiting2.data.pendingRequest?.requestId).toBe(req.requestId)

    // 合法回答后结束等待并更新首轮回复后的上下文状态
    const validAnswer = await backend.chat.respondInteractiveRequest({
      kind: 'question',
      conversationId: qConvId,
      requestId: req.requestId,
      answers: { 'target-module': ['对话接入'] },
    })
    expect(validAnswer.ok).toBe(true)
    const resolvedDetail = await backend.chat.getConversation({ conversationId: qConvId })
    expect(resolvedDetail.ok).toBe(true)
    if (resolvedDetail.ok) {
      expect(resolvedDetail.data.runState).toBe('idle')
      expect(resolvedDetail.data.hasPendingRequest).toBe(false)
      expect(resolvedDetail.data.contextUsage.status).toBe('known')
    }

    // 两次复制到命令行必须得到独立引用且原对话完全不变
    const readyBackend = createMockUiBackend({ scenario: 'ready', platform: 'windows' })
    const beforeFork = await readyBackend.chat.getConversation({ conversationId: 'conv-ready-claude' })
    const fork1 = await readyBackend.chat.forkConversationToCli({ conversationId: 'conv-ready-claude' })
    const fork2 = await readyBackend.chat.forkConversationToCli({ conversationId: 'conv-ready-claude' })
    const afterFork = await readyBackend.chat.getConversation({ conversationId: 'conv-ready-claude' })
    expect(fork1.ok && fork1.data.forked).toBe(true)
    expect(fork2.ok && fork2.data.forked).toBe(true)
    if (fork1.ok && fork1.data.forked && fork2.ok && fork2.data.forked) {
      expect(fork1.data.forkedSessionRef).not.toBe(fork2.data.forkedSessionRef)
      expect(fork1.data.originalUnchanged).toBe(true)
      expect(fork2.data.originalUnchanged).toBe(true)
    }
    expect(afterFork).toEqual(beforeFork)
  })

  it('2620-6: covers every domain service method in UI_BACKEND_CAPABILITY_MATRIX and docs/1.0/12-ui-backend-interfaces.md', () => {
    const backend = createMockUiBackend()
    const runtimeMethodIds = [
      ...Object.keys(backend.chat).map((m) => `chat.${m}`),
      ...Object.keys(backend.billing)
        .filter((k) => k !== 'topup' && k !== 'subscription')
        .map((m) => `billing.${m}`),
      ...Object.keys(backend.billing.topup).map((m) => `billing.topup.${m}`),
      ...Object.keys(backend.billing.subscription).map((m) => `billing.subscription.${m}`),
      ...Object.keys(backend.appCenter).map((m) => `appCenter.${m}`),
      ...Object.keys(backend.orchestration).map((m) => `orchestration.${m}`),
      ...Object.keys(backend.taskRollback).map((m) => `taskRollback.${m}`),
      ...Object.keys(backend.account).map((m) => `account.${m}`),
      ...Object.keys(backend.firstRun).map((m) => `firstRun.${m}`),
      ...Object.keys(backend.coding).map((m) => `coding.${m}`),
    ].sort()

    expect(UI_BACKEND_METHOD_IDS).toHaveLength(145)
    expect(Object.keys(backend.taskRollback)).toHaveLength(10)
    expect([...UI_BACKEND_METHOD_IDS].sort()).toEqual(runtimeMethodIds)
    expect(Object.keys(UI_BACKEND_CAPABILITY_MATRIX).sort()).toEqual(runtimeMethodIds)
    expect(UI_BACKEND_CAPABILITY_MATRIX['chat.subscribe']?.platforms).toEqual({
      windows: 'partial',
      macos: 'partial',
      linux: 'partial',
    })
    expect(UI_BACKEND_CAPABILITY_MATRIX['billing.subscribe']?.platforms).toEqual({
      windows: 'partial',
      macos: 'partial',
      linux: 'unverified',
    })

    const docContent = fs.readFileSync(path.join(repoRoot, 'docs', '1.0', '12-ui-backend-interfaces.md'), 'utf8')
    expect(docContent.includes('`account.updateAvatar`')).toBe(false)
    expect(docContent.includes('account:copy-reset-password')).toBe(true)
    expect(docContent.includes('1.0 不需要')).toBe(true)
    for (const methodId of UI_BACKEND_METHOD_IDS) {
      expect(docContent.includes(`\`${methodId}\``), `doc missing ${methodId}`).toBe(true)
    }
    for (const requiredSnippet of [
      'structured-agent-session-send-compatibility.ts#L38',
      'structured-agent-session-prompt-response.ts#L22-L41',
      'agent-chat-permission-support.ts#L84',
      'native-chat-agent-profiles.ts#L47-L164',
      'PROVIDER_UNAVAILABLE',
      'SKILL_UNSUPPORTED',
      'INVALID_INPUT',
      'accepted: false',
      'includeUnverified',
      'contextWindowTokens',
      'antigravity',
      '本地离线语音输入',
    ]) {
      expect(docContent.includes(requiredSnippet), `doc missing ${requiredSnippet}`).toBe(true)
    }
  })

  it('2620-7 & 2620-9: aligns topup paidAmount, pending completedAt, single-window close, minTopup, balance units, and subscription payment validation', async () => {
    // 1. xm 实付一致、最低金额、单活关窗、原始整数单位、非 epay 禁止 paymentMethod
    const xmBackend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const xmEvents: BillingDomainEvent[] = []
    xmBackend.billing.subscribe((ev) => xmEvents.push(ev))

    const xmBalance = await xmBackend.billing.getBalance()
    expect(xmBalance.ok).toBe(true)
    if (xmBalance.ok) {
      expect(xmBalance.data.quotaPerUnit).toBe(500_000)
      expect(xmBalance.data.quota).toBe(12_750_000)
      expect(xmBalance.data.usedQuota).toBe(2_250_000)
      expect(xmBalance.data.displayAmount).toBe(25.5)
    }

    const xmQuote = await xmBackend.billing.topup.quoteTopupAmount({ amount: 100 })
    expect(xmQuote.ok && xmQuote.data.payableAmount).toBe(95)

    // 低于 minTopup 及按量充值选 stripe 均需拒绝
    const xmBelowMin = await xmBackend.billing.topup.createTopupPayment({ amount: 2, paymentMethod: 'alipay' })
    expect(xmBelowMin.ok).toBe(false)
    if (!xmBelowMin.ok) expect(xmBelowMin.error.code).toBe('INVALID_INPUT')

    const xmStripeTopup = await xmBackend.billing.topup.createTopupPayment({ amount: 100, paymentMethod: 'stripe' })
    expect(xmStripeTopup.ok).toBe(false)
    if (!xmStripeTopup.ok) expect(xmStripeTopup.error.code).toBe('PAYMENT_METHOD_UNAVAILABLE')

    const xmTopup = await xmBackend.billing.topup.createTopupPayment({ amount: 100, paymentMethod: 'wxpay' })
    expect(xmTopup.ok && xmTopup.data.opened).toBe(true)
    const xmOrders = await xmBackend.billing.topup.listTopupOrders({ page: 1, pageSize: 5 })
    expect(xmOrders.ok).toBe(true)
    if (xmOrders.ok && xmTopup.ok) {
      const createdOrder = xmOrders.data.orders.find((o) => o.tradeNo === xmTopup.data.tradeNo)
      expect(createdOrder?.paidAmount).toBe(95)
      expect(createdOrder?.status).toBe('pending')
      expect(createdOrder?.completedAt).toBeNull()
    }

    // 再创建订阅结账窗后关闭，只报本次订阅单一次；重复关闭与空窗不发送
    const subCheckout = await xmBackend.billing.subscription.createSubscriptionPayment({
      planId: 101,
      provider: 'stripe',
    })
    expect(subCheckout.ok).toBe(true)
    if (!subCheckout.ok) return

    // 非 epay 传 paymentMethod 必须报错，epay 缺失或传 stripe 必须报错
    const stripeWithMethod = await xmBackend.billing.subscription.createSubscriptionPayment({
      planId: 101,
      provider: 'stripe',
      paymentMethod: 'alipay',
    } as unknown as SubscriptionPaymentInput)
    expect(stripeWithMethod.ok).toBe(false)
    if (!stripeWithMethod.ok) expect(stripeWithMethod.error.code).toBe('INVALID_INPUT')

    const epayMissingMethod = await xmBackend.billing.subscription.createSubscriptionPayment({
      planId: 101,
      provider: 'epay',
      paymentMethod: '',
    })
    expect(epayMissingMethod.ok).toBe(false)
    if (!epayMissingMethod.ok) expect(epayMissingMethod.error.code).toBe('INVALID_INPUT')

    const epayWithStripe = await xmBackend.billing.subscription.createSubscriptionPayment({
      planId: 101,
      provider: 'epay',
      paymentMethod: 'stripe',
    })
    expect(epayWithStripe.ok).toBe(false)
    if (!epayWithStripe.ok) expect(epayWithStripe.error.code).toBe('PAYMENT_METHOD_UNAVAILABLE')

    xmEvents.length = 0
    await xmBackend.billing.subscription.closePaymentWindow()
    await xmBackend.billing.subscription.closePaymentWindow()
    await xmBackend.billing.topup.closePaymentWindow()
    const terminalEvents = xmEvents.filter((e) => e.type === 'payment-window-terminal')
    expect(terminalEvents).toHaveLength(1)
    if (terminalEvents[0]?.type === 'payment-window-terminal') {
      expect(terminalEvents[0].event).toEqual({
        status: 'closed',
        tradeNo: subCheckout.data.tradeNo,
        confirming: true,
      })
    }

    // xm 返利转入必须正整数原始额度单位
    const xmDecimalAffiliate = await xmBackend.billing.topup.transferAffiliateQuota({ quota: 1.5 })
    expect(xmDecimalAffiliate.ok).toBe(false)
    if (!xmDecimalAffiliate.ok) expect(xmDecimalAffiliate.error.code).toBe('INVALID_INPUT')

    const xmIntAffiliate = await xmBackend.billing.topup.transferAffiliateQuota({ quota: 1_000_000 })
    expect(xmIntAffiliate.ok).toBe(true)
    const xmAfterAff = await xmBackend.billing.getBalance()
    expect(xmAfterAff.ok && xmAfterAff.data.quota).toBe(13_750_000)
    expect(xmAfterAff.ok && xmAfterAff.data.displayAmount).toBe(27.5)

    // 2. api 精准小数 18.2、usedQuota: 0、usdExchangeRate: 1、试算 102、返利必须全额一次转入
    const apiBackend = createMockUiBackend({ scenario: 'ready', siteId: 'api' })
    const apiBalance = await apiBackend.billing.getBalance()
    expect(apiBalance.ok).toBe(true)
    if (apiBalance.ok) {
      expect(apiBalance.data).toEqual({
        siteId: 'api',
        quota: 18.2,
        usedQuota: 0,
        quotaPerUnit: 1,
        quotaDisplayType: 'USD',
        usdExchangeRate: 1,
        displayAmount: 18.2,
      })
    }

    const apiQuote = await apiBackend.billing.topup.quoteTopupAmount({ amount: 100 })
    expect(apiQuote.ok && apiQuote.data.payableAmount).toBe(102)
    const apiTopup = await apiBackend.billing.topup.createTopupPayment({ amount: 100, paymentMethod: 'alipay' })
    expect(apiTopup.ok).toBe(true)
    const apiOrders = await apiBackend.billing.topup.listTopupOrders()
    if (apiOrders.ok && apiTopup.ok) {
      const apiOrder = apiOrders.data.orders.find((o) => o.tradeNo === apiTopup.data.tradeNo)
      expect(apiOrder?.paidAmount).toBe(102)
      expect(apiOrder?.completedAt).toBeNull()
    }

    const apiBelowMin = await apiBackend.billing.topup.createTopupPayment({ amount: 5, paymentMethod: 'alipay' })
    expect(apiBelowMin.ok).toBe(false)
    if (!apiBelowMin.ok) expect(apiBelowMin.error.code).toBe('INVALID_INPUT')

    const apiSubStripe = await apiBackend.billing.subscription.createSubscriptionPayment({
      planId: 201,
      provider: 'stripe',
    })
    expect(apiSubStripe.ok).toBe(false)
    if (!apiSubStripe.ok) expect(apiSubStripe.error.code).toBe('PAYMENT_METHOD_UNAVAILABLE')

    const apiPartialAff = await apiBackend.billing.topup.transferAffiliateQuota({ quota: 5 })
    expect(apiPartialAff.ok).toBe(false)
    if (!apiPartialAff.ok) expect(apiPartialAff.error.code).toBe('AFFILIATE_TRANSFER_REJECTED')

    const apiFullAff = await apiBackend.billing.topup.transferAffiliateQuota({ quota: 12.5 })
    expect(apiFullAff.ok).toBe(true)
    const apiAfterAff = await apiBackend.billing.getBalance()
    expect(apiAfterAff.ok && apiAfterAff.data.displayAmount).toBe(30.7)
  })

  it('2620-8 & 2620-10: separates subscription state from 3-state remaining quota (known/unlimited/unknown), keeps redemption idempotent, distinct IDs, and clock-relative endsAt', async () => {
    // 1. 历史站日限 20 / 已用 3.4 + 周不限量 => known 16.6；星芒站 => known 37.5
    const apiReady = createMockUiBackend({ scenario: 'ready', siteId: 'api' })
    const apiSub = await apiReady.billing.subscription.getSelf()
    expect(apiSub.ok).toBe(true)
    if (apiSub.ok) {
      expect(apiSub.data.state).toBe('subscribed')
      expect(apiSub.data.activeSubscriptions[0]?.remainingQuotaStatus).toBe('known')
      expect(apiSub.data.activeSubscriptions[0]?.remainingAmount).toBe(16.6)
    }

    const xmReady = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const xmSub = await xmReady.billing.subscription.getSelf()
    expect(xmSub.ok && xmSub.data.activeSubscriptions[0]).toMatchObject({
      remainingQuotaStatus: 'known',
      remainingAmount: 37.5,
      amountTotal: 25_000_000,
      amountUsed: 6_250_000,
    })

    // 2. 确实不限量 vs 无数据而未知（两站均覆盖，且都保持 state === 'subscribed'）
    for (const siteId of ['xm', 'api'] as const) {
      const unlimitedBackend = createMockUiBackend({ scenario: 'awaiting-answer', siteId })
      const uSelf = await unlimitedBackend.billing.subscription.getSelf()
      expect(uSelf.ok).toBe(true)
      if (uSelf.ok) {
        expect(uSelf.data.state).toBe('subscribed')
        expect(uSelf.data.activeSubscriptions[0]?.remainingQuotaStatus).toBe('unlimited')
        expect(uSelf.data.activeSubscriptions[0]?.remainingAmount).toBeNull()
      }

      const unknownBackend = createMockUiBackend({ scenario: 'context-unknown', siteId })
      const kSelf = await unknownBackend.billing.subscription.getSelf()
      expect(kSelf.ok).toBe(true)
      if (kSelf.ok) {
        expect(kSelf.data.state).toBe('subscribed')
        expect(kSelf.data.activeSubscriptions[0]?.remainingQuotaStatus).toBe('unknown')
        expect(kSelf.data.activeSubscriptions[0]?.remainingAmount).toBeNull()
      }
    }

    // 3. 兑换幂等（同码二次拒绝、不重复入账）、连续购订 ID 区分、注入未来时钟后到期仍晚于购买
    const futureNow = new Date('2029-05-01T08:00:00.000Z')
    const clockBackend = createMockUiBackend({
      scenario: 'unsubscribed',
      siteId: 'xm',
      now: () => futureNow,
    })

    const redeem1 = await clockBackend.billing.topup.redeemTopupCode({ code: 'ONCE-2029' })
    expect(redeem1.ok && redeem1.data.quotaAdded).toBe(5_000_000)
    const afterRedeem1 = await clockBackend.billing.getBalance()
    expect(afterRedeem1.ok && afterRedeem1.data.displayAmount).toBe(35.5)

    const redeem2 = await clockBackend.billing.topup.redeemTopupCode({ code: 'ONCE-2029' })
    expect(redeem2.ok).toBe(false)
    if (!redeem2.ok) expect(redeem2.error.code).toBe('REDEMPTION_INVALID')
    const afterRedeem2 = await clockBackend.billing.getBalance()
    expect(afterRedeem2.ok && afterRedeem2.data.displayAmount).toBe(35.5)

    // 连续购订两份套餐（分别验证 unlimited 102 与 unknown 103），ID 区分且 endsAt > startedAt
    const buy1 = await clockBackend.billing.subscription.purchaseWithBalance({ planId: 102 })
    const buy2 = await clockBackend.billing.subscription.purchaseWithBalance({ planId: 103 })
    expect(buy1.ok).toBe(true)
    expect(buy2.ok).toBe(true)

    const afterBuys = await clockBackend.billing.subscription.getSelf()
    expect(afterBuys.ok).toBe(true)
    if (afterBuys.ok) {
      expect(afterBuys.data.activeSubscriptions).toHaveLength(2)
      const [first, second] = afterBuys.data.activeSubscriptions
      expect(first!.id).not.toBe(second!.id)
      expect(first!.remainingQuotaStatus).toBe('unlimited')
      expect(second!.remainingQuotaStatus).toBe('unknown')
      expect(Date.parse(first!.endsAt)).toBeGreaterThan(Date.parse(first!.startedAt))
      expect(Date.parse(second!.endsAt)).toBeGreaterThan(Date.parse(second!.startedAt))
    }
  })

  it('covers 3-state subscriptions, api UNSUPPORTED preference updates, and scenario isolation across all 10 scenarios', async () => {
    const backend = createMockUiBackend({ scenario: 'no-subscription', siteId: 'xm' })
    const noPlans = await backend.billing.subscription.listPlans()
    const noSubSelf = await backend.billing.subscription.getSelf()
    expect(noPlans.ok && noPlans.data).toEqual([])
    expect(noSubSelf.ok && noSubSelf.data.state).toBe('no-subscription')

    backend.setScenario('unsubscribed')
    const plansRes = await backend.billing.subscription.listPlans()
    const unsubSelf = await backend.billing.subscription.getSelf()
    expect(plansRes.ok && plansRes.data.length).toBeGreaterThan(0)
    expect(unsubSelf.ok && unsubSelf.data.state).toBe('unsubscribed')
    expect(unsubSelf.ok && unsubSelf.data.activeSubscriptions).toEqual([])

    const bought = await backend.billing.subscription.purchaseWithBalance({ planId: 101 })
    expect(bought.ok).toBe(true)
    const subSelf = await backend.billing.subscription.getSelf()
    expect(subSelf.ok && subSelf.data.state).toBe('subscribed')
    expect(subSelf.ok && subSelf.data.activeSubscriptions[0]?.planTitle).toBe('标准月度套餐')
    expect(subSelf.ok && subSelf.data.activeSubscriptions[0]?.remainingQuotaStatus).toBe('known')

    backend.setSiteId('api')
    const apiPref = await backend.billing.subscription.updateBillingPreference({ preference: 'subscription_first' })
    expect(apiPref.ok).toBe(false)
    if (!apiPref.ok) {
      expect(apiPref.error.code).toBe('UNSUPPORTED')
    }

    backend.switchAccount({ siteId: 'xm', userId: 20002, sessionRevision: 9 })
    for (const scenario of MOCK_UI_SCENARIOS) {
      backend.setScenario(scenario)
      const caps = await backend.billing.getCapabilities()
      expect(caps.ok).toBe(true)
      const providers = await backend.chat.listProviders()
      if (scenario === 'unauthenticated') {
        expect(providers.ok).toBe(false)
      } else {
        expect(providers.ok).toBe(true)
      }
    }
  })

  it('codex-review P2: re-checks turn/session state after synchronous event listeners stopTurn or switchAccount', async () => {
    // 1. 监听器收到 reasoning-delta 时同步 stopTurn，绝不能继续发出 message-delta 或残留 streaming 消息
    const stopBackend = createMockUiBackend({ scenario: 'ready', turnStepDelayMs: 40 })
    const stopEvents: ChatDomainEvent[] = []
    let stoppedTriggered = false
    const unsub1 = stopBackend.chat.subscribe((ev) => {
      stopEvents.push(ev)
      if (ev.type === 'reasoning-delta' && !stoppedTriggered) {
        stoppedTriggered = true
        void stopBackend.chat.stopTurn({ conversationId: ev.conversationId, turnId: ev.turnId })
      }
    })

    const sent1 = await stopBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: 'conv-ready-claude', text: '测试同步重入停止' })
    expect(sent1.ok && sent1.data.accepted).toBe(true)
    await stopBackend.flushTurns()
    await new Promise((r) => setTimeout(r, 90))

    expect(stoppedTriggered).toBe(true)
    expect(stopEvents.map((e) => e.type)).toEqual([
      'turn-started',
      'conversation-updated',
      'reasoning-delta',
      'turn-stopped',
      'conversation-updated',
    ])
    const afterStopDetail = await stopBackend.chat.getConversation({ conversationId: 'conv-ready-claude' })
    expect(afterStopDetail.ok).toBe(true)
    if (afterStopDetail.ok) {
      expect(afterStopDetail.data.runState).toBe('idle')
      expect(afterStopDetail.data.activeTurnId).toBeNull()
      expect(afterStopDetail.data.messages.some((m) => m.status === 'streaming')).toBe(false)
    }
    unsub1()

    // 2. 监听器收到 reasoning-delta 时同步切号，旧作用域不得再发出任何增量或完成事件
    const switchBackend = createMockUiBackend({ scenario: 'ready', turnStepDelayMs: 40 })
    const oldRev = switchBackend.getSessionRevision()
    const switchEvents: ChatDomainEvent[] = []
    let switched = false
    const unsub2 = switchBackend.chat.subscribe((ev) => {
      switchEvents.push(ev)
      if (ev.type === 'reasoning-delta' && !switched) {
        switched = true
        switchBackend.switchAccount({ siteId: 'xm', userId: 20002, sessionRevision: oldRev + 1 })
      }
    })

    await switchBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: 'conv-ready-claude', text: '测试回调内切号隔离' })
    await switchBackend.flushTurns()
    expect(switched).toBe(true)
    const staleDeltaOrComplete = switchEvents.filter(
      (e) => e.sessionRevision === oldRev && (e.type === 'message-delta' || e.type === 'turn-completed'),
    )
    expect(staleDeltaOrComplete).toEqual([])
    unsub2()
  })

  it('codex-review P2: unlocks zero-balance chat gate after redemption and preserves message attachments', async () => {
    const backend = createMockUiBackend({ scenario: 'zero-balance', siteId: 'xm' })
    const blocked = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: 'conv-ready-claude',
      text: '零余额尝试发送',
    })
    expect(blocked.ok).toBe(true)
    if (blocked.ok && !blocked.data.accepted) {
      expect(blocked.data.blocked.code).toBe('INSUFFICIENT_BALANCE')
    } else {
      throw new Error('Expected zero-balance sendMessage to be blocked')
    }

    const redeemed = await backend.billing.topup.redeemTopupCode({ code: 'REFILL-ZERO' })
    expect(redeemed.ok).toBe(true)
    const balance = await backend.billing.getBalance()
    expect(balance.ok && balance.data.displayAmount).toBe(10)

    const emptyInvalid = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: 'conv-ready-claude',
      text: '   ',
    })
    expect(emptyInvalid.ok).toBe(false)
    if (!emptyInvalid.ok) {
      expect(emptyInvalid.error.code).toBe('INVALID_INPUT')
    }

    const startedEvents: ChatDomainEvent[] = []
    const unsub = backend.chat.subscribe((ev) => {
      if (ev.type === 'turn-started') startedEvents.push(ev)
    })

    const stagedDesign = await backend.chat.selectAttachments({
      source: 'dialog',
      conversationId: 'conv-ready-claude',
      items: [{ name: 'design.png', kind: 'image', sizeBytes: 2048 }],
    })
    expect(stagedDesign.ok).toBe(true)
    if (!stagedDesign.ok) return
    const attachment = stagedDesign.data.added[0]!
    const resumed = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: 'conv-ready-claude',
      text: '',
      attachments: [attachment],
    })
    expect(resumed.ok).toBe(true)
    expect(resumed.ok && resumed.data.accepted).toBe(true)
    await backend.flushTurns()

    expect(startedEvents).toHaveLength(1)
    if (startedEvents[0]?.type === 'turn-started') {
      expect(startedEvents[0].message.attachments).toEqual([attachment])
    }

    const detail = await backend.chat.getConversation({ conversationId: 'conv-ready-claude' })
    expect(detail.ok).toBe(true)
    if (detail.ok) {
      const userMsg = detail.data.messages.find((m) => m.role === 'user' && m.attachments?.length)
      expect(userMsg?.attachments).toEqual([attachment])
      expect(detail.data.messages.some((m) => m.role === 'assistant' && m.content.includes('design.png'))).toBe(true)
    }
    unsub()
  })

  it('2620-11: sets DeepSeek first with updated specs, billingSource, 4 default cases, mid-conversation lock, and multi-account isolation', async () => {
    const winBackend = createMockUiBackend({ scenario: 'ready', platform: 'windows' })
    const featRes = await winBackend.chat.listProviders()
    expect(featRes.ok).toBe(true)
    if (!featRes.ok) return
    expect(featRes.data.providers.map((p) => p.id)).toEqual(['dsh', 'codex', 'claude', 'grok', 'antigravity'])
    expect(featRes.data.defaultProviderId).toBe('dsh')

    const dsh = featRes.data.providers[0]!
    expect(dsh.models.map((m) => ({ id: m.id, isDefault: m.isDefault, supportsImages: m.supportsImages }))).toEqual([
      { id: 'deepseek-flash', isDefault: true, supportsImages: true },
      { id: 'deepseek-v4-pro', isDefault: false, supportsImages: false },
    ])
    expect(dsh.models[0]?.reasoningEfforts?.map((e) => e.id)).toEqual(['off', 'low', 'high', 'max'])
    expect(dsh.models[0]?.defaultReasoningEffort).toBe('high')
    expect(dsh.permissionSupport).toEqual({ supported: true, modes: ['ask', 'full-access'], defaultMode: 'ask' })
    expect(dsh.interactionModeSupport).toEqual({ supported: false })
    expect(dsh.nativeAppAccess.storageDirectoryKind).toBe('unverified')
    expect(dsh.nativeAppAccess.nativeDesktopVisibility).toBe('unverified')
    expect(dsh.nativeAppAccess.canOpenNativeDesktopApp).toBe(true)
    expect(dsh.nativeAppAccess.canForkToCli).toBe(false)
    expect(dsh.nativeAppAccess.forkToCliUnavailableReason).toContain('社区作品')
    expect(dsh.billingSource.activeSource).toBe('xingmang-account')
    expect(dsh.billingSource.ownCredentialConfigured).toBe(false)
    expect(JSON.stringify(dsh.billingSource)).not.toMatch(/sk-|password|cookie/i)

    const macBackend = createMockUiBackend({ scenario: 'ready', platform: 'macos' })
    const linuxBackend = createMockUiBackend({ scenario: 'ready', platform: 'linux' })
    const macDsh = (await macBackend.chat.listProviders()).ok
      ? (await macBackend.chat.listProviders())
      : null
    const linuxList = await linuxBackend.chat.listProviders()
    expect(macDsh?.ok && macDsh.data.providers[0]?.nativeAppAccess.canOpenNativeDesktopApp).toBe(true)
    expect(linuxList.ok && linuxList.data.providers[0]?.nativeAppAccess.canOpenNativeDesktopApp).toBe(false)
    expect(linuxList.ok && linuxList.data.providers[0]?.nativeAppAccess.nativeDesktopVisibility).toBe('not-visible')

    const createdDsh = await winBackend.chat.createConversation({ providerId: 'dsh' })
    expect(createdDsh.ok).toBe(true)
    if (createdDsh.ok) {
      expect(createdDsh.data.contextUsage).toEqual({ status: 'unknown', reason: 'before-first-reply' })
      expect(createdDsh.data.billingSourceKind).toBe('xingmang-account')
      expect(createdDsh.data.projectFolder.isDefaultWorkspace).toBe(true)
    }

    // 情况 2：仅未安装（not-installed）时默认仍为 dsh
    const notInstalled = createMockUiBackend({ scenario: 'tool-not-installed' })
    const niCatalog = await notInstalled.chat.listProviders()
    expect(niCatalog.ok).toBe(true)
    if (niCatalog.ok) {
      expect(niCatalog.data.defaultProviderId).toBe('dsh')
      expect(niCatalog.data.providers[0]?.availability).toBe('not-installed')
    }

    // 情况 3：no-deepseek 场景下未填自有凭据，dsh 留表标记 not-configured，默认改用 codex 且给出清晰原因
    const noDs = createMockUiBackend({ scenario: 'no-deepseek', userId: 10001 })
    const noDsList = await noDs.chat.listProviders()
    expect(noDsList.ok).toBe(true)
    if (!noDsList.ok) return
    expect(noDsList.data.defaultProviderId).toBe('codex')
    expect(noDsList.data.missingDefaultProviderNotice?.previousValue).toBe('dsh')
    expect(noDsList.data.missingDefaultProviderNotice?.fallbackValue).toBe('codex')
    expect(noDsList.data.missingDefaultProviderNotice?.customerMessage).toContain('自有 DeepSeek 凭据')
    const noDsProvider = noDsList.data.providers.find((p) => p.id === 'dsh')!
    expect(noDsProvider.availability).toBe('not-configured')
    expect(noDsProvider.billingSource.activeSource).toBeNull()
    expect(noDsProvider.billingSource.ownCredentialConfigured).toBe(false)

    const createBlocked = await noDs.chat.createConversation({ providerId: 'dsh' })
    expect(createBlocked.ok).toBe(false)
    if (!createBlocked.ok) expect(createBlocked.error.code).toBe('TOOL_NOT_CONFIGURED')

    // 客户填写自有凭据后，dsh 恢复可用并作为默认；换号 B 不共享凭据也不共享默认选择
    noDs.setOwnDeepSeekCredentialConfigured(true)
    const afterOwn = await noDs.chat.listProviders()
    expect(afterOwn.ok).toBe(true)
    if (!afterOwn.ok) return
    expect(afterOwn.data.defaultProviderId).toBe('dsh')
    expect(afterOwn.data.providers[0]?.billingSource.activeSource).toBe('customer-own-credential')
    expect(afterOwn.data.providers[0]?.billingSource.ownCredentialConfigured).toBe(true)

    // 以自有凭据创建对话；对话开始后即使自有凭据失效也绝不自动换工具或换扣费来源
    const ownConv = await noDs.chat.createConversation({ providerId: 'dsh' })
    expect(ownConv.ok).toBe(true)
    if (!ownConv.ok) return
    expect(ownConv.data.billingSourceKind).toBe('customer-own-credential')

    noDs.setOwnDeepSeekCredentialConfigured(false)
    const midBlocked = await noDs.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: ownConv.data.conversationId, text: '续聊测试' })
    expect(midBlocked.ok).toBe(true)
    if (midBlocked.ok && !midBlocked.data.accepted) {
      expect(midBlocked.data.blocked.code).toBe('TOOL_NOT_CONFIGURED')
    } else {
      throw new Error('Expected mid-conversation locked source to block without auto-switching')
    }

    // 恢复 A 账号凭据，切换到 B 账号（无自有凭据、显式选 claude），切回 A 后 A 仍独立保持 dsh
    noDs.setOwnDeepSeekCredentialConfigured(true)
    noDs.switchAccount({ siteId: 'xm', userId: 20002, sessionRevision: 1 })
    const bList = await noDs.chat.listProviders()
    expect(bList.ok && bList.data.defaultProviderId).toBe('codex')
    expect(bList.ok && bList.data.providers[0]?.availability).toBe('not-configured')
    await noDs.chat.setDefaultProvider({ providerId: 'claude' })

    noDs.switchAccount({ siteId: 'xm', userId: 10001, sessionRevision: 1 })
    const aBackList = await noDs.chat.listProviders()
    expect(aBackList.ok && aBackList.data.defaultProviderId).toBe('dsh')
    expect(aBackList.ok && aBackList.data.providers[0]?.billingSource.ownCredentialConfigured).toBe(true)

    // 情况 4：即使星芒账号有余额且后续关闭站点 DeepSeek，已绑定星芒账号的对话绝不自动跳到自有凭据
    const lockTest = createMockUiBackend({ scenario: 'ready' })
    const xmConv = await lockTest.chat.createConversation({ providerId: 'dsh' })
    expect(xmConv.ok).toBe(true)
    if (!xmConv.ok) return
    lockTest.setOwnDeepSeekCredentialConfigured(true)
    lockTest.setSiteDeepSeekAvailable(false)
    const lockedSend = await lockTest.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: xmConv.data.conversationId, text: '不能自动切源' })
    expect(lockedSend.ok && !lockedSend.data.accepted && lockedSend.data.blocked.code).toBe('TOOL_NOT_CONFIGURED')
  })

  it('opens the folder belonging to the mock conversation and refuses a different selection', async () => {
    const backend = createMockUiBackend({ scenario: 'ready' })
    const created = await backend.chat.createConversation({ providerId: 'dsh' })
    const selection = await backend.chat.selectProjectFolder({ simulatedDisplayName: 'another' })
    expect(created.ok && selection.ok && selection.data.folder).toBeTruthy()
    if (!created.ok || !selection.ok || !selection.data.folder) return
    const { conversationId, projectFolder } = created.data
    const other = { folderId: selection.data.folder.folderId }
    expect(await backend.chat.openProjectFolder({ conversationId, folderId: projectFolder.folderId })).toEqual({ ok: true, data: { opened: true } })
    expect(await backend.chat.openProjectFolder({ ...other, conversationId })).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    expect(await backend.chat.openProjectFolder(other)).toEqual({ ok: true, data: { opened: true } })
  })

  it('2620-12: stages/removes dialog/paste/drop attachments without paths, checks limits & model vision compatibility, and selects project folder', async () => {
    const backend = createMockUiBackend({ scenario: 'ready' })
    const catalog = await backend.chat.listProviders()
    expect(catalog.ok).toBe(true)
    if (!catalog.ok) return
    const { attachmentLimits, defaultProjectFolder } = catalog.data
    expect(defaultProjectFolder.isDefaultWorkspace).toBe(true)
    expect(attachmentLimits.maxCount).toBe(6)

    // 1. 项目目录选择（取消 / 成功不返回本地路径）与创建对话绑定
    const canceledFolder = await backend.chat.selectProjectFolder({ simulateCancel: true })
    expect(canceledFolder.ok && canceledFolder.data).toEqual({ canceled: true, folder: null })

    const selectedFolder = await backend.chat.selectProjectFolder({ simulatedDisplayName: 'my-client-app' })
    expect(selectedFolder.ok).toBe(true)
    if (!selectedFolder.ok || !selectedFolder.data.folder) return
    expect(selectedFolder.data.folder.isDefaultWorkspace).toBe(false)
    expect(selectedFolder.data.folder.displayName).toBe('my-client-app')
    expect(JSON.stringify(selectedFolder.data)).not.toMatch(/C:\\|\/Users\//i)

    const convRes = await backend.chat.createConversation({
      providerId: 'dsh',
      modelId: 'deepseek-flash',
      projectFolderId: selectedFolder.data.folder.folderId,
    })
    expect(convRes.ok).toBe(true)
    if (!convRes.ok) return
    expect(convRes.data.projectFolder.folderId).toBe(selectedFolder.data.folder.folderId)
    expect(convRes.data.projectFolder.displayName).toBe('my-client-app')

    // 2. dialog / paste / drop 暂存附件只返回引用元信息；不收图模型加图报错
    const dialogCancel = await backend.chat.selectAttachments({ source: 'dialog', simulateCancel: true })
    expect(dialogCancel.ok && dialogCancel.data.canceled).toBe(true)

    const pasteImg = await backend.chat.selectAttachments({
      source: 'paste',
      conversationId: convRes.data.conversationId,
      items: [{ name: 'clip.png', kind: 'image', mimeType: 'image/png', sizeBytes: 4096 }],
    })
    expect(pasteImg.ok).toBe(true)
    if (!pasteImg.ok) return
    const imgRef = pasteImg.data.added[0]!
    expect(Object.keys(imgRef).sort()).toEqual(['attachmentId', 'kind', 'mimeType', 'name', 'sizeBytes'])

    const dropText = await backend.chat.selectAttachments({
      source: 'drop',
      conversationId: convRes.data.conversationId,
      items: [{ name: 'notes.md', kind: 'text', mimeType: 'text/markdown', sizeBytes: 512 }],
    })
    expect(dropText.ok).toBe(true)
    if (!dropText.ok) return

    const v4ImgReject = await backend.chat.selectAttachments({
      source: 'dialog',
      providerId: 'dsh',
      modelId: 'deepseek-v4-pro',
      items: [{ name: 'photo.jpg', kind: 'image', sizeBytes: 2048 }],
    })
    expect(v4ImgReject.ok).toBe(false)
    if (!v4ImgReject.ok) {
      expect(v4ImgReject.error.code).toBe('ATTACHMENT_IMAGES_UNSUPPORTED')
    }

    const v4TextOk = await backend.chat.selectAttachments({
      source: 'dialog',
      providerId: 'dsh',
      modelId: 'deepseek-v4-pro',
      items: [{ name: 'spec.txt', kind: 'text', sizeBytes: 1024 }],
    })
    expect(v4TextOk.ok).toBe(true)

    // 3. 数量与大小上限均按后端下发限制拦截
    const singleTooLarge = await backend.chat.selectAttachments({
      source: 'drop',
      items: [{ name: 'huge.bin', kind: 'file', sizeBytes: attachmentLimits.maxSingleFileBytes + 1 }],
    })
    expect(!singleTooLarge.ok && singleTooLarge.error.code).toBe('ATTACHMENT_LIMIT_EXCEEDED')

    const tooMany = await backend.chat.selectAttachments({
      source: 'dialog',
      existingAttachmentIds: [imgRef.attachmentId, dropText.data.added[0]!.attachmentId],
      items: Array.from({ length: attachmentLimits.maxCount - 1 }, (_, i) => ({
        name: `f-${i}.txt`,
        kind: 'text' as const,
        sizeBytes: 100,
      })),
    })
    expect(!tooMany.ok && tooMany.error.code).toBe('ATTACHMENT_LIMIT_EXCEEDED')

    // 4. 切换到纯文字模型 deepseek-v4-pro 时不得悄悄丢弃图片，须保留并返回明确提醒，移除后才能继续发送
    const switchedToTextOnly = await backend.chat.updateConversationOptions({
      conversationId: convRes.data.conversationId,
      modelId: 'deepseek-v4-pro',
    })
    expect(switchedToTextOnly.ok).toBe(true)
    if (!switchedToTextOnly.ok) return
    expect(switchedToTextOnly.data.attachmentWarnings).toHaveLength(1)
    expect(switchedToTextOnly.data.attachmentWarnings[0]?.code).toBe('IMAGES_UNSUPPORTED_BY_MODEL')
    expect(switchedToTextOnly.data.attachmentWarnings[0]?.incompatibleAttachmentIds).toEqual([imgRef.attachmentId])

    const defaultsSwitchedWarn = await backend.chat.updateDefaults({
      providerId: 'dsh',
      modelId: 'deepseek-v4-pro',
      pendingAttachmentIds: [imgRef.attachmentId],
    })
    expect(defaultsSwitchedWarn.ok && defaultsSwitchedWarn.data.attachmentWarnings).toHaveLength(1)

    const sendWithWarnedImg = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: convRes.data.conversationId,
      text: '带图发给纯文字模型应拦截',
      attachments: [imgRef],
    })
    expect(!sendWithWarnedImg.ok && sendWithWarnedImg.error.code).toBe('ATTACHMENT_IMAGES_UNSUPPORTED')

    const removed = await backend.chat.removeAttachment({
      attachmentId: imgRef.attachmentId,
      conversationId: convRes.data.conversationId,
    })
    expect(removed.ok && removed.data).toEqual({ attachmentId: imgRef.attachmentId, removed: true })

    const optsAfterRemove = await backend.chat.getProviderOptions({
      providerId: 'dsh',
      conversationId: convRes.data.conversationId,
    })
    expect(optsAfterRemove.ok && optsAfterRemove.data.attachmentWarnings).toEqual([])

    const sendTextAfterRemove = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: convRes.data.conversationId,
      text: '保留文本附件正常发送',
      attachments: dropText.data.added,
    })
    expect(sendTextAfterRemove.ok && sendTextAfterRemove.data.accepted).toBe(true)
    await backend.flushTurns()

    // 5. 切号后原账号附件与目录标识失效
    const folderIdToTest = selectedFolder.data.folder.folderId
    backend.switchAccount({ siteId: 'xm', userId: 20002, sessionRevision: 1 })
    const crossRemove = await backend.chat.removeAttachment({ attachmentId: dropText.data.added[0]!.attachmentId })
    const crossFolderCreate = await backend.chat.createConversation({
      providerId: 'dsh',
      projectFolderId: folderIdToTest,
    })
    expect(!crossRemove.ok && crossRemove.error.code).toBe('ACCOUNT_SWITCHED')
    expect(!crossFolderCreate.ok && crossFolderCreate.error.code).toBe('ACCOUNT_SWITCHED')
  })

  it('2620-2 regression: exhaustive 256-case partial-patch matrix preserves omitted stale notices', async () => {
    const singleBackend = createMockUiBackend({ scenario: 'stale-defaults' })
    const singleRes = await singleBackend.chat.updateDefaults({ providerId: 'claude', modelId: null })
    expect(singleRes.ok).toBe(true)
    if (singleRes.ok) {
      expect(singleRes.data.missingNotices.map((n) => n.field).sort()).toEqual([
        'interactionMode',
        'permissionMode',
        'reasoningEffort',
      ])
    }
    const singleConv = await singleBackend.chat.createConversation({ providerId: 'claude' })
    expect(singleConv.ok).toBe(true)

    const modelValues = [undefined, null, 'claude-opus-4-6', 'invalid-model'] as const
    const effortValues = [undefined, null, 'low', 'invalid-effort'] as const
    const permValues = [undefined, null, 'auto', 'invalid-perm'] as const
    const interValues = [undefined, null, 'plan', 'invalid-inter'] as const

    let caseCount = 0
    for (const modelId of modelValues) {
      for (const reasoningEffort of effortValues) {
        for (const permissionMode of permValues) {
          for (const interactionMode of interValues) {
            caseCount += 1
            const b = createMockUiBackend({ scenario: 'stale-defaults' })
            const evs: ChatDomainEvent[] = []
            b.chat.subscribe((ev) => evs.push(ev))

            const hasInvalid =
              modelId === 'invalid-model' ||
              reasoningEffort === 'invalid-effort' ||
              permissionMode === 'invalid-perm' ||
              interactionMode === 'invalid-inter'

            const res = await b.chat.updateDefaults({
              providerId: 'claude',
              ...(modelId !== undefined ? { modelId } : {}),
              ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
              ...(permissionMode !== undefined ? { permissionMode } : {}),
              ...(interactionMode !== undefined ? { interactionMode } : {}),
            } as Parameters<typeof b.chat.updateDefaults>[0])

            const expectedRemainingNotices: string[] = []
            if (modelId === undefined) expectedRemainingNotices.push('model')
            if (reasoningEffort === undefined) expectedRemainingNotices.push('reasoningEffort')
            if (permissionMode === undefined) expectedRemainingNotices.push('permissionMode')
            if (interactionMode === undefined) expectedRemainingNotices.push('interactionMode')
            expectedRemainingNotices.sort()

            const readBack = await b.chat.getDefaults({ providerId: 'claude' })
            expect(readBack.ok).toBe(true)
            if (!readBack.ok) throw new Error('Expected getDefaults ok')

            if (hasInvalid) {
              expect(res.ok).toBe(false)
              expect(evs).toEqual([])
              expect(readBack.data.missingNotices.map((n) => n.field).sort()).toEqual([
                'interactionMode',
                'model',
                'permissionMode',
                'reasoningEffort',
              ])
            } else {
              expect(res.ok).toBe(true)
              if (res.ok) {
                expect(res.data.missingNotices.map((n) => n.field).sort()).toEqual(expectedRemainingNotices)
                expect(readBack.data.missingNotices.map((n) => n.field).sort()).toEqual(expectedRemainingNotices)
              }
              expect(evs).toHaveLength(1)
              expect(evs[0]?.type).toBe('defaults-changed')
              const conv = await b.chat.createConversation({ providerId: 'claude' })
              expect(conv.ok).toBe(true)
            }
          }
        }
      }
    }
    expect(caseCount).toBe(256)
  })

  it('2620-3 regression: aborts multi-subscriber broadcast on synchronous switchAccount/logout in chat and billing', async () => {
    // 1. Chat：sub1 在 message-delta 同步切号，sub2 不得收到旧作用域任何增量或终态
    const chatBackend = createMockUiBackend({ scenario: 'ready', turnStepDelayMs: 30 })
    const oldChatRev = chatBackend.getSessionRevision()
    const sub2ChatEvents: ChatDomainEvent[] = []
    let switchedInChat = false
    chatBackend.chat.subscribe((ev) => {
      if (ev.type === 'message-delta' && ev.sessionRevision === oldChatRev && !switchedInChat) {
        switchedInChat = true
        chatBackend.switchAccount({ siteId: 'xm', userId: 20002, sessionRevision: oldChatRev + 1 })
      }
    })
    chatBackend.chat.subscribe((ev) => {
      sub2ChatEvents.push(ev)
    })

    await chatBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: 'conv-ready-claude', text: '多订阅同步切号' })
    sub2ChatEvents.length = 0
    await chatBackend.flushTurns()
    expect(switchedInChat).toBe(true)
    expect(
      sub2ChatEvents.filter(
        (e) =>
          e.sessionRevision === oldChatRev &&
          (e.type === 'message-delta' || e.type === 'turn-completed' || e.type === 'conversation-updated'),
      ),
    ).toEqual([])
    expect(sub2ChatEvents.some((e) => e.type === 'account-scope-reset' && e.sessionRevision === oldChatRev + 1)).toBe(true)

    // 1b. Chat turn-started 时 sub1 同步退出，sub2 不得收到任何 oldRev 事件（含 turn-started 与 conversation-updated）
    const chatLogout = createMockUiBackend({ scenario: 'ready', turnStepDelayMs: 30 })
    const oldLogoutRev = chatLogout.getSessionRevision()
    const sub2LogoutEvents: ChatDomainEvent[] = []
    let loggedOutInChat = false
    chatLogout.chat.subscribe((ev) => {
      if (ev.type === 'turn-started' && ev.sessionRevision === oldLogoutRev && !loggedOutInChat) {
        loggedOutInChat = true
        chatLogout.switchAccount(null)
      }
    })
    chatLogout.chat.subscribe((ev) => {
      sub2LogoutEvents.push(ev)
    })
    await chatLogout.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: 'conv-ready-claude', text: '首事件同步退出' })
    await chatLogout.flushTurns()
    expect(loggedOutInChat).toBe(true)
    expect(sub2LogoutEvents.filter((e) => e.sessionRevision === oldLogoutRev)).toEqual([])
    expect(sub2LogoutEvents.some((e) => e.type === 'account-scope-reset' && e.lease === null)).toBe(true)

    // 2. Billing redeemTopupCode：sub1 收到 balance-changed 同步切号，sub2 不得收到旧 balance-changed 或 usage-changed
    const billingRedeem = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const oldRedeemRev = billingRedeem.getSessionRevision()
    const sub2RedeemEvents: BillingDomainEvent[] = []
    let redeemSwitched = false
    billingRedeem.billing.subscribe((ev) => {
      if (ev.type === 'balance-changed' && ev.sessionRevision === oldRedeemRev && !redeemSwitched) {
        redeemSwitched = true
        billingRedeem.switchAccount({ siteId: 'xm', userId: 20003, sessionRevision: oldRedeemRev + 1 })
      }
    })
    billingRedeem.billing.subscribe((ev) => {
      sub2RedeemEvents.push(ev)
    })
    await billingRedeem.billing.topup.redeemTopupCode({ code: 'MULTI-SUB-REDEEM' })
    expect(redeemSwitched).toBe(true)
    expect(sub2RedeemEvents.filter((e) => e.sessionRevision === oldRedeemRev)).toEqual([])
    expect(sub2RedeemEvents.some((e) => e.type === 'account-scope-reset' && e.sessionRevision === oldRedeemRev + 1)).toBe(
      true,
    )

    // 3. Billing purchaseWithBalance：sub1 收到 balance-changed 同步退出，sub2 不得收到旧 balance-changed 或 subscription-changed
    const billingBuy = createMockUiBackend({ scenario: 'unsubscribed', siteId: 'xm' })
    const oldBuyRev = billingBuy.getSessionRevision()
    const sub2BuyEvents: BillingDomainEvent[] = []
    let buyLoggedOut = false
    billingBuy.billing.subscribe((ev) => {
      if (ev.type === 'balance-changed' && ev.sessionRevision === oldBuyRev && !buyLoggedOut) {
        buyLoggedOut = true
        billingBuy.switchAccount(null)
      }
    })
    billingBuy.billing.subscribe((ev) => {
      sub2BuyEvents.push(ev)
    })
    await billingBuy.billing.subscription.purchaseWithBalance({ planId: 102 })
    expect(buyLoggedOut).toBe(true)
    expect(sub2BuyEvents.filter((e) => e.sessionRevision === oldBuyRev)).toEqual([])
    expect(sub2BuyEvents.some((e) => e.type === 'account-scope-reset' && e.lease === null)).toBe(true)
  })

  it('2620-4 regression: stopping turn 1 in 2nd message-delta and starting turn 2 works under both flushTurns and real timers', async () => {
    // 1. flushTurns 模式
    const flushBackend = createMockUiBackend({ scenario: 'ready', turnStepDelayMs: 40 })
    const flushEvents: ChatDomainEvent[] = []
    let turn1DeltaCount = 0
    let turn1Id = ''
    let turn2Id = ''
    flushBackend.chat.subscribe((ev) => {
      flushEvents.push(ev)
      if (ev.type === 'message-delta' && ev.turnId === turn1Id) {
        turn1DeltaCount += 1
        if (turn1DeltaCount === 2) {
          void flushBackend.chat.stopTurn({ conversationId: ev.conversationId, turnId: turn1Id })
          void flushBackend.chat
            .sendMessage({ clientRequestId: randomUUID(), conversationId: ev.conversationId, text: '第二轮续发' })
            .then((res) => {
              if (res.ok && res.data.accepted) turn2Id = res.data.turnId
            })
        }
      }
    })

    const sent1 = await flushBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: 'conv-ready-claude', text: '第一轮测试' })
    expect(sent1.ok && sent1.data.accepted).toBe(true)
    if (!sent1.ok || !sent1.data.accepted) return
    turn1Id = sent1.data.turnId

    await flushBackend.flushTurns()
    expect(turn1DeltaCount).toBe(2)
    expect(turn2Id).not.toBe('')

    const midConv = await flushBackend.chat.getConversation({ conversationId: 'conv-ready-claude' })
    expect(midConv.ok && midConv.data.runState).toBe('running')
    expect(midConv.ok && midConv.data.activeTurnId).toBe(turn2Id)

    await flushBackend.flushTurns()
    const afterFlush2 = await flushBackend.chat.getConversation({ conversationId: 'conv-ready-claude' })
    expect(afterFlush2.ok && afterFlush2.data.runState).toBe('idle')
    expect(flushEvents.some((e) => e.type === 'turn-stopped' && e.turnId === turn1Id)).toBe(true)
    expect(flushEvents.some((e) => e.type === 'turn-completed' && e.turnId === turn1Id)).toBe(false)
    expect(flushEvents.some((e) => e.type === 'turn-completed' && e.turnId === turn2Id)).toBe(true)

    // 2. 真实定时器模式
    const timerBackend = createMockUiBackend({ scenario: 'ready', turnStepDelayMs: 15 })
    const timerEvents: ChatDomainEvent[] = []
    let t1Deltas = 0
    let t1Id = ''
    let t2Id = ''
    let doneResolve: (() => void) | null = null
    const donePromise = new Promise<void>((resolve) => {
      doneResolve = resolve
    })

    timerBackend.chat.subscribe((ev) => {
      timerEvents.push(ev)
      if (ev.type === 'message-delta' && ev.turnId === t1Id) {
        t1Deltas += 1
        if (t1Deltas === 2) {
          void timerBackend.chat.stopTurn({ conversationId: ev.conversationId, turnId: t1Id })
          void timerBackend.chat
            .sendMessage({ clientRequestId: randomUUID(), conversationId: ev.conversationId, text: '真实定时器第二轮' })
            .then((res) => {
              if (res.ok && res.data.accepted) t2Id = res.data.turnId
            })
        }
      }
      if (ev.type === 'turn-completed' && ev.turnId === t2Id) {
        doneResolve?.()
      }
    })

    const tSent1 = await timerBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: 'conv-ready-claude', text: '真实定时器第一轮' })
    expect(tSent1.ok && tSent1.data.accepted).toBe(true)
    if (!tSent1.ok || !tSent1.data.accepted) return
    t1Id = tSent1.data.turnId

    await donePromise
    expect(timerEvents.some((e) => e.type === 'turn-stopped' && e.turnId === t1Id)).toBe(true)
    expect(timerEvents.some((e) => e.type === 'turn-completed' && e.turnId === t1Id)).toBe(false)
    expect(timerEvents.some((e) => e.type === 'turn-completed' && e.turnId === t2Id)).toBe(true)
  })

  it('2620-9 regression: keeps xm raw quota unrounded across 1, 2_499_999, and 2_500_000 thresholds', async () => {
    const backend = createMockUiBackend({ scenario: 'zero-balance', siteId: 'xm' })
    await backend.billing.topup.transferAffiliateQuota({ quota: 1 })
    const bal1 = await backend.billing.getBalance()
    expect(bal1.ok).toBe(true)
    if (bal1.ok) {
      expect(bal1.data.quota).toBe(1)
      expect(bal1.data.displayAmount).toBe(1 / 500_000)
      expect(bal1.data.displayAmount).toBeGreaterThan(0)
    }

    await backend.billing.topup.transferAffiliateQuota({ quota: 2_499_998 })
    const balAlmost5 = await backend.billing.getBalance()
    expect(balAlmost5.ok).toBe(true)
    if (balAlmost5.ok) {
      expect(balAlmost5.data.quota).toBe(2_499_999)
      expect(balAlmost5.data.displayAmount).toBe(2_499_999 / 500_000)
      expect(balAlmost5.data.displayAmount).toBeLessThan(5)
    }

    const buy5Before = await backend.billing.subscription.purchaseWithBalance({ planId: 102 })
    expect(buy5Before.ok).toBe(false)
    if (!buy5Before.ok) expect(buy5Before.error.code).toBe('INSUFFICIENT_BALANCE')

    await backend.billing.topup.transferAffiliateQuota({ quota: 1 })
    const balExact5 = await backend.billing.getBalance()
    expect(balExact5.ok && balExact5.data.quota).toBe(2_500_000)
    expect(balExact5.ok && balExact5.data.displayAmount).toBe(5)

    const buy5Exact = await backend.billing.subscription.purchaseWithBalance({ planId: 102 })
    expect(buy5Exact.ok && buy5Exact.data.purchased).toBe(true)
    const balAfterBuy = await backend.billing.getBalance()
    expect(balAfterBuy.ok && balAfterBuy.data.displayAmount).toBe(0)
  })

  it('2620-13: lists 5 homepage providers (grok & antigravity unavailable), optional contextWindowTokens, and skill prefix translation', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', platform: 'windows' })
    const listRes = await backend.chat.listProviders()
    expect(listRes.ok).toBe(true)
    if (!listRes.ok) return

    // 1. 首页 5 家清单与状态（仅前三家可用，Grok 与 Antigravity 返回 unavailable + unverified 账号状态）
    expect(listRes.data.providers.map((p) => p.id)).toEqual(['dsh', 'codex', 'claude', 'grok', 'antigravity'])
    expect(listRes.data.providers.every((p) => p.homepageFeatured)).toBe(true)

    const dsh = listRes.data.providers.find((p) => p.id === 'dsh')!
    const codex = listRes.data.providers.find((p) => p.id === 'codex')!
    const claude = listRes.data.providers.find((p) => p.id === 'claude')!
    const grok = listRes.data.providers.find((p) => p.id === 'grok')!
    const agy = listRes.data.providers.find((p) => p.id === 'antigravity')!

    expect(dsh.availability).toBe('ready')
    expect(codex.availability).toBe('ready')
    expect(claude.availability).toBe('ready')

    expect(grok.availability).toBe('unavailable')
    expect(grok.unavailableReason).toBeTruthy()
    expect(grok.models).toEqual([])
    expect(grok.billingSource.availableSources[0]?.supportStatus).toBe('unverified')

    expect(agy.availability).toBe('unavailable')
    expect(agy.unavailableReason).toBeTruthy()
    expect(agy.models).toEqual([])
    expect(agy.permissionSupport).toEqual({
      supported: true,
      modes: ['ask', 'accept-edits', 'auto', 'full-access'],
      defaultMode: 'ask',
    })
    expect(agy.billingSource.availableSources[0]?.supportStatus).toBe('unverified')

    const createGrok = await backend.chat.createConversation({ providerId: 'grok' })
    const createAgy = await backend.chat.createConversation({ providerId: 'antigravity' })
    expect(!createGrok.ok && createGrok.error.code).toBe('PROVIDER_UNAVAILABLE')
    expect(!createAgy.ok && createAgy.error.code).toBe('PROVIDER_UNAVAILABLE')

    // 2. 未开始对话前即可从工具与选项接口读取可缺省上下文窗口；读不到时省略，绝不写死
    expect(dsh.models.find((m) => m.id === 'deepseek-flash')?.contextWindowTokens).toBe(128_000)
    const v4Pro = dsh.models.find((m) => m.id === 'deepseek-v4-pro')!
    expect('contextWindowTokens' in v4Pro).toBe(false)
    expect(codex.models.find((m) => m.id === 'gpt-5.4')?.contextWindowTokens).toBe(400_000)
    expect('contextWindowTokens' in codex.models.find((m) => m.id === 'gpt-4.1-mini')!).toBe(false)
    expect(claude.models.find((m) => m.id === 'claude-sonnet-4-6')?.contextWindowTokens).toBe(200_000)

    const dshOpts = await backend.chat.getProviderOptions({ providerId: 'dsh' })
    expect(dshOpts.ok).toBe(true)
    if (dshOpts.ok) {
      expect(dshOpts.data.models.find((m) => m.id === 'deepseek-flash')?.contextWindowTokens).toBe(128_000)
      expect(dshOpts.data.skillSupport).toEqual({ supported: true, invocationPrefix: '/', maxSkillsPerMessage: 16 })
    }

    const unknownCtx = createMockUiBackend({ scenario: 'context-unknown' })
    const unknownList = await unknownCtx.chat.listProviders()
    expect(unknownList.ok).toBe(true)
    if (unknownList.ok) {
      for (const provider of unknownList.data.providers) {
        for (const model of provider.models) {
          expect('contextWindowTokens' in model).toBe(false)
        }
      }
    }

    // 3. 发送消息附带技能：后端按工具规则转换（DeepSeek / Claude 用 /，Codex 用 $），不支持或格式有误返回明确原因
    const dshConv = await backend.chat.createConversation({ providerId: 'dsh' })
    const codexConv = await backend.chat.createConversation({ providerId: 'codex' })
    const claudeConv = await backend.chat.createConversation({ providerId: 'claude' })
    if (!dshConv.ok || !codexConv.ok || !claudeConv.ok) throw new Error('Expected ready conversations')

    const skillEvents: ChatDomainEvent[] = []
    backend.chat.subscribe((ev) => skillEvents.push(ev))

    const dshSkillSend = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: dshConv.data.conversationId,
      text: '',
      skillIds: ['code-review', 'spec-audit'],
    })
    const codexSkillSend = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: codexConv.data.conversationId,
      text: '按约定检查边界',
      skillIds: ['code-review'],
    })
    const claudeSkillSend = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: claudeConv.data.conversationId,
      text: '顺便看下日志',
      skillIds: ['code-review'],
    })
    expect(dshSkillSend.ok && dshSkillSend.data.accepted).toBe(true)
    expect(codexSkillSend.ok && codexSkillSend.data.accepted).toBe(true)
    expect(claudeSkillSend.ok && claudeSkillSend.data.accepted).toBe(true)
    await backend.flushTurns()

    const dshDetail = await backend.chat.getConversation({ conversationId: dshConv.data.conversationId })
    const codexDetail = await backend.chat.getConversation({ conversationId: codexConv.data.conversationId })
    const claudeDetail = await backend.chat.getConversation({ conversationId: claudeConv.data.conversationId })

    expect(dshDetail.ok && dshDetail.data.messages.find((m) => m.role === 'user')?.skillIds).toEqual([
      'code-review',
      'spec-audit',
    ])
    expect(
      dshDetail.ok && dshDetail.data.messages.some((m) => m.role === 'assistant' && m.content.includes('/code-review /spec-audit')),
    ).toBe(true)
    expect(
      codexDetail.ok && codexDetail.data.messages.some((m) => m.role === 'assistant' && m.content.includes('$code-review')),
    ).toBe(true)
    expect(
      claudeDetail.ok && claudeDetail.data.messages.some((m) => m.role === 'assistant' && m.content.includes('/code-review')),
    ).toBe(true)
    expect(
      skillEvents.some(
        (ev) => ev.type === 'turn-started' && ev.conversationId === dshConv.data.conversationId && ev.message.skillIds?.length === 2,
      ),
    ).toBe(true)

    // 传入自带前缀或超限数量均拒绝
    const badPrefixSkill = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: dshConv.data.conversationId,
      text: '带前缀非法',
      skillIds: ['/code-review'],
    })
    expect(!badPrefixSkill.ok && badPrefixSkill.error.code).toBe('INVALID_INPUT')

    const tooManySkills = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: dshConv.data.conversationId,
      text: '超限技能数',
      skillIds: Array.from({ length: 17 }, (_, idx) => `skill-${idx}`),
    })
    expect(!tooManySkills.ok && tooManySkills.error.code).toBe('INVALID_INPUT')

    // 工具不支持技能时明确返回 SKILL_UNSUPPORTED 与原因
    backend.setProviderSkillSupport('dsh', false)
    const unsupportedSkillOpts = await backend.chat.getProviderOptions({ providerId: 'dsh' })
    expect(unsupportedSkillOpts.ok && unsupportedSkillOpts.data.skillSupport.supported).toBe(false)
    const unsupportedSkillSend = await backend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: dshConv.data.conversationId,
      text: '此时不支持技能',
      skillIds: ['code-review'],
    })
    expect(unsupportedSkillSend.ok).toBe(false)
    if (!unsupportedSkillSend.ok) {
      expect(unsupportedSkillSend.error.code).toBe('SKILL_UNSUPPORTED')
      expect(unsupportedSkillSend.error.customerMessage).toContain('DeepSeek')
    }
  })

  it('Round-3 (2620-3 & 2620-4): guarantees cross-domain reset consistency on both sites and strict same-revision FIFO stop/restart ordering across multiple subscribers', async () => {
    // 1. 2620-3 (#5037486084): 两站（xm / api）多订阅在 chat reset 回调内读取版本/余额、兑换与同步重入 switchAccount，重置结果一致且无陈旧重置覆盖
    for (const siteId of ['xm', 'api'] as const) {
      const backend = createMockUiBackend({ scenario: 'ready', siteId, userId: 20000 })
      const billingResets1: Array<{ readonly userId: number | null; readonly rev: number }> = []
      const billingResets2: Array<{ readonly userId: number | null; readonly rev: number }> = []
      let chatResetRev = -1
      let balanceInsideChatReset: number | null = null
      let switchedInsideReset = false
      let redeemPromise: Promise<unknown> | null = null

      backend.billing.subscribe((ev) => {
        if (ev.type === 'account-scope-reset') {
          billingResets1.push({ userId: ev.lease?.userId ?? null, rev: ev.sessionRevision })
        }
      })
      backend.billing.subscribe((ev) => {
        if (ev.type === 'account-scope-reset') {
          billingResets2.push({ userId: ev.lease?.userId ?? null, rev: ev.sessionRevision })
        }
      })

      backend.chat.subscribe((ev) => {
        if (ev.type === 'account-scope-reset' && ev.lease?.userId === 20001 && !switchedInsideReset) {
          switchedInsideReset = true
          chatResetRev = backend.getSessionRevision()
          void backend.billing.getBalance().then((bal) => {
            if (bal.ok) balanceInsideChatReset = bal.data.displayAmount
          })
          backend.switchAccount({ siteId, userId: 20002, sessionRevision: 3 })
          redeemPromise = backend.billing.topup.redeemTopupCode({ code: `REENTRY-${siteId}-20002` })
        }
      })

      backend.switchAccount({ siteId, userId: 20001, sessionRevision: 2 })
      expect(switchedInsideReset).toBe(true)
      expect(chatResetRev).toBe(2)
      if (redeemPromise) {
        await redeemPromise
      }
      expect(balanceInsideChatReset).toBe(siteId === 'xm' ? 25.5 : 18.2)

      const finalBal = await backend.billing.getBalance()
      expect(finalBal.ok && finalBal.data.displayAmount).toBe(siteId === 'xm' ? 35.5 : 28.2)
      expect(billingResets1).toEqual([{ userId: 20002, rev: 3 }])
      expect(billingResets2).toEqual([{ userId: 20002, rev: 3 }])

      // setScenario('zero-balance') 触发的 providers-changed 回调同步切号+兑换时，新账号余额不得被覆盖
      let stateChangedReentry = false
      let stateRedeemPromise: Promise<unknown> | null = null
      backend.switchAccount({ siteId, userId: 20003, sessionRevision: 4 })
      backend.chat.subscribe((ev) => {
        if (ev.type === 'providers-changed' && ev.sessionRevision === 4 && !stateChangedReentry) {
          stateChangedReentry = true
          backend.switchAccount({ siteId, userId: 20004, sessionRevision: 5 })
          stateRedeemPromise = backend.billing.topup.redeemTopupCode({ code: `STATE-${siteId}-20004` })
        }
      })
      backend.setScenario('zero-balance')
      if (stateRedeemPromise) {
        await stateRedeemPromise
      }
      const afterStateBal = await backend.billing.getBalance()
      expect(afterStateBal.ok && afterStateBal.data.displayAmount).toBe(10)
    }

    // 2. 2620-4 (#5037486100): 两站 × {flushTurns, 真实定时器} × 多停机点，第二个订阅方严格有序、停后无旧轮增量或倒流 running，第 2 分片停止保留全量正文且续发不丢
    for (const siteId of ['xm', 'api'] as const) {
      for (const mode of ['flush', 'timer'] as const) {
        for (const triggerPoint of ['turn-started', 'reasoning-delta', 'message-delta-1', 'message-delta-2'] as const) {
          const backend = createMockUiBackend({
            scenario: 'ready',
            siteId,
            turnStepDelayMs: mode === 'timer' ? 5 : 40,
          })
          const conv = await backend.chat.createConversation({ providerId: 'claude' })
          expect(conv.ok).toBe(true)
          if (!conv.ok) return

          const sub1Events: ChatDomainEvent[] = []
          const sub2Events: ChatDomainEvent[] = []
          let turn1Id = ''
          let turn2Id = ''
          let stopped = false
          let turn1Deltas = ''
          let deltaSeen = 0
          let turn2Completed = false

          const maybeTriggerStopAndContinue = (ev: ChatDomainEvent): void => {
            if (ev.type === 'turn-started' && ev.conversationId === conv.data.conversationId && turn1Id === '') {
              turn1Id = ev.turnId
            }
            if (ev.type === 'message-delta' && ev.turnId === turn1Id) {
              turn1Deltas += ev.delta
              deltaSeen += 1
            }
            if (
              stopped ||
              !('conversationId' in ev) ||
              ev.conversationId !== conv.data.conversationId ||
              !('turnId' in ev) ||
              ev.turnId !== turn1Id
            ) {
              return
            }
            const shouldTrigger =
              (triggerPoint === 'turn-started' && ev.type === 'turn-started') ||
              (triggerPoint === 'reasoning-delta' && ev.type === 'reasoning-delta') ||
              (triggerPoint === 'message-delta-1' && ev.type === 'message-delta' && deltaSeen === 1) ||
              (triggerPoint === 'message-delta-2' && ev.type === 'message-delta' && deltaSeen === 2)
            if (!shouldTrigger) return
            stopped = true
            void backend.chat.stopTurn({ conversationId: conv.data.conversationId, turnId: turn1Id })
            void backend.chat
              .sendMessage({ clientRequestId: randomUUID(), conversationId: conv.data.conversationId, text: '停止后立即续发第二轮' })
              .then((res) => {
                if (res.ok && res.data.accepted) {
                  turn2Id = res.data.turnId
                }
              })
          }

          backend.chat.subscribe((ev) => {
            sub1Events.push(ev)
            maybeTriggerStopAndContinue(ev)
          })
          backend.chat.subscribe((ev) => {
            sub2Events.push(ev)
            if (ev.type === 'turn-completed' && turn2Id !== '' && ev.turnId === turn2Id) {
              turn2Completed = true
            }
          })

          const sent1 = await backend.chat.sendMessage({
            clientRequestId: randomUUID(),
            conversationId: conv.data.conversationId,
            text: '校验多订阅停机有序性与第二分片完整正文',
          })
          expect(sent1.ok && sent1.data.accepted).toBe(true)
          if (!sent1.ok || !sent1.data.accepted) return
          expect(turn1Id).toBe(sent1.data.turnId)

          if (mode === 'flush') {
            if (!stopped) {
              await backend.flushTurns()
            }
            // turn2 已启动，再推进一次直到空闲
            await backend.flushTurns()
          } else {
            const deadline = Date.now() + 2000
            while (!turn2Completed && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 8))
            }
          }

          expect(stopped).toBe(true)
          expect(turn2Id).not.toBe('')
          expect(turn2Completed).toBe(true)

          // 校验 sub1 与 sub2 收到的事件序完全一致，且 turn-stopped(turn1) 后绝无 turn1 的增量/完成或 running 倒流
          for (const stream of [sub1Events, sub2Events]) {
            const relevant = stream.filter(
              (e) =>
                ('conversationId' in e && e.conversationId === conv.data.conversationId) ||
                ('conversation' in e && e.conversation.conversationId === conv.data.conversationId),
            )
            const stopIdx = relevant.findIndex((e) => e.type === 'turn-stopped' && e.turnId === turn1Id)
            expect(stopIdx).toBeGreaterThanOrEqual(0)
            const afterStop = relevant.slice(stopIdx + 1)
            expect(afterStop.some((e) => 'turnId' in e && e.turnId === turn1Id)).toBe(false)
            const postStopEvent = relevant[stopIdx + 1]
            expect(postStopEvent?.type).toBe('conversation-updated')
            if (postStopEvent?.type === 'conversation-updated') {
              expect(postStopEvent.conversation.runState).toBe('idle')
            }
            const t2CompleteIdx = relevant.findIndex((e) => e.type === 'turn-completed' && e.turnId === turn2Id)
            expect(t2CompleteIdx).toBeGreaterThan(stopIdx + 1)
            const lastEvent = relevant[relevant.length - 1]
            expect(lastEvent?.type).toBe('conversation-updated')
            if (lastEvent?.type === 'conversation-updated') {
              expect(lastEvent.conversation.runState).toBe('idle')
              expect(lastEvent.conversation.activeTurnId).toBeNull()
            }
          }

          const finalDetail = await backend.chat.getConversation({ conversationId: conv.data.conversationId })
          expect(finalDetail.ok).toBe(true)
          if (finalDetail.ok) {
            expect(finalDetail.data.runState).toBe('idle')
            const stoppedAssistant = finalDetail.data.messages.find(
              (m) => m.turnId === turn1Id && m.role === 'assistant',
            )
            if (triggerPoint === 'message-delta-1' || triggerPoint === 'message-delta-2') {
              expect(stoppedAssistant?.status).toBe('stopped')
              expect(stoppedAssistant?.content).toBe(turn1Deltas)
              if (triggerPoint === 'message-delta-2') {
                expect(deltaSeen).toBe(2)
              }
            } else {
              expect(stoppedAssistant).toBeUndefined()
            }
            const completedT2 = finalDetail.data.messages.find((m) => m.turnId === turn2Id && m.role === 'assistant')
            expect(completedT2?.status).toBe('completed')
          }
        }
      }
    }
  })

  it('Round-3 (2620-11, 2620-12, 2620-13, 2620-14, 2620-15): preserves stale-defaults saves across A->B->A, hardens attachments/folders & quota resets, matches model context windows, enforces subscription_only funds, and guards non-array skillIds', async () => {
    // 1. 2620-11: stale-defaults 仅初始化植入一次，A 修改默认厂商与权限后切 B 再回 A 不被重新覆盖，B 不受影响
    const staleIsoBackend = createMockUiBackend({ scenario: 'stale-defaults', siteId: 'xm', userId: 10001 })
    const aInitDef = await staleIsoBackend.chat.getDefaultProvider()
    expect(aInitDef.ok && aInitDef.data.missingNotice).not.toBeNull()

    const aSetProvider = await staleIsoBackend.chat.setDefaultProvider({ providerId: 'claude' })
    expect(aSetProvider.ok && aSetProvider.data.defaultProviderId).toBe('claude')
    const aUpdateClaude = await staleIsoBackend.chat.updateDefaults({
      providerId: 'claude',
      modelId: 'claude-sonnet-4-6',
      reasoningEffort: 'medium',
      permissionMode: 'full-access',
      interactionMode: 'default',
    })
    expect(aUpdateClaude.ok && aUpdateClaude.data.missingNotices).toEqual([])

    staleIsoBackend.switchAccount({ siteId: 'xm', userId: 10002, sessionRevision: 2 })
    const bDef = await staleIsoBackend.chat.getDefaultProvider()
    const bClaude = await staleIsoBackend.chat.getDefaults({ providerId: 'claude' })
    expect(bDef.ok && bDef.data.missingNotice?.previousValue).toBe('legacy-provider')
    expect(bClaude.ok && bClaude.data.missingNotices.length).toBeGreaterThanOrEqual(4)

    staleIsoBackend.switchAccount({ siteId: 'xm', userId: 10001, sessionRevision: 3 })
    const aBackDef = await staleIsoBackend.chat.getDefaultProvider()
    const aBackCatalog = await staleIsoBackend.chat.listProviders()
    const aBackClaude = await staleIsoBackend.chat.getDefaults({ providerId: 'claude' })
    expect(aBackDef.ok && aBackDef.data.defaultProviderId).toBe('claude')
    expect(aBackDef.ok && aBackDef.data.missingNotice).toBeNull()
    expect(aBackCatalog.ok && aBackCatalog.data.missingDefaultProviderNotice).toBeNull()
    expect(aBackClaude.ok).toBe(true)
    if (aBackClaude.ok) {
      expect(aBackClaude.data.modelId).toBe('claude-sonnet-4-6')
      expect(aBackClaude.data.permissionMode).toBe('full-access')
      expect(aBackClaude.data.missingNotices).toEqual([])
    }

    // 2. 2620-12 (#5037486106): 附件/目录越权与敏感展示字样拦截、允许字段裁剪、allowedKinds=['file']、6 项及 25 MiB 耗尽后清零且无陈旧模型警告
    const attBackend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const badNames = ['C:\\Users\\alice\\a.png', '/Users/alice/a.png', '../a.txt', 'sk-live123.txt']
    for (const badName of badNames) {
      const badAtt = await attBackend.chat.selectAttachments({
        items: [{ name: badName, kind: 'file', sizeBytes: 128 }],
      })
      expect(!badAtt.ok && badAtt.error.code).toBe('INVALID_INPUT')

      const badFolder = await attBackend.chat.selectProjectFolder({ simulatedDisplayName: badName })
      expect(!badFolder.ok && badFolder.error.code).toBe('INVALID_INPUT')

      const badLabelConv = await attBackend.chat.createConversation({
        providerId: 'dsh',
        projectLabel: badName,
      })
      expect(!badLabelConv.ok && badLabelConv.error.code).toBe('INVALID_INPUT')
    }
    const badMime = await attBackend.chat.selectAttachments({
      items: [{ name: 'ok.txt', kind: 'text', mimeType: 'bad-mime', sizeBytes: 100 }],
    })
    expect(!badMime.ok && badMime.error.code).toBe('INVALID_INPUT')
    const emptyFolder = await attBackend.chat.selectProjectFolder({ simulatedDisplayName: '   ' })
    expect(!emptyFolder.ok && emptyFolder.error.code).toBe('INVALID_INPUT')

    // allowedKinds 仅传 ['file'] 且省略 items 时默认样例必须合法
    const fileOnlySample = await attBackend.chat.selectAttachments({
      source: 'dialog',
      providerId: 'dsh',
      modelId: 'deepseek-v4-pro',
      allowedKinds: ['file'],
    })
    expect(fileOnlySample.ok).toBe(true)
    if (fileOnlySample.ok) {
      expect(fileOnlySample.data.added[0]?.kind).toBe('file')
      await attBackend.chat.removeAttachment({ attachmentId: fileOnlySample.data.added[0]!.attachmentId })
    }

    const attConv = await attBackend.chat.createConversation({ providerId: 'dsh', modelId: 'deepseek-flash' })
    const otherConv = await attBackend.chat.createConversation({ providerId: 'dsh', modelId: 'deepseek-flash' })
    expect(attConv.ok && otherConv.ok).toBe(true)
    if (!attConv.ok || !otherConv.ok) return

    // 传入多余未知字段时必须被裁剪，选择结果、事件、历史和回复仅含允许字段且无泄漏
    const extraSelected = await attBackend.chat.selectAttachments({
      conversationId: attConv.data.conversationId,
      items: [
        {
          name: 'clean-doc.md',
          kind: 'text',
          mimeType: 'text/markdown',
          sizeBytes: 256,
          ...({ hiddenLocation: '/Users/alice/secret.md' } as Record<string, unknown>),
        } as unknown as { name: string; kind: 'text'; mimeType: string; sizeBytes: number },
      ],
    })
    expect(extraSelected.ok).toBe(true)
    if (!extraSelected.ok) return
    expect(Object.keys(extraSelected.data.added[0]!).sort()).toEqual([
      'attachmentId',
      'kind',
      'mimeType',
      'name',
      'sizeBytes',
    ])
    expect(JSON.stringify(extraSelected.data)).not.toContain('hiddenLocation')

    // 未暂存、跨对话、重复附件标识必须被拒绝
    const forgedSend = await attBackend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: attConv.data.conversationId,
      text: '伪造附件标识',
      attachments: [{ attachmentId: 'forged-att-id', name: 'x.txt', kind: 'text', sizeBytes: 100 }],
    })
    expect(!forgedSend.ok && forgedSend.error.code).toBe('ATTACHMENT_NOT_FOUND')

    const crossConvSend = await attBackend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: otherConv.data.conversationId,
      text: '跨对话借用附件',
      attachments: extraSelected.data.added,
    })
    expect(!crossConvSend.ok && crossConvSend.error.code).toBe('ATTACHMENT_NOT_FOUND')

    const crossConvOpts = await attBackend.chat.getProviderOptions({
      providerId: 'dsh',
      conversationId: otherConv.data.conversationId,
      pendingAttachmentIds: [extraSelected.data.added[0]!.attachmentId],
    })
    expect(!crossConvOpts.ok && crossConvOpts.error.code).toBe('ATTACHMENT_NOT_FOUND')

    const dupAttSend = await attBackend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: attConv.data.conversationId,
      text: '重复附件',
      attachments: [extraSelected.data.added[0]!, extraSelected.data.added[0]!],
    })
    expect(!dupAttSend.ok && dupAttSend.error.code).toBe('INVALID_INPUT')

    // 发送时篡改 name 或附加额外属性必须被拦截/剥离
    const tamperedSend = await attBackend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: attConv.data.conversationId,
      text: '篡改附件名',
      attachments: [{ ...extraSelected.data.added[0]!, name: 'C:\\Users\\alice\\leak.md' }],
    })
    expect(!tamperedSend.ok && tamperedSend.error.code).toBe('INVALID_INPUT')

    await attBackend.chat.removeAttachment({
      conversationId: attConv.data.conversationId,
      attachmentId: extraSelected.data.added[0]!.attachmentId,
    })

    // 满 6 个附件（含 1 张图）发送后，下一轮可加文件、切到纯文字模型无警告、历史保留原引用
    const selectedSix = await attBackend.chat.selectAttachments({
      conversationId: attConv.data.conversationId,
      items: [
        { name: 'shot.png', kind: 'image', mimeType: 'image/png', sizeBytes: 1024 },
        { name: 'note-1.txt', kind: 'file', mimeType: 'text/plain', sizeBytes: 512 },
        { name: 'note-2.txt', kind: 'file', mimeType: 'text/plain', sizeBytes: 512 },
        { name: 'note-3.txt', kind: 'file', mimeType: 'text/plain', sizeBytes: 512 },
        { name: 'note-4.txt', kind: 'file', mimeType: 'text/plain', sizeBytes: 512 },
        { name: 'note-5.txt', kind: 'file', mimeType: 'text/plain', sizeBytes: 512 },
      ],
    })
    expect(selectedSix.ok && selectedSix.data.added.length === 6).toBe(true)
    if (!selectedSix.ok) return

    const sendSix = await attBackend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: attConv.data.conversationId,
      text: '满额 6 个附件发送',
      attachments: selectedSix.data.added,
    })
    expect(sendSix.ok && sendSix.data.accepted).toBe(true)
    await attBackend.flushTurns()

    const attDetail = await attBackend.chat.getConversation({ conversationId: attConv.data.conversationId })
    expect(attDetail.ok && attDetail.data.messages.find((m) => m.role === 'user')?.attachments).toHaveLength(6)

    const switchV4 = await attBackend.chat.updateConversationOptions({
      conversationId: attConv.data.conversationId,
      modelId: 'deepseek-v4-pro',
    })
    expect(switchV4.ok && switchV4.data.attachmentWarnings).toEqual([])
    const optsV4 = await attBackend.chat.getProviderOptions({
      providerId: 'dsh',
      conversationId: attConv.data.conversationId,
    })
    expect(optsV4.ok && optsV4.data.attachmentWarnings).toEqual([])
    const reuseSent = await attBackend.chat.removeAttachment({
      conversationId: attConv.data.conversationId,
      attachmentId: selectedSix.data.added[0]!.attachmentId,
    })
    expect(!reuseSent.ok && reuseSent.error.code).toBe('ATTACHMENT_NOT_FOUND')

    // 25 MiB 字节上限：发满 24 MiB 时发送前再加 2 MiB 被拒，发完后下一轮加 8 MiB 成功
    const eightMiB = 8 * 1024 * 1024
    const select24MiB = await attBackend.chat.selectAttachments({
      conversationId: attConv.data.conversationId,
      items: [
        { name: 'chunk-1.bin', kind: 'file', sizeBytes: eightMiB },
        { name: 'chunk-2.bin', kind: 'file', sizeBytes: eightMiB },
        { name: 'chunk-3.bin', kind: 'file', sizeBytes: eightMiB },
      ],
    })
    expect(select24MiB.ok).toBe(true)
    if (!select24MiB.ok) return

    const over25MiB = await attBackend.chat.selectAttachments({
      conversationId: attConv.data.conversationId,
      items: [{ name: 'overflow.bin', kind: 'file', sizeBytes: 2 * 1024 * 1024 }],
    })
    expect(!over25MiB.ok && over25MiB.error.code).toBe('ATTACHMENT_LIMIT_EXCEEDED')

    const send24MiB = await attBackend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: attConv.data.conversationId,
      text: '发送 24 MiB 附件',
      attachments: select24MiB.data.added,
    })
    expect(send24MiB.ok && send24MiB.data.accepted).toBe(true)
    await attBackend.flushTurns()

    const next8MiB = await attBackend.chat.selectAttachments({
      conversationId: attConv.data.conversationId,
      items: [{ name: 'next-8m.bin', kind: 'file', sizeBytes: eightMiB }],
    })
    expect(next8MiB.ok && next8MiB.data.added).toHaveLength(1)
    if (next8MiB.ok) {
      attBackend.switchAccount({ siteId: 'xm', userId: 20099, sessionRevision: 9 })
      const crossRemoveStaged = await attBackend.chat.removeAttachment({
        attachmentId: next8MiB.data.added[0]!.attachmentId,
      })
      expect(!crossRemoveStaged.ok && crossRemoveStaged.error.code).toBe('ACCOUNT_SWITCHED')
    }

    // 3. 2620-13 (#5037486115): 目录、context-usage-updated、turn-completed 与 getConversation 四处型号窗口及未知状态完全一致
    const ctxBackend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const ctxEvents: ChatDomainEvent[] = []
    ctxBackend.chat.subscribe((ev) => ctxEvents.push(ev))

    const dshFlash = await ctxBackend.chat.createConversation({ providerId: 'dsh', modelId: 'deepseek-flash' })
    const gpt54 = await ctxBackend.chat.createConversation({ providerId: 'codex', modelId: 'gpt-5.4' })
    const claudeSonnet = await ctxBackend.chat.createConversation({ providerId: 'claude', modelId: 'claude-sonnet-4-6' })
    const dshPro = await ctxBackend.chat.createConversation({ providerId: 'dsh', modelId: 'deepseek-v4-pro' })
    if (!dshFlash.ok || !gpt54.ok || !claudeSonnet.ok || !dshPro.ok) throw new Error('Expected context conversations')

    await ctxBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: dshFlash.data.conversationId, text: '128k 核算' })
    await ctxBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: gpt54.data.conversationId, text: '400k 核算' })
    await ctxBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: claudeSonnet.data.conversationId, text: '200k 核算' })
    await ctxBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: dshPro.data.conversationId, text: '未知窗口模型' })
    await ctxBackend.flushTurns()

    const expectedByConv = [
      {
        convId: dshFlash.data.conversationId,
        expected: {
          status: 'known',
          usedTokens: 28_500,
          windowTokens: 128_000,
          percentage: 22.3,
          estimated: false,
          critical: false,
          breakdown: [{ name: '对话历史', tokens: 28_500, percentage: 22.3 }],
        },
      },
      {
        convId: gpt54.data.conversationId,
        expected: {
          status: 'known',
          usedTokens: 28_500,
          windowTokens: 400_000,
          percentage: 7.1,
          estimated: false,
          critical: false,
          breakdown: [{ name: '对话历史', tokens: 28_500, percentage: 7.1 }],
        },
      },
      {
        convId: claudeSonnet.data.conversationId,
        expected: {
          status: 'known',
          usedTokens: 28_500,
          windowTokens: 200_000,
          percentage: 14.3,
          estimated: false,
          critical: false,
          breakdown: [{ name: '对话历史', tokens: 28_500, percentage: 14.3 }],
        },
      },
      {
        convId: dshPro.data.conversationId,
        expected: {
          status: 'unknown',
          reason: 'provider-unreported',
        },
      },
    ] as const

    for (const item of expectedByConv) {
      const readback = await ctxBackend.chat.getConversation({ conversationId: item.convId })
      const ctxEvent = ctxEvents.find((e) => e.type === 'context-usage-updated' && e.conversationId === item.convId)
      const doneEvent = ctxEvents.find((e) => e.type === 'turn-completed' && e.conversationId === item.convId)
      expect(readback.ok && readback.data.contextUsage).toEqual(item.expected)
      expect(ctxEvent?.type === 'context-usage-updated' && ctxEvent.contextUsage).toEqual(item.expected)
      expect(doneEvent?.type === 'turn-completed' && doneEvent.contextUsage).toEqual(item.expected)
    }

    // 4. 2620-14 (#5037486090): 对齐 subscription-summary.ts，验证 subscription_only 四组对照组与兑换恢复发送
    let fakeNow = new Date('2026-12-24T00:00:00.000Z')
    const subBackend = createMockUiBackend({
      scenario: 'unsubscribed',
      siteId: 'xm',
      now: () => fakeNow,
    })
    const subConv = await subBackend.chat.createConversation({ providerId: 'claude' })
    expect(subConv.ok).toBe(true)
    if (!subConv.ok) return

    await subBackend.billing.subscription.updateBillingPreference({ preference: 'subscription_only' })
    const balWithSubOnly = await subBackend.billing.getBalance()
    expect(balWithSubOnly.ok && balWithSubOnly.data.displayAmount).toBe(25.5)

    // (a) 未购订阅 + subscription_only（钱包有余额）-> 拦截
    const unsubBlocked = await subBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: subConv.data.conversationId, text: '未购订阅' })
    expect(unsubBlocked.ok && !unsubBlocked.data.accepted && unsubBlocked.data.blocked.code).toBe('INSUFFICIENT_BALANCE')

    // (b) 购订有效套餐 + subscription_only -> 放行
    const buyPlan = await subBackend.billing.subscription.purchaseWithBalance({ planId: 101 })
    expect(buyPlan.ok).toBe(true)
    const activeAllowed = await subBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: subConv.data.conversationId, text: '有效订阅' })
    expect(activeAllowed.ok && activeAllowed.data.accepted).toBe(true)
    await subBackend.flushTurns()

    // (c) 套餐刚到期 + subscription_only（钱包仍剩 $5.5）-> 拦截
    fakeNow = new Date('2027-02-01T00:00:00.000Z')
    const expiredBlocked = await subBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: subConv.data.conversationId, text: '刚到期' })
    expect(expiredBlocked.ok && !expiredBlocked.data.accepted && expiredBlocked.data.blocked.code).toBe('INSUFFICIENT_BALANCE')

    // (d) 同到期时点切换为允许钱包回退的偏好（subscription_first / wallet_first）-> 立即放行
    await subBackend.billing.subscription.updateBillingPreference({ preference: 'subscription_first' })
    const fallbackAllowed = await subBackend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: subConv.data.conversationId,
      text: '允许钱包回退',
    })
    expect(fallbackAllowed.ok && fallbackAllowed.data.accepted).toBe(true)
    await subBackend.flushTurns()

    // (e) zero-balance 兑换恢复发送对照组
    subBackend.setScenario('zero-balance')
    const zeroConv = await subBackend.chat.createConversation({ providerId: 'claude' })
    if (!zeroConv.ok) return
    const zeroBlocked = await subBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: zeroConv.data.conversationId, text: '零余额' })
    expect(zeroBlocked.ok && !zeroBlocked.data.accepted && zeroBlocked.data.blocked.code).toBe('INSUFFICIENT_BALANCE')
    await subBackend.billing.topup.redeemTopupCode({ code: 'RECOVER-2620-14' })
    const zeroRecovered = await subBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: zeroConv.data.conversationId, text: '兑换后发送' })
    expect(zeroRecovered.ok && zeroRecovered.data.accepted).toBe(true)
    await subBackend.flushTurns()

    // 5. 2620-15: 非数组 skillIds 必须返回结构化 INVALID_INPUT，不得按字符解析或拒绝 Promise，且零事件/零消息/零轮次
    const skillGuardBackend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const sgConv = await skillGuardBackend.chat.createConversation({ providerId: 'dsh' })
    expect(sgConv.ok).toBe(true)
    if (!sgConv.ok) return

    const sgEvents: ChatDomainEvent[] = []
    skillGuardBackend.chat.subscribe((ev) => sgEvents.push(ev))

    for (const invalidSkills of ['code-review', { length: 1 }, 123, null]) {
      const badSkillRes = await skillGuardBackend.chat.sendMessage({
        clientRequestId: randomUUID(),
        conversationId: sgConv.data.conversationId,
        text: '携带非数组技能标识',
        skillIds: invalidSkills as unknown as readonly string[],
      })
      expect(badSkillRes.ok).toBe(false)
      if (!badSkillRes.ok) {
        expect(badSkillRes.error.code).toBe('INVALID_INPUT')
      }
    }
    const sgDetail = await skillGuardBackend.chat.getConversation({ conversationId: sgConv.data.conversationId })
    expect(sgEvents).toEqual([])
    expect(sgDetail.ok && sgDetail.data.messages).toEqual([])
    expect(sgDetail.ok && sgDetail.data.runState).toBe('idle')
    expect(sgDetail.ok && sgDetail.data.activeTurnId).toBeNull()
  })

  it('Round-4 (2620-4 & 2620-16..21): enforces batch-first FIFO continuations/defaults, unifies subscription expiry, tailors block prompts, invalidates stale context on model switch, validates kind-vs-mimeType, and flushes turn-started callbacks cleanly', async () => {
    // 1. 2620-4: 两站都在停止、完成、上下文、交互答复回调内续发及重置回调内选 Claude，终态与目录最终通知必须与详情一致
    for (const siteId of ['xm', 'api'] as const) {
      for (const callbackTrigger of ['turn-stopped', 'context-usage-updated', 'turn-completed'] as const) {
        const backend = createMockUiBackend({ scenario: 'ready', siteId })
        const conv = await backend.chat.createConversation({ providerId: 'claude' })
        expect(conv.ok).toBe(true)
        if (!conv.ok) return

        const updates: Array<{ readonly runState: string; readonly activeTurnId: string | null }> = []
        let turn1Id = ''
        let turn2Id = ''
        let continued = false

        backend.chat.subscribe((ev) => {
          if (ev.type === 'conversation-updated' && ev.conversation.conversationId === conv.data.conversationId) {
            updates.push({
              runState: ev.conversation.runState,
              activeTurnId: ev.conversation.activeTurnId,
            })
          }
          if (
            !continued &&
            ev.type === callbackTrigger &&
            'conversationId' in ev &&
            ev.conversationId === conv.data.conversationId
          ) {
            continued = true
            void backend.chat
              .sendMessage({ clientRequestId: randomUUID(), conversationId: conv.data.conversationId, text: `回调 ${callbackTrigger} 内续发` })
              .then((res) => {
                if (res.ok && res.data.accepted) {
                  turn2Id = res.data.turnId
                }
              })
          }
        })

        const s1 = await backend.chat.sendMessage({
          clientRequestId: randomUUID(),
          conversationId: conv.data.conversationId,
          text: `准备在 ${callbackTrigger} 续发`,
        })
        expect(s1.ok && s1.data.accepted).toBe(true)
        if (!s1.ok || !s1.data.accepted) return
        turn1Id = s1.data.turnId

        if (callbackTrigger === 'turn-stopped') {
          await backend.chat.stopTurn({ conversationId: conv.data.conversationId, turnId: turn1Id })
        } else {
          await backend.flushTurns()
        }

        expect(continued).toBe(true)
        expect(turn2Id).not.toBe('')
        const midDetail = await backend.chat.getConversation({ conversationId: conv.data.conversationId })
        expect(midDetail.ok && midDetail.data.runState).toBe('running')
        expect(midDetail.ok && midDetail.data.activeTurnId).toBe(turn2Id)
        expect(updates[updates.length - 1]).toEqual({
          runState: 'running',
          activeTurnId: turn2Id,
        })

        await backend.flushTurns()
        const finalDetail = await backend.chat.getConversation({ conversationId: conv.data.conversationId })
        expect(finalDetail.ok && finalDetail.data.runState).toBe('idle')
        expect(updates[updates.length - 1]).toEqual({
          runState: 'idle',
          activeTurnId: null,
        })
      }

      // interactive-request-resolved 回调内续发
      const awaitBackend = createMockUiBackend({ scenario: 'awaiting-answer', siteId })
      const awaitUpdates: Array<{ readonly runState: string; readonly activeTurnId: string | null }> = []
      let awaitTurn2Id = ''
      let awaitContinued = false
      awaitBackend.chat.subscribe((ev) => {
        if (ev.type === 'conversation-updated' && ev.conversation.conversationId === 'conv-await-permission') {
          awaitUpdates.push({
            runState: ev.conversation.runState,
            activeTurnId: ev.conversation.activeTurnId,
          })
        }
        if (
          ev.type === 'interactive-request-resolved' &&
          ev.conversationId === 'conv-await-permission' &&
          !awaitContinued
        ) {
          awaitContinued = true
          void awaitBackend.chat
            .sendMessage({ clientRequestId: randomUUID(), conversationId: 'conv-await-permission', text: '交互答复回调内续发' })
            .then((res) => {
              if (res.ok && res.data.accepted) awaitTurn2Id = res.data.turnId
            })
        }
      })
      const resolved = await awaitBackend.chat.respondInteractiveRequest({
        kind: 'permission',
        conversationId: 'conv-await-permission',
        requestId: 'req-perm-r1-1',
        decision: 'allow-once',
      })
      expect(resolved.ok).toBe(true)
      expect(awaitContinued).toBe(true)
      expect(awaitTurn2Id).not.toBe('')
      const midAwait = await awaitBackend.chat.getConversation({ conversationId: 'conv-await-permission' })
      expect(midAwait.ok && midAwait.data.runState).toBe('running')
      expect(midAwait.ok && midAwait.data.activeTurnId).toBe(awaitTurn2Id)
      expect(awaitUpdates[awaitUpdates.length - 1]).toEqual({
        runState: 'running',
        activeTurnId: awaitTurn2Id,
      })

      await awaitBackend.flushTurns()
      expect(awaitUpdates[awaitUpdates.length - 1]).toEqual({
        runState: 'idle',
        activeTurnId: null,
      })

      // 重置回调内选中 Claude，最后一次 providers-changed 的默认厂商必须等于 claude 且与读回一致
      const resetBackend = createMockUiBackend({ scenario: 'ready', siteId, userId: 30001 })
      const catalogDefaults: Array<string | null> = []
      let pickedClaudeOnReset = false
      resetBackend.chat.subscribe((ev) => {
        if (ev.type === 'account-scope-reset' && ev.sessionRevision === 2 && !pickedClaudeOnReset) {
          pickedClaudeOnReset = true
          void resetBackend.chat.setDefaultProvider({ providerId: 'claude' })
        }
        if (ev.type === 'providers-changed' && ev.sessionRevision === 2) {
          catalogDefaults.push(ev.snapshot.defaultProviderId)
        }
      })
      resetBackend.switchAccount({ siteId, userId: 30002, sessionRevision: 2 })
      expect(pickedClaudeOnReset).toBe(true)
      expect(catalogDefaults[catalogDefaults.length - 1]).toBe('claude')
      const defReadback = await resetBackend.chat.getDefaultProvider()
      const listReadback = await resetBackend.chat.listProviders()
      expect(defReadback.ok && defReadback.data.defaultProviderId).toBe('claude')
      expect(listReadback.ok && listReadback.data.defaultProviderId).toBe('claude')
    }

    // 2. 2620-16: 统一订阅到期边界（到期前 1ms、到期整毫秒、到期后 1ms）在 getSelf() 与发送门禁完全一致且保留历史
    for (const siteId of ['xm', 'api'] as const) {
      let fakeNow = new Date('2026-12-24T00:00:00.000Z')
      const expBackend = createMockUiBackend({
        scenario: siteId === 'xm' ? 'unsubscribed' : 'ready',
        siteId,
        now: () => fakeNow,
      })
      if (siteId === 'xm') {
        await expBackend.billing.subscription.purchaseWithBalance({ planId: 101 })
        await expBackend.billing.subscription.updateBillingPreference({ preference: 'subscription_only' })
      }
      const expConv = await expBackend.chat.createConversation({ providerId: 'claude' })
      expect(expConv.ok).toBe(true)
      if (!expConv.ok) return

      const initialSelf = await expBackend.billing.subscription.getSelf()
      expect(initialSelf.ok && initialSelf.data.state).toBe('subscribed')
      if (!initialSelf.ok) return
      const endsMs = Date.parse(initialSelf.data.activeSubscriptions[0]!.endsAt)

      // (a) 到期前 1 毫秒 -> subscribed 且 activeSubscriptions 非空
      fakeNow = new Date(endsMs - 1)
      const beforeSelf = await expBackend.billing.subscription.getSelf()
      expect(beforeSelf.ok && beforeSelf.data.state).toBe('subscribed')
      expect(beforeSelf.ok && beforeSelf.data.activeSubscriptions).toHaveLength(1)
      const sendBefore = await expBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: expConv.data.conversationId, text: '到期前1ms' })
      expect(sendBefore.ok && sendBefore.data.accepted).toBe(true)
      await expBackend.flushTurns()

      // (b) 恰好到期整毫秒 -> unsubscribed，activeSubscriptions 清空，历史 allSubscriptions 保留为 expired
      fakeNow = new Date(endsMs)
      const atSelf = await expBackend.billing.subscription.getSelf()
      expect(atSelf.ok && atSelf.data.state).toBe('unsubscribed')
      expect(atSelf.ok && atSelf.data.activeSubscriptions).toEqual([])
      expect(atSelf.ok && atSelf.data.allSubscriptions).toHaveLength(1)
      expect(atSelf.ok && atSelf.data.allSubscriptions[0]?.status).toBe('expired')
      if (siteId === 'xm') {
        const sendAt = await expBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: expConv.data.conversationId, text: '整到期' })
        expect(sendAt.ok && !sendAt.data.accepted && sendAt.data.blocked.code).toBe('INSUFFICIENT_BALANCE')
      }

      // (c) 到期后 1 毫秒 -> 保持一致
      fakeNow = new Date(endsMs + 1)
      const afterSelf = await expBackend.billing.subscription.getSelf()
      expect(afterSelf.ok && afterSelf.data.state).toBe('unsubscribed')
      expect(afterSelf.ok && afterSelf.data.activeSubscriptions).toEqual([])
      expect(afterSelf.ok && afterSelf.data.allSubscriptions[0]?.status).toBe('expired')
      if (siteId === 'xm') {
        const sendAfter = await expBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: expConv.data.conversationId, text: '到期后1ms' })
        expect(sendAfter.ok && !sendAfter.data.accepted && sendAfter.data.blocked.code).toBe('INSUFFICIENT_BALANCE')
      }
    }

    // 3. 2620-17: 扣费偏好感知的拦截提示与 actionHint（只用订阅 vs 只用余额 vs 普通余额不足）
    const subOnlyPromptBackend = createMockUiBackend({ scenario: 'unsubscribed', siteId: 'xm' })
    await subOnlyPromptBackend.billing.subscription.updateBillingPreference({ preference: 'subscription_only' })
    const subOnlyPromptConv = await subOnlyPromptBackend.chat.createConversation({ providerId: 'claude' })
    if (!subOnlyPromptConv.ok) return
    const subOnlyBlock = await subOnlyPromptBackend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: subOnlyPromptConv.data.conversationId,
      text: '只用订阅但无订阅',
    })
    expect(subOnlyBlock.ok).toBe(true)
    if (subOnlyBlock.ok && !subOnlyBlock.data.accepted) {
      expect(subOnlyBlock.data.blocked.code).toBe('INSUFFICIENT_BALANCE')
      expect(subOnlyBlock.data.blocked.actionHint).toBe('none')
      expect(subOnlyBlock.data.blocked.customerMessage).toContain('只用订阅')
      expect(subOnlyBlock.data.blocked.customerMessage).toContain('更改扣费偏好')
      expect(subOnlyBlock.data.blocked.customerMessage).not.toContain('请先充值')
    } else {
      throw new Error('Expected subscription_only block')
    }

    // 仅用余额 + 钱包 0 元但存在有效订阅时，必须提示充值且不得误报「没有有效订阅」
    const walletOnlyBackend = createMockUiBackend({ scenario: 'zero-balance', siteId: 'xm' })
    await walletOnlyBackend.billing.topup.transferAffiliateQuota({ quota: 2_500_000 })
    const buyExact5 = await walletOnlyBackend.billing.subscription.purchaseWithBalance({ planId: 102 })
    expect(buyExact5.ok).toBe(true)
    const zeroWalletBal = await walletOnlyBackend.billing.getBalance()
    expect(zeroWalletBal.ok && zeroWalletBal.data.quota).toBe(0)
    await walletOnlyBackend.billing.subscription.updateBillingPreference({ preference: 'wallet_only' })
    const walletOnlyConv = await walletOnlyBackend.chat.createConversation({ providerId: 'claude' })
    if (!walletOnlyConv.ok) return
    const walletOnlyBlock = await walletOnlyBackend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: walletOnlyConv.data.conversationId,
      text: '只用余额但零余额且有有效订阅',
    })
    expect(walletOnlyBlock.ok).toBe(true)
    if (walletOnlyBlock.ok && !walletOnlyBlock.data.accepted) {
      expect(walletOnlyBlock.data.blocked.code).toBe('INSUFFICIENT_BALANCE')
      expect(walletOnlyBlock.data.blocked.actionHint).toBe('topup')
      expect(walletOnlyBlock.data.blocked.customerMessage).toContain('只用余额')
      expect(walletOnlyBlock.data.blocked.customerMessage).toContain('充值')
      expect(walletOnlyBlock.data.blocked.customerMessage).not.toContain('没有有效订阅')
    } else {
      throw new Error('Expected wallet_only block')
    }

    // 4. 2620-19: 切换模型时立即失效旧上下文用量；覆盖运行中换模型及新轮终止，旧轮完成不得覆盖
    const ctxInvalidBackend = createMockUiBackend({ scenario: 'ready', siteId: 'xm' })
    const dshCtxConv = await ctxInvalidBackend.chat.createConversation({ providerId: 'dsh', modelId: 'deepseek-flash' })
    expect(dshCtxConv.ok).toBe(true)
    if (!dshCtxConv.ok) return
    await ctxInvalidBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: dshCtxConv.data.conversationId, text: '先在 Flash 建立 128k 用量' })
    await ctxInvalidBackend.flushTurns()
    const flashDone = await ctxInvalidBackend.chat.getConversation({ conversationId: dshCtxConv.data.conversationId })
    expect(flashDone.ok && flashDone.data.contextUsage.status).toBe('known')

    // (a) 显式换到未知窗口 deepseek-v4-pro，列表与详情立刻归为 unknown
    await ctxInvalidBackend.chat.updateConversationOptions({
      conversationId: dshCtxConv.data.conversationId,
      modelId: 'deepseek-v4-pro',
    })
    const afterOptSwitch = await ctxInvalidBackend.chat.getConversation({ conversationId: dshCtxConv.data.conversationId })
    const listAfterSwitch = await ctxInvalidBackend.chat.listConversations({ providerId: 'dsh' })
    expect(afterOptSwitch.ok && afterOptSwitch.data.contextUsage).toEqual({
      status: 'unknown',
      reason: 'provider-unreported',
    })
    expect(
      listAfterSwitch.ok && listAfterSwitch.data.items.find((c) => c.conversationId === dshCtxConv.data.conversationId)?.contextUsage,
    ).toEqual({ status: 'unknown', reason: 'provider-unreported' })

    // (b) 切回 Flash 跑满一轮后，在 sendMessage 直接换 v4-pro 并中止新轮，详情与列表绝不残留 128k / 22.3%
    await ctxInvalidBackend.chat.updateConversationOptions({
      conversationId: dshCtxConv.data.conversationId,
      modelId: 'deepseek-flash',
    })
    await ctxInvalidBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: dshCtxConv.data.conversationId, text: '重建 Flash 用量' })
    await ctxInvalidBackend.flushTurns()
    await ctxInvalidBackend.chat.sendMessage({
      clientRequestId: randomUUID(),
      conversationId: dshCtxConv.data.conversationId,
      modelId: 'deepseek-v4-pro',
      text: '带着未知窗口新模型发送并立刻停止',
    })
    await ctxInvalidBackend.chat.stopTurn({ conversationId: dshCtxConv.data.conversationId })
    const afterStopSwitch = await ctxInvalidBackend.chat.getConversation({ conversationId: dshCtxConv.data.conversationId })
    const listAfterStopSwitch = await ctxInvalidBackend.chat.listConversations({ providerId: 'dsh' })
    expect(afterStopSwitch.ok && afterStopSwitch.data.contextUsage).toEqual({
      status: 'unknown',
      reason: 'provider-unreported',
    })
    expect(
      listAfterStopSwitch.ok &&
        listAfterStopSwitch.data.items.find((c) => c.conversationId === dshCtxConv.data.conversationId)?.contextUsage,
    ).toEqual({ status: 'unknown', reason: 'provider-unreported' })

    // (c) 运行中切换模型：旧 Flash 轮次完成后绝不能把 128k / 22.3% 写回已换到 v4-pro 的会话
    await ctxInvalidBackend.chat.updateConversationOptions({
      conversationId: dshCtxConv.data.conversationId,
      modelId: 'deepseek-flash',
    })
    await ctxInvalidBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: dshCtxConv.data.conversationId, text: 'Flash 运行中' })
    await ctxInvalidBackend.chat.updateConversationOptions({
      conversationId: dshCtxConv.data.conversationId,
      modelId: 'deepseek-v4-pro',
    })
    await ctxInvalidBackend.flushTurns()
    const midRunFinal = await ctxInvalidBackend.chat.getConversation({ conversationId: dshCtxConv.data.conversationId })
    const midRunList = await ctxInvalidBackend.chat.listConversations({ providerId: 'dsh' })
    expect(midRunFinal.ok && midRunFinal.data.contextUsage).toEqual({
      status: 'unknown',
      reason: 'provider-unreported',
    })
    expect(
      midRunList.ok && midRunList.data.items.find((c) => c.conversationId === dshCtxConv.data.conversationId)?.contextUsage,
    ).toEqual({ status: 'unknown', reason: 'provider-unreported' })

    // (d) 切换到已知窗口但未统计用量的新模型（gpt-5.3-codex 200k -> gpt-5.4 400k）应置为 window-only 400k
    const codexSwitchConv = await ctxInvalidBackend.chat.createConversation({ providerId: 'codex', modelId: 'gpt-5.3-codex' })
    if (!codexSwitchConv.ok) return
    await ctxInvalidBackend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: codexSwitchConv.data.conversationId, text: '5.3 用量' })
    await ctxInvalidBackend.flushTurns()
    await ctxInvalidBackend.chat.updateConversationOptions({
      conversationId: codexSwitchConv.data.conversationId,
      modelId: 'gpt-5.4',
    })
    const codexWindowOnly = await ctxInvalidBackend.chat.getConversation({ conversationId: codexSwitchConv.data.conversationId })
    expect(codexWindowOnly.ok && codexWindowOnly.data.contextUsage).toEqual({
      status: 'window-only',
      windowTokens: 400_000,
      reason: 'usage-unreported',
    })

    // 5. 2620-20: 两站下附件 kind 与 mimeType 矛盾一律拒收（防纯文字模型收到伪装图片）
    for (const siteId of ['xm', 'api'] as const) {
      const mimeBackend = createMockUiBackend({ scenario: 'ready', siteId })
      const v4Conv = await mimeBackend.chat.createConversation({ providerId: 'dsh', modelId: 'deepseek-v4-pro' })
      const flashConv = await mimeBackend.chat.createConversation({ providerId: 'dsh', modelId: 'deepseek-flash' })
      if (!v4Conv.ok || !flashConv.ok) return

      for (const badDraft of [
        { name: 'disguised.png', kind: 'file' as const, mimeType: 'image/png', sizeBytes: 512 },
        { name: 'disguised.jpg', kind: 'text' as const, mimeType: 'image/jpeg', sizeBytes: 512 },
        { name: 'wrong-img.txt', kind: 'image' as const, mimeType: 'text/plain', sizeBytes: 512 },
        { name: 'wrong-text.pdf', kind: 'text' as const, mimeType: 'application/pdf', sizeBytes: 512 },
      ]) {
        const res = await mimeBackend.chat.selectAttachments({
          conversationId: v4Conv.data.conversationId,
          items: [badDraft],
        })
        expect(!res.ok && res.error.code).toBe('INVALID_INPUT')
      }

      const validPdf = await mimeBackend.chat.selectAttachments({
        conversationId: flashConv.data.conversationId,
        items: [{ name: 'manual.pdf', kind: 'file', mimeType: 'application/pdf', sizeBytes: 1024 }],
      })
      expect(validPdf.ok).toBe(true)
      if (validPdf.ok) {
        const tamperedKind = await mimeBackend.chat.sendMessage({
          clientRequestId: randomUUID(),
          conversationId: flashConv.data.conversationId,
          text: '发送阶段篡改附件类型与媒体类型',
          attachments: [{ ...validPdf.data.added[0]!, mimeType: 'image/png' }],
        })
        expect(!tamperedKind.ok && tamperedKind.error.code).toBe('INVALID_INPUT')
        await mimeBackend.chat.removeAttachment({
          conversationId: flashConv.data.conversationId,
          attachmentId: validPdf.data.added[0]!.attachmentId,
        })
      }

      const validImg = await mimeBackend.chat.selectAttachments({
        conversationId: flashConv.data.conversationId,
        items: [{ name: 'real.png', kind: 'image', mimeType: 'image/png', sizeBytes: 1024 }],
      })
      expect(validImg.ok).toBe(true)
      if (validImg.ok) {
        await mimeBackend.chat.removeAttachment({
          conversationId: flashConv.data.conversationId,
          attachmentId: validImg.data.added[0]!.attachmentId,
        })
      }
      await mimeBackend.chat.updateConversationOptions({
        conversationId: flashConv.data.conversationId,
        modelId: 'deepseek-v4-pro',
      })
      const validFileOnV4 = await mimeBackend.chat.selectAttachments({
        conversationId: flashConv.data.conversationId,
        items: [{ name: 'guide.txt', kind: 'text', mimeType: 'text/plain', sizeBytes: 256 }],
      })
      expect(validFileOnV4.ok).toBe(true)
    }

    // 6. 2620-21: 两站在 turn-started 回调内同步调用 flushTurns()，首轮到达终态且续发第二轮仍可正常完成
    for (const siteId of ['xm', 'api'] as const) {
      const flushInStartBackend = createMockUiBackend({ scenario: 'ready', siteId })
      const fcConv = await flushInStartBackend.chat.createConversation({ providerId: 'claude' })
      if (!fcConv.ok) return

      let flushInsideStartPromise: Promise<void> | null = null
      flushInStartBackend.chat.subscribe((ev) => {
        if (ev.type === 'turn-started' && ev.conversationId === fcConv.data.conversationId && !flushInsideStartPromise) {
          flushInsideStartPromise = flushInStartBackend.flushTurns()
        }
      })

      const s1 = await flushInStartBackend.chat.sendMessage({
        clientRequestId: randomUUID(),
        conversationId: fcConv.data.conversationId,
        text: '开始通知内调用辅助推进',
      })
      expect(s1.ok && s1.data.accepted).toBe(true)
      expect(flushInsideStartPromise).not.toBeNull()
      if (flushInsideStartPromise) {
        await flushInsideStartPromise
      }

      const afterFirst = await flushInStartBackend.chat.getConversation({ conversationId: fcConv.data.conversationId })
      expect(afterFirst.ok && afterFirst.data.runState).toBe('idle')
      expect(afterFirst.ok && afterFirst.data.activeTurnId).toBeNull()
      expect(afterFirst.ok && afterFirst.data.messages.some((m) => m.role === 'assistant' && m.status === 'completed')).toBe(true)

      const s2 = await flushInStartBackend.chat.sendMessage({
        clientRequestId: randomUUID(),
        conversationId: fcConv.data.conversationId,
        text: '第二轮再次发送',
      })
      expect(s2.ok && s2.data.accepted).toBe(true)
      await flushInStartBackend.flushTurns()
      const afterSecond = await flushInStartBackend.chat.getConversation({ conversationId: fcConv.data.conversationId })
      expect(afterSecond.ok && afterSecond.data.runState).toBe('idle')
      expect(afterSecond.ok && afterSecond.data.messages.filter((m) => m.role === 'assistant' && m.status === 'completed')).toHaveLength(2)
    }
  })

  it('supports allowFreeText/secretInput, enforces required questions and single-question skip, and never leaks freeTextAnswers', async () => {
    const privateInput = 'private-free-text-value-xyz'
    const backend = createMockUiBackend({ scenario: 'awaiting-answer' })
    const events: ChatDomainEvent[] = []
    backend.chat.subscribe((ev) => events.push(ev))

    const list = await backend.chat.listConversations({ providerId: 'codex' })
    expect(list.ok).toBe(true)
    if (!list.ok) return
    const qConvId = list.data.items[0]!.conversationId
    const detail = await backend.chat.getConversation({ conversationId: qConvId })
    expect(detail.ok && detail.data.pendingRequest?.kind === 'question').toBe(true)
    if (!detail.ok || !detail.data.pendingRequest || detail.data.pendingRequest.kind !== 'question') return
    const req = detail.data.pendingRequest
    const extraNote = req.questions.find((q) => q.id === 'extra-note')
    expect(extraNote?.allowFreeText).toBe(true)
    expect(extraNote?.secretInput).toBe(true)
    expect(extraNote?.options).toEqual([])

    // 不允许自由输入的题目传 freeTextAnswers 必须拒收
    const unsupportedFree = await backend.chat.respondInteractiveRequest({
      kind: 'question',
      conversationId: qConvId,
      requestId: req.requestId,
      answers: { 'target-module': ['对话接入'] },
      freeTextAnswers: { 'target-module': '不可手填' },
    })
    expect(unsupportedFree.ok).toBe(false)
    if (!unsupportedFree.ok) expect(unsupportedFree.error.code).toBe('INVALID_INPUT')

    // 自由输入超长 2001 字必须拒收
    const tooLongFree = await backend.chat.respondInteractiveRequest({
      kind: 'question',
      conversationId: qConvId,
      requestId: req.requestId,
      answers: { 'target-module': ['对话接入'] },
      freeTextAnswers: { 'extra-note': '文'.repeat(2001) },
    })
    expect(tooLongFree.ok).toBe(false)

    // 2686-1: 含必答题时不允许传 unanswered: true 跳过，提示必须为「请先回答必答题。」
    const badMixedSkip = await backend.chat.respondInteractiveRequest({
      kind: 'question',
      conversationId: qConvId,
      requestId: req.requestId,
      answers: { 'target-module': ['对话接入'] },
      unanswered: true,
    })
    expect(badMixedSkip.ok).toBe(false)
    if (!badMixedSkip.ok) expect(badMixedSkip.error.code).toBe('INVALID_INPUT')

    const rejectRequiredSkip = await backend.chat.respondInteractiveRequest({
      kind: 'question',
      conversationId: qConvId,
      requestId: req.requestId,
      answers: {},
      unanswered: true,
    })
    expect(rejectRequiredSkip.ok).toBe(false)
    if (!rejectRequiredSkip.ok) {
      expect(rejectRequiredSkip.error.code).toBe('INVALID_INPUT')
      expect(rejectRequiredSkip.error.customerMessage).toBe('请先回答必答题。')
    }

    // 允许自由输入且带 secretInput 时正常提交，但输入文本绝不写入对话记录或事件
    const validFree = await backend.chat.respondInteractiveRequest({
      kind: 'question',
      conversationId: qConvId,
      requestId: req.requestId,
      answers: { 'target-module': ['对话接入'] },
      freeTextAnswers: { 'extra-note': privateInput },
    })
    expect(validFree.ok).toBe(true)
    const afterDetail = await backend.chat.getConversation({ conversationId: qConvId })
    expect(afterDetail.ok).toBe(true)
    if (afterDetail.ok) {
      expect(JSON.stringify(afterDetail.data.messages)).not.toContain(privateInput)
      expect(afterDetail.data.messages.at(-1)?.content).toContain('已收到')
    }
    expect(JSON.stringify(events)).not.toContain(privateInput)

    // 单题跳过非必答题（仅答 target-module，extra-note 留空）可成功提交
    const partialBackend = createMockUiBackend({ scenario: 'awaiting-answer' })
    const partialList = await partialBackend.chat.listConversations({ providerId: 'codex' })
    expect(partialList.ok).toBe(true)
    if (!partialList.ok) return
    const pConvId = partialList.data.items[0]!.conversationId
    const pDetail = await partialBackend.chat.getConversation({ conversationId: pConvId })
    if (!pDetail.ok || !pDetail.data.pendingRequest || pDetail.data.pendingRequest.kind !== 'question') return

    const partialOk = await partialBackend.chat.respondInteractiveRequest({
      kind: 'question',
      conversationId: pConvId,
      requestId: pDetail.data.pendingRequest.requestId,
      answers: { 'target-module': ['充值订阅'] },
    })
    expect(partialOk.ok).toBe(true)
    const afterPartial = await partialBackend.chat.getConversation({ conversationId: pConvId })
    expect(afterPartial.ok && afterPartial.data.runState).toBe('idle')
  })

  it('M1-27a: covers activity, fileChanges (ID-only diff/open/reveal), approval safety gates, plan confirmation, stopReasons, historyPagination & excludesSubagents', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', siteId: 'xm', platform: 'windows' })
    const events: ChatDomainEvent[] = []
    backend.chat.subscribe((ev) => events.push(ev))

    const convRes = await backend.chat.createConversation({ providerId: 'codex', modelId: 'gpt-5.4' })
    expect(convRes.ok).toBe(true)
    if (!convRes.ok) return
    const convId = convRes.data.conversationId

    // 1. 分页读取（historyPagination）、10 种 activity 状态、fileChanges、excludesSubagents 与 3 个纯 ID 接口
    const seededMessages: ChatMessageRecord[] = []
    const expectedKinds = [
      'thinking',
      'read-file',
      'list-directory',
      'search',
      'command',
      'edit-file',
      'web',
      'connector',
      'subagent',
      'other',
    ] as const
    for (let i = 0; i < expectedKinds.length; i += 1) {
      const kind = expectedKinds[i]!
      seededMessages.push({
        messageId: `msg-page-${i + 1}`,
        turnId: `turn-page-${Math.floor(i / 2) + 1}`,
        role: 'tool',
        content: `执行步骤 ${kind}`,
        createdAt: new Date(Date.now() + i * 1000).toISOString(),
        status: i === 2 ? 'failed' : 'completed',
        activity: {
          activityId: `act-${i + 1}`,
          sequence: i + 1,
          kind,
          status: i === 2 ? 'failed' : 'completed',
          durationMs: 1200 + i * 100,
          ...(i === 1 ? { fileNames: ['src/app.ts'] } : {}),
          ...(i === 4 ? { command: 'npm test', output: 'ok', outputTruncated: true } : {}),
          ...(i === 7 ? { connectorName: '飞书' } : {}),
          ...(i === 8
            ? {
                awaitingApproval: true as const,
                subagent: {
                  subagentId: 'sub-1',
                  displayName: 'Codex 子智能体',
                  taskSummary: '核对接口改动',
                  status: 'running' as const,
                },
              }
            : {}),
        },
      })
    }

    const longDiff = Array.from({ length: 2100 }, (_, idx) => `+line-${idx + 1}`).join('\n')
    const turnChanges: ChatTurnFileChanges = {
      turnId: 'turn-page-5',
      totalCount: 6,
      complete: true,
      items: [
        {
          changeId: 'chg-doc-1',
          relativePath: 'docs/report.md',
          kind: 'added',
          linesAdded: 12,
          linesRemoved: 0,
          isText: true,
          diffAvailable: true,
          outsideProjectFolder: false,
        },
        {
          changeId: 'chg-script-2',
          relativePath: 'scripts/deploy.ps1',
          kind: 'modified',
          linesAdded: 2100,
          linesRemoved: 1,
          isText: true,
          diffAvailable: true,
          outsideProjectFolder: false,
        },
        {
          changeId: 'chg-bin-3',
          relativePath: 'preview.png',
          kind: 'modified',
          isText: false,
          diffAvailable: false,
          outsideProjectFolder: true,
          sizeBytes: 4096,
        },
        {
          changeId: 'chg-del-4',
          relativePath: 'old-temp.txt',
          kind: 'deleted',
          isText: true,
          diffAvailable: false,
          outsideProjectFolder: false,
        },
        {
          changeId: 'chg-scanned-5',
          relativePath: 'outputs/generated-summary.txt',
          kind: 'added',
          isText: true,
          diffAvailable: false,
          outsideProjectFolder: false,
          sizeBytes: 512,
        },
        {
          changeId: 'chg-html-6',
          relativePath: 'outputs/preview.html',
          kind: 'added',
          isText: true,
          diffAvailable: false,
          outsideProjectFolder: false,
          sizeBytes: 256,
        },
      ],
    }
    seededMessages.push({
      messageId: 'msg-page-final',
      turnId: 'turn-page-5',
      role: 'assistant',
      content: '全部步骤已完成。',
      createdAt: new Date(Date.now() + 20_000).toISOString(),
      status: 'completed',
      fileChanges: turnChanges,
    })

    backend.mockChat.seedMessagesAndFileChanges(convId, seededMessages, {
      'chg-doc-1': {
        item: turnChanges.items[0]!,
        diffText: '--- /dev/null\n+++ b/docs/report.md\n@@ -0,0 +1,2 @@\n+# Report\n',
      },
      'chg-script-2': {
        item: turnChanges.items[1]!,
        diffText: longDiff,
      },
      'chg-bin-3': {
        item: turnChanges.items[2]!,
        diffText: '',
      },
      'chg-del-4': {
        item: turnChanges.items[3]!,
        diffText: '',
      },
      'chg-scanned-5': {
        item: turnChanges.items[4]!,
        diffText: '',
      },
      'chg-html-6': {
        item: turnChanges.items[5]!,
        diffText: '',
      },
    })

    // 分页拉取最新 4 条，再向前拉取 4 条；listConversations 摘要绝不包含 historyPagination
    const page1 = await backend.chat.getConversation({ conversationId: convId, limit: 4 })
    expect(page1.ok).toBe(true)
    if (!page1.ok) return
    expect(page1.data.messages).toHaveLength(4)
    expect(page1.data.historyPagination?.hasEarlier).toBe(true)
    expect('earlierLoadError' in page1.data.historyPagination!).toBe(false)
    expect(page1.data.historyPagination?.nextBeforeMessageId).toBe(page1.data.messages[0]!.messageId)
    expect(page1.data.messages.at(-1)?.fileChanges?.items).toHaveLength(6)

    const page2 = await backend.chat.getConversation({
      conversationId: convId,
      beforeMessageId: page1.data.historyPagination!.nextBeforeMessageId!,
      limit: 4,
    })
    expect(page2.ok && page2.data.messages).toHaveLength(4)
    expect(page2.ok && page2.data.historyPagination?.hasEarlier).toBe(true)

    const summaryList = await backend.chat.listConversations()
    expect(summaryList.ok).toBe(true)
    if (summaryList.ok) {
      const targetSummary = summaryList.data.items.find((c) => c.conversationId === convId)
      expect(targetSummary && 'historyPagination' in targetSummary).toBe(false)
    }

    // 整段读取失败 & 较早段读取失败各自独立返回 CONVERSATION_READ_FAILED
    backend.mockChat.setNextFailure('getConversation', {
      code: 'CONVERSATION_READ_FAILED',
      customerMessage: '对话内容读取失败',
      retryable: true,
      actionHint: 'retry',
    })
    const wholeReadFail = await backend.chat.getConversation({ conversationId: convId })
    expect(!wholeReadFail.ok && wholeReadFail.error.code).toBe('CONVERSATION_READ_FAILED')

    backend.mockChat.setNextFailure('getConversationEarlier', {
      code: 'CONVERSATION_READ_FAILED',
      customerMessage: '较早的内容读取失败',
      retryable: true,
      actionHint: 'retry',
    })
    const earlierReadFail = await backend.chat.getConversation({
      conversationId: convId,
      beforeMessageId: page1.data.historyPagination!.nextBeforeMessageId!,
      limit: 4,
    })
    expect(!earlierReadFail.ok && earlierReadFail.error.code).toBe('CONVERSATION_READ_FAILED')

    // 3 个纯 ID 接口校验：目录穿越拒收、diffAvailable:false、白名单系统打开与非白名单定位
    for (const badChangeId of ['../secret.txt', 'C:\\Windows\\win.ini', 'a/b.ts', 'file:///etc/passwd']) {
      const badDiff = await backend.chat.getFileChangeDiff({ conversationId: convId, changeId: badChangeId })
      const badOpen = await backend.chat.openFileChangeInSystemApp({ conversationId: convId, changeId: badChangeId })
      const badReveal = await backend.chat.revealFileChangeInFolder({ conversationId: convId, changeId: badChangeId })
      expect(!badDiff.ok && badDiff.error.code).toBe('INVALID_INPUT')
      expect(!badOpen.ok && badOpen.error.code).toBe('INVALID_INPUT')
      expect(!badReveal.ok && badReveal.error.code).toBe('INVALID_INPUT')
    }

    const docDiff = await backend.chat.getFileChangeDiff({ conversationId: convId, changeId: 'chg-doc-1' })
    expect(docDiff.ok && docDiff.data.truncated).toBe(false)
    const scriptDiff = await backend.chat.getFileChangeDiff({ conversationId: convId, changeId: 'chg-script-2' })
    expect(scriptDiff.ok && scriptDiff.data.truncated).toBe(true)
    const binDiff = await backend.chat.getFileChangeDiff({ conversationId: convId, changeId: 'chg-bin-3' })
    expect(!binDiff.ok && binDiff.error.code).toBe('FILE_CHANGE_NOT_TEXT')
    const delDiff = await backend.chat.getFileChangeDiff({ conversationId: convId, changeId: 'chg-del-4' })
    expect(!delDiff.ok && delDiff.error.code).toBe('FILE_CHANGE_DELETED')
    const scannedDiff = await backend.chat.getFileChangeDiff({ conversationId: convId, changeId: 'chg-scanned-5' })
    expect(!scannedDiff.ok && scannedDiff.error.code).toBe('FILE_CHANGE_DIFF_UNAVAILABLE')

    const openDoc = await backend.chat.openFileChangeInSystemApp({ conversationId: convId, changeId: 'chg-doc-1' })
    expect(openDoc.ok && openDoc.data.action).toBe('opened-in-system-app')
    const openScanned = await backend.chat.openFileChangeInSystemApp({ conversationId: convId, changeId: 'chg-scanned-5' })
    expect(openScanned.ok && openScanned.data.action).toBe('opened-in-system-app')
    const openScript = await backend.chat.openFileChangeInSystemApp({ conversationId: convId, changeId: 'chg-script-2' })
    expect(openScript.ok && openScript.data.action).toBe('revealed-in-folder')
    const openHtml = await backend.chat.openFileChangeInSystemApp({ conversationId: convId, changeId: 'chg-html-6' })
    expect(openHtml.ok && openHtml.data.action).toBe('revealed-in-folder')
    const revealDoc = await backend.chat.revealFileChangeInFolder({ conversationId: convId, changeId: 'chg-doc-1' })
    expect(revealDoc.ok && revealDoc.data.revealed).toBe(true)
    expect(CHAT_SYSTEM_OPEN_ALLOWED_EXTENSIONS.includes('.md')).toBe(true)
    expect(isSafeSystemOpenFileName('report.pdf')).toBe(true)
    expect(isSafeSystemOpenFileName('page.html')).toBe(false)
    expect(isSafeSystemOpenFileName('vector.svg')).toBe(false)
    expect(isSafeSystemOpenFileName('macro.docm')).toBe(false)

    // 2. 批准卡片硬规则（2688-1, 2688-2, 2688-6, previewDiff 截断）：
    //    3 个负向用例（缺少 approval、complete:false、delete-file 清单不全且无完整命令）及 network 缺 host 均严禁批准且保留原请求
    const rev = backend.getSessionRevision()
    const missingApprovalReq = {
      kind: 'permission',
      requestId: 'req-missing-approval',
      conversationId: convId,
      turnId: 'turn-missing-approval',
      sessionRevision: rev,
      toolName: 'Bash',
      allowAlwaysSupported: false,
      createdAt: new Date().toISOString(),
    } as unknown as ChatInteractiveRequest
    backend.mockChat.injectPendingRequest(convId, missingApprovalReq)
    const blockedMissingApproval = await backend.chat.respondInteractiveRequest({
      kind: 'permission',
      conversationId: convId,
      requestId: 'req-missing-approval',
      decision: 'allow-once',
    })
    expect(!blockedMissingApproval.ok && blockedMissingApproval.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    const stillMissingApproval = await backend.chat.getConversation({ conversationId: convId })
    expect(stillMissingApproval.ok && stillMissingApproval.data.pendingRequest?.requestId).toBe('req-missing-approval')
    const denyMissingApproval = await backend.chat.respondInteractiveRequest({
      kind: 'permission',
      conversationId: convId,
      requestId: 'req-missing-approval',
      decision: 'deny',
    })
    expect(denyMissingApproval.ok && denyMissingApproval.data.runState).toBe('idle')

    backend.mockChat.injectPendingRequest(convId, {
      kind: 'permission',
      requestId: 'req-incomplete-1',
      conversationId: convId,
      turnId: 'turn-incomplete-1',
      sessionRevision: rev,
      toolName: 'Bash',
      allowAlwaysSupported: false,
      approval: {
        kind: 'command',
        aiPurpose: '清理构建临时目录',
        command: 'rm -rf "$TARGET" && echo done',
        files: [
          {
            displayName: 'long.txt',
            outsideProjectFolder: false,
            previewDiff: longDiff,
          },
        ],
        folderName: 'workspace-demo',
        trashDisposition: 'unknown',
        subagent: {
          subagentId: 'sub-2',
          displayName: 'Codex 子智能体',
          taskSummary: '清理构建临时目录',
        },
        queuePosition: 1,
        queueTotal: 2,
        showCommandReasons: [{ code: 'chained-commands', commandCount: 2 }],
        complete: false,
      },
      createdAt: new Date().toISOString(),
    })

    const injectedPreview = await backend.chat.getConversation({ conversationId: convId })
    expect(
      injectedPreview.ok &&
        injectedPreview.data.pendingRequest?.kind === 'permission' &&
        injectedPreview.data.pendingRequest.approval.files[0]?.previewDiffTruncated,
    ).toBe(true)

    const blockedAllowOnce = await backend.chat.respondInteractiveRequest({
      kind: 'permission',
      conversationId: convId,
      requestId: 'req-incomplete-1',
      decision: 'allow-once',
    })
    expect(!blockedAllowOnce.ok && blockedAllowOnce.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    const stillPending = await backend.chat.getConversation({ conversationId: convId })
    expect(stillPending.ok && stillPending.data.pendingRequest?.requestId).toBe('req-incomplete-1')

    const denyRes = await backend.chat.respondInteractiveRequest({
      kind: 'permission',
      conversationId: convId,
      requestId: 'req-incomplete-1',
      decision: 'deny',
    })
    expect(denyRes.ok && denyRes.data.runState).toBe('idle')

    backend.mockChat.injectPendingRequest(convId, {
      kind: 'permission',
      requestId: 'req-incomplete-delete-1',
      conversationId: convId,
      turnId: 'turn-incomplete-delete-1',
      sessionRevision: rev,
      toolName: 'Bash',
      allowAlwaysSupported: false,
      approval: {
        kind: 'delete-file',
        aiPurpose: '删除目标文件',
        files: [],
        folderName: 'workspace-demo',
        trashDisposition: 'permanent',
        queuePosition: 1,
        queueTotal: 1,
        showCommandReasons: [{ code: 'missing-purpose' }],
        complete: true,
      },
      createdAt: new Date().toISOString(),
    })
    const blockedEmptyDelete = await backend.chat.respondInteractiveRequest({
      kind: 'permission',
      conversationId: convId,
      requestId: 'req-incomplete-delete-1',
      decision: 'allow-once',
    })
    expect(!blockedEmptyDelete.ok && blockedEmptyDelete.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    await backend.chat.respondInteractiveRequest({
      kind: 'permission',
      conversationId: convId,
      requestId: 'req-incomplete-delete-1',
      decision: 'deny',
    })

    // ambiguous-delete 清单不全但命令完整且 complete:true -> 直接展开命令，允许批准
    backend.mockChat.injectPendingRequest(convId, {
      kind: 'permission',
      requestId: 'req-ambiguous-delete-ok',
      conversationId: convId,
      turnId: 'turn-ambiguous-delete-ok',
      sessionRevision: rev,
      toolName: 'Bash',
      allowAlwaysSupported: false,
      approval: {
        kind: 'ambiguous-delete',
        aiPurpose: '清理临时输出目录',
        command: 'rm -rf ./dist-temp',
        files: [],
        folderName: 'workspace-demo',
        trashDisposition: 'permanent',
        queuePosition: 1,
        queueTotal: 1,
        showCommandReasons: [{ code: 'ambiguous-delete' }],
        complete: true,
      },
      createdAt: new Date().toISOString(),
    })
    const allowedAmbiguousDelete = await backend.chat.respondInteractiveRequest({
      kind: 'permission',
      conversationId: convId,
      requestId: 'req-ambiguous-delete-ok',
      decision: 'allow-once',
    })
    expect(allowedAmbiguousDelete.ok && allowedAmbiguousDelete.data.runState).toBe('idle')

    // network 无 networkHost 拒绝批准，有 networkHost 允许批准
    backend.mockChat.injectPendingRequest(convId, {
      kind: 'permission',
      requestId: 'req-network-missing-host',
      conversationId: convId,
      turnId: 'turn-network-missing-host',
      sessionRevision: rev,
      toolName: 'WebFetch',
      allowAlwaysSupported: false,
      approval: {
        kind: 'network',
        aiPurpose: '访问外部接口获取文档',
        files: [],
        trashDisposition: 'unknown',
        queuePosition: 1,
        queueTotal: 1,
        showCommandReasons: [{ code: 'requires-elevation' }],
        complete: true,
      },
      createdAt: new Date().toISOString(),
    })
    const blockedNetwork = await backend.chat.respondInteractiveRequest({
      kind: 'permission',
      conversationId: convId,
      requestId: 'req-network-missing-host',
      decision: 'allow-once',
    })
    expect(!blockedNetwork.ok && blockedNetwork.error.code).toBe('PERMISSION_MODE_UNSUPPORTED')
    await backend.chat.respondInteractiveRequest({
      kind: 'permission',
      conversationId: convId,
      requestId: 'req-network-missing-host',
      decision: 'deny',
    })

    backend.mockChat.injectPendingRequest(convId, {
      kind: 'permission',
      requestId: 'req-network-ok',
      conversationId: convId,
      turnId: 'turn-network-ok',
      sessionRevision: rev,
      toolName: 'WebFetch',
      allowAlwaysSupported: false,
      approval: {
        kind: 'network',
        aiPurpose: '抓取公开接口说明',
        networkHost: 'docs.example.com',
        files: [],
        trashDisposition: 'unknown',
        queuePosition: 1,
        queueTotal: 1,
        showCommandReasons: [],
        complete: true,
      },
      createdAt: new Date().toISOString(),
    })
    const allowedNetwork = await backend.chat.respondInteractiveRequest({
      kind: 'permission',
      conversationId: convId,
      requestId: 'req-network-ok',
      decision: 'allow-once',
    })
    expect(allowedNetwork.ok && allowedNetwork.data.runState).toBe('idle')

    // 3. 计划确认卡片：continue-refining 回到输入框、发出 turn-completed 且不插入系统提示消息
    const beforeRefineDetail = await backend.chat.getConversation({ conversationId: convId })
    const messageCountBeforeRefine = beforeRefineDetail.ok ? beforeRefineDetail.data.messages.length : -1
    backend.mockChat.injectPendingRequest(convId, {
      kind: 'plan',
      requestId: 'req-plan-1',
      conversationId: convId,
      turnId: 'turn-plan-1',
      sessionRevision: rev,
      title: '计划已制定',
      planMarkdown: '1. 新增契约类型\n2. 补充离线测试',
      createdAt: new Date().toISOString(),
    })
    const refineEventsStart = events.length
    const refineRes = await backend.chat.respondInteractiveRequest({
      kind: 'plan',
      conversationId: convId,
      requestId: 'req-plan-1',
      decision: 'continue-refining',
    })
    expect(refineRes.ok && refineRes.data.runState).toBe('idle')
    const afterRefineDetail = await backend.chat.getConversation({ conversationId: convId })
    expect(afterRefineDetail.ok && afterRefineDetail.data.messages).toHaveLength(messageCountBeforeRefine + 1)
    expect(afterRefineDetail.ok && afterRefineDetail.data.messages.at(-1)).toMatchObject({
      turnId: 'turn-plan-1',
      role: 'assistant',
      status: 'completed',
      content: '1. 新增契约类型\n2. 补充离线测试',
    })
    const refineEvents = events.slice(refineEventsStart)
    expect(refineEvents.map((ev) => ev.type)).toEqual([
      'interactive-request-resolved',
      'turn-completed',
      'conversation-updated',
    ])
    expect(refineEvents.some((ev) => ev.type === 'turn-completed' && ev.turnId === 'turn-plan-1')).toBe(true)

    backend.mockChat.injectPendingRequest(convId, {
      kind: 'plan',
      requestId: 'req-plan-2',
      conversationId: convId,
      turnId: 'turn-plan-2',
      sessionRevision: rev,
      title: '计划已制定',
      planMarkdown: '1. 定稿方案\n2. 推进执行',
      createdAt: new Date().toISOString(),
    })
    const execPlanRes = await backend.chat.respondInteractiveRequest({
      kind: 'plan',
      conversationId: convId,
      requestId: 'req-plan-2',
      decision: 'start-execution',
    })
    expect(execPlanRes.ok && execPlanRes.data.runState).toBe('idle')
    expect(events.some((ev) => ev.type === 'turn-completed' && ev.turnId === 'turn-plan-2')).toBe(true)

    // 4. 停止/中断原因区分 + 没做完也有 fileChanges + hasProgress 精确判定 + TOOL_EXITED/APP_RESTARTED 为 continue 且不可重试
    const partialStopChanges: ChatTurnFileChanges = {
      turnId: 'turn-partial-stop',
      totalCount: 1,
      complete: true,
      items: [turnChanges.items[0]!],
    }
    const stopSend = await backend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId: convId, text: '测试未产出前停止' })
    expect(stopSend.ok && stopSend.data.accepted).toBe(true)
    backend.mockChat.setTurnFileChanges(convId, partialStopChanges)
    const stopped = await backend.chat.stopTurn({ conversationId: convId })
    expect(stopped.ok).toBe(true)
    const stopEvent = events.filter((ev) => ev.type === 'turn-stopped').at(-1)
    expect(stopEvent?.type === 'turn-stopped' && stopEvent.reason).toBe('user-stopped')
    expect(stopEvent?.type === 'turn-stopped' && stopEvent.hasProgress).toBe(false)
    expect(stopEvent?.type === 'turn-stopped' && stopEvent.fileChanges?.items).toHaveLength(1)
    const afterEmptyStop = await backend.chat.getConversation({ conversationId: convId })
    expect(afterEmptyStop.ok && afterEmptyStop.data.lastStopHasProgress).toBe(false)

    backend.mockChat.simulateTurnInterruption(
      convId,
      'tool-exited',
      {
        code: 'TOOL_EXITED',
        customerMessage: 'Codex 已退出，未完成的部分需要手动继续',
        retryable: false,
        actionHint: 'continue',
      },
      { hasProgress: true, fileChanges: partialStopChanges },
    )
    const toolFailEvent = events.filter((ev) => ev.type === 'turn-failed').at(-1)
    expect(toolFailEvent?.type === 'turn-failed' && toolFailEvent.stopReason).toBe('tool-exited')
    expect(toolFailEvent?.type === 'turn-failed' && toolFailEvent.hasProgress).toBe(true)
    expect(toolFailEvent?.type === 'turn-failed' && toolFailEvent.fileChanges?.items).toHaveLength(1)
    const afterToolExit = await backend.chat.getConversation({ conversationId: convId })
    expect(afterToolExit.ok && afterToolExit.data.lastStopReason).toBe('tool-exited')
    expect(afterToolExit.ok && afterToolExit.data.lastStopHasProgress).toBe(true)

    backend.mockChat.simulateTurnInterruption(
      convId,
      'app-restarted',
      {
        code: 'APP_RESTARTED',
        customerMessage: '软件已退出过，未完成的部分需要手动继续。',
        retryable: false,
        actionHint: 'continue',
      },
      { hasProgress: false },
    )
    const appRestartFailEvent = events.filter((ev) => ev.type === 'turn-failed').at(-1)
    expect(appRestartFailEvent?.type === 'turn-failed' && appRestartFailEvent.stopReason).toBe('app-restarted')
    expect(appRestartFailEvent?.type === 'turn-failed' && appRestartFailEvent.hasProgress).toBe(true)
    const afterAppRestart = await backend.chat.getConversation({ conversationId: convId })
    expect(afterAppRestart.ok && afterAppRestart.data.lastStopHasProgress).toBe(true)

    const knownUsageWithFlag: ChatContextUsage = {
      status: 'known',
      usedTokens: 10_000,
      windowTokens: 200_000,
      percentage: 5,
      estimated: false,
      critical: false,
      excludesSubagents: true,
      breakdown: [{ name: '对话正文', tokens: 10_000, percentage: 5 }],
    }
    expect(knownUsageWithFlag.excludesSubagents).toBe(true)

    // 5. 切号隔离：切换账号后旧 changeId 无法访问
    backend.switchAccount({ siteId: 'xm', userId: 20002, sessionRevision: 1 })
    const crossAccountDiff = await backend.chat.getFileChangeDiff({ conversationId: convId, changeId: 'chg-doc-1' })
    expect(!crossAccountDiff.ok && crossAccountDiff.error.code).toBe('ACCOUNT_SWITCHED')
  })

  it('never carries seeded file changes from a finished turn into the next one (2688-11)', async () => {
    const backend = createMockUiBackend({ scenario: 'ready' })
    const created = await backend.chat.createConversation({ providerId: 'codex' })
    if (!created.ok) throw new Error(created.error.customerMessage)
    const { conversationId } = created.data
    const events: ChatDomainEvent[] = []
    backend.chat.subscribe((event) => events.push(event))

    await backend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId, text: '第一轮' })
    backend.mockChat.setTurnFileChanges(conversationId, {
      turnId: 'turn-first',
      totalCount: 1,
      complete: true,
      items: [{ changeId: 'c1', relativePath: 'a.txt', kind: 'modified', isText: true, diffAvailable: false, outsideProjectFolder: false }],
    })
    await backend.flushTurns()
    expect(events.some(({ type }) => type === 'turn-completed')).toBe(true)

    await backend.chat.sendMessage({ clientRequestId: randomUUID(), conversationId, text: '第二轮' })
    await backend.chat.stopTurn({ conversationId })
    const stopped = events.filter((event) => event.type === 'turn-stopped').at(-1)
    expect(stopped?.type).toBe('turn-stopped')
    expect(stopped?.type === 'turn-stopped' && stopped.fileChanges).toBeUndefined()
  })

  it('keeps the truncated mark that came with a short approval preview (2688-13)', async () => {
    const backend = createMockUiBackend({ scenario: 'ready' })
    const created = await backend.chat.createConversation({ providerId: 'codex' })
    if (!created.ok) throw new Error(created.error.customerMessage)
    const { conversationId } = created.data
    backend.mockChat.injectPendingRequest(conversationId, {
      kind: 'permission',
      requestId: 'req-short-preview',
      conversationId,
      turnId: 'turn-short-preview',
      sessionRevision: 1,
      toolName: 'Edit',
      allowAlwaysSupported: false,
      approval: {
        kind: 'edit-file',
        files: [{ displayName: 'a.txt', outsideProjectFolder: false, previewDiff: '+1', previewDiffTruncated: true }],
        trashDisposition: 'unknown',
        queuePosition: 1,
        queueTotal: 1,
        showCommandReasons: [],
        complete: true,
      },
      createdAt: new Date().toISOString(),
    })
    const detail = await backend.chat.getConversation({ conversationId })
    const pending = detail.ok ? detail.data.pendingRequest : null
    expect(pending?.kind === 'permission' && pending.approval.files[0]?.previewDiffTruncated).toBe(true)
  })

  it('accepts one clientRequestId once and refuses to reuse it for different content', async () => {
    const backend = createMockUiBackend({ siteId: 'xm' })
    const created = await backend.chat.createConversation({ providerId: 'claude' })
    if (!created.ok) throw new Error(created.error.customerMessage)
    const conversationId = created.data.conversationId
    const clientRequestId = randomUUID()
    const first = await backend.chat.sendMessage({ conversationId, clientRequestId, text: '写一段通知' })
    expect(first.ok && first.data.accepted).toBe(true)

    // 同一条再点一次拿到同一轮，不多出一条。
    expect(await backend.chat.sendMessage({ conversationId, clientRequestId, text: '写一段通知' })).toEqual(first)
    const detail = await backend.chat.getConversation({ conversationId })
    expect(detail.ok && detail.data.messages.filter(({ role }) => role === 'user')).toHaveLength(1)

    expect(await backend.chat.sendMessage({ conversationId, clientRequestId, text: '换了内容' }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
    expect(await backend.chat.sendMessage({ conversationId, clientRequestId: '带 空格', text: '写一段通知' }))
      .toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } })
  })
})
