import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CHAT_INTERACTION_MODES,
  CHAT_PERMISSION_MODES,
  MOCK_UI_SCENARIOS,
  UI_BACKEND_CONTRACT_VERSION,
  createMockUiBackend,
  type ChatDomainEvent,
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
    expect(files.length).toBeGreaterThanOrEqual(8)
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

  it('supports defaults read/write and falls back stale permissions conservatively without escalation', async () => {
    const backend = createMockUiBackend({ scenario: 'stale-defaults' })
    const events: ChatDomainEvent[] = []
    const unsubscribe = backend.chat.subscribe((ev) => events.push(ev))

    const defaultsRes = await backend.chat.getDefaults({ providerId: 'claude' })
    expect(defaultsRes.ok).toBe(true)
    if (!defaultsRes.ok) return
    expect(defaultsRes.data.permissionMode).toBe('ask')
    expect(defaultsRes.data.missingNotices.length).toBeGreaterThanOrEqual(4)
    expect(defaultsRes.data.missingNotices.find((n) => n.field === 'permissionMode')?.fallbackValue).toBe('ask')

    const updatedDefaults = await backend.chat.updateDefaults({
      providerId: 'claude',
      permissionMode: 'accept-edits',
      interactionMode: 'plan',
    })
    expect(updatedDefaults.ok).toBe(true)
    if (!updatedDefaults.ok) return
    expect(updatedDefaults.data.permissionMode).toBe('accept-edits')
    expect(updatedDefaults.data.interactionMode).toBe('plan')
    expect(updatedDefaults.data.missingNotices).toEqual([])
    expect(events.some((ev) => ev.type === 'defaults-changed')).toBe(true)

    unsubscribe()
  })

  it('lists paginated conversation summaries and separates openInNativeApp from forkConversationToCli', async () => {
    const backend = createMockUiBackend({ scenario: 'ready', platform: 'windows' })
    const page1 = await backend.chat.listConversations({ providerId: 'claude', limit: 1 })
    expect(page1.ok).toBe(true)
    if (!page1.ok) return
    expect(page1.data.items).toHaveLength(1)
    expect(page1.data.items[0]?.providerId).toBe('claude')
    expect(page1.data.items[0]?.projectLabel).toBe('workspace-demo')
    expect(page1.data.items[0]?.runState).toBe('idle')
    expect(typeof page1.data.items[0]?.updatedAt).toBe('string')

    const beforeFork = await backend.chat.getConversation({ conversationId: 'conv-ready-claude' })
    expect(beforeFork.ok).toBe(true)
    if (!beforeFork.ok) return

    const forked = await backend.chat.forkConversationToCli({ conversationId: 'conv-ready-claude' })
    expect(forked.ok).toBe(true)
    if (!forked.ok) return
    expect(forked.data).toMatchObject({
      forked: true,
      originalConversationId: 'conv-ready-claude',
      originalUnchanged: true,
    })

    const afterFork = await backend.chat.getConversation({ conversationId: 'conv-ready-claude' })
    expect(afterFork).toEqual(beforeFork)

    const nativeOpen = await backend.chat.openInNativeApp({ conversationId: 'conv-ready-claude' })
    expect(nativeOpen.ok).toBe(true)
    if (nativeOpen.ok && nativeOpen.data.opened) {
      expect(nativeOpen.data.target).toBe('native-desktop-app')
    }

    const dshConv = await backend.chat.createConversation({ providerId: 'dsh' })
    expect(dshConv.ok).toBe(true)
    if (!dshConv.ok) return
    const dshFork = await backend.chat.forkConversationToCli({ conversationId: dshConv.data.conversationId })
    expect(dshFork.ok).toBe(true)
    if (dshFork.ok && !dshFork.data.forked) {
      expect(dshFork.data.reasonCode).toBe('UNSUPPORTED')
      expect(dshFork.data.customerMessage.length).toBeGreaterThan(0)
    }
  })

  it('represents 3-state ChatContextUsage without synthesizing percentages for window-only', async () => {
    const backend = createMockUiBackend({ scenario: 'context-unknown' })
    const list = await backend.chat.listConversations()
    expect(list.ok).toBe(true)
    if (!list.ok) return

    const beforeReply = list.data.items.find((c) => c.conversationId === 'conv-ctx-before-reply')
    const windowOnly = list.data.items.find((c) => c.conversationId === 'conv-ctx-window-only')
    const unreported = list.data.items.find((c) => c.conversationId === 'conv-ctx-provider-unreported')

    expect(beforeReply?.contextUsage).toEqual({ status: 'unknown', reason: 'before-first-reply' })
    expect(unreported?.contextUsage).toEqual({ status: 'unknown', reason: 'provider-unreported' })
    expect(windowOnly?.contextUsage).toEqual({
      status: 'window-only',
      windowTokens: 200_000,
      reason: 'usage-unreported',
    })
    expect('percentage' in (windowOnly?.contextUsage ?? {})).toBe(false)
  })

  it('covers 3-state subscriptions, api UNSUPPORTED preference updates, and account isolation across all scenarios', async () => {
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
