import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CHAT_INTERACTION_MODES,
  CHAT_PERMISSION_MODES,
  MOCK_UI_SCENARIOS,
  UI_BACKEND_CAPABILITY_MATRIX,
  UI_BACKEND_CONTRACT_VERSION,
  UI_BACKEND_METHOD_IDS,
  createMockUiBackend,
  type BillingDomainEvent,
  type ChatDomainEvent,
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
      providerId: 'grok',
      interactionMode: 'plan',
    })
    expect(unsupportedCreate.ok).toBe(false)
    if (!unsupportedCreate.ok) {
      expect(unsupportedCreate.error.code).toBe('INTERACTION_MODE_UNSUPPORTED')
    }
  })

  it('2620-1: supports global defaultProvider read/write, catalog sync, and missing provider notices', async () => {
    const backend = createMockUiBackend({ scenario: 'ready' })
    const events: ChatDomainEvent[] = []
    const unsub = backend.chat.subscribe((ev) => events.push(ev))

    const initialDefault = await backend.chat.getDefaultProvider()
    expect(initialDefault.ok).toBe(true)
    if (!initialDefault.ok) return
    expect(initialDefault.data.defaultProviderId).toBe('claude')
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
      expect(fallbackEvent.snapshot.defaultProviderId).toBe('claude')
      expect(fallbackEvent.snapshot.missingDefaultProviderNotice).toMatchObject({
        field: 'provider',
        previousValue: 'codex',
        fallbackValue: 'claude',
      })
    }

    const fallbackRead = await backend.chat.getDefaultProvider()
    expect(fallbackRead.ok).toBe(true)
    if (fallbackRead.ok) {
      expect(fallbackRead.data.defaultProviderId).toBe('claude')
      expect(fallbackRead.data.missingNotice).toMatchObject({
        field: 'provider',
        previousValue: 'codex',
        fallbackValue: 'claude',
      })
    }

    const staleBackend = createMockUiBackend({ scenario: 'stale-defaults' })
    const staleDefault = await staleBackend.chat.getDefaultProvider()
    expect(staleDefault.ok).toBe(true)
    if (staleDefault.ok) {
      expect(staleDefault.data.defaultProviderId).toBe('claude')
      expect(staleDefault.data.missingNotice?.field).toBe('provider')
      expect(staleDefault.data.missingNotice?.previousValue).toBe('legacy-provider')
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
    ].sort()

    expect([...UI_BACKEND_METHOD_IDS].sort()).toEqual(runtimeMethodIds)
    expect(Object.keys(UI_BACKEND_CAPABILITY_MATRIX).sort()).toEqual(runtimeMethodIds)

    const docContent = fs.readFileSync(path.join(repoRoot, 'docs', '1.0', '12-ui-backend-interfaces.md'), 'utf8')
    for (const methodId of UI_BACKEND_METHOD_IDS) {
      expect(docContent.includes(`\`${methodId}\``), `doc missing ${methodId}`).toBe(true)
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
})
