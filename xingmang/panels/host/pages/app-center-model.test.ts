import { describe, expect, it, vi } from 'vitest'
import type { AppCenterAppDescriptor, AppCenterAppId, AppCenterSetMyAppsInput } from '../../../core/app-center-contract'
import type { UiResult } from '../../../core/common'
import { appIdOfPage, attentionOf, createMyAppsSaver, keepFailedOpen, openApps, sidebarIdsOf } from './app-center-model'

function app(appId: AppCenterAppId, inMyApps = false): AppCenterAppDescriptor {
  return {
    appId, displayName: appId, availability: { status: 'available', reason: null }, inMyApps, backgroundExecutionSurvivesLeave: true,
    draftOwnedByRenderer: true, clearDraftOnAccountSwitch: true, isolatedViewSurface: false, usesAutomationSchedule: false,
  }
}

const approval = { approvalId: 'a', appId: 'compare', kind: 'question', title: '', summary: '', stepLabel: '', createdAt: '' } as const
const alert = { alertId: 'e', appId: 'compare', severity: 'error', customerMessage: '没能完成', createdAt: '', acknowledged: false } as const

describe('app center host model', () => {
  it('shows only apps whose page is open', () => {
    const apps = [app('chat'), app('mail'), app('compare'), app('tools')]
    expect(openApps(apps, new Set(['mail', 'history'])).map(({ appId }) => appId)).toEqual(['mail'])
  })

  it('lets a failed app be opened for its explanation, and leaves the others as reported', () => {
    const unsupported = { status: 'unsupported-platform', reason: '当前版本暂不支持' } as const
    const apps = [{ ...app('mail'), availability: unsupported }, { ...app('compare'), availability: unsupported }]
    expect(keepFailedOpen(apps, new Set(['mail'])).map(({ availability }) => availability.status)).toEqual(['available', 'unsupported-platform'])
    expect(keepFailedOpen(apps, undefined)).toEqual(apps)
  })

  it('says one thing per app: waiting first, then an unseen error', () => {
    expect(attentionOf({ appId: 'compare', pendingApprovals: [approval], recentAlerts: [alert] })).toEqual({ kind: 'waiting', count: 1 })
    expect(attentionOf({ appId: 'compare', pendingApprovals: [], recentAlerts: [{ ...alert, severity: 'info' }, alert] })).toEqual({ kind: 'error', message: '没能完成' })
    expect(attentionOf({ appId: 'compare', pendingApprovals: [], recentAlerts: [{ ...alert, acknowledged: true }] })).toBeUndefined()
  })

  it('explains mail failures before showing any real replies', () => {
    const failure = { ...approval, appId: 'mail', summary: 'QQ 邮箱连接失败，请检查网络' } as const
    const mail = { appId: 'mail', pendingApprovals: [failure], recentAlerts: [] } as const
    const problem = { kind: 'error', message: failure.summary }
    expect(attentionOf(mail)).toEqual(problem)
    expect(attentionOf({ ...mail, mailPendingReplyCount: 3 })).toEqual(problem)
    expect(attentionOf({ ...mail, pendingApprovals: [], recentAlerts: [{ ...alert, appId: 'mail' }], mailPendingReplyCount: 3 }))
      .toEqual({ kind: 'error', message: alert.customerMessage })
  })

  it('shows a reply count only for mail with pending replies in the latest report', () => {
    const mail = { appId: 'mail', pendingApprovals: [], recentAlerts: [] } as const
    expect(attentionOf({ ...mail, mailPendingReplyCount: 3 })).toEqual({ kind: 'waiting', count: 3 })
    expect(attentionOf({ ...mail, mailPendingReplyCount: 0 })).toBeUndefined()
    expect(attentionOf(mail)).toBeUndefined()
    expect(attentionOf({ ...mail, appId: 'compare', mailPendingReplyCount: 3 })).toBeUndefined()
  })

  it('keeps the sidebar order fixed and maps pages back to apps', () => {
    expect(sidebarIdsOf([app('mail', true), app('chat', true), app('compare'), app('workbench', true)])).toEqual(['coding', 'mail'])
    expect(appIdOfPage('group-chat')).toBe('compare')
    expect(appIdOfPage('home')).toBeUndefined()
    expect(appIdOfPage('help')).toBeUndefined()
  })

  it('does not lose the first of two quick clicks', async () => {
    let stored = [app('mail'), app('compare'), app('canvas', true)]
    const save = vi.fn(async ({ appIds }: AppCenterSetMyAppsInput): Promise<UiResult<readonly AppCenterAppDescriptor[], string>> => {
      stored = stored.map((item) => ({ ...item, inMyApps: appIds.includes(item.appId) }))
      return { ok: true, data: stored }
    })
    const saver = createMyAppsSaver(save, vi.fn())
    saver.accept(stored)
    expect(await Promise.all([saver.set('mail', true), saver.set('compare', true), saver.set('canvas', false)])).toEqual([{ ok: true }, { ok: true }, { ok: true }])
    expect(save.mock.calls.map(([{ appIds }]) => appIds)).toEqual([['mail', 'canvas'], ['mail', 'compare', 'canvas'], ['mail', 'compare']])
  })

  it('lets the page word a failed save and keeps going after it', async () => {
    const save = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: { code: 'UNAVAILABLE', customerMessage: '操作未能完成，请先核对结果。', retryable: false } })
      .mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValueOnce({ ok: true, data: [app('mail', true)] })
    const saver = createMyAppsSaver(save, vi.fn())
    saver.accept([app('mail')])
    expect(await saver.set('mail', true)).toEqual({ ok: false })
    await expect(saver.set('mail', true)).rejects.toThrow('gone')
    expect(await saver.set('mail', true)).toEqual({ ok: true })
  })

  it('reads the list before the first save, and saves nothing when it cannot be read', async () => {
    const save = vi.fn(async (): Promise<UiResult<readonly AppCenterAppDescriptor[], string>> => ({ ok: true, data: [app('canvas', true), app('mail', true)] }))
    const list = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: { code: 'UNAVAILABLE', customerMessage: '', retryable: true } })
      .mockResolvedValueOnce({ ok: true, data: [app('canvas', true), app('mail')] })
    const saver = createMyAppsSaver(save, list)
    expect(await saver.set('mail', true)).toEqual({ ok: false })
    expect(save).not.toHaveBeenCalled()
    expect(await saver.set('mail', true)).toEqual({ ok: true })
    expect(save).toHaveBeenCalledExactlyOnceWith({ appIds: ['canvas', 'mail'] })
  })
})
