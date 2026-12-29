import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createFakeConversations } from '../../../../electron/automations/fake-conversations.test-support'
import { createAutomationService } from '../../../../electron/automations/service'
import { createUnattendedRateLimiter } from '../../../../electron/automations/unattended-rate-limiter'
import { buildAutomationMessages } from '../../../../electron/message-center/source-messages'
import { createSampleActions, everythingAvailable } from '../../fixtures/automations'
import { AutomationsPage } from './AutomationsPage'

function doNothing() {}

describe('automation trial results on a saved task', () => {
  it.each(['stopped', 'no-receipt', 'timeout'])('shows an hour limit only on the trial and runs the saved schedule at nine (%s)', async (outcome) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 26, 7))
    const conversations = createFakeConversations()
    if (outcome === 'no-receipt') conversations.behavior.stop = async () => {}
    if (outcome === 'timeout') conversations.behavior.stop = () => new Promise(() => undefined)
    const notify = vi.fn()
    const service = createAutomationService({
      store: { read: async () => ({ tasks: [], runs: [] }), write: async () => {}, refreshPrevious: async () => {} },
      host: {
        notify, chooseFolder: async () => null, resolveFolder: async () => null,
        readLaunchAtLogin: async () => false, writeLaunchAtLogin: async () => {},
      },
      conversations: conversations.port, limiter: createUnattendedRateLimiter(),
      now: () => new Date(), startDelay: () => 0,
      setTimer(callback, delay) {
        const timer = setTimeout(callback, delay)
        return () => clearTimeout(timer)
      },
      onError: (error) => { throw error },
    })
    try {
      await service.switchAccount({ siteId: 'xm', userId: 7, sessionRevision: 1 })
      const draft = {
        title: '早报', content: '整理昨天的订单', templateId: null, providerId: 'codex', folderId: null,
        schedule: { frequency: 'daily', time: '09:00' }, notifyOnCompletion: false,
      } as const
      const created = await service.createTask({ draft })
      if (!created.ok) throw new Error(created.error.customerMessage)
      const taskId = created.data.taskId
      const trial = await service.tryTask({ taskId, draft, clientRequestId: 'test-trial' })
      if (!trial.ok) throw new Error(trial.error.customerMessage)
      await vi.advanceTimersByTimeAsync(3_600_000 + 20_001)
      const result = await service.getOverview()
      if (!result.ok) throw new Error(result.error.customerMessage)
      const overview = result.data
      const confirmed = outcome === 'stopped'
      expect(overview.runs).toMatchObject([{ trigger: 'trial', pauseReason: 'ran-too-long', status: confirmed ? 'paused' : 'unconfirmed' }])
      expect(conversations.sent).toHaveLength(1)
      const html = renderToStaticMarkup(
        <AutomationsPage
          overview={overview} now={new Date()} available={everythingAvailable}
          actions={createSampleActions(() => overview, doNothing)}
          unfinished={null} onUnfinishedChange={doNothing} onReload={doNothing}
          onOpenConversation={doNothing} onNotify={doNothing}
        />,
      )
      expect(html).not.toContain('已暂停')
      expect(html).not.toContain('继续计划')
      expect(html).toContain('计划照常执行')
      expect(html).toContain(confirmed ? '试运行已停止' : '试运行结果未确认')
      expect(overview.tasks[0]).toMatchObject({ attentionRunId: null, nextRunAt: new Date(2026, 11, 26, 9).toISOString() })
      expect(overview.attentionCount).toBe(0)
      const message = confirmed ? '试运行满 1 小时，已停止' : '试运行满 1 小时，结果未确认'
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ body: message }))
      expect(buildAutomationMessages(overview)).toMatchObject([{ detail: message }])
      if (!confirmed) {
        expect(html).toContain('aria-label="查看 早报"')
        expect(html).not.toMatch(/aria-label="(?:继续|重试) 早报"/)
        expect(await service.continueRun({ runId: trial.data.runId, clientRequestId: 'again' }))
          .toMatchObject({ ok: false, error: { code: 'NOT_RESUMABLE' } })
      }
      await vi.advanceTimersByTimeAsync(new Date(2026, 11, 26, 9, 0, 1).getTime() - Date.now())
      if (outcome === 'timeout') {
        // 8:00:20 才等完停止请求，同一文件夹还要保留一小时。九点应准时排队，不抢占它。
        expect(conversations.sent).toHaveLength(1)
        expect(await service.getOverview()).toMatchObject({ data: { runs: [
          { trigger: 'schedule', scheduledFor: new Date(2026, 11, 26, 9).toISOString(), status: 'queued' },
          { trigger: 'trial', status: 'unconfirmed' },
        ] } })
        await vi.advanceTimersByTimeAsync(19_001)
      }
      expect(conversations.sent).toHaveLength(2)
      expect(conversations.sent[1].conversationId).not.toBe(conversations.sent[0].conversationId)
      conversations.emit(conversations.sent[1].conversationId, { type: 'completed', text: '整理好了' })
      await vi.advanceTimersByTimeAsync(0)
      expect(await service.getOverview()).toMatchObject({ data: { runs: [{ trigger: 'schedule', status: 'completed' }, { trigger: 'trial' }] } })
    } finally {
      vi.useRealTimers()
      await service.dispose()
    }
  })
})
