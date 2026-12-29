import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { AutomationDomainEvent, AutomationDomainService, AutomationOverview } from '../../../core/automation-contract'
import { uiErr, uiOk } from '../../../core/index'
import { emptyOverview, sampleOverview } from '../../fixtures/automations'
import type { UiDomainApis, XingmangUiBridgeApi } from '../bridge'
import { HostApp } from '../HostApp'
import { createInitialHostState } from '../host-state'
import { expiredPlanAt, watchAutomations } from './AutomationsPage'

type OverviewReply = Awaited<ReturnType<AutomationDomainService['getOverview']>>

function settle(): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, 0) })
}

function createSource() {
  const listeners = new Set<(event: AutomationDomainEvent) => void>()
  let reply!: (result: OverviewReply) => void
  let fail!: (error: Error) => void
  const api = {
    getOverview: () => new Promise<OverviewReply>((resolve, reject) => {
      reply = resolve
      fail = reject
    }),
    subscribe(listener: (event: AutomationDomainEvent) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    api, listeners,
    async reply(result: OverviewReply) {
      reply(result)
      await settle()
    },
    async fail() {
      fail(new Error('gone'))
      await settle()
    },
    announce(overview: AutomationOverview) {
      for (const listener of [...listeners]) listener({ type: 'overview-changed', sessionRevision: 1, overview })
    },
  }
}

describe('automations host page', () => {
  it('only asks for a fresh schedule once an active plan reaches its local time', () => {
    const slot = new Date(2028, 1, 29, 20)
    const task = { ...sampleOverview.tasks[0], nextRunAt: slot.toISOString() }
    const overview = { ...emptyOverview, tasks: [task] }
    expect(expiredPlanAt(overview, new Date(slot.getTime() - 1))).toBeNull()
    expect(expiredPlanAt(overview, slot)).toBe(task.nextRunAt)
    expect(expiredPlanAt(overview, new Date(slot.getTime() + 30_000))).toBe(task.nextRunAt)
    expect(expiredPlanAt({ ...emptyOverview, tasks: [
      { ...task, enabled: false },
      { ...task, pause: { id: 'pause', reason: 'ran-too-long' } },
      { ...task, nextRunAt: null },
    ] }, slot)).toBeNull()
  })

  it('retries a stuck first read once on the page without letting the first reply roll it back', async () => {
    vi.useFakeTimers()
    const first = createSource()
    const read = vi.fn(first.api.getOverview).mockImplementationOnce(first.api.getOverview).mockResolvedValue(uiOk(sampleOverview))
    const show = vi.fn()
    const error = vi.fn()
    const leave = watchAutomations({ ...first.api, getOverview: read }, show, error, true)
    try {
      await vi.advanceTimersByTimeAsync(5_000)
      expect(read).toHaveBeenCalledTimes(2)
      expect(show).toHaveBeenCalledWith(sampleOverview)
      const late = first.reply(uiOk(emptyOverview))
      await vi.advanceTimersByTimeAsync(20_000)
      await late
      expect(show).toHaveBeenCalledTimes(1)
      expect(error).not.toHaveBeenCalled()
      expect(read).toHaveBeenCalledTimes(2)
    } finally {
      leave()
      vi.useRealTimers()
    }
  })

  it('uses a slow success if the retry itself stalls, until a newer snapshot arrives', async () => {
    vi.useFakeTimers()
    const first = createSource()
    const second = createSource()
    const read = vi.fn(second.api.getOverview).mockImplementationOnce(first.api.getOverview)
    const show = vi.fn()
    const error = vi.fn()
    const leave = watchAutomations({ ...first.api, getOverview: read }, show, error, true)
    try {
      await vi.advanceTimersByTimeAsync(5_001)
      const late = first.reply(uiOk(emptyOverview))
      await vi.advanceTimersByTimeAsync(10_000)
      await late
      expect(read).toHaveBeenCalledTimes(2)
      expect(show).toHaveBeenCalledExactlyOnceWith(emptyOverview)
      expect(error).not.toHaveBeenCalled()
      first.announce(sampleOverview)
      expect(show).toHaveBeenLastCalledWith(sampleOverview)
    } finally {
      leave()
      vi.useRealTimers()
    }
  })

  it('offers a non-destructive reload when neither read completes and accepts a later push', async () => {
    vi.useFakeTimers()
    const source = createSource()
    const read = vi.fn(source.api.getOverview)
    const show = vi.fn()
    const error = vi.fn()
    const leave = watchAutomations({ ...source.api, getOverview: read }, show, error, true)
    try {
      await vi.advanceTimersByTimeAsync(30_000)
      expect(error).toHaveBeenCalledExactlyOnceWith({ text: '读取自动任务用时较长，请重试', damaged: false })
      expect(read).toHaveBeenCalledTimes(2)
      source.announce(sampleOverview)
      expect(show).toHaveBeenCalledWith(sampleOverview)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      leave()
      vi.useRealTimers()
    }
  })

  it('cancels the delayed read after a push or leaving, and never retries the sidebar counter', async () => {
    vi.useFakeTimers()
    try {
      for (const mode of ['push', 'leave', 'sidebar']) {
        const source = createSource()
        const read = vi.fn(source.api.getOverview)
        const error = vi.fn()
        const leave = watchAutomations({ ...source.api, getOverview: read }, vi.fn(), error, mode !== 'sidebar')
        if (mode === 'push') source.announce(sampleOverview)
        if (mode === 'leave') leave()
        expect(vi.getTimerCount()).toBe(0)
        await vi.advanceTimersByTimeAsync(30_000)
        expect(read).toHaveBeenCalledTimes(1)
        expect(error).not.toHaveBeenCalled()
        leave()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not let a slow first read cover what was announced meanwhile', async () => {
    const source = createSource()
    const seen: AutomationOverview[] = []
    watchAutomations(source.api, (overview) => seen.push(overview), () => { throw new Error('unexpected') })
    source.announce(sampleOverview)
    await source.reply(uiOk(emptyOverview))
    expect(seen).toEqual([sampleOverview])
    source.announce(emptyOverview)
    expect(seen).toHaveLength(2)
  })

  it('shows the reason when the read fails, and tells a damaged file from the rest', async () => {
    const onError = vi.fn()
    const refused = createSource()
    watchAutomations(refused.api, vi.fn(), onError)
    await refused.reply(uiErr('STORAGE_FAILED', '自动任务读取失败，原有内容未修改。'))
    const damaged = createSource()
    watchAutomations(damaged.api, vi.fn(), onError)
    await damaged.reply(uiErr('STORAGE_DAMAGED', '自动任务读取失败，原有内容未修改。'))
    const newer = createSource()
    watchAutomations(newer.api, vi.fn(), onError)
    await newer.reply(uiErr('STORAGE_NEWER', '由新版本保存，请更新星芒 AI。'))
    const lost = createSource()
    watchAutomations(lost.api, vi.fn(), onError)
    await lost.fail()
    expect(onError.mock.calls).toEqual([
      [{ text: '自动任务读取失败，原有内容未修改。', damaged: false }],
      [{ text: '自动任务读取失败，原有内容未修改。', damaged: true }],
      [{ text: '由新版本保存，请更新星芒 AI。', damaged: false, newer: true }],
      [{ text: '自动任务读取失败', damaged: false }],
    ])
  })

  it('reports nothing after the customer has left the page or the sign-in has changed', async () => {
    const source = createSource()
    const onOverview = vi.fn()
    const onError = vi.fn()
    const leave = watchAutomations(source.api, onOverview, onError)
    leave()
    expect(source.listeners.size).toBe(0)
    source.announce(sampleOverview)
    await source.reply(uiOk(sampleOverview))
    expect(onOverview).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
  })

  it('has its entry only while the main process serves it', () => {
    const { api } = createSource()
    const bridge = {
      domains: { list: async () => uiOk({ ready: ['automations'], failed: [] }), forSession: () => ({ automations: api }) as unknown as UiDomainApis },
    } as unknown as XingmangUiBridgeApi
    const state = { ...createInitialHostState(), phase: 'signed-in' as const, authenticated: true, accountName: '示例', accountUserId: 7, sessionRevision: 1 }
    const render = (ready: readonly string[]) => renderToStaticMarkup(
      <HostApp bridge={bridge} initialState={state} initialReadyDomains={ready} initialPageId="automations" />,
    )
    expect(render([])).not.toContain('自动任务')
    expect(render(['automations'])).toContain('正在读取')
  })
})
