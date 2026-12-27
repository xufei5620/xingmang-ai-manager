import { describe, expect, it, vi } from 'vitest'
import type { DesktopControl, DesktopControlOptions } from '../../desktop-control/create-desktop-control'
import { desktopControlDomain } from '../../ui-bridge/domains/desktop-control'
import { assertUiDomainDefinitions } from '../../ui-bridge/domains/register'
import { createDesktopControlRuntime } from './desktop-control'
import type { UiDomainEnvironment } from './types'

vi.mock('electron', () => ({}))

const id = '00000000-0000-4000-8000-000000000000'

/** 每个方法一份好的参数，不带参数的写 null。 */
const samples: Readonly<Record<keyof typeof desktopControlDomain.methods, Readonly<Record<string, unknown>> | null>> = {
  getSettings: null, enable: null, disable: null, cancelDownload: null, restartNormally: null,
  openPermission: { permission: 'accessibility' },
  setPauseOnInput: { enabled: true },
  getActivity: { conversationId: id },
  answerRequest: { requestId: id, answer: 'allow-once' },
  showDesktop: { operationId: id }, continueOperation: { operationId: id }, stopOperation: { operationId: id },
}

function setup(change: { platform?: NodeJS.Platform, elevated?: boolean, featuresOff?: string[], ready?: Promise<void>, assertOn?: () => Promise<void> | undefined } = {}) {
  let options!: DesktopControlOptions
  const control = {
    service: { subscribe: vi.fn() }, refresh: vi.fn(async () => undefined), quiesce: vi.fn(), accountChanged: vi.fn(), transitionSettled: vi.fn(), activeWork: vi.fn(() => []), dispose: vi.fn(),
    isOn: vi.fn(), openChatAccess: vi.fn(), operator: {},
  }
  const updaterListeners = new Set<() => void>()
  const onReady = vi.fn()
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const runtime = createDesktopControlRuntime({
    userDataDirectory: '/data', platform: change.platform ?? 'win32', runtimeLog,
    accountSessionReady: change.ready ?? Promise.resolve(),
    launch: { currentVersion: '1.0.0' },
    captureAccount: () => null, mainWindow: () => null,
    hostOptions: {
      windowsProcessElevated: change.elevated,
      remoteFeatures: { assertOn: change.assertOn ?? (() => undefined) },
      updaterService: {
        getState: () => ({ featuresOff: change.featuresOff }),
        subscribe: (listener: () => void) => { updaterListeners.add(listener); return () => updaterListeners.delete(listener) },
      },
    },
  } as unknown as UiDomainEnvironment, { create: (given) => { options = given; return control as unknown as DesktopControl }, onReady })
  return { runtime, control, options, onReady, runtimeLog, updaterListeners }
}

describe('desktop control domain', () => {
  it('is a well-formed domain, and checks every field of every method', () => {
    expect(() => assertUiDomainDefinitions({ desktopControl: desktopControlDomain })).not.toThrow()
    for (const [name, sample] of Object.entries(samples)) {
      const { input } = desktopControlDomain.methods[name as keyof typeof samples]
      if (sample === null || input === 'none') {
        expect([sample, input], name).toEqual([null, 'none'])
        continue
      }
      const check: (value: unknown) => unknown = input
      expect(check(sample), name).toEqual(sample)
      expect(check(sample), name).not.toBe(sample)
      expect(() => check({ ...sample, confirmed: true }), name).toThrow()
      for (const key of Object.keys(sample)) {
        expect(() => check(Object.fromEntries(Object.entries(sample).filter(([other]) => other !== key))), `${name} ${key}`).toThrow()
        expect(() => check({ ...sample, [key]: { $ne: null } }), `${name} ${key}`).toThrow()
      }
      for (const value of [undefined, null, [], 'x']) expect(() => check(value), name).toThrow()
    }
  })

  it('has no way to allow a program for good, or to agree to a submit from the main window', () => {
    const { answerRequest } = desktopControlDomain.methods
    for (const answer of ['allow-always', 'always', 'confirm', true]) expect(() => answerRequest.input({ requestId: id, answer })).toThrow()
    expect(Object.keys(desktopControlDomain.methods).filter((name) => /confirm|allow|app/i.test(name))).toEqual([])
  })

  it('reads the settings only after the saved sign-in is back, and hands the chat its entrance', async () => {
    let ready: () => void = () => undefined
    const f = setup({ ready: new Promise<void>((resolve) => { ready = resolve }) })
    expect(f.onReady).toHaveBeenCalledWith(f.control)
    await new Promise((resolve) => setImmediate(resolve))
    expect(f.control.refresh).not.toHaveBeenCalled()
    ready()
    await vi.waitFor(() => expect(f.control.refresh).toHaveBeenCalledTimes(1))
    const closed = setup()
    closed.runtime.dispose?.()
    await new Promise((resolve) => setImmediate(resolve))
    expect(closed.control.refresh).not.toHaveBeenCalled()
    expect(closed.control.dispose).toHaveBeenCalledTimes(1)
  })

  it('stops when the account changes, the interface goes away or the app quits', async () => {
    const f = setup()
    for (const stop of ['quiesce', 'rendererReleased', 'prepareToQuit'] as const) await f.runtime[stop]?.()
    expect(f.control.quiesce).toHaveBeenCalledTimes(3)
    const change = { lease: null, previous: null, userChanged: true }
    f.runtime.accountChanged?.(change)
    f.runtime.transitionSettled?.()
    expect(f.control.accountChanged).toHaveBeenCalledWith(change)
    expect(f.control.transitionSettled).toHaveBeenCalledTimes(1)
  })

  it('knows when it runs with administrator rights and when it is switched off for everyone', async () => {
    expect(setup({ elevated: true }).options.elevated).toBe(true)
    expect(setup({ elevated: false }).options.elevated).toBe(false)
    expect(setup().options.elevated).toBe(false)
    expect(setup().options.remote.isOff()).toBe(false)
    expect(setup({ featuresOff: ['computer-use'] }).options.remote.isOff()).toBe(true)
    // The gate throws when the feature is off; waiting for the first read must not fail because of that.
    await expect(setup({ assertOn: () => { throw new Error('off') } }).options.remote.settled()).resolves.toBeUndefined()
    await expect(setup({ assertOn: () => Promise.reject(new Error('off')) }).options.remote.settled()).resolves.toBeUndefined()
    const f = setup()
    const listener = vi.fn()
    const stop = f.options.remote.subscribe(listener)
    f.updaterListeners.forEach((notify) => notify())
    expect(listener).toHaveBeenCalledTimes(1)
    stop()
    expect(f.updaterListeners.size).toBe(0)
  })
})
