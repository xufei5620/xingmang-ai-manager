import { describe, expect, it } from 'vitest'
import { helpArticles } from '../../pages/help/help-content'
import { findArticles } from '../../pages/help/help-search'
import { articlesForOpenFeatures, createActionWaiter, presentRun, summarizeCheck, timeLabel } from './help-model'

const started = (actionId: string) => Promise.resolve({ ok: true as const, data: { actionId } })

describe('help host model', () => {
  it('offers billing preferences only where supported, and a real update destination', () => {
    const forKind = (kind?: 'legacy' | 'xingmang') => articlesForOpenFeatures(helpArticles, new Set(['updates', 'subscription']), kind)
    const subscription = (kind?: 'legacy' | 'xingmang') => forKind(kind).find(({ id }) => id === 'subscription')?.steps.map(({ text }) => text).join(' ')
    expect(subscription('legacy')).toContain('分组')
    expect(subscription('legacy')).not.toMatch(/优先使用|扣费顺序|按月付费/)
    expect(subscription('xingmang')).toMatch(/“扣费顺序”.*优先使用订阅/)
    expect(subscription('xingmang')).not.toContain('分组')
    expect(subscription()).not.toMatch(/优先使用|分组/)
    const steps = helpArticles.find(({ id }) => id === 'update')!.steps
    expect(steps.flatMap(({ action }) => action ? [action.target] : [])).toEqual(['updates'])
    expect(steps.map(({ text }) => text).join(' ')).toMatch(/重启更新.*等待完成/)
    expect(forKind().find(({ id }) => id === 'update')?.steps[0]?.action?.target).toBe('updates')
  })

  it('keeps recovery instructions specific to the current account, even while loading', () => {
    const password = (kind?: 'legacy' | 'xingmang') => articlesForOpenFeatures(helpArticles, new Set(), kind)
      .find(({ id }) => id === 'password')?.steps.map(({ text }) => text).join(' ')
    expect(password()).not.toMatch(/重置链接|在官网重置密码|发送邮件/)
    expect(password('legacy')).toContain('在官网重置密码')
    expect(password('legacy')).not.toMatch(/粘贴|发送邮件/)
    expect(password('xingmang')).toMatch(/忘记密码？.*发送邮件.*不要直接打开.*粘贴.*保存并登录/)
    expect(password('xingmang')).not.toMatch(/在官网重置密码|历史账号/)
  })

  it('mentions two-step sign-in only for accounts that support it here', () => {
    const signIn = (kind?: 'legacy' | 'xingmang') => articlesForOpenFeatures(helpArticles, new Set(), kind)
      .find(({ id }) => id === 'sign-in-expired')?.steps.map(({ text }) => text).join(' ')
    expect(signIn('xingmang')).toMatch(/两步验证.*6 位验证码.*“使用备用码”/)
    expect(signIn('legacy')).toContain('登录已过期')
    expect(signIn('legacy')).not.toMatch(/两步验证|备用码/)
    expect(signIn()).not.toMatch(/两步验证|备用码/)
    const found = (query: string, kind?: 'legacy' | 'xingmang') => findArticles({ categories: [], articles: articlesForOpenFeatures(helpArticles, new Set(), kind) }, { query, categoryId: null }).map(({ id }) => id)
    for (const query of ['两步验证', '备用码']) {
      expect(found(query, 'xingmang')).toContain('sign-in-expired')
      expect(found(query, 'legacy')).not.toContain('sign-in-expired')
      expect(found(query)).not.toContain('sign-in-expired')
    }
  })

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
    expect(targets(new Set(['canvas']))).toContain('canvas')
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
