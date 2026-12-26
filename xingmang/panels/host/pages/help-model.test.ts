import { describe, expect, it } from 'vitest'
import { helpArticles } from '../../pages/help/help-content'
import { articlesForOpenFeatures, createActionWaiter, presentRun, summarizeCheck, timeLabel } from './help-model'

const started = (actionId: string) => Promise.resolve({ ok: true as const, data: { actionId } })

describe('help host model', () => {
  it('matches a finished action to its request whichever arrives first', async () => {
    const waiter = createActionWaiter()
    waiter.settle({ type: 'action-settled', actionId: 'early', ok: false, customerMessage: '原因' })
    expect(await waiter.start(started('early'))).toEqual({ ok: false, message: '原因' })
    const late = waiter.start(started('late'))
    await Promise.resolve()
    await Promise.resolve()
    waiter.settle({ type: 'action-settled', actionId: 'late', ok: true })
    expect(await late).toEqual({ ok: true })
  })

  it('passes a refusal through without waiting', async () => {
    const waiter = createActionWaiter()
    expect(await waiter.start(Promise.resolve({ ok: false, error: { code: 'BUSY', customerMessage: '请稍候', retryable: true } }))).toEqual({ ok: false, message: '请稍候' })
  })

  it('offers only the buttons that lead somewhere', () => {
    const targets = (open: Parameters<typeof articlesForOpenFeatures>[1]) => articlesForOpenFeatures(helpArticles, open)
      .flatMap(({ steps }) => steps).flatMap(({ action }) => action ? [action.target] : [])
    expect(new Set(targets(new Set()))).toEqual(new Set(['diagnosis', 'support', 'new-conversation']))
    expect(targets(new Set(['orders']))).toContain('orders')
    expect(articlesForOpenFeatures(helpArticles, new Set()).map(({ steps }) => steps.length)).toEqual(helpArticles.map(({ steps }) => steps.length))
  })

  it('does not call a stopped check clean', () => {
    expect(summarizeCheck({ run: { status: 'stopped', completed: 2, total: 9 }, issues: [], fixed: [] })).toEqual({ status: 'idle' })
  })

  it('writes the date only for other days', () => {
    const now = new Date(2026, 11, 26, 20, 5)
    expect(timeLabel(new Date(2026, 11, 26, 9, 7).toISOString(), now)).toBe('09:07')
    expect(timeLabel(new Date(2026, 11, 25, 9, 7).toISOString(), now)).toBe('12月25日 09:07')
    expect(timeLabel('broken', now)).toBe('')
    expect(presentRun({ status: 'done', total: 3, finishedAt: now.toISOString() }, now)).toEqual({ status: 'done', total: 3, finishedLabel: '刚刚' })
  })
})
