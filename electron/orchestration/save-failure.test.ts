import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createTaskRollbackService } from '../task-rollback'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import type { TeamworkSnapshot } from '../ui-bridge/core/teamwork-contract'
import { createFakeAgents } from './fake-agents.test-support'
import { createTeamworkService } from './service'
import { createTeamworkStore } from './store'

function unwrap<T>(result: UiResult<T>): T {
  if (!result.ok) throw new Error(result.error.customerMessage)
  return result.data
}

async function startWithBlockedStore(reviewEnabled: boolean, failure: 'blocked' | 'full' = 'blocked') {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-teamwork-save-')))
  const folder = path.join(base, 'project')
  fs.mkdirSync(folder)
  const rootDirectory = path.join(base, 'teamwork')
  const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
  const getLease = () => lease
  const { recorder } = createTaskRollbackService({
    rootDirectory: path.join(base, 'rollback'), getLease, trashItem: async (file) => fs.rmSync(file),
  })
  const agents = createFakeAgents([
    { providerId: 'claude', displayName: 'Claude Code', available: true, unavailableLabel: null, billingSource: 'xingmang-account', asksBeforeWriting: true },
    { providerId: 'deepseek', displayName: 'DeepSeek', available: true, unavailableLabel: null, billingSource: 'xingmang-account', asksBeforeWriting: true },
  ], (turn) => {
    if (turn.purpose === 'plan') turn.finish({
      title: '经营周报',
      tasks: ['订单', '评价', '订单分析'].map((title, index) => ({
        title, goal: '整理数据', requirements: ['列出结果'], writes: [], after: index === 2 ? [1] : [],
      })),
    })
  })
  const errors: string[] = []
  const service = createTeamworkService({
    rootDirectory, getLease, agents: agents.port, recorder,
    resolveProject: async () => ({ folder, displayName: '数据' }),
    onError: (event) => errors.push(event),
  })
  onTestFinished(async () => {
    await service.dispose()
    fs.rmSync(base, { recursive: true, force: true })
  })

  const { domain } = service
  function updated(check: (snapshot: TeamworkSnapshot) => boolean): Promise<TeamworkSnapshot> {
    return new Promise((resolve) => {
      const unsubscribe = domain.subscribe((event) => {
        if (event.type !== 'teamwork-updated' || !check(event.snapshot)) return
        unsubscribe()
        resolve(event.snapshot)
      })
    })
  }

  const ready = updated(({ status }) => status === 'awaiting-start')
  unwrap(await domain.create({
    clientRequestId: 'first', conversationId: 'conversation', projectId: 'project',
    coordinatorProviderId: 'claude', permissionMode: 'ask', text: '整理周报',
  }))
  const plan = await ready
  const { teamworkId, revision } = plan
  const selected = reviewEnabled ? plan : unwrap(await domain.changePlan({ teamworkId, revision, reviewEnabled }))
  unwrap(await domain.start({ teamworkId, revision: selected.revision }))

  const store = createTeamworkStore(rootDirectory)
  function accepted(count: number) {
    return vi.waitFor(async () => {
      const [team] = await store.load(lease)
      expect(team.rounds.filter(({ state }) => state === 'accepted')).toHaveLength(count)
      expect(team.rounds.at(-1)?.state).toBe('accepted')
      return team
    }, { timeout: 5_000 })
  }

  // 等两份回执都落盘，确保挡住的是第一份答复，不是发送前的记账。
  await accepted(2)
  const file = path.join(rootDirectory, `${lease.siteId}-${lease.userId}`, `${teamworkId}.json`)
  function blockStore() {
    if (failure === 'full') {
      const rename = fs.promises.rename
      const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (to === file) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        return rename(from, to)
      })
      onTestFinished(() => spy.mockRestore())
      return () => spy.mockRestore()
    }
    fs.renameSync(file, `${file}.bak`)
    fs.mkdirSync(file)
    return () => {
      fs.rmdirSync(file)
      fs.renameSync(`${file}.bak`, file)
    }
  }
  const restore = blockStore()
  const first = agents.turns.find(({ prompt }) => prompt.startsWith('任务：订单\n'))
  const other = agents.turns.find(({ prompt }) => prompt.startsWith('任务：评价\n'))
  if (!first || !other) throw new Error('missing parallel tasks')

  async function restoreAndRetry(snapshot: TeamworkSnapshot) {
    restore()
    const input = { teamworkId, revision: snapshot.revision, retrySave: true } as const
    const [result, second] = await Promise.all([domain.resume(input), domain.resume(input)])
    expect(second).toMatchObject({ ok: false, error: { code: 'STALE_REVISION' } })
    const resumed = unwrap(result)
    expect(resumed.savePending).not.toBe(true)
    return resumed
  }

  return { agents, errors, domain, service, updated, teamworkId, first, other, restore, restoreAndRetry, accepted, read: () => store.load(lease) }
}

describe('teamwork save failures', () => {
  it.each(['completed', 'interrupted'] as const)('holds new work until answers are saved without replaying the other worker (%s)', async (outcome) => {
    const { agents, errors, domain, updated, teamworkId, first, other, restoreAndRetry, accepted } = await startWithBlockedStore(false)
    const completed = updated(({ tasks }) => tasks[0].status === 'completed')
    first.finish({ summary: '订单已整理' }, '共有三笔订单。')
    const snapshot = await completed
    // 失败事件的后续处理在通知之后排入微任务。
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(errors).toContain('teamwork-save-failed')
    expect(agents.stops).toEqual([])
    expect(snapshot.savePending).toBe(true)
    expect(unwrap(await domain.list())[0]).toMatchObject({ status: 'awaiting-customer', stopId: expect.any(String) })
    expect(snapshot.tasks[0].resultText).toBe('共有三笔订单。')
    expect(snapshot.tasks.map(({ status }) => status)).toEqual(['completed', 'running', 'waiting'])
    expect(agents.turns.map(({ purpose }) => purpose)).toEqual(['plan', 'work', 'work'])

    const settled = updated(({ tasks }) => tasks[1].status === outcome)
    if (outcome === 'completed') other.finish({ summary: '评价已整理' }, '全部好评。')
    else other.fail('tool-exited', true)
    const pending = await settled
    expect(pending.savePending).toBe(true)
    expect(await domain.resume({ teamworkId, revision: pending.revision, retrySave: true }))
      .toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    const current = unwrap(await domain.getByConversation({ conversationId: 'conversation' }))
    if (!current) throw new Error('missing teamwork')
    expect(current.savePending).toBe(true)
    expect(current.tasks.map(({ status }) => status)).toEqual(['completed', outcome, 'waiting'])
    expect(agents.turns).toHaveLength(3)

    const resumed = await restoreAndRetry(current)
    expect(resumed.tasks.map(({ status }) => status)).toEqual(['completed', outcome, 'running'])
    const saved = await accepted(1)
    expect(saved.tasks[0].resultText).toBe('共有三笔订单。')
    if (outcome === 'completed') expect(saved.tasks[1].resultText).toBe('全部好评。')
    else expect(saved.tasks[1].interruption?.kind).toBe('tool-exited')
    expect(agents.turns).toHaveLength(4)
    expect(agents.turns[3].prompt).toContain('任务：订单分析')
    expect(agents.stops).toEqual([])
  })

  it('defers automatic review until the answer is saved and sends it only once on a double retry', async () => {
    const { agents, updated, first, restoreAndRetry, accepted } = await startWithBlockedStore(true, 'full')
    const waiting = updated(({ tasks, savePending }) => tasks[0].phase === 'review' || savePending === true)
    first.finish({ summary: '订单已整理' }, '共有三笔订单。')
    const pending = await waiting
    expect(pending.savePending).toBe(true)
    expect(pending.reviewEnabled).toBe(true)
    expect(pending.tasks[0].resultText).toBe('共有三笔订单。')
    expect(pending.tasks[0].status).toBe('waiting')
    expect(pending.tasks[0].reviews).toHaveLength(0)
    expect(agents.turns.map(({ purpose }) => purpose)).toEqual(['plan', 'work', 'work'])

    const resumed = await restoreAndRetry(pending)
    expect(resumed.tasks.map(({ status }) => status)).toEqual(['checking', 'running', 'waiting'])
    const saved = await accepted(2)
    expect(saved.rounds.filter(({ purpose }) => purpose === 'review')).toHaveLength(1)
    expect(agents.turns.map(({ purpose }) => purpose)).toEqual(['plan', 'work', 'work', 'review'])
    expect(agents.turns[3].prompt).toContain('共有三笔订单。')
    expect(agents.stops).toEqual([])
  })

  it('keeps an approval open and accepts the customer response while storage is unavailable', async () => {
    const { agents, domain, updated, teamworkId, first, other, restore } = await startWithBlockedStore(false, 'full')
    const asking = updated(({ approvals }) => approvals.length > 0)
    const decision = first.request({ kind: 'command', command: 'echo 1' })
    const snapshot = await asking
    expect(snapshot.savePending).toBe(true)
    const { revision } = snapshot
    expect(await domain.resume({ teamworkId, revision })).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    expect(await domain.sendMessage({ teamworkId, clientRequestId: 'again', text: '再来一条' })).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    const reply = await domain.respondApproval({ teamworkId, approvalId: snapshot.approvals[0].approvalId, choice: 'deny' })
    expect(await decision).toMatchObject({ allow: false, reason: '客户没有同意这次操作。' })
    expect(reply).toMatchObject({ ok: true, data: { approvals: [], savePending: true } })
    expect(agents.stops).toEqual([])
    restore()
    const finished = updated(({ tasks }) => tasks[0].status === 'completed')
    first.finish({ summary: '完成' }, '已答复')
    const later = await finished
    expect(later.savePending).toBe(true)
    expect(await domain.resume({ teamworkId, revision, retrySave: true })).toMatchObject({ ok: false, error: { code: 'STALE_REVISION' } })
    expect(agents.turns).toHaveLength(3)
    expect(agents.stops).not.toContain(other.sessionId)
  })

  it('honours a manual stop during a failed save and never sends the queued review', async () => {
    const { agents, domain, updated, teamworkId, first, other, restoreAndRetry } = await startWithBlockedStore(true)
    const waiting = updated(({ tasks }) => tasks[0].phase === 'review')
    first.finish({ summary: '完成' }, '还在这里')
    await waiting
    const stopped = unwrap(await domain.stop({ teamworkId }))
    expect(stopped).toMatchObject({ status: 'stopped', savePending: true })
    expect(agents.stops).toEqual([other.sessionId])
    const saved = await restoreAndRetry(stopped)
    expect(saved.status).toBe('stopped')
    expect(saved.tasks[0].resultText).toBe('还在这里')
    expect(agents.turns).toHaveLength(3)
    expect(agents.opens).toHaveLength(3)
  })

  it('tries to save the retained answer on quit without starting the next task', async () => {
    const { agents, service, updated, first, restore, read } = await startWithBlockedStore(false)
    const finished = updated(({ tasks }) => tasks[0].status === 'completed')
    first.finish({ summary: '完成' }, '请保留这一份。')
    await finished
    restore()
    await service.suspend()
    const [saved] = await read()
    expect(saved.status).toBe('stopped')
    expect(saved.tasks[0].resultText).toBe('请保留这一份。')
    expect(agents.turns).toHaveLength(3)
  })

  it('does not silently send a refused follow-up when saving the rest of the team', async () => {
    const { agents, domain, teamworkId, restoreAndRetry } = await startWithBlockedStore(false)
    const message = { teamworkId, clientRequestId: 'later', text: '按部门分组' }
    expect(await domain.sendMessage(message)).toMatchObject({ ok: false, error: { code: 'STORAGE_FAILED' } })
    const pending = unwrap(await domain.getByConversation({ conversationId: 'conversation' }))
    if (!pending?.savePending) throw new Error('missing save notice')
    const saved = await restoreAndRetry(pending)
    expect(agents.opens).toHaveLength(3)
    expect(saved.coordinatorBusy).toBe(false)
    expect(saved.entries.some(({ kind }) => kind === 'customer-message')).toBe(false)
    unwrap(await domain.sendMessage(message))
    await vi.waitFor(() => expect(agents.turns.filter(({ purpose }) => purpose === 'message')).toHaveLength(1), { timeout: 5_000 })
  })
})
