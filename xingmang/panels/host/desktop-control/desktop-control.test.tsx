import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DESKTOP_BLOCKED_APP_KINDS, DESKTOP_CONTROL_NOTICE, type DesktopControlActivity, type DesktopControlSettings, type DesktopControlState } from '../../../core/desktop-control-contract'
import { createDesktopSession, emptyDesktopState, type DesktopSession } from './desktop-session'
import { desktopControlNotice, pendingRequest, toBlockedKind, toComposerState } from './desktop-view'
import { HostDesktopActivity } from './HostDesktopActivity'
import { HostDesktopControlSettings } from './HostDesktopControlSettings'

type ActivityOf<TKind extends DesktopControlActivity['kind']> = Omit<Extract<DesktopControlActivity, { readonly kind: TKind }>, 'conversationId' | 'turnId' | 'app' | 'kind'>

const session: DesktopSession = createDesktopSession({ api: {} as never, notify: vi.fn() })

function draw<TKind extends DesktopControlActivity['kind']>(kind: TKind, rest: ActivityOf<TKind>): string {
  const activity = { conversationId: 'c1', turnId: 't1', app: { id: 'app-1', name: '进销存' }, kind, ...rest } as unknown as DesktopControlActivity
  return renderToStaticMarkup(<HostDesktopActivity session={session} activity={activity} onSay={vi.fn()} />)
}

function drawSettings(state: DesktopControlState | null, failed = false): string {
  const settings: DesktopControlSettings | null = state && { offered: true, state, pauseOnInput: true, openedBefore: false }
  return renderToStaticMarkup(<HostDesktopControlSettings session={session} state={{ ...emptyDesktopState, settings, settingsFailed: failed }} dark={false} provider="claude" />)
}

describe('what a conversation shows about desktop control', () => {
  it('draws one card for each thing that can happen', () => {
    const progress = { verb: '已录入', done: 12, total: 40, unit: '笔' }
    expect(draw('operating', { operationId: 'o1', status: 'running', progress })).toContain('已录入 12 / 40 笔')
    expect(draw('operating', { operationId: 'o1', status: 'paused' })).toContain('已暂停')
    expect(draw('blocked', { operationId: 'o1', blocked: 'sign-in', message: '' })).toContain('无法操作“进销存”')
    expect(draw('refused', { requestId: 'r1' })).toContain('未获得操作权限')
    const unsupported = draw('unsupported', { message: '这个软件暂不支持操作。' })
    expect(unsupported).toContain('这个软件暂不支持操作。')
    expect(unsupported).not.toContain('<button')
    expect(draw('stopped', { operationId: 'o1', reason: 'customer', message: '已停止，做完的都还在。', progress })).toContain('从第 13 笔继续')
    // Trying again after a failure would mostly fail again: the reason is enough.
    const failed = draw('stopped', { operationId: 'o1', reason: 'failed', message: '电脑操控的组件停了，请重试。' })
    expect(failed).toContain('电脑操控的组件停了')
    expect(failed).not.toContain('<button')
    expect(draw('finished', { operationId: 'o1' })).toBe('')
    expect(renderToStaticMarkup(<HostDesktopActivity session={session} activity={undefined} onSay={vi.fn()} />)).toBe('')
  })

  it('leaves the request to the place of the input box, until it is too late to answer', () => {
    const request = { conversationId: 'c1', turnId: 't1', app: { id: 'app-1', name: '进销存' }, kind: 'request', requestId: 'r1', task: '录入 40 笔出库单', expiresAt: '2026-12-27T08:10:00.000Z' } as const
    expect(renderToStaticMarkup(<HostDesktopActivity session={session} activity={request} onSay={vi.fn()} />)).toBe('')
    expect(pendingRequest(request, Date.parse('2026-12-27T08:09:59.000Z'))).toBe(request)
    expect(pendingRequest(request, Date.parse('2026-12-27T08:10:00.000Z'))).toBeNull()
    expect(pendingRequest(undefined, 0)).toBeNull()
  })

  it('knows every kind of blocked program, and offers the tool only when it is on', () => {
    expect(DESKTOP_BLOCKED_APP_KINDS.map(toBlockedKind)).toEqual(['payment', 'password', 'system'])
    const on: DesktopControlSettings = { offered: true, state: { status: 'on' }, pauseOnInput: true, openedBefore: true }
    expect([toComposerState(null, true), toComposerState({ ...on, state: { status: 'off' } }, true), toComposerState(on, false), toComposerState(on, true)]).toEqual(['off', 'off', 'ready', 'on'])
  })
})

describe('desktop control settings', () => {
  it('always says where the pictures of the windows go, in the same words as the contract', () => {
    expect(desktopControlNotice).toBe(DESKTOP_CONTROL_NOTICE)
    for (const status of ['off', 'on', 'elevated'] as const) expect(drawSettings({ status }), status).toContain(DESKTOP_CONTROL_NOTICE)
  })

  it('writes the reason when it cannot be used, with nothing to press', () => {
    const html = drawSettings({ status: 'unavailable', message: 'Linux 上暂时用不了电脑操控。' })
    expect(html).toContain('Linux 上暂时用不了电脑操控。')
    expect(html).not.toContain('<button')
  })

  it('is not there at all where it is not offered', () => {
    const settings: DesktopControlSettings = { offered: false, state: { status: 'unavailable', message: '电脑操控还没有开放。' }, pauseOnInput: true, openedBefore: false }
    expect(renderToStaticMarkup(<HostDesktopControlSettings session={session} state={{ ...emptyDesktopState, settings, settingsFailed: false }} dark={false} provider="claude" />)).toBe('')
  })

  it('shows nothing while reading, and a way to try again when that failed', () => {
    expect(drawSettings(null)).toBe('')
    expect(drawSettings(null, true)).toContain('重试')
  })
})
