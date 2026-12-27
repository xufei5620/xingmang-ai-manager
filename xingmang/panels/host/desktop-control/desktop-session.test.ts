import { describe, expect, it, vi } from 'vitest'
import type { DesktopControlActivity, DesktopControlEvent, DesktopControlService, DesktopControlSettings } from '../../../core/desktop-control-contract'
import type { UiDomainApi } from '../bridge'
import { createDesktopSession } from './desktop-session'

const off: DesktopControlSettings = { offered: true, state: { status: 'off' }, pauseOnInput: true, openedBefore: false }
const on: DesktopControlSettings = { offered: true, state: { status: 'on' }, pauseOnInput: true, openedBefore: true }

function operating(conversationId: string, status: 'running' | 'paused' = 'running'): DesktopControlActivity {
  return { conversationId, turnId: 't1', app: { id: 'app-1', name: '进销存' }, kind: 'operating', operationId: 'o1', status }
}

function setup() {
  let emit: (event: DesktopControlEvent) => void = () => undefined
  const unsubscribe = vi.fn()
  const api = {
    getSettings: vi.fn(async () => ({ ok: true, data: off })), enable: vi.fn(async () => ({ ok: true, data: on })), disable: vi.fn(async () => ({ ok: true, data: off })),
    cancelDownload: vi.fn(), restartNormally: vi.fn(), openPermission: vi.fn(async () => ({ ok: true, data: null })), setPauseOnInput: vi.fn(),
    getActivity: vi.fn(async (): Promise<unknown> => ({ ok: true, data: null })), answerRequest: vi.fn(async (): Promise<unknown> => ({ ok: true, data: null })),
    showDesktop: vi.fn(async () => ({ ok: true, data: null })), continueOperation: vi.fn(), stopOperation: vi.fn(),
    subscribe: vi.fn((listener: typeof emit) => { emit = listener; return unsubscribe }),
  }
  const notify = vi.fn()
  const session = createDesktopSession({ api: api as unknown as UiDomainApi<DesktopControlService>, notify })
  return { api, notify, session, unsubscribe, emit: (event: DesktopControlEvent) => emit(event) }
}

function deferred() {
  let resolve: (value: unknown) => void = () => undefined
  const promise = new Promise<unknown>((done) => { resolve = done })
  return { promise, resolve: (value: unknown) => resolve(value) }
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Promise.resolve()
}

describe('desktop control session of the interface', () => {
  it('reads the settings, follows the events, and stops listening when it is replaced', async () => {
    const f = setup()
    const stop = f.session.start()
    await settle()
    expect(f.session.getState().settings).toEqual(off)
    f.emit({ type: 'settings-changed', sessionRevision: 1, settings: on })
    f.emit({ type: 'activity-changed', sessionRevision: 1, activity: operating('c1') })
    expect(f.session.getState()).toMatchObject({ settings: on, activities: { c1: { status: 'running' } } })
    stop()
    expect(f.unsubscribe).toHaveBeenCalledTimes(1)
  })

  it('keeps what an event said over an answer that was asked for before it', async () => {
    const f = setup()
    const settings = deferred()
    f.api.getSettings.mockReturnValueOnce(settings.promise as never)
    f.session.start()
    f.emit({ type: 'settings-changed', sessionRevision: 1, settings: on })
    settings.resolve({ ok: true, data: off })
    await settle()
    expect(f.session.getState().settings).toEqual(on)

    const activity = deferred()
    f.api.getActivity.mockReturnValueOnce(activity.promise)
    const opening = f.session.openConversation('c1')
    f.emit({ type: 'activity-changed', sessionRevision: 1, activity: operating('c1', 'paused') })
    activity.resolve({ ok: true, data: operating('c1') })
    await opening
    expect(f.session.getState().activities.c1).toMatchObject({ status: 'paused' })
    f.api.getActivity.mockResolvedValueOnce({ ok: true, data: operating('c2') })
    await f.session.openConversation('c2')
    expect(f.session.getState().activities.c2).toMatchObject({ status: 'running' })
  })

  it('sends an answer once, and lets the customer refuse at any time', async () => {
    const f = setup()
    f.session.start()
    const waiting = deferred()
    f.api.answerRequest.mockReturnValueOnce(waiting.promise)
    const first = f.session.answer('r1', 'allow-once')
    await f.session.answer('r1', 'allow-once')
    expect(f.api.answerRequest).toHaveBeenCalledTimes(1)
    await f.session.answer('r1', 'refuse')
    expect(f.api.answerRequest).toHaveBeenLastCalledWith({ requestId: 'r1', answer: 'refuse' })
    waiting.resolve({ ok: false, error: { code: 'DESKTOP_REQUEST_EXPIRED', customerMessage: '这次请求已经过了，请在对话里重新说一次。', retryable: false } })
    await first
    expect(f.notify).toHaveBeenCalledWith('这次请求已经过了，请在对话里重新说一次。')
    expect(f.session.getState().answeringRequestId).toBeNull()
  })

  it('says something when it did not work, and nothing at all about the previous account', async () => {
    const f = setup()
    const stop = f.session.start()
    f.api.enable.mockResolvedValueOnce({ ok: false, error: { code: 'DESKTOP_CONTROL_UNSUPPORTED', customerMessage: '电脑操控暂时停用。', retryable: false } } as never)
    await f.session.enable()
    expect(f.notify).toHaveBeenLastCalledWith('电脑操控暂时停用。')
    f.api.showDesktop.mockRejectedValueOnce(new Error('gone'))
    await f.session.showDesktop('o1')
    expect(f.notify).toHaveBeenLastCalledWith('没有成功，请重试')
    f.notify.mockClear()
    f.api.showDesktop.mockResolvedValueOnce({ ok: false, error: { code: 'ACCOUNT_SWITCHED', customerMessage: '账号已切换', retryable: false } } as never)
    await f.session.showDesktop('o1')
    const late = deferred()
    f.api.disable.mockReturnValueOnce(late.promise as never)
    const closing = f.session.disable()
    const before = f.session.getState()
    stop()
    late.resolve({ ok: true, data: on })
    await closing
    expect(f.session.getState()).toBe(before)
    expect(f.notify).not.toHaveBeenCalled()
  })

  it('offers to try again when the settings could not be read', async () => {
    const f = setup()
    f.api.getSettings.mockRejectedValueOnce(new Error('gone'))
    f.session.start()
    await settle()
    expect(f.session.getState()).toMatchObject({ settings: null, settingsFailed: true })
    expect(f.notify).not.toHaveBeenCalled()
    await f.session.reloadSettings()
    expect(f.session.getState()).toMatchObject({ settings: off, settingsFailed: false })
  })
})
