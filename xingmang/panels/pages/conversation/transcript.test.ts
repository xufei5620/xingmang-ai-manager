import { describe, expect, it } from 'vitest'
import type { ChatActivityRecord, ChatMessageRecord } from '../../../core/chat-contract'
import { labelForStep, noteForStep } from './step-label'
import { buildTurn, groupTurns, sameMessages, type StepItem } from './transcript'

let count = 0

function message(change: Partial<ChatMessageRecord>): ChatMessageRecord {
  count += 1
  return { messageId: `m${count}`, turnId: 't1', role: 'assistant', content: '', createdAt: '2025-12-26T06:31:00.000Z', status: 'completed', ...change }
}

function step(kind: ChatActivityRecord['kind'], change: Partial<ChatActivityRecord> = {}): ChatMessageRecord {
  count += 1
  return message({ role: 'tool', activity: { activityId: `a${count}`, sequence: count, kind, status: 'completed', ...change } })
}

const user = message({ role: 'user', content: '合并订单', createdAt: '2025-12-26T06:30:48.000Z' })

function build(messages: ReadonlyArray<ChatMessageRecord>, active = false, lastStop?: Parameters<typeof buildTurn>[1]['lastStop']) {
  return buildTurn({ turnId: 't1', messages: [user, ...messages] }, { active, lastStop })
}

function steps(turn: ReturnType<typeof build>): ReadonlyArray<StepItem> {
  return [...turn.process, ...turn.items].flatMap((item) => item.type === 'step' ? [item] : [])
}

describe('grouping a conversation into turns', () => {
  it('keeps late messages of an earlier turn with that turn', () => {
    const late = message({ turnId: 't1' })
    const other = message({ turnId: 't2' })
    expect(groupTurns([user, other, late]).map(({ turnId, messages }) => [turnId, messages.length])).toEqual([['t1', 2], ['t2', 1]])
  })

  it('tells apart a changed message from an unchanged list', () => {
    expect(sameMessages([user], [user])).toBe(true)
    expect(sameMessages([user], [{ ...user }])).toBe(false)
  })
})

describe('steps', () => {
  it('uses the external service label for unnamed steps and preserves the actual service name', () => {
    expect(steps(build([step('connector')])).map(labelForStep)).toEqual(['已使用外部服务（MCP）'])
    expect(steps(build([step('connector', { connectorName: 'GitHub' })])).map(labelForStep)).toEqual(['已使用 GitHub'])
  })

  it('merges consecutive completed steps of the same kind and adds their time', () => {
    const [merged] = steps(build([step('command', { command: 'a', durationMs: 2000 }), step('command', { command: 'b', durationMs: 12000 })], true))
    expect(merged?.activities).toHaveLength(2)
    expect(merged?.durationMs).toBe(14000)
    expect(merged && labelForStep(merged)).toBe('已运行 2 条命令')
  })

  it('keeps a failed step visible on its own', () => {
    const all = steps(build([step('command'), step('command', { status: 'failed' }), step('command')], true))
    expect(all).toHaveLength(3)
    expect(all.map(noteForStep)).toEqual(['', '失败', ''])
  })

  it('does not call a finished turn interrupted because one step failed or was cancelled', () => {
    for (const status of ['failed', 'stopped'] as const) {
      const turn = build([{ ...step('command', { status }), status }, message({ content: '换个办法做好了' })])
      expect(turn.stop).toBeUndefined()
      expect(turn.finishedAt).toBeDefined()
    }
    expect(build([{ ...step('command', { status: 'stopped' }), status: 'stopped', stopReason: 'user-stopped' }]).stop?.byCustomer).toBe(true)
  })

  it('never shows a step as still running once the turn has ended', () => {
    expect(steps(build([step('command', { status: 'running' })]))[0]?.status).toBe('stopped')
  })

  it('leaves the step waiting for approval to the waiting line', () => {
    expect(steps(build([step('command', { status: 'running', awaitingApproval: true })], true))).toEqual([])
  })

  it('describes a refused step, using the label only when it says it was refused', () => {
    expect(steps(build([step('command', { status: 'denied', label: '已拒绝删除 3 个文件' })])).map(labelForStep)).toEqual(['已拒绝删除 3 个文件'])
    expect(steps(build([step('command', { status: 'denied', label: 'rm -rf' })])).map(labelForStep)).toEqual(['已拒绝运行命令'])
  })

  it('collects subagents into one block and shows which one is waiting', () => {
    const turn = build([
      step('subagent', { status: 'running', subagent: { subagentId: 'a', displayName: 'A', taskSummary: '核对退款', status: 'running' } }),
      step('subagent', { status: 'running', subagent: { subagentId: 'b', displayName: 'B', taskSummary: '统一名称', status: 'running' } }),
      step('command', { status: 'running', awaitingApproval: true, subagent: { subagentId: 'a', displayName: 'A', taskSummary: '核对退款' } }),
    ], true)
    expect(turn.items).toHaveLength(1)
    expect(turn.items[0]).toMatchObject({ type: 'subagents', agents: [{ task: '核对退款', status: 'awaiting-approval' }, { task: '统一名称', status: 'running' }] })
  })
})

describe('finished turns', () => {
  it('folds the steps away and keeps only the answer', () => {
    const turn = build([step('command'), message({ content: '先说一句' }), step('edit-file'), message({ content: '已合并', createdAt: '2025-12-26T06:32:00.000Z' })])
    expect(turn.process).toHaveLength(3)
    expect(turn.items).toMatchObject([{ type: 'text', text: '已合并' }])
    expect(turn.processDurationMs).toBe(72_000)
    expect(turn.answerText).toBe('已合并')
  })

  it('does not fold away something the customer refused', () => {
    const turn = build([step('command', { status: 'denied' }), message({ content: '已保留' })])
    expect(turn.process).toEqual([])
    expect(turn.items).toHaveLength(2)
  })

  it('hides the file list while running and when nothing changed', () => {
    const fileChanges = { turnId: 't1', items: [], totalCount: 0, complete: true }
    expect(build([message({ content: '好', fileChanges })]).fileChanges).toBeUndefined()
    expect(build([message({ content: '好', fileChanges: { ...fileChanges, totalCount: 2 } })], true).fileChanges).toBeUndefined()
  })

  it('keeps an incomplete list with no confirmed files once the turn has ended', () => {
    const fileChanges = { turnId: 't1', items: [], totalCount: 0, complete: false }
    const reply = message({ fileChanges })
    expect(build([reply]).fileChanges).toEqual(fileChanges)
    expect(build([reply], true).fileChanges).toBeUndefined()
  })
})

describe('stopped turns', () => {
  const failure = { code: 'NETWORK_ERROR', customerMessage: '', retryable: true } as const

  it('treats missing progress information as progress, so nothing is charged twice', () => {
    expect(build([message({ content: '写到', status: 'failed', failure })]).stop).toMatchObject({ code: 'NETWORK_ERROR', byCustomer: false, hasProgress: true })
    expect(build([], false, { lastStopReason: 'network-disconnected' }).stop).toMatchObject({ reason: 'network-disconnected', hasProgress: true })
  })

  it('uses what the main process says about progress', () => {
    expect(build([message({ role: 'system', status: 'failed', hasProgress: false, failure })]).stop?.hasProgress).toBe(false)
  })

  it('tells a customer stop apart from an interruption', () => {
    expect(build([message({ content: '写到', status: 'stopped', stopReason: 'user-stopped' })]).stop?.byCustomer).toBe(true)
    expect(build([message({ content: '写到', status: 'stopped', stopReason: 'app-restarted' })]).stop?.byCustomer).toBe(false)
  })

  it('keeps the stop when only a sentence in the middle was finished', () => {
    const turn = build([message({ content: '先看一下文件' }), step('read-file')], false, { lastStopReason: 'user-stopped', lastStopHasProgress: true })
    expect(turn.stop).toMatchObject({ byCustomer: true, hasProgress: true })
    expect(turn.process).toEqual([])
  })

  it('trusts the stop kept on the conversation even when the last sentence was finished', () => {
    const turn = build([step('read-file'), message({ content: '先看一下文件' })], false, { lastStopReason: 'user-stopped', lastStopHasProgress: true })
    expect(turn.stop).toMatchObject({ byCustomer: true, hasProgress: true })
    expect(turn.process).toEqual([])
  })

  it('shows no stop once the conversation has cleared it', () => {
    expect(build([message({ content: '好了' })], false, { lastStopReason: null }).stop).toBeUndefined()
  })
})
