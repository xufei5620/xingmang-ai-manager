import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UiAccountTicket } from '../bootstrap/ui-domains/types'
import type { DesktopControlActivity, DesktopControlEvent } from '../ui-bridge/core/desktop-control-contract'
import { until } from '../until.test-support'
import type { DesktopComponent, DesktopComponentStatus } from './component'
import type { DesktopOperator, OperatorParts } from './operator'
import { createPreferenceStore, type PreferenceStore } from './preferences'
import { createDesktopControlHost, type DesktopControlHostParts } from './service'

let directory = ''
beforeEach(() => { directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'xm-desktop-')) })
afterEach(async () => { await fs.promises.rm(directory, { recursive: true, force: true }) })

type Hooks = Pick<OperatorParts, 'isOn' | 'readPauseOnInput' | 'publish'>

function activityOf(conversationId: string, change: Partial<DesktopControlActivity> = {}): DesktopControlActivity {
  return { conversationId, turnId: 't1', app: { id: 'app-1', name: '进销存' }, kind: 'operating', operationId: 'o1', status: 'running', ...change } as DesktopControlActivity
}

function setup(change: Partial<DesktopControlHostParts> = {}, wrapStore: (store: PreferenceStore) => PreferenceStore = (store) => store) {
  const world = {
    status: 'ready' as DesktopComponentStatus,
    permissions: null as { accessibility: boolean, screenRecording: boolean } | null,
    off: false,
    user: 7,
    revision: 1,
    switching: false,
  }
  const remoteListeners = new Set<() => void>()
  let finishDownload: (error?: Error) => void = () => undefined
  let onProgress: (percent: number) => void = () => undefined
  let downloadSignal: AbortSignal | null = null
  const component: DesktopComponent = {
    sizeLabel: '18 MB',
    check: async () => world.status,
    download: vi.fn((progress, signal) => {
      onProgress = progress
      downloadSignal = signal
      return new Promise<void>((resolve, reject) => {
        finishDownload = (error) => error ? reject(error) : resolve()
        signal.addEventListener('abort', () => reject(new Error('aborted')))
      })
    }),
    readPermissions: async () => world.permissions,
    executablePath: async () => 'D:\\Agent\\agent.exe',
  }
  // Like the real one: a ticket keeps working for the same person after signing in again, never for anyone else.
  function captureAccount(): UiAccountTicket | null {
    if (world.switching || world.user === 0) return null
    const { user } = world
    return { get lease() { return { siteId: 'xm' as const, userId: user, sessionRevision: world.revision } }, isCurrent: () => !world.switching && world.user === user }
  }
  let hooks!: Hooks
  const operator = {
    openTurn: vi.fn(), answerRequest: vi.fn(() => 'answered' as const), continueOperation: vi.fn(() => true), stopOperation: vi.fn(() => true),
    hasOperation: vi.fn((id: string) => id === 'o1'), stopAll: vi.fn(), isBusy: vi.fn(() => false),
  } satisfies DesktopOperator
  const parts: DesktopControlHostParts = {
    platform: 'win32', elevated: false, component,
    preferences: wrapStore(createPreferenceStore(directory)),
    remote: { isOff: () => world.off, settled: async () => undefined, subscribe: (listener) => { remoteListeners.add(listener); return () => remoteListeners.delete(listener) } },
    captureAccount,
    createOperator: (given) => { hooks = given; return operator },
    openPermission: vi.fn(async () => undefined),
    minimizeMainWindow: vi.fn(),
    log: vi.fn(),
    ...change,
  }
  const host = createDesktopControlHost(parts)
  const events: DesktopControlEvent[] = []
  host.service.subscribe((event) => events.push(event))
  return {
    host, service: host.service, world, events, operator, component, parts, remoteListeners,
    hooks: () => hooks,
    progress: (percent: number) => onProgress(percent),
    finishDownload: (error?: Error) => finishDownload(error),
    downloadSignal: () => downloadSignal,
    async state() {
      const result = await host.service.getSettings()
      return result.ok ? result.data.state : null
    },
    switchTo(user: number, userChanged: boolean) {
      world.switching = true
      host.quiesce()
      world.user = user
      world.revision += 1
      world.switching = false
      host.accountChanged({ lease: null, previous: null, userChanged })
      host.transitionSettled()
    },
    setRemote(off: boolean) {
      world.off = off
      for (const listener of remoteListeners) listener()
    },
  }
}

describe('turning desktop control on and off', () => {
  it('starts off, remembers what the customer chose, and keeps it for this account only', async () => {
    const f = setup()
    expect(f.host.isOn()).toBe(false)
    expect(await f.service.getSettings()).toEqual({ ok: true, data: { offered: true, state: { status: 'off' }, pauseOnInput: true, openedBefore: false } })
    expect(await f.service.enable()).toEqual({ ok: true, data: { offered: true, state: { status: 'on' }, pauseOnInput: true, openedBefore: true } })
    expect(await f.service.setPauseOnInput({ enabled: false })).toMatchObject({ data: { pauseOnInput: false } })
    expect(f.host.isOn()).toBe(true)
    expect(f.hooks().readPauseOnInput()).toBe(false)

    const reopened = setup()
    expect(reopened.host.isOn()).toBe(false)
    await reopened.host.refresh()
    expect(reopened.host.isOn()).toBe(true)
    reopened.switchTo(8, true)
    expect(reopened.host.isOn()).toBe(false)
    expect(await reopened.service.getSettings()).toMatchObject({ data: { state: { status: 'off' }, pauseOnInput: true, openedBefore: false } })
  })

  it('stops the hands before anything is written down, and stays off when the file cannot be written', async () => {
    const f = setup({}, (store) => ({ ...store, update: async (owner, change) => {
      const next = change({ enabled: true, pauseOnInput: true, openedBefore: true })
      if (!next.enabled) throw new Error('disk full')
      return store.update(owner, change)
    } }))
    await f.service.enable()
    const closing = f.service.disable()
    expect(f.host.isOn()).toBe(false)
    expect(f.operator.stopAll).toHaveBeenCalledWith('customer')
    expect(await closing).toMatchObject({ ok: false, error: { code: 'DESKTOP_ACTION_FAILED', retryable: true } })
    expect(f.host.isOn()).toBe(false)
    expect(f.events.at(-1)).toMatchObject({ settings: { state: { status: 'off' } } })
  })

  it('does not let an older read turn it back on after the customer turned it off', async () => {
    let release: (() => void) | null = null
    const f = setup()
    await f.service.enable()
    f.component.check = () => new Promise((resolve) => { release = () => resolve('ready') })
    const reading = f.host.refresh()
    await until(() => expect(release).not.toBeNull())
    const closing = f.service.disable()
    release!()
    await reading
    expect(f.host.isOn()).toBe(false)
    expect(await closing).toMatchObject({ data: { state: { status: 'off' } } })
  })

  it('treats a damaged settings file as never opened, and a file it may not read as off', async () => {
    const f = setup()
    await f.service.enable()
    fs.writeFileSync(path.join(directory, 'xm-7.json'), '{"version":1,"enabled":')
    expect(await f.state()).toEqual({ status: 'off' })
    const refused = setup({}, (store) => ({ ...store, read: async () => { throw new Error('denied') } }))
    await refused.host.refresh()
    expect(refused.host.isOn()).toBe(false)
    expect(await refused.service.getSettings()).toMatchObject({ ok: false, error: { customerMessage: '没有成功，请重试。' } })
  })

  it('says why it cannot be used, and refuses to open', async () => {
    const cases: ReadonlyArray<[Partial<DesktopControlHostParts>, string]> = [
      [{ platform: 'linux' }, 'Linux 上暂时用不了电脑操控。'],
      [{ platform: 'freebsd' }, '这个系统上用不了电脑操控。'],
    ]
    for (const [change, message] of cases) {
      const f = setup(change)
      expect(await f.state()).toEqual({ status: 'unavailable', message })
      expect(await f.service.enable()).toMatchObject({ ok: false, error: { code: 'DESKTOP_CONTROL_UNSUPPORTED', customerMessage: message } })
    }
    const unreleased = setup()
    unreleased.world.status = 'unavailable'
    expect(await unreleased.state()).toEqual({ status: 'unavailable', message: '电脑操控还没有开放。' })
    const elevated = setup({ elevated: true })
    expect(await elevated.state()).toEqual({ status: 'elevated' })
    expect(await elevated.service.enable()).toMatchObject({ ok: false, error: { code: 'DESKTOP_CONTROL_UNSUPPORTED' } })
    expect(elevated.host.isOn()).toBe(false)
    expect(await elevated.service.restartNormally()).toMatchObject({ ok: false, error: { customerMessage: '请先退出星芒，再像平时那样打开。' } })
  })

  it('stops at once when it is switched off for everyone, and tells the settings page', async () => {
    const f = setup()
    await f.service.enable()
    f.setRemote(true)
    expect(f.host.isOn()).toBe(false)
    expect(f.operator.stopAll).toHaveBeenCalledWith('interrupted')
    expect(f.events.at(-1)).toMatchObject({ settings: { state: { status: 'unavailable', message: '电脑操控暂时停用。' } } })
    f.setRemote(false)
    expect(f.host.isOn()).toBe(true)
  })

  it('does not show itself at all on a Mac until there is something to use there', async () => {
    const f = setup({ platform: 'darwin' })
    f.world.status = 'unavailable'
    expect(await f.service.getSettings()).toMatchObject({ data: { offered: false } })
    expect(await f.service.enable()).toMatchObject({ ok: false, error: { code: 'DESKTOP_CONTROL_UNSUPPORTED' } })
    f.world.status = 'ready'
    expect(await f.service.getSettings()).toMatchObject({ data: { offered: true, state: { status: 'off' } } })
    // Linux says that it cannot be used, Windows that it is not out yet.
    for (const platform of ['linux', 'win32'] as const) {
      const other = setup({ platform })
      other.world.status = 'unavailable'
      expect(await other.service.getSettings()).toMatchObject({ data: { offered: true, state: { status: 'unavailable' } } })
    }
  })

  it('waits for both macOS permissions, and opens the right settings page', async () => {
    const f = setup({ platform: 'darwin' })
    f.world.permissions = { accessibility: true, screenRecording: false }
    expect(await f.service.enable()).toMatchObject({ data: { state: { status: 'needs-permission', accessibility: true, screenRecording: false } } })
    expect(f.host.isOn()).toBe(false)
    expect(await f.service.openPermission({ permission: 'screenRecording' })).toEqual({ ok: true, data: null })
    expect(f.parts.openPermission).toHaveBeenCalledWith('screenRecording')
    f.world.permissions = { accessibility: true, screenRecording: true }
    expect(await f.state()).toEqual({ status: 'on' })
    expect(await setup().service.openPermission({ permission: 'accessibility' })).toMatchObject({ ok: false, error: { code: 'DESKTOP_CONTROL_UNSUPPORTED' } })
  })
})

describe('fetching the component', () => {
  it('answers at once, reports progress, and is on when it is done', async () => {
    const f = setup()
    f.world.status = 'absent'
    expect(await f.service.enable()).toMatchObject({ data: { state: { status: 'downloading', percent: 0, sizeLabel: '18 MB' } } })
    expect(f.host.activeWork()).toContainEqual({ label: '下载电脑操控组件', count: 1, mayCost: false })
    f.progress(46)
    expect(f.events.at(-1)).toMatchObject({ settings: { state: { status: 'downloading', percent: 46 } } })
    // Pressing again while it runs does not start a second one.
    await f.service.enable()
    expect(f.component.download).toHaveBeenCalledTimes(1)
    f.world.status = 'ready'
    f.finishDownload()
    await until(() => expect(f.host.isOn()).toBe(true))
    expect(f.events.at(-1)).toMatchObject({ settings: { state: { status: 'on' }, openedBefore: true } })
  })

  it('says so when it failed or came out wrong, and can be tried again', async () => {
    const f = setup()
    f.world.status = 'absent'
    await f.service.enable()
    f.finishDownload(new Error('ECONNRESET'))
    await until(async () => expect(await f.state()).toEqual({ status: 'download-failed' }))
    await f.service.enable()
    // Downloaded, but what arrived did not pass its own check.
    f.finishDownload()
    await until(async () => expect(await f.state()).toEqual({ status: 'download-failed' }))
    expect(f.host.isOn()).toBe(false)
    await f.service.enable()
    f.world.status = 'ready'
    f.finishDownload()
    await until(async () => expect(await f.state()).toEqual({ status: 'on' }))
  })

  it('stops for good when cancelled, turned off, signed out or closed', async () => {
    for (const stop of [
      (f: ReturnType<typeof setup>) => f.service.cancelDownload(),
      (f: ReturnType<typeof setup>) => f.service.disable(),
      (f: ReturnType<typeof setup>) => f.switchTo(8, true),
      (f: ReturnType<typeof setup>) => f.host.dispose(),
    ]) {
      const f = setup()
      f.world.status = 'absent'
      await f.service.enable()
      await stop(f)
      expect(f.downloadSignal()?.aborted).toBe(true)
      const seen = f.events.length
      f.world.status = 'ready'
      f.finishDownload()
      f.progress(99)
      await new Promise((resolve) => setTimeout(resolve, 5))
      expect(f.host.isOn()).toBe(false)
      expect(f.events.slice(seen).filter((event) => event.type === 'settings-changed' && event.settings.state.status === 'downloading')).toEqual([])
      expect(f.host.activeWork().every(({ count }) => count === 0)).toBe(true)
    }
  })

  it('turns on for the same person when it finished while they were signing in again', async () => {
    const f = setup()
    f.world.status = 'absent'
    await f.service.enable()
    f.world.switching = true
    f.world.status = 'ready'
    f.finishDownload()
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(f.host.isOn()).toBe(false)
    f.world.switching = false
    f.world.revision += 1
    f.host.accountChanged({ lease: null, previous: null, userChanged: false })
    f.host.transitionSettled()
    // 先开着，存好了才告诉页面。
    await vi.waitFor(() => expect(f.events.at(-1)).toMatchObject({ sessionRevision: 2, settings: { state: { status: 'on' } } }), { timeout: 5_000 })
    expect(f.host.isOn()).toBe(true)
  })
})

describe('what a conversation shows', () => {
  it('keeps the latest thing of each conversation and tells the page about it', async () => {
    const f = setup()
    f.hooks().publish(activityOf('c1'))
    f.hooks().publish(activityOf('c1', { status: 'paused', pauseReason: 'customer-input' } as Partial<DesktopControlActivity>))
    expect(f.events.map((event) => event.type === 'activity-changed' && event.sessionRevision)).toEqual([1, 1])
    expect(await f.service.getActivity({ conversationId: 'c1' })).toMatchObject({ ok: true, data: { status: 'paused' } })
    expect(await f.service.getActivity({ conversationId: 'c2' })).toEqual({ ok: true, data: null })
    for (let index = 0; index < 60; index += 1) f.hooks().publish(activityOf(`n${index}`))
    expect(await f.service.getActivity({ conversationId: 'c1' })).toEqual({ ok: true, data: null })
    expect(await f.service.getActivity({ conversationId: 'n59' })).toMatchObject({ data: { conversationId: 'n59' } })
  })

  it('holds back what happened during an account change, and gives it only to the same person', async () => {
    const f = setup()
    f.world.switching = true
    f.host.quiesce()
    expect(f.operator.stopAll).toHaveBeenCalledWith('interrupted')
    const stopped = activityOf('c1', { kind: 'stopped', reason: 'interrupted', message: '操作中断了，做完的都还在。' } as Partial<DesktopControlActivity>)
    f.hooks().publish(stopped)
    expect(f.events).toEqual([])
    f.world.switching = false
    f.world.revision = 2
    f.host.accountChanged({ lease: null, previous: null, userChanged: false })
    f.host.transitionSettled()
    expect(f.events).toContainEqual({ type: 'activity-changed', sessionRevision: 2, activity: stopped })

    f.world.switching = true
    f.hooks().publish(activityOf('c3'))
    f.events.length = 0
    f.switchTo(8, true)
    await f.service.getSettings()
    expect(f.events.filter(({ type }) => type === 'activity-changed')).toEqual([])
    expect(await f.service.getActivity({ conversationId: 'c1' })).toEqual({ ok: true, data: null })
  })

  it('passes answers and buttons on, and explains the ones that came too late', async () => {
    const f = setup()
    expect(await f.service.answerRequest({ requestId: 'r1', answer: 'allow-once' })).toEqual({ ok: true, data: null })
    f.operator.answerRequest.mockReturnValueOnce('expired' as never)
    expect(await f.service.answerRequest({ requestId: 'r1', answer: 'allow-once' })).toMatchObject({ error: { code: 'DESKTOP_REQUEST_EXPIRED' } })
    f.operator.answerRequest.mockReturnValueOnce('too-soon' as never)
    expect(await f.service.answerRequest({ requestId: 'r1', answer: 'allow-once' })).toMatchObject({ error: { code: 'DESKTOP_ACTION_FAILED', retryable: true } })

    await f.service.showDesktop({ operationId: 'o1' })
    await f.service.continueOperation({ operationId: 'o1' })
    await f.service.stopOperation({ operationId: 'o1' })
    expect(f.parts.minimizeMainWindow).toHaveBeenCalledTimes(1)
    expect(f.operator.continueOperation).toHaveBeenCalledWith('o1')
    expect(f.operator.stopOperation).toHaveBeenCalledWith('o1')
    for (const call of [f.service.showDesktop, f.service.continueOperation, f.service.stopOperation]) {
      expect(await call({ operationId: 'gone' })).toMatchObject({ ok: false, error: { code: 'DESKTOP_OPERATION_NOT_FOUND' } })
    }
    expect(f.parts.minimizeMainWindow).toHaveBeenCalledTimes(1)
  })

  it('lets go of everything when closed', async () => {
    const f = setup()
    await f.service.enable()
    f.host.dispose()
    const seen = f.events.length
    expect(f.remoteListeners.size).toBe(0)
    expect(f.host.isOn()).toBe(false)
    expect(f.operator.stopAll).toHaveBeenCalledWith('interrupted')
    f.hooks().publish(activityOf('c1'))
    f.host.transitionSettled()
    await f.host.refresh()
    expect(f.events).toHaveLength(seen)
  })
})
