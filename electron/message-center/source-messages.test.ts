import { describe, expect, it } from 'vitest'
import type { AutomationRunView } from '../ui-bridge/core/automation-contract'
import type { ChatConversationSummary } from '../ui-bridge/core/chat-contract'
import type { CompanionRunRecord, CompanionSummary } from '../ui-bridge/core/companion-contract'
import type { TeamworkListItem } from '../ui-bridge/core/teamwork-contract'
import { buildAnnouncementMessages, buildAutomationMessages, buildBotMessages, buildChatMessages, buildTeamworkMessages } from './source-messages'

const at = '2026-12-27T01:00:00.000Z'

function run(change: Partial<AutomationRunView>): AutomationRunView {
  return {
    runId: 'r1', taskId: 't1', title: '早报', trigger: 'schedule', status: 'completed', failureReason: null, pauseReason: null, skipReason: null,
    summary: '', scheduledFor: at, startedAt: at, endedAt: null, conversationId: 'c1', folderName: null, requestCount: 1, resume: null,
    pendingRequestId: null, pendingChange: null, declineOnly: false, canRemember: false, costLabel: null, ...change,
  }
}

function bot(change: Partial<CompanionSummary>): CompanionSummary {
  return {
    companionId: 'b1', kind: 'tidy', name: '文件整理', avatar: 'tidy', state: 'idle', stopReason: null, statusLabel: '', needsCustomer: false,
    attentionText: null, newFiles: [], quickQuestion: null, lastRun: null, ...change,
  }
}

function record(change: Partial<CompanionRunRecord>): CompanionRunRecord {
  return { runId: 'r1', companionId: 'b1', outcome: 'completed', scheduledFor: null, startedAt: at, summary: '已整理 3 个文件', ...change }
}

describe('automation messages', () => {
  it('reports results and what waits for the customer, and leaves out what is running, skipped or stopped by hand', () => {
    const categories = (status: AutomationRunView['status']) => buildAutomationMessages({ runs: [run({ status })] }).map(({ category }) => category)
    for (const status of ['awaiting-answer', 'awaiting-confirmation', 'paused'] as const) expect(categories(status)).toEqual(['waiting'])
    for (const status of ['completed', 'failed', 'unconfirmed'] as const) expect(categories(status)).toEqual(['task'])
    for (const status of ['queued', 'running', 'stopped', 'skipped'] as const) expect(categories(status)).toEqual([])
  })

  it('keeps a trial quiet unless it waits for the customer', () => {
    expect(buildAutomationMessages({ runs: [run({ trigger: 'trial' })] })).toEqual([])
    expect(buildAutomationMessages({ runs: [run({ trigger: 'trial', status: 'awaiting-answer' })] })).toHaveLength(1)
  })

  it('counts a second question of the same run as a new message', () => {
    const keys = ['q1', 'q2'].map((pendingRequestId) => buildAutomationMessages({ runs: [run({ status: 'awaiting-answer', pendingRequestId })] })[0]!.key)
    expect(new Set(keys).size).toBe(2)
  })

  it('opens the conversation, or the task page when there is none', () => {
    expect(buildAutomationMessages({ runs: [run({})] })[0]!.target).toEqual({ kind: 'conversation', conversationId: 'c1' })
    expect(buildAutomationMessages({ runs: [run({ conversationId: null })] })[0]!.target).toEqual({ kind: 'page', page: 'automations' })
  })
})

describe('bot messages', () => {
  it('says a run that waits for the customer once, not also as a result', () => {
    const lastRun = record({ outcome: 'awaiting-confirmation' })
    const waiting = bot({ state: 'awaiting-confirmation', needsCustomer: true, attentionText: '将 3 个文件整理到 2 个文件夹', lastRun })
    expect(buildBotMessages({ companions: [waiting], recentRuns: [lastRun, record({ runId: 'r0' })] })).toMatchObject([
      { category: 'waiting', title: '文件整理', detail: '将 3 个文件整理到 2 个文件夹', at },
      { category: 'task', key: 'r0:completed', detail: '已整理 3 个文件' },
    ])
  })

  it('leaves out runs of a removed bot, skipped runs and runs stopped by hand', () => {
    const recentRuns = [record({ companionId: 'gone' }), record({ outcome: 'stopped' }), record({ outcome: 'skipped-still-running' })]
    expect(buildBotMessages({ companions: [bot({})], recentRuns })).toEqual([])
  })
})

describe('teamwork messages', () => {
  const item: TeamworkListItem = { teamworkId: 'w1', conversationId: 'c1', title: '改官网', status: 'completed', coordinatorProviderId: 'claude', folderName: 'site', updatedAt: at }
  it('keeps the same waiting message while time moves on, and makes a new one for each completion', () => {
    const keyOf = (change: Partial<TeamworkListItem>) => buildTeamworkMessages([{ ...item, ...change }])[0]!.key
    expect(keyOf({ status: 'awaiting-customer', updatedAt: 'x' })).toBe(keyOf({ status: 'awaiting-customer' }))
    expect(keyOf({ updatedAt: '2026-12-27T02:00:00.000Z' })).not.toBe(keyOf({}))
  })

  it('leaves out what is still going on or was stopped', () => {
    for (const status of ['planning', 'running', 'summarizing', 'stopped'] as const) expect(buildTeamworkMessages([{ ...item, status }])).toEqual([])
  })
})

describe('announcement and chat messages', () => {
  it('leaves out an announcement without a date', () => {
    const summary = { kind: 'announcement', title: '维护', preview: '今晚', endsAt: null, unread: true, muted: false } as const
    expect(buildAnnouncementMessages({ items: [{ ...summary, id: 'a', publishedAt: at }, { ...summary, id: 'b', publishedAt: null }] })).toMatchObject([{ key: 'a', read: false }])
  })

  it('reports only conversations that wait for the customer', () => {
    const idle = { conversationId: 'c1', title: '甲', hasPendingRequest: false, activeTurnId: null, updatedAt: at } as ChatConversationSummary
    const waiting: ChatConversationSummary = { ...idle, conversationId: 'c2', title: '乙', hasPendingRequest: true, pendingRequestKind: 'question', activeTurnId: 'turn' }
    const requests = new Map([['c2', { requestId: 'q1', createdAt: '2026-12-27T00:59:00.000Z' }]])
    expect(buildChatMessages([idle, waiting], requests)).toMatchObject([{ key: 'c2:q1', title: '乙', detail: '待回答', at: '2026-12-27T00:59:00.000Z' }])
  })
})
