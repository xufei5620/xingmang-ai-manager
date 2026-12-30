import { describe, expect, it } from 'vitest'
import type { AutomationRunView } from '../ui-bridge/core/automation-contract'
import type { ChatConversationSummary } from '../ui-bridge/core/chat-contract'
import type { CompanionRunRecord, CompanionSummary } from '../ui-bridge/core/companion-contract'
import type { GroupChatMemberView } from '../group-chat/types'
import type { TeamworkListItem } from '../ui-bridge/core/teamwork-contract'
import { buildAnnouncementMessages, buildAutomationMessages, buildBotMessages, buildChatMessages, buildGroupChatMessages, buildTeamworkMessages } from './source-messages'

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
  it('distinguishes key and subscription quota failures in task results', () => {
    expect(buildAutomationMessages({ runs: [
      run({ status: 'failed', failureReason: 'chat-allowance-limit' }),
      run({ runId: 'r2', status: 'failed', failureReason: 'subscription-limit' }),
    ] })).toMatchObject([
      { category: 'task', detail: '对话密钥额度不足，任务未完成' },
      { category: 'task', detail: '订阅额度暂不可用，任务未完成' },
    ])
  })

  it('distinguishes a model failure from an empty balance in the task result', () => {
    expect(buildAutomationMessages({ runs: [
      run({ status: 'failed', failureReason: 'model-unavailable' }),
      run({ runId: 'r2', status: 'failed', failureReason: 'insufficient-balance' }),
    ] })).toMatchObject([
      { category: 'task', detail: '这个模型暂时用不了，换一个模型试试' },
      { category: 'task', detail: '余额不足，任务未完成' },
    ])
  })

  it('explains how to free a Codex conversation in the task result', () => {
    const blocked = run({ status: 'failed', failureReason: 'conversation-in-use' })
    expect(buildAutomationMessages({ runs: [blocked] })).toMatchObject([{
      category: 'task', detail: expect.stringContaining('完全退出 Codex'), target: { kind: 'conversation', conversationId: 'c1' },
    }])
  })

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
    const waiting = bot({ state: 'awaiting-confirmation', needsCustomer: true, waiting: { id: 'p1', since: at }, attentionText: '将 3 个文件整理到 2 个文件夹', lastRun })
    expect(buildBotMessages({ companions: [waiting], recentRuns: [lastRun, record({ runId: 'r0' })] })).toMatchObject([
      { category: 'waiting', title: '文件整理', detail: '将 3 个文件整理到 2 个文件夹', at },
      { category: 'task', key: `b1:r0:completed:${at}`, detail: '已整理 3 个文件' },
    ])
  })

  it('still reports a bot that needs the customer before its first run', () => {
    const waiting = bot({ needsCustomer: true, attentionText: '发现 2 个新文件，是否允许读取？', waiting: { id: 'b1:files:x', since: null } })
    expect(buildBotMessages({ companions: [waiting], recentRuns: [] })).toMatchObject([{ category: 'waiting', at: null }])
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
    expect(keyOf({ status: 'awaiting-customer', stopId: 'a', updatedAt: 'x' })).toBe(keyOf({ status: 'awaiting-customer', stopId: 'a' }))
    expect(keyOf({ updatedAt: '2026-12-27T02:00:00.000Z' })).not.toBe(keyOf({}))
  })

  it('leaves out what is still going on or was stopped', () => {
    for (const status of ['planning', 'running', 'summarizing', 'stopped'] as const) expect(buildTeamworkMessages([{ ...item, status }])).toEqual([])
  })
})

describe('group chat messages', () => {
  const member: GroupChatMemberView = {
    providerId: 'codex', displayName: 'Codex', state: 'ready', preparePercent: 100, activity: null, round: 1, versions: [], currentVersion: null, answer: null,
    failure: null, hasProgress: false, stopUnconfirmed: false, pendingRequest: null, finishedAt: at,
  }
  const build = (change: Partial<GroupChatMemberView>, updatedAt = at) => buildGroupChatMessages([{ groupId: 'g1', title: '做首页', updatedAt, members: [{ ...member, ...change }] }])

  it('reports each AI that finished and each one that waits for the customer', () => {
    const target = { kind: 'group-chat', groupId: 'g1' }
    expect(build({})).toMatchObject([{ category: 'task', title: '做首页', detail: 'Codex 已完成', at, target }])
    expect(build({ state: 'failed' })).toMatchObject([{ category: 'task', detail: 'Codex 未完成' }])
    const pendingRequest = { kind: 'question', requestId: 'q1', conversationId: 'c1' } as const
    expect(build({ state: 'awaiting', pendingRequest, finishedAt: undefined })).toMatchObject([{ category: 'waiting', key: 'g1:codex:q1', detail: 'Codex 待回答', target }])
  })

  it('marks what did not finish, and holds back the notice while another AI is still at it', () => {
    const group = (...states: GroupChatMemberView['state'][]) => buildGroupChatMessages([{
      groupId: 'g1', title: '做首页', updatedAt: at, members: states.map((state, index) => ({ ...member, providerId: `p${index}`, state })),
    }])
    expect(group('ready', 'failed').map(({ quiet, interrupted }) => [quiet, interrupted])).toEqual([[undefined, undefined], [undefined, true]])
    for (const state of ['preparing', 'running', 'awaiting'] as const) expect(group('ready', state)[0]).toMatchObject({ quiet: true })
    // Whether only some of them finished is read off how they all stand now, so a round the customer stopped leaves nothing behind.
    expect(group('ready', 'failed').map(({ partial }) => partial)).toEqual([true, true])
    expect(group('ready', 'interrupted', 'stopped').map(({ partial }) => partial)).toEqual([true, true])
    for (const states of [['ready', 'ready'], ['failed', 'failed'], ['failed', 'stopped'], ['ready', 'stopped'], ['ready', 'failed', 'running']] as const) {
      for (const message of group(...states)) expect(message).not.toHaveProperty('partial')
    }
    // The one that waits is told at once, whatever the others do.
    const pendingRequest = { kind: 'question', requestId: 'q1', conversationId: 'c1' } as unknown as GroupChatMemberView['pendingRequest']
    expect(build({ state: 'awaiting', pendingRequest })[0]).not.toHaveProperty('quiet')
  })

  it('makes a new message for each round, not for changes of the others in the group', () => {
    expect(build({}, 'later')[0]!.key).toBe(build({})[0]!.key)
    expect(build({ finishedAt: '2026-12-27T02:00:00.000Z' })[0]!.key).not.toBe(build({})[0]!.key)
  })

  it('leaves out what is still going on or was stopped, but tells when closing the app cut it off', () => {
    for (const state of ['preparing', 'running', 'stopping', 'stopped'] as const) expect(build({ state })).toEqual([])
    expect(build({ finishedAt: undefined })).toEqual([])
    expect(build({ state: 'interrupted' })).toMatchObject([{ category: 'task', detail: 'Codex 未完成' }])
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
