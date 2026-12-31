import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildChatReplyQuitPrompt } from './quit-blocking-tasks'
import { createWindowLifecycle, type QuitConfirmation, type WindowCloseChoice, type WindowLifecycleOptions } from './window-lifecycle'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((yes) => { resolve = yes })
  return { promise, resolve }
}

function fixture(overrides: Partial<WindowLifecycleOptions> = {}) {
  const options = {
    readPreference: vi.fn<WindowLifecycleOptions['readPreference']>(() => 'ask'),
    trayAvailable: vi.fn(() => true),
    requestCloseDecision: vi.fn<WindowLifecycleOptions['requestCloseDecision']>(async () => 'cancel'),
    prepareToQuit: vi.fn(async () => {}),
    flushWindowState: vi.fn(async () => {}),
    show: vi.fn(), hide: vi.fn(), quit: vi.fn(), onError: vi.fn(),
    ...overrides,
  }
  return { options, lifecycle: createWindowLifecycle(options) }
}

describe('window close coordination', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('distinguishes confirmed quit cleanup from an unanswered prompt and from permission to close', async () => {
    const decision = deferred<QuitConfirmation>()
    const saving = deferred<void>()
    const { lifecycle } = fixture({ confirmQuit: () => decision.promise, prepareToQuit: () => saving.promise })
    const quit = lifecycle.requestQuit()
    await vi.advanceTimersByTimeAsync(0)
    expect(lifecycle.quitReason).toBeNull()
    decision.resolve('quit')
    await vi.advanceTimersByTimeAsync(0)
    expect(lifecycle.quitReason).toBe('quit')
    expect(lifecycle.isQuitting).toBe(false)
    saving.resolve()
    expect(await quit).toBe('quit-requested')
    expect(lifecycle.quitReason).toBe('quit')
  })

  it('keeps a cancelled quit and a failed installer from swallowing the next launch', async () => {
    const { lifecycle } = fixture({ confirmQuit: () => 'cancel' })
    expect(await lifecycle.requestQuit()).toBe('cancelled')
    expect(lifecycle.quitReason).toBeNull()
    const prepare = lifecycle.prepareUpdateQuit()
    expect(lifecycle.quitReason).toBe('install-update')
    await prepare
    expect(lifecycle.quitReason).toBe('install-update')
    expect(lifecycle.abortUpdateQuit()).toBe(true)
    expect(lifecycle.quitReason).toBeNull()
  })

  it('identifies a quit for installation while waiting for the installer', async () => {
    const handoff = deferred<void>()
    const { lifecycle } = fixture({ confirmQuit: () => 'install-update', installDownloadedUpdate: () => handoff.promise })
    const quit = lifecycle.requestQuit()
    await vi.advanceTimersByTimeAsync(0)
    expect(lifecycle.quitReason).toBe('install-update')
    handoff.resolve()
    expect(await quit).toBe('quit-requested')
  })

  it('passes the choice to cleanup before handing the update to the installer', async () => {
    const calls: string[] = []
    const { lifecycle } = fixture({
      confirmQuit: () => 'install-update',
      prepareToQuit: async (reason) => { calls.push(reason) },
      installDownloadedUpdate: () => { calls.push('install') },
    })
    await lifecycle.requestQuit()
    expect(calls).toEqual(['install-update', 'install'])
  })

  it('does not carry an aborted installer quit into the next ordinary quit', async () => {
    const { lifecycle, options } = fixture()
    await lifecycle.prepareUpdateQuit()
    expect(lifecycle.abortUpdateQuit()).toBe(true)
    await lifecycle.requestQuit()
    expect(options.prepareToQuit).toHaveBeenNthCalledWith(1, 'install-update')
    expect(options.prepareToQuit).toHaveBeenNthCalledWith(2, 'quit')
  })

  it('keeps the window visible when the tray preference cannot be fulfilled', async () => {
    const { options, lifecycle } = fixture({ readPreference: () => 'tray', trayAvailable: () => false })
    expect(await lifecycle.requestClose()).toBe('kept-visible')
    expect(options.show).toHaveBeenCalledOnce()
    expect(options.hide).not.toHaveBeenCalled()
    expect(options.prepareToQuit).not.toHaveBeenCalled()
    expect(options.quit).not.toHaveBeenCalled()
  })

  it('still asks about boards that are not stored when the window was set to quit or hide without asking', async () => {
    const confirmQuit = vi.fn((): QuitConfirmation => buildChatReplyQuitPrompt([], [{ label: '画布', count: 1, mayCost: false, unsaved: true }]) ? 'cancel' : 'quit')
    const quits = fixture({ readPreference: () => 'quit', confirmQuit })
    expect(await quits.lifecycle.requestClose()).toBe('cancelled')
    expect(quits.options.quit).not.toHaveBeenCalled()

    // 缩到托盘时界面还在，画布也还在；从托盘退出时再问。
    const hides = fixture({ readPreference: () => 'tray', confirmQuit })
    expect(await hides.lifecycle.requestClose()).toBe('hidden')
    expect(confirmQuit).toHaveBeenCalledOnce()
    expect(await hides.lifecycle.requestQuit()).toBe('cancelled')
    expect(hides.options.quit).not.toHaveBeenCalled()
  })

  it('only hides after flushing, without preparing or cancelling background tasks', async () => {
    const flush = deferred<void>()
    const { options, lifecycle } = fixture({ readPreference: () => 'tray', flushWindowState: () => flush.promise })
    const result = lifecycle.requestClose()
    await Promise.resolve()
    expect(options.hide).not.toHaveBeenCalled()
    flush.resolve()
    expect(await result).toBe('hidden')
    expect(options.hide).toHaveBeenCalledOnce()
    expect(options.prepareToQuit).not.toHaveBeenCalled()
    expect(lifecycle.isQuitting).toBe(false)
  })

  it('remembers a checked tray choice and tells the host the window went to the tray', async () => {
    const rememberCloseBehavior = vi.fn(async () => {})
    const onHiddenToTray = vi.fn()
    const { options, lifecycle } = fixture({
      requestCloseDecision: async () => ({ decision: 'hide', remember: true }),
      rememberCloseBehavior,
      onHiddenToTray,
    })
    expect(await lifecycle.requestClose()).toBe('hidden')
    expect(rememberCloseBehavior).toHaveBeenCalledWith('tray')
    expect(options.hide).toHaveBeenCalledOnce()
    expect(onHiddenToTray).toHaveBeenCalledOnce()
  })

  it('saves a remembered quit before the process is asked to quit', async () => {
    const saved = deferred<void>()
    const rememberCloseBehavior = vi.fn(() => saved.promise)
    const { options, lifecycle } = fixture({
      requestCloseDecision: async () => ({ decision: 'quit', remember: true }),
      rememberCloseBehavior,
    })
    const result = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    expect(rememberCloseBehavior).toHaveBeenCalledWith('quit')
    expect(options.quit).not.toHaveBeenCalled()
    saved.resolve()
    expect(await result).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('never remembers a cancelled or unchecked choice', async () => {
    const rememberCloseBehavior = vi.fn()
    const { lifecycle } = fixture({
      requestCloseDecision: vi.fn<WindowLifecycleOptions['requestCloseDecision']>()
        .mockResolvedValueOnce({ decision: 'cancel', remember: true })
        .mockResolvedValueOnce({ decision: 'hide', remember: false })
        .mockResolvedValueOnce('hide'),
      rememberCloseBehavior,
    })
    expect(await lifecycle.requestClose()).toBe('cancelled')
    expect(await lifecycle.requestClose()).toBe('hidden')
    expect(await lifecycle.requestClose()).toBe('hidden')
    expect(rememberCloseBehavior).not.toHaveBeenCalled()
  })

  it('still closes as chosen when remembering the choice fails', async () => {
    const { options, lifecycle } = fixture({
      requestCloseDecision: async () => ({ decision: 'hide', remember: true }),
      rememberCloseBehavior: async () => { throw new Error('disk full') },
    })
    expect(await lifecycle.requestClose()).toBe('hidden')
    expect(options.hide).toHaveBeenCalledOnce()
    expect(options.onError).toHaveBeenCalledOnce()
  })

  it('tells the host about the tray under the tray preference too, but not when the tray is gone', async () => {
    const onHiddenToTray = vi.fn(() => { throw new Error('notification failed') })
    let available = true
    const { options, lifecycle } = fixture({ readPreference: () => 'tray', trayAvailable: () => available, onHiddenToTray })
    expect(await lifecycle.requestClose()).toBe('hidden')
    expect(onHiddenToTray).toHaveBeenCalledOnce()
    expect(options.onError).toHaveBeenCalledOnce()
    available = false
    expect(await lifecycle.requestClose()).toBe('kept-visible')
    expect(onHiddenToTray).toHaveBeenCalledOnce()
  })

  it('rechecks tray availability immediately before hiding', async () => {
    const flush = deferred<void>()
    let available = true
    const { options, lifecycle } = fixture({ readPreference: () => 'tray', trayAvailable: () => available, flushWindowState: () => flush.promise })
    const result = lifecycle.requestClose()
    await Promise.resolve()
    available = false
    flush.resolve()
    expect(await result).toBe('kept-visible')
    expect(options.hide).not.toHaveBeenCalled()
    expect(options.show).toHaveBeenCalledOnce()
  })

  it('shares one in-flight dialog between repeated close requests', async () => {
    const decision = deferred<'cancel'>()
    const { options, lifecycle } = fixture({ requestCloseDecision: vi.fn(() => decision.promise) })
    const first = lifecycle.requestClose()
    const second = lifecycle.requestClose()
    expect(first).toBe(second)
    await Promise.resolve()
    expect(options.requestCloseDecision).toHaveBeenCalledOnce()
    decision.resolve('cancel')
    expect(await first).toBe('cancelled')
    expect(options.show).toHaveBeenCalledOnce()
    expect(options.quit).not.toHaveBeenCalled()
  })

  it('puts the question away and quits when the customer quits from the tray meanwhile', async () => {
    const decision = deferred<'cancel'>()
    const { options, lifecycle } = fixture({ requestCloseDecision: () => decision.promise, dismissCloseDecision: vi.fn(() => decision.resolve('cancel')) })
    const closing = lifecycle.requestClose()
    await Promise.resolve()
    void lifecycle.requestClose()
    expect(options.dismissCloseDecision).not.toHaveBeenCalled()
    expect(await lifecycle.requestQuit()).toBe('quit-requested')
    expect(await closing).toBe('quit-requested')
    expect(options.dismissCloseDecision).toHaveBeenCalledOnce()
  })

  it('runs cleanup and state persistence concurrently before quitting, regardless of the hide preference', async () => {
    const prepare = deferred<void>()
    const flush = deferred<void>()
    const { options, lifecycle } = fixture({ readPreference: () => 'tray', prepareToQuit: vi.fn(() => prepare.promise), flushWindowState: vi.fn(() => flush.promise) })
    const result = lifecycle.requestQuit()
    expect(result).toBe(lifecycle.requestQuit())
    await vi.advanceTimersByTimeAsync(0)
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    expect(options.flushWindowState).toHaveBeenCalledOnce()
    expect(lifecycle.isQuitting).toBe(false)
    prepare.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.quit).not.toHaveBeenCalled()
    flush.resolve()
    expect(await result).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledOnce()
    expect(options.requestCloseDecision).not.toHaveBeenCalled()
    expect(lifecycle.isQuitting).toBe(true)
    expect(await lifecycle.requestQuit()).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('upgrades a pending close dialog to explicit quit instead of swallowing it as hide', async () => {
    const decision = deferred<'hide'>()
    const { options, lifecycle } = fixture({ requestCloseDecision: () => decision.promise })
    const close = lifecycle.requestClose()
    await Promise.resolve()
    expect(lifecycle.requestQuit()).toBe(close)
    decision.resolve('hide')
    expect(await close).toBe('quit-requested')
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    expect(options.hide).not.toHaveBeenCalled()
  })

  it('upgrades a pending tray flush to quit without hiding the window', async () => {
    const flush = deferred<void>()
    const { options, lifecycle } = fixture({ readPreference: () => 'tray', flushWindowState: () => flush.promise })
    const close = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    expect(lifecycle.requestQuit()).toBe(close)
    flush.resolve()
    expect(await close).toBe('quit-requested')
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    expect(options.quit).toHaveBeenCalledOnce()
    expect(options.hide).not.toHaveBeenCalled()
  })

  it.each(['prepareToQuit', 'flushWindowState'] as const)('logs a rejected %s and still quits', async (field) => {
    const failure = new Error(`${field} failed`)
    const { options, lifecycle } = fixture({ [field]: vi.fn(async () => { throw failure }) })
    expect(await lifecycle.requestQuit()).toBe('quit-requested')
    expect(options.onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    expect(options.flushWindowState).toHaveBeenCalledOnce()
    expect(options.quit).toHaveBeenCalledOnce()
    expect(options.show).not.toHaveBeenCalled()
    expect(lifecycle.isQuitting).toBe(true)
  })

  it.each(['prepareToQuit', 'flushWindowState'] as const)('does not let a synchronous %s failure veto quitting or skip the other cleanup', async (field) => {
    const failure = new Error(`${field} failed synchronously`)
    const { options, lifecycle } = fixture({ [field]: vi.fn(() => { throw failure }) })
    expect(await lifecycle.requestQuit()).toBe('quit-requested')
    expect(options.onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    expect(options.flushWindowState).toHaveBeenCalledOnce()
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it.each(['prepareToQuit', 'flushWindowState', 'both'] as const)('quits within two seconds when %s never settles', async (field) => {
    const pending = deferred<void>()
    const { options, lifecycle } = fixture({
      ...(field === 'prepareToQuit' || field === 'both' ? { prepareToQuit: () => pending.promise } : {}),
      ...(field === 'flushWindowState' || field === 'both' ? { flushWindowState: () => pending.promise } : {}),
    })
    const result = lifecycle.requestQuit()
    await vi.advanceTimersByTimeAsync(1999)
    expect(options.quit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledOnce()
    expect(options.show).not.toHaveBeenCalled()
    pending.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it.each(['quit', 'install-update'] as const)('waits for chat cleanup independently of failed background work on %s', async reason => {
    const chat = deferred<void>()
    const stopChatForQuit = vi.fn(() => chat.promise)
    const { lifecycle, options } = fixture({
      prepareToQuit: async () => { throw new Error('unrelated cleanup failed') },
      stopChatForQuit,
    })
    const result = reason === 'quit' ? lifecycle.requestQuit() : lifecycle.prepareUpdateQuit()
    await vi.advanceTimersByTimeAsync(2_100)
    expect(lifecycle.isQuitting).toBe(false)
    expect(stopChatForQuit).toHaveBeenCalledExactlyOnceWith(reason)
    chat.resolve()
    await result
    expect(lifecycle.isQuitting).toBe(true)
    expect(options.quit).toHaveBeenCalledTimes(reason === 'quit' ? 1 : 0)
  })

  it('bounds the extra wait for an unresponsive chat process tree', async () => {
    const { lifecycle, options } = fixture({ stopChatForQuit: () => new Promise<void>(() => {}) })
    const result = lifecycle.requestQuit()
    await vi.advanceTimersByTimeAsync(3_499)
    expect(options.quit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe('quit-requested')
    expect(options.onError).toHaveBeenCalledOnce()
  })

  it('still hides when saving window state rejects', async () => {
    const failure = new Error('state persistence failed')
    const { options, lifecycle } = fixture({ readPreference: () => 'tray', flushWindowState: async () => { throw failure } })
    expect(await lifecycle.requestClose()).toBe('hidden')
    expect(options.onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(options.hide).toHaveBeenCalledOnce()
    expect(options.prepareToQuit).not.toHaveBeenCalled()
    expect(options.quit).not.toHaveBeenCalled()
    expect(options.show).not.toHaveBeenCalled()
  })

  it('hides within two seconds when saving window state never settles', async () => {
    const flush = deferred<void>()
    const { options, lifecycle } = fixture({ readPreference: () => 'tray', flushWindowState: () => flush.promise })
    const result = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(1999)
    expect(options.hide).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe('hidden')
    expect(options.hide).toHaveBeenCalledOnce()
    expect(options.prepareToQuit).not.toHaveBeenCalled()
    expect(options.quit).not.toHaveBeenCalled()
    flush.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.hide).toHaveBeenCalledOnce()
  })

  it('opens a fresh decision after cancellation without running cleanup', async () => {
    const { options, lifecycle } = fixture({
      requestCloseDecision: vi.fn<WindowLifecycleOptions['requestCloseDecision']>().mockResolvedValueOnce('cancel').mockResolvedValueOnce('quit'),
    })
    expect(await lifecycle.requestClose()).toBe('cancelled')
    expect(options.prepareToQuit).not.toHaveBeenCalled()
    expect(options.flushWindowState).not.toHaveBeenCalled()
    expect(options.show).toHaveBeenCalledOnce()
    expect(await lifecycle.requestClose()).toBe('quit-requested')
    expect(options.requestCloseDecision).toHaveBeenCalledTimes(2)
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('keeps the window recoverable and allows retrying when the actual quit call throws', async () => {
    const failure = new Error('quit failed')
    const { options, lifecycle } = fixture({ quit: vi.fn().mockImplementationOnce(() => { throw failure }) })
    expect(await lifecycle.requestQuit()).toBe('failed')
    expect(options.onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(options.show).toHaveBeenCalledOnce()
    expect(lifecycle.isQuitting).toBe(false)
    expect(await lifecycle.requestQuit()).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledTimes(2)
    expect(lifecycle.isQuitting).toBe(true)
  })

  it('does not let failed error reporting block forced quit', async () => {
    const { options, lifecycle } = fixture({
      prepareToQuit: async () => { throw new Error('cleanup failed') },
      onError: () => { throw new Error('logging failed') },
    })
    expect(await lifecycle.requestQuit()).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledOnce()
  })

  // e2e/renderer-v2-native-close-race.mjs used to prove this with a five-second wall clock
  // around a real Electron exit, which a busy Windows runner outlasted on its own. The
  // guarantee itself is that nothing on this path waits for the page: with no clock time
  // passing at all, a native close under the quit preference is already a quit.
  it('turns a native close under the quit preference into a quit without any time passing', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: vi.fn(async (): Promise<QuitConfirmation> => 'quit'),
      quit: vi.fn(() => application.emit('before-quit', { preventDefault: vi.fn() })),
    })
    lifecycle.attach(window, application)
    const close = { preventDefault: vi.fn() }
    window.emit('close', close)
    expect(close.preventDefault).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.quit).toHaveBeenCalledOnce()
    expect(options.requestCloseDecision).not.toHaveBeenCalled()
    expect(options.show).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    lifecycle.dispose()
  })

  it('intercepts native close and app quit, then permits reentrant before-quit after preparation', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const allowedQuit = { preventDefault: vi.fn() }
    const { options, lifecycle } = fixture({ quit: vi.fn(() => application.emit('before-quit', allowedQuit)) })
    lifecycle.attach(window, application)
    const close = { preventDefault: vi.fn() }
    window.emit('close', close)
    expect(close.preventDefault).toHaveBeenCalledOnce()
    const beforeQuit = { preventDefault: vi.fn() }
    application.emit('before-quit', beforeQuit)
    expect(beforeQuit.preventDefault).toHaveBeenCalledOnce()
    await lifecycle.requestQuit()
    expect(options.quit).toHaveBeenCalledOnce()
    expect(allowedQuit.preventDefault).not.toHaveBeenCalled()
    const finalClose = { preventDefault: vi.fn() }
    window.emit('close', finalClose)
    expect(finalClose.preventDefault).not.toHaveBeenCalled()
    lifecycle.dispose()
    expect(window.listenerCount('close')).toBe(0)
    expect(application.listenerCount('before-quit')).toBe(0)
    expect(window.listenerCount('session-end')).toBe(0)
    expect(window.listenerCount('query-session-end')).toBe(0)
  })

  it('confirms before a direct quit and keeps the window when the user stays', async () => {
    const confirmQuit = vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'cancel')
    const { options, lifecycle } = fixture({ readPreference: () => 'quit', confirmQuit })
    expect(await lifecycle.requestClose()).toBe('cancelled')
    expect(confirmQuit).toHaveBeenCalledOnce()
    expect(options.show).toHaveBeenCalledOnce()
    expect(options.prepareToQuit).not.toHaveBeenCalled()
    expect(options.quit).not.toHaveBeenCalled()
    expect(lifecycle.isQuitting).toBe(false)
  })

  it('confirms the tray quit too, and proceeds once the user accepts', async () => {
    const confirmQuit = vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'quit')
    const { options, lifecycle } = fixture({ readPreference: () => 'tray', confirmQuit })
    expect(await lifecycle.requestQuit()).toBe('quit-requested')
    expect(confirmQuit).toHaveBeenCalledOnce()
    expect(options.hide).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('installs the downloaded update before quitting when the user takes the offer', async () => {
    const installDownloadedUpdate = vi.fn()
    const { options, lifecycle } = fixture({
      readPreference: () => 'tray',
      confirmQuit: vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'install-update'),
      installDownloadedUpdate,
    })
    expect(await lifecycle.requestQuit()).toBe('quit-requested')
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    expect(installDownloadedUpdate).toHaveBeenCalledOnce()
    // 安装器自己会让程序退出，所以它必须排在「不再拦截退出」之后。
    expect(lifecycle.isQuitting).toBe(true)
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('quits without the installer when the user puts the update off', async () => {
    const installDownloadedUpdate = vi.fn()
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'quit'),
      installDownloadedUpdate,
    })
    expect(await lifecycle.requestClose()).toBe('quit-requested')
    expect(installDownloadedUpdate).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('still quits when the installer cannot be launched', async () => {
    const failure = new Error('update install failed')
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'install-update'),
      installDownloadedUpdate: () => { throw failure },
    })
    expect(await lifecycle.requestClose()).toBe('quit-requested')
    expect(options.onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('waits out of sight for an installer that prepares the update in this process, then quits if it gives up', async () => {
    const handoff = deferred<void>()
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: async () => 'install-update' as const,
      installDownloadedUpdate: () => handoff.promise,
    })
    const result = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    // Squirrel.Mac 还在本进程里取包、校验：这时退出就把它一起关掉了。
    expect(options.hide).toHaveBeenCalledOnce()
    expect(options.quit).not.toHaveBeenCalled()
    expect(lifecycle.isQuitting).toBe(true)
    handoff.resolve()
    expect(await result).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('leaves the quit to the installer once it takes over', async () => {
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: async () => 'install-update' as const,
      installDownloadedUpdate: () => new Promise<void>(() => {}),
    })
    const result = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    // 安装器自己退出时 will-quit 会 dispose 这套流程。
    lifecycle.dispose()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(await result).toBe('quit-requested')
    expect(options.quit).not.toHaveBeenCalled()
  })

  it('stops waiting for a silent installer after twenty seconds', async () => {
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: async () => 'install-update' as const,
      installDownloadedUpdate: () => new Promise<void>(() => {}),
    })
    const result = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(19_999)
    expect(options.quit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('still quits when the installer handoff fails', async () => {
    const failure = new Error('handoff failed')
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: async () => 'install-update' as const,
      installDownloadedUpdate: () => Promise.reject(failure),
    })
    expect(await lifecycle.requestClose()).toBe('quit-requested')
    expect(options.onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('does not hold a Mac power-off for the installer', async () => {
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: async () => 'install-update' as const,
      installDownloadedUpdate: () => new Promise<void>(() => {}),
    })
    const result = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.quit).not.toHaveBeenCalled()
    lifecycle.noteSystemPowerOff()
    expect(await result).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledOnce()
  })

  // macOS announces a shut down, restart or log out first, then asks the app
  // to quit; the update stays downloaded for the next launch to install.
  it('neither confirms nor starts the installer once a Mac power-off was announced', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const confirmQuit = vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'install-update')
    const installDownloadedUpdate = vi.fn(() => new Promise<void>(() => {}))
    const { options, lifecycle } = fixture({ confirmQuit, installDownloadedUpdate })
    lifecycle.attach(window, application)
    lifecycle.noteSystemPowerOff()
    const beforeQuit = { preventDefault: vi.fn() }
    application.emit('before-quit', beforeQuit)
    expect(beforeQuit.preventDefault).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(0)
    expect(confirmQuit).not.toHaveBeenCalled()
    expect(installDownloadedUpdate).not.toHaveBeenCalled()
    expect(options.requestCloseDecision).not.toHaveBeenCalled()
    expect(options.hide).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
    lifecycle.dispose()
  })

  it('still confirms and waits for the installer on an ordinary Mac quit', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const handoff = deferred<void>()
    const confirmQuit = vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'install-update')
    const installDownloadedUpdate = vi.fn(() => handoff.promise)
    const { options, lifecycle } = fixture({ confirmQuit, installDownloadedUpdate })
    lifecycle.attach(window, application)
    application.emit('before-quit', { preventDefault: vi.fn() })
    await vi.advanceTimersByTimeAsync(0)
    expect(lifecycle.isSystemShuttingDown).toBe(false)
    expect(confirmQuit).toHaveBeenCalledOnce()
    expect(installDownloadedUpdate).toHaveBeenCalledOnce()
    expect(options.hide).toHaveBeenCalledOnce()
    expect(options.quit).not.toHaveBeenCalled()
    handoff.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.quit).toHaveBeenCalledOnce()
    lifecycle.dispose()
  })

  it('stops waiting on an open quit confirmation when the system quits the app after a Mac power-off', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const answer = deferred<QuitConfirmation>()
    const installDownloadedUpdate = vi.fn()
    const { options, lifecycle } = fixture({ readPreference: () => 'quit', confirmQuit: () => answer.promise, installDownloadedUpdate })
    lifecycle.attach(window, application)
    const result = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    lifecycle.noteSystemPowerOff()
    application.emit('before-quit', { preventDefault: vi.fn() })
    expect(await result).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledOnce()
    expect(options.show).not.toHaveBeenCalled()
    // A late answer changes nothing.
    answer.resolve('install-update')
    await vi.advanceTimersByTimeAsync(0)
    expect(installDownloadedUpdate).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
    lifecycle.dispose()
  })

  it('does not let a close dialog left open hold a Mac power-off, and remembers nothing', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const decision = deferred<WindowCloseChoice>()
    const rememberCloseBehavior = vi.fn()
    const { options, lifecycle } = fixture({ requestCloseDecision: () => decision.promise, rememberCloseBehavior })
    lifecycle.attach(window, application)
    const close = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    lifecycle.noteSystemPowerOff()
    application.emit('before-quit', { preventDefault: vi.fn() })
    expect(await close).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledOnce()
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    decision.resolve({ decision: 'hide', remember: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(options.hide).not.toHaveBeenCalled()
    expect(rememberCloseBehavior).not.toHaveBeenCalled()
    lifecycle.dispose()
  })

  // Electron never reports that another app vetoed the shut down: the open
  // dialog stays for the user, and later quits behave normally again.
  it('leaves an open dialog to the user when a power-off is never followed by a quit', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const decision = deferred<WindowCloseChoice>()
    const { options, lifecycle } = fixture({ requestCloseDecision: () => decision.promise })
    lifecycle.attach(window, application)
    const close = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    lifecycle.noteSystemPowerOff()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.quit).not.toHaveBeenCalled()
    decision.resolve({ decision: 'hide' })
    expect(await close).toBe('hidden')
    expect(options.quit).not.toHaveBeenCalled()
    lifecycle.dispose()
  })

  it('keeps the answer to a quit confirmation after a power-off that never became a quit, without installing', async () => {
    const installDownloadedUpdate = vi.fn()
    const kept = deferred<QuitConfirmation>()
    const first = fixture({ readPreference: () => 'quit', confirmQuit: () => kept.promise, installDownloadedUpdate })
    const cancelled = first.lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    first.lifecycle.noteSystemPowerOff()
    kept.resolve('cancel')
    expect(await cancelled).toBe('cancelled')
    expect(first.options.quit).not.toHaveBeenCalled()
    expect(first.options.show).toHaveBeenCalledOnce()
    first.lifecycle.dispose()

    const install = deferred<QuitConfirmation>()
    const second = fixture({ readPreference: () => 'quit', confirmQuit: () => install.promise, installDownloadedUpdate })
    const quit = second.lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    second.lifecycle.noteSystemPowerOff()
    install.resolve('install-update')
    expect(await quit).toBe('quit-requested')
    expect(installDownloadedUpdate).not.toHaveBeenCalled()
    expect(second.options.quit).toHaveBeenCalledOnce()
    second.lifecycle.dispose()
  })

  it('confirms and installs as usual once a power-off that never became a quit has passed', async () => {
    const confirmQuit = vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'install-update')
    const installDownloadedUpdate = vi.fn()
    const { options, lifecycle } = fixture({ readPreference: () => 'quit', confirmQuit, installDownloadedUpdate })
    lifecycle.noteSystemPowerOff()
    await vi.advanceTimersByTimeAsync(59_999)
    expect(lifecycle.isSystemShuttingDown).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(lifecycle.isSystemShuttingDown).toBe(false)
    expect(await lifecycle.requestClose()).toBe('quit-requested')
    expect(confirmQuit).toHaveBeenCalledOnce()
    expect(installDownloadedUpdate).toHaveBeenCalledOnce()
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('does not start the installer when a Mac power-off arrives while cleaning up for it', async () => {
    const preparation = deferred<void>()
    const installDownloadedUpdate = vi.fn(() => new Promise<void>(() => {}))
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: async () => 'install-update' as const,
      installDownloadedUpdate,
      prepareToQuit: vi.fn(() => preparation.promise),
    })
    const result = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    lifecycle.noteSystemPowerOff()
    preparation.resolve()
    expect(await result).toBe('quit-requested')
    expect(installDownloadedUpdate).not.toHaveBeenCalled()
    expect(options.hide).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it.each([false, true])('skips installation and quits once when Windows asks to shut down during quit cleanup (hold: %s)', async (hold) => {
    const window = new EventEmitter()
    const preparation = deferred<void>()
    const installDownloadedUpdate = vi.fn()
    const { options, lifecycle } = fixture({
      confirmQuit: (): QuitConfirmation => 'install-update',
      prepareToQuit: vi.fn(() => preparation.promise),
      needsShutdownCleanup: () => hold,
      installDownloadedUpdate,
    })
    lifecycle.attach(window, new EventEmitter())
    const result = lifecycle.requestQuit()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    const query = { preventDefault: vi.fn() }
    window.emit('query-session-end', query)
    expect(query.preventDefault).toHaveBeenCalledTimes(hold ? 1 : 0)
    expect(lifecycle.isSystemShuttingDown).toBe(true)
    if (hold) {
      await vi.advanceTimersByTimeAsync(2_000)
      expect(options.quit).not.toHaveBeenCalled()
      expect(options.onError).not.toHaveBeenCalled()
    }
    preparation.resolve()
    expect(await result).toBe('quit-requested')
    await vi.advanceTimersByTimeAsync(0)
    expect(installDownloadedUpdate).not.toHaveBeenCalled()
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    expect(options.flushWindowState).toHaveBeenCalledOnce()
    expect(options.quit).toHaveBeenCalledOnce()
    lifecycle.dispose()
  })

  it('leaves the install record in place when the installer takes over normally', async () => {
    const onShutdownQuit = vi.fn(async () => {})
    const installDownloadedUpdate = vi.fn()
    const { lifecycle } = fixture({
      confirmQuit: (): QuitConfirmation => 'install-update',
      installDownloadedUpdate,
      onShutdownQuit,
    })
    expect(await lifecycle.requestQuit()).toBe('quit-requested')
    expect(installDownloadedUpdate).toHaveBeenCalledOnce()
    expect(onShutdownQuit).not.toHaveBeenCalled()
  })

  it.each([false, true])('blocks repeat closes and quits until the interrupted install record is restored (hold: %s)', async (hold) => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const flush = deferred<void>()
    const restored = deferred<void>()
    const onShutdownQuit = vi.fn(() => restored.promise)
    const { options, lifecycle } = fixture({
      confirmQuit: (): QuitConfirmation => 'install-update',
      flushWindowState: vi.fn(() => flush.promise),
      needsShutdownCleanup: () => hold,
      installDownloadedUpdate: vi.fn(),
      onShutdownQuit,
    })
    lifecycle.attach(window, application)
    const result = lifecycle.requestQuit()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.flushWindowState).toHaveBeenCalledOnce()
    window.emit('query-session-end', { preventDefault: vi.fn() })
    flush.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(onShutdownQuit).toHaveBeenCalledOnce()
    expect(options.quit).not.toHaveBeenCalled()
    const close = { preventDefault: vi.fn() }
    const beforeQuit = { preventDefault: vi.fn() }
    window.emit('close', close)
    application.emit('before-quit', beforeQuit)
    expect(close.preventDefault).toHaveBeenCalledOnce()
    expect(beforeQuit.preventDefault).toHaveBeenCalledOnce()
    window.emit('query-session-end', { preventDefault: vi.fn() })
    await vi.advanceTimersByTimeAsync(0)
    expect(options.quit).not.toHaveBeenCalled()
    restored.resolve()
    expect(await result).toBe('quit-requested')
    window.emit('close', close)
    application.emit('before-quit', beforeQuit)
    expect(close.preventDefault).toHaveBeenCalledOnce()
    expect(beforeQuit.preventDefault).toHaveBeenCalledOnce()
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    expect(options.flushWindowState).toHaveBeenCalledOnce()
    expect(onShutdownQuit).toHaveBeenCalledOnce()
    expect(options.installDownloadedUpdate).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
    lifecycle.dispose()
  })

  it('still quits if restoring the interrupted install record stalls', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const { options, lifecycle } = fixture({
      confirmQuit: (): QuitConfirmation => 'install-update',
      prepareToQuit: async () => { window.emit('query-session-end', { preventDefault: vi.fn() }) },
      installDownloadedUpdate: vi.fn(),
      onShutdownQuit: () => new Promise<void>(() => {}),
    })
    lifecycle.attach(window, application)
    const result = lifecycle.requestQuit()
    await vi.advanceTimersByTimeAsync(1_999)
    const beforeQuit = { preventDefault: vi.fn() }
    application.emit('before-quit', beforeQuit)
    expect(beforeQuit.preventDefault).toHaveBeenCalledOnce()
    expect(options.quit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe('quit-requested')
    application.emit('before-quit', beforeQuit)
    expect(beforeQuit.preventDefault).toHaveBeenCalledOnce()
    expect(options.onError).toHaveBeenCalledOnce()
    expect(options.installDownloadedUpdate).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
    lifecycle.dispose()
  })

  it('reports a shutdown announced on either platform', () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const windows = fixture()
    windows.lifecycle.attach(window, application)
    expect(windows.lifecycle.isSystemShuttingDown).toBe(false)
    window.emit('query-session-end', { preventDefault: vi.fn() })
    expect(windows.lifecycle.isSystemShuttingDown).toBe(true)
    const mac = fixture()
    expect(mac.lifecycle.isSystemShuttingDown).toBe(false)
    mac.lifecycle.noteSystemPowerOff()
    expect(mac.lifecycle.isSystemShuttingDown).toBe(true)
    windows.lifecycle.dispose()
    mac.lifecycle.dispose()
  })

  it('restores canvas saving, task confirmation and updates after an abandoned Windows shutdown query', async () => {
    const window = new EventEmitter()
    const closeCanvas = vi.fn(async () => true)
    const confirmQuit = vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>()
      .mockReturnValueOnce('cancel')
      .mockReturnValueOnce('install-update')
    const installDownloadedUpdate = vi.fn()
    const { options, lifecycle } = fixture({ closeCanvas, confirmQuit, installDownloadedUpdate })
    lifecycle.attach(window, new EventEmitter())
    window.emit('query-session-end', { preventDefault: vi.fn() })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(lifecycle.isSystemShuttingDown).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(await lifecycle.requestQuit()).toBe('cancelled')
    expect(lifecycle.isSystemShuttingDown).toBe(false)
    expect(closeCanvas).toHaveBeenCalledOnce()
    expect(confirmQuit).toHaveBeenCalledOnce()
    expect(installDownloadedUpdate).not.toHaveBeenCalled()
    expect(options.quit).not.toHaveBeenCalled()

    expect(await lifecycle.requestQuit()).toBe('quit-requested')
    expect(installDownloadedUpdate).toHaveBeenCalledOnce()
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('counts the Windows shutdown window from the most recent query', async () => {
    const window = new EventEmitter()
    const { lifecycle } = fixture()
    lifecycle.attach(window, new EventEmitter())
    window.emit('query-session-end', { preventDefault: vi.fn() })
    await vi.advanceTimersByTimeAsync(30_000)
    window.emit('query-session-end', { preventDefault: vi.fn() })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(lifecycle.isSystemShuttingDown).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(lifecycle.isSystemShuttingDown).toBe(false)
  })

  it('keeps a confirmed Windows session end in effect after the query window expires', async () => {
    const window = new EventEmitter()
    const confirmQuit = vi.fn((): QuitConfirmation => 'install-update')
    const installDownloadedUpdate = vi.fn()
    const { lifecycle } = fixture({ confirmQuit, installDownloadedUpdate })
    lifecycle.attach(window, new EventEmitter())
    window.emit('query-session-end', { preventDefault: vi.fn() })
    window.emit('session-end', { preventDefault: vi.fn() })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(lifecycle.isSystemShuttingDown).toBe(true)
    expect(await lifecycle.requestQuit()).toBe('quit-requested')
    expect(confirmQuit).not.toHaveBeenCalled()
    expect(installDownloadedUpdate).not.toHaveBeenCalled()
  })

  it('does not start an installer once Windows reports the session is ending', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const installDownloadedUpdate = vi.fn()
    const answer = deferred<QuitConfirmation>()
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: () => answer.promise,
      installDownloadedUpdate,
    })
    lifecycle.attach(window, application)
    const result = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    window.emit('session-end', { preventDefault: vi.fn() })
    answer.resolve('install-update')
    expect(await result).toBe('quit-requested')
    expect(installDownloadedUpdate).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('does not confirm twice on the prompt path, whose own dialog already warns about running tasks', async () => {
    const confirmQuit = vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'cancel')
    const { options, lifecycle } = fixture({
      requestCloseDecision: vi.fn<WindowLifecycleOptions['requestCloseDecision']>(async () => 'quit'),
      confirmQuit,
    })
    expect(await lifecycle.requestClose()).toBe('quit-requested')
    expect(confirmQuit).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('keeps hiding to the tray without asking, since nothing is interrupted', async () => {
    const confirmQuit = vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'cancel')
    const { options, lifecycle } = fixture({ readPreference: () => 'tray', confirmQuit })
    expect(await lifecycle.requestClose()).toBe('hidden')
    expect(confirmQuit).not.toHaveBeenCalled()
    expect(options.hide).toHaveBeenCalledOnce()
  })

  it('never lets a broken confirmation veto a quit the user already chose', async () => {
    const failure = new Error('dialog failed')
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: () => { throw failure },
    })
    expect(await lifecycle.requestClose()).toBe('quit-requested')
    expect(options.onError).toHaveBeenCalledExactlyOnceWith(failure)
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('skips the confirmation once Windows reports the session is ending', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const confirmQuit = vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'cancel')
    const { options, lifecycle } = fixture({ readPreference: () => 'quit', confirmQuit })
    lifecycle.attach(window, application)
    window.emit('session-end', { preventDefault: vi.fn() })
    expect(await lifecycle.requestClose()).toBe('quit-requested')
    expect(confirmQuit).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('quits anyway when the session ends while the confirmation is still open', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const answer = deferred<QuitConfirmation>()
    const { options, lifecycle } = fixture({ readPreference: () => 'quit', confirmQuit: () => answer.promise })
    lifecycle.attach(window, application)
    const result = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    window.emit('session-end', { preventDefault: vi.fn() })
    answer.resolve('cancel')
    expect(await result).toBe('quit-requested')
    expect(options.show).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
  })

  it('detaches and stops a pending close from changing a disposed host', async () => {
    const preparation = deferred<void>()
    const { options, lifecycle } = fixture({ prepareToQuit: () => preparation.promise })
    const request = lifecycle.requestQuit()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.flushWindowState).toHaveBeenCalledOnce()
    lifecycle.dispose()
    preparation.resolve()
    expect(await request).toBe('cancelled')
    expect(options.quit).not.toHaveBeenCalled()
    expect(options.hide).not.toHaveBeenCalled()
    expect(await lifecycle.requestClose()).toBe('cancelled')
  })

  it('does not hide a disposed host when an outstanding state flush times out', async () => {
    const flush = deferred<void>()
    const { options, lifecycle } = fixture({ readPreference: () => 'tray', flushWindowState: () => flush.promise })
    const result = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    lifecycle.dispose()
    await vi.advanceTimersByTimeAsync(2000)
    expect(await result).toBe('cancelled')
    expect(options.hide).not.toHaveBeenCalled()
    expect(options.quit).not.toHaveBeenCalled()
    expect(options.show).not.toHaveBeenCalled()
  })
  // Electron terminates the process on WM_ENDSESSION without before-quit, so
  // a session-end is too late for cleanup; query-session-end is the last hook.
  it('holds Windows shutdown while cleanup that must finish runs, then quits without asking', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const preparation = deferred<void>()
    const confirmQuit = vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'cancel')
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit,
      needsShutdownCleanup: () => true,
      prepareToQuit: vi.fn(() => preparation.promise),
    })
    lifecycle.attach(window, application)
    const query = { preventDefault: vi.fn() }
    window.emit('query-session-end', query)
    expect(query.preventDefault).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    expect(options.quit).not.toHaveBeenCalled()
    preparation.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.quit).toHaveBeenCalledOnce()
    expect(confirmQuit).not.toHaveBeenCalled()
    expect(lifecycle.isQuitting).toBe(true)
  })

  it('gives a held shutdown longer than an ordinary quit before giving up on cleanup', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const { options, lifecycle } = fixture({
      needsShutdownCleanup: () => true,
      prepareToQuit: vi.fn(() => new Promise<void>(() => {})),
    })
    lifecycle.attach(window, application)
    window.emit('query-session-end', { preventDefault: vi.fn() })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(options.quit).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(8_000)
    expect(options.quit).toHaveBeenCalledOnce()
    expect(options.onError).toHaveBeenCalledOnce()
  })

  it('lets Windows shut down right away when nothing needs cleaning up', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const { options, lifecycle } = fixture({ needsShutdownCleanup: () => false })
    lifecycle.attach(window, application)
    const query = { preventDefault: vi.fn() }
    window.emit('query-session-end', query)
    await vi.advanceTimersByTimeAsync(0)
    expect(query.preventDefault).not.toHaveBeenCalled()
    expect(options.prepareToQuit).not.toHaveBeenCalled()
    expect(options.quit).not.toHaveBeenCalled()
  })

  it('does not hold shutdown when the cleanup check itself fails', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const failure = new Error('state unreadable')
    const { options, lifecycle } = fixture({ needsShutdownCleanup: () => { throw failure } })
    lifecycle.attach(window, application)
    const query = { preventDefault: vi.fn() }
    window.emit('query-session-end', query)
    expect(query.preventDefault).not.toHaveBeenCalled()
    expect(options.onError).toHaveBeenCalledExactlyOnceWith(failure)
  })

  it('does not let a close dialog left open keep a held shutdown waiting', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const decision = deferred<'hide' | 'quit' | 'cancel'>()
    const { options, lifecycle } = fixture({
      requestCloseDecision: () => decision.promise,
      needsShutdownCleanup: () => true,
    })
    lifecycle.attach(window, application)
    const close = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    window.emit('query-session-end', { preventDefault: vi.fn() })
    await vi.advanceTimersByTimeAsync(0)
    expect(options.quit).toHaveBeenCalledOnce()
    decision.resolve('quit')
    expect(await close).toBe('quit-requested')
    expect(options.quit).toHaveBeenCalledOnce()
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
  })
  // electron-updater's quitAndInstall ends in app.quit(); on macOS it closes
  // every window first. Both must pass once the host has cleaned up.
  it('cleans up, then lets an installer-initiated quit through without asking', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const confirmQuit = vi.fn<NonNullable<WindowLifecycleOptions['confirmQuit']>>(async (): Promise<QuitConfirmation> => 'install-update')
    const { options, lifecycle } = fixture({ readPreference: () => 'ask', confirmQuit })
    lifecycle.attach(window, application)
    await lifecycle.prepareUpdateQuit()
    expect(options.prepareToQuit).toHaveBeenCalledOnce()
    expect(options.flushWindowState).toHaveBeenCalledOnce()
    const close = { preventDefault: vi.fn() }
    window.emit('close', close)
    const beforeQuit = { preventDefault: vi.fn() }
    application.emit('before-quit', beforeQuit)
    expect(close.preventDefault).not.toHaveBeenCalled()
    expect(beforeQuit.preventDefault).not.toHaveBeenCalled()
    expect(confirmQuit).not.toHaveBeenCalled()
    expect(options.requestCloseDecision).not.toHaveBeenCalled()
  })

  it('hands back synchronously when the user already chose to install on quit', async () => {
    const { lifecycle } = fixture({ readPreference: () => 'quit', confirmQuit: async () => 'install-update' as const, installDownloadedUpdate: () => {
      expect(lifecycle.prepareUpdateQuit()).toBeUndefined()
    } })
    expect(await lifecycle.requestClose()).toBe('quit-requested')
  })

  it('intercepts closes again when the installer never started', async () => {
    const window = new EventEmitter()
    const application = new EventEmitter()
    const onUpdateQuitAborted = vi.fn()
    const { lifecycle } = fixture({ onUpdateQuitAborted })
    lifecycle.attach(window, application)
    await lifecycle.prepareUpdateQuit()
    expect(lifecycle.abortUpdateQuit()).toBe(true)
    expect(lifecycle.isQuitting).toBe(false)
    const close = { preventDefault: vi.fn() }
    window.emit('close', close)
    expect(close.preventDefault).toHaveBeenCalledOnce()
    // A second report of the same failed install has nothing left to undo.
    expect(lifecycle.abortUpdateQuit()).toBe(false)
    expect(onUpdateQuitAborted).toHaveBeenCalledOnce()
  })

  it('does not undo a quit the user chose when an aborted install is reported late', async () => {
    const { lifecycle } = fixture({ readPreference: () => 'quit' })
    expect(await lifecycle.requestClose()).toBe('quit-requested')
    expect(lifecycle.abortUpdateQuit()).toBe(false)
    expect(lifecycle.isQuitting).toBe(true)
  })

  // The host tells the phone "still running" only when the abort really took
  // the app back. Choosing "install update and quit" on close and then
  // declining the installer still ends in a quit, so the earlier "quit"
  // message stays true and nothing follows it.
  it('reports nothing undone when the installer is declined during a quit the user chose', async () => {
    const quitAborted = vi.fn()
    let declineInstaller = () => {}
    const { options, lifecycle } = fixture({
      readPreference: () => 'quit',
      confirmQuit: async () => 'install-update' as const,
      installDownloadedUpdate: () => {
        expect(lifecycle.prepareUpdateQuit()).toBeUndefined()
        return new Promise<void>((settle) => {
          declineInstaller = () => {
            if (lifecycle.abortUpdateQuit()) quitAborted()
            settle()
          }
        })
      },
    })
    const close = lifecycle.requestClose()
    await vi.advanceTimersByTimeAsync(0)
    expect(options.quit).not.toHaveBeenCalled()
    declineInstaller()
    expect(await close).toBe('quit-requested')
    expect(quitAborted).not.toHaveBeenCalled()
    expect(options.quit).toHaveBeenCalledOnce()
    expect(lifecycle.isQuitting).toBe(true)
  })
})
