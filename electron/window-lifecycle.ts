import { resumeUiSettingsDraft } from './platform/close-choice-bridge'
import type { AppCloseBehavior } from './window-preferences'

export type WindowCloseDecision = 'hide' | 'quit' | 'cancel'
export type QuitReason = 'quit' | 'install-update'
export type QuitConfirmation = QuitReason | 'cancel'
/** 询问框里勾了「记住我的选择」时带上 remember；选「返回」不记。 */
export interface WindowCloseChoice {
  decision: WindowCloseDecision
  remember?: boolean
}
export type WindowCloseResult = 'hidden' | 'quit-requested' | 'cancelled' | 'kept-visible' | 'failed'

export interface WindowLifecycleOptions {
  readPreference(): AppCloseBehavior
  trayAvailable(): boolean
  requestCloseDecision(): Promise<WindowCloseDecision | WindowCloseChoice>
  /** 问着的时候客户又从托盘或菜单点了退出：把那个框收掉，按退出往下走。缺省 = 旧行为，等框答完。 */
  dismissCloseDecision?(): void
  /**
   * 把询问框里勾了「记住」的那个选择存成关闭偏好，以后不再问。退出前要等它写完，
   * 否则进程先没了，选择就丢了；写失败只记一笔，不否决这次关闭。缺省 = 不记。
   */
  rememberCloseBehavior?(behavior: 'tray' | 'quit'): void | Promise<void>
  /**
   * 窗口刚缩到托盘（询问框里选的，或者偏好本来就是缩到托盘）。宿主用它在第一次
   * 时告诉用户窗口去哪了。抛错不影响已经完成的隐藏。
   */
  onHiddenToTray?(): void
  /**
   * 「直接退出」偏好和托盘 / 菜单「退出」放行前的最后一次确认：有安装正在跑、
   * 聊天还在回复时拦一下，或者问一句要不要顺手装上已经下载好的更新。缺省 = 旧行为，不确认。
   * 「每次询问」那条路径不走这里：它自己的对话框已经写了「强制退出不等待任务
   * 完成」，再弹一次是重复。被拦过的人不再被问更新，所以几件事合在同一个
   * 回调里由调用方排序，不是几个钩子各弹各的框。
   */
  confirmQuit?(): QuitConfirmation | Promise<QuitConfirmation>
  /**
   * 退出放行前先让开着的画布按它自己的关窗流程收尾：存下最后不到一秒的改动；还有在生成的，
   * 画布自己问一句（返回画布 / 停止本地任务并保存 / 等待完成后关闭）。返回 false = 用户回了画布，
   * 这次退出作废，画布窗口已经回到前面。排在 confirmQuit 前面：画布不开着时它不弹也不等。
   * 关机时不调，没人回答（#1368 第 9 条）。缺省 = 旧行为，画布直接被关掉。
   */
  closeCanvas?(): Promise<boolean>
  /**
   * 拉起已经下载好的更新的安装器，只在 confirmQuit 选了 'install-update' 之后
   * 调用。安装器自己会让程序退出，所以它必须在 quitting 置位之后才跑，否则那次
   * 退出会被这套流程再拦一遍。抛错也不能否决用户已经做出的退出选择。
   *
   * 返回 Promise 表示安装器还要在本进程里做完准备才会自己退出（Mac）：先藏起窗口
   * 等它，落定（装不上）或等满 updateHandoffBudgetMs 再照常退出。缺省 = 旧行为，
   * 交出去马上退出。
   */
  installDownloadedUpdate?(): void | Promise<void>
  /** 清理期间系统开始关机，未交给安装器的自动更新要撤回本轮尝试记录。 */
  onShutdownQuit?(): Promise<void>
  /**
   * Windows 关机 / 重启 / 注销时，退出前的清理还有没有必须做完的事（开着加速时
   * 系统代理还指着本机端口）。返回 true 就先推迟关机，把 prepareToQuit 跑完再退；
   * 缺省 = 旧行为，不推迟。
   */
  needsShutdownCleanup?(): boolean
  /** 清理在调用安装器之前，只有这次的退出选择能说明是不是为安装而停。 */
  prepareToQuit(reason: QuitReason): Promise<void>
  /** 与常规清理并行。即使清理别的任务失败，也要等本机对话停止。 */
  stopChatForQuit?(reason: QuitReason): Promise<void>
  /** 只有安装器发起的退出真撤回时，才重新启用退出准备暂停的后台任务。 */
  onUpdateQuitAborted?(): void
  flushWindowState(): Promise<void>
  show(): void
  hide(): void
  quit(): void
  onError(error: unknown): void
}

interface PreventableEvent { preventDefault(): void }
type LifecycleListener = (event: PreventableEvent) => void
// query-session-end / session-end are BrowserWindow events on Windows; the
// App never emits them, so listening on `app` (as this module once did) sees
// nothing.
interface WindowCloseSource {
  on(event: 'close' | 'query-session-end' | 'session-end', listener: LifecycleListener): unknown
  removeListener(event: 'close' | 'query-session-end' | 'session-end', listener: LifecycleListener): unknown
}
interface ApplicationQuitSource {
  on(event: 'before-quit', listener: LifecycleListener): unknown
  removeListener(event: 'before-quit', listener: LifecycleListener): unknown
}

const quitCleanupBudgetMs = 2_000
// 对话等回执最多 2 秒，另给共享宿主和命令行进程树留 1.5 秒（宿主 750ms + Windows 600ms）。
const chatQuitBudgetMs = quitCleanupBudgetMs + 1_500
// On WM_ENDSESSION Electron terminates the process immediately (no
// before-quit, no will-quit), so cleanup that must finish has to run while
// shutdown is held at query-session-end. Restoring the system proxy starts a
// cold PowerShell or two in the acceleration helper; the budget covers that
// without holding the user's shutdown indefinitely.
const shutdownCleanupBudgetMs = 10_000
// Squirrel.Mac fetches, unpacks and verifies the update inside this process
// before it quits the app itself; quitting first kills that work and nothing
// gets installed. A real Mac mini reached a verdict in about a second; the cap
// leaves a slower Mac room past the updater's 10 s launch watchdog without
// keeping an invisible process around for long.
const updateHandoffBudgetMs = 20_000
// A Windows shutdown query or a macOS power-off notification may be vetoed
// without a cancellation event. Limit the preliminary signal to this window
// so a later tray quit can save the canvas and confirm tasks and updates.
const powerOffQuitWindowMs = 60_000

export interface WindowLifecycle {
  readonly isQuitting: boolean
  /** 包括关窗选择、保留偏好和等画布回应的时间。取消或缩到托盘后仍能接着更新。 */
  readonly pendingClose: Promise<WindowCloseResult> | null
  /**
   * 系统已经说过要关机 / 重启 / 注销（Windows 的 query-session-end / session-end，Mac 的
   * noteSystemPowerOff）。confirmQuit 等过东西之后再看一眼：这时不该再记「退出时装过了」。
   */
  readonly isSystemShuttingDown: boolean
  requestClose(): Promise<WindowCloseResult>
  requestQuit(): Promise<WindowCloseResult>
  /**
   * 更新安装器就要结束这个进程：先跑退出前的清理，再让后面的 close / before-quit
   * 直接放行，别把安装器发起的退出当成用户关窗再问一遍。已经在退出（用户在
   * 退出确认里选了「安装并退出」）时什么都不做，返回 undefined，调用方同步拉起。
   */
  prepareUpdateQuit(): Promise<void> | undefined
  /**
   * 安装器没起来，程序照常开着：撤掉 prepareUpdateQuit 的放行。返回这次是不是真撤回了：
   * 用户自己选的退出（关窗时选了「安装更新并退出」）不撤，安装器没起来也照常退完，返回 false；
   * 同一次失败报第二遍时已经没什么可撤，也返回 false。宿主据此决定要不要放回退出前收起的东西、
   * 跟手机补一句「星芒未退出」。
   */
  abortUpdateQuit(): boolean
  /**
   * 系统要关机 / 重启 / 注销（Mac 的 powerMonitor 'shutdown'：只在系统发出关机通知时才有，
   * ⌘Q 不发）。之后一分钟内开始的退出和 Windows 关机一样不问、不装；系统来让程序
   * 退出时，开着的询问框、确认框不等回答；退出时正在等安装器的也立刻不等了。拖住退出，
   * 系统会说本程序取消了关机。
   */
  noteSystemPowerOff(): void
  attach(window: WindowCloseSource, application: ApplicationQuitSource): () => void
  dispose(): void
}

export function createWindowLifecycle(options: WindowLifecycleOptions): WindowLifecycle {
  let quitting = false
  let disposed = false
  let explicitQuit = false
  let sessionEndQueryUntil = 0
  let sessionEnded = false
  let inFlight: Promise<WindowCloseResult> | null = null
  let preparingUpdate: Promise<void> | undefined
  let shutdownQuit: Promise<WindowCloseResult> | null = null
  let extendQuitCleanup: Set<() => void> | null = null
  let updateQuit = false
  let powerOff = false
  let powerOffExpiry: ReturnType<typeof setTimeout> | undefined
  let endUpdateHandoff: (() => void) | null = null
  let stopWaitingForAnswer: (() => void) | null = null
  const detachListeners = new Set<() => void>()

  const reportError = (error: unknown) => {
    try { options.onError(error) } catch { /* Error reporting cannot reject an event handler. */ }
  }
  const show = () => {
    try { options.show() } catch (error) { reportError(error) }
  }
  const cancelled = (): WindowCloseResult => {
    if (!disposed) {
      show()
      try { resumeUiSettingsDraft() } catch (error) { reportError(error) }
    }
    return 'cancelled'
  }
  const windowsShuttingDown = () => sessionEnded || performance.now() < sessionEndQueryUntil
  const systemShuttingDown = () => windowsShuttingDown() || powerOff
  // Mac 关机时系统等着这个程序自己退出，开着的询问框、确认框不会有人回答：系统一来让
  // 程序退出就不等了，按「退出」走（见 onBeforeQuit）。Windows 到点直接结束进程，要收拾
  // 的由 quitForShutdown 并行做完。
  const answerUnlessPowerOff = async <T>(answer: T | Promise<T>, quit: T): Promise<T> => {
    try {
      return await Promise.race([
        answer,
        new Promise<T>((resolve) => { stopWaitingForAnswer = () => resolve(quit) }),
      ])
    } finally {
      stopWaitingForAnswer = null
    }
  }
  const cleanup = async (action: () => Promise<void>, budgetMs = quitCleanupBudgetMs, extensions?: Set<() => void>): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let extend: (() => void) | undefined
    try {
      await Promise.race([
        Promise.resolve().then(action),
        new Promise<never>((_resolve, reject) => {
          const timeout = () => reject(new Error('关闭窗口的后台清理超时，继续执行所选操作'))
          timer = setTimeout(timeout, budgetMs)
          if (extensions) {
            extend = () => {
              clearTimeout(timer)
              timer = setTimeout(timeout, shutdownCleanupBudgetMs)
            }
            extensions.add(extend)
          }
        }),
      ])
    } catch (error) {
      reportError(error)
    } finally {
      if (extend) extensions?.delete(extend)
      if (timer) clearTimeout(timer)
    }
  }
  const waitForUpdateHandoff = async (handoff: Promise<void>): Promise<void> => {
    if (powerOff) return
    // 用户已经选了退出：窗口先收起来，等安装器的这几秒看着就是已经退了。
    try { options.hide() } catch (error) { reportError(error) }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        handoff.catch(reportError),
        new Promise<void>((resolve) => {
          endUpdateHandoff = resolve
          timer = setTimeout(resolve, updateHandoffBudgetMs)
        }),
      ])
    } finally {
      endUpdateHandoff = null
      if (timer) clearTimeout(timer)
    }
  }
  const prepareQuit = (reason: QuitReason, budgetMs = quitCleanupBudgetMs, extensions?: Set<() => void>) => {
    const stopChat = options.stopChatForQuit
    return Promise.all([
      stopChat && cleanup(() => stopChat(reason), chatQuitBudgetMs),
      cleanup(() => options.prepareToQuit(reason), budgetMs, extensions),
      cleanup(options.flushWindowState, budgetMs, extensions),
    ])
  }
  const runQuit = async (installUpdate: boolean, budgetMs: number): Promise<WindowCloseResult> => {
    // The user already chose to quit. Saving placement or cleaning up a
    // background task must never veto that choice or wait on a renderer.
    extendQuitCleanup = new Set()
    await prepareQuit(installUpdate && !systemShuttingDown() ? 'install-update' : 'quit', budgetMs, extendQuitCleanup)
    // 关机预告可能在清理期间才到（#2587）。撤回安装记录也是清理的一部分：写完或
    // 超时前继续拦住 close / before-quit，重复预告也不能另起一轮清理（#2593）。
    const interruptedByShutdown = systemShuttingDown()
    if (!disposed && interruptedByShutdown && options.onShutdownQuit) await cleanup(options.onShutdownQuit)
    extendQuitCleanup = null
    if (disposed) return 'cancelled'
    // Set before app.quit(): Electron emits before-quit synchronously.
    quitting = true
    // 安装器自己会结束进程，所以它排在 quitting 之后、app.quit() 之前：这一段
    // 里 close / before-quit 都已经放行，安装器发出的退出不会再被拦一次。
    if (!interruptedByShutdown && installUpdate && options.installDownloadedUpdate) {
      let handoff: void | Promise<void> = undefined
      try { handoff = options.installDownloadedUpdate() } catch (error) { reportError(error) }
      if (handoff) {
        await waitForUpdateHandoff(handoff)
        // 安装器已经接手退出（will-quit 里会 dispose）：不再叫第二遍。
        if (disposed) return 'quit-requested'
      }
    }
    options.quit()
    return 'quit-requested'
  }
  // A close that was already in flight when shutdown began joins the shutdown
  // quit instead of cleaning up, installing or quitting a second time.
  const performQuit = (installUpdate = false): Promise<WindowCloseResult> => shutdownQuit ?? runQuit(installUpdate, quitCleanupBudgetMs)
  // Runs beside any close already in flight: a close dialog left open must not
  // keep a held shutdown waiting on an answer nobody is there to give.
  const quitForShutdown = () => {
    if (disposed || quitting || shutdownQuit) return
    // 已经答完确认框、正在清理时，只把剩下的任务延长到关机预算，不能再清理和退出一次。
    if (extendQuitCleanup) {
      for (const extend of extendQuitCleanup) extend()
      extendQuitCleanup.clear()
      return
    }
    shutdownQuit = runQuit(false, shutdownCleanupBudgetMs).catch((error): WindowCloseResult => {
      reportError(error)
      options.quit()
      return 'quit-requested'
    })
  }
  // 画布收尾出错不能否决用户已经做出的退出选择；Mac 关机时系统来让程序退出，画布里开着的框也不等。
  const canvasClosed = async (): Promise<boolean> => {
    if (!options.closeCanvas || systemShuttingDown()) return true
    try {
      return await answerUnlessPowerOff(options.closeCanvas(), true)
    } catch (error) {
      reportError(error)
      return true
    }
  }
  const confirmedQuit = async (confirmedByDialog = false): Promise<WindowCloseResult> => {
    // 关机 / 重启 / 注销时不问也不装：Windows 只给几秒钟，拦住它只会让系统强杀这个进程；
    // Mac 的确认框没人回答就拦住了关机，安装器在本进程里准备，也会被关机一起结束。
    // 下好的更新留到下次打开再装。
    if (systemShuttingDown()) return performQuit()
    if (!await canvasClosed()) return 'cancelled'
    if (disposed) return 'cancelled'
    if (systemShuttingDown() || confirmedByDialog || !options.confirmQuit) return performQuit()
    let confirmation: QuitConfirmation
    try {
      confirmation = await answerUnlessPowerOff(options.confirmQuit(), 'quit')
    } catch (error) {
      // 确认框自己坏了不能否决用户已经做出的退出选择。
      reportError(error)
      return performQuit()
    }
    if (disposed) return 'cancelled'
    // 关机途中不要再去拉起安装器：系统随时会强杀这个进程，装一半更糟。Mac 的关机通知
    // 之后用户自己答的照样算数（系统真来让程序退出时框已经按「退出」答了），只是不再
    // 拉起安装器（见 runQuit）。
    if (windowsShuttingDown()) return performQuit()
    if (confirmation === 'cancel') return cancelled()
    return performQuit(confirmation === 'install-update')
  }
  const performClose = async (): Promise<WindowCloseResult> => {
    if (explicitQuit) return confirmedQuit()
    const preference = options.readPreference()
    if (preference === 'quit') return confirmedQuit()
    const choice = preference === 'ask' ? await answerUnlessPowerOff(options.requestCloseDecision(), 'quit') : 'hide'
    const { decision, remember = false } = typeof choice === 'string' ? { decision: choice } : choice
    if (disposed) return 'cancelled'
    const rememberChoice = remember && decision !== 'cancel' && options.rememberCloseBehavior
      ? cleanup(() => Promise.resolve(options.rememberCloseBehavior?.(decision === 'quit' ? 'quit' : 'tray')))
      : Promise.resolve()
    if (explicitQuit || decision === 'quit') {
      await rememberChoice
      if (disposed) return 'cancelled'
      // 只有在「每次询问」里确实选了退出才算答过。菜单退出插进来仍要走任务确认。
      return confirmedQuit(decision === 'quit')
    }
    if (decision === 'cancel') return cancelled()
    const canHide = options.trayAvailable()
    await Promise.all([canHide ? cleanup(options.flushWindowState) : undefined, rememberChoice])
    if (disposed) return 'cancelled'
    // 保存位置或隐藏窗口时点的菜单退出，也要先让画布存盘、确认还在跑的任务。
    if (explicitQuit) return confirmedQuit()
    if (!canHide || !options.trayAvailable()) { show(); return 'kept-visible' }
    options.hide()
    if (explicitQuit) return confirmedQuit()
    try { options.onHiddenToTray?.() } catch (error) { reportError(error) }
    return 'hidden'
  }
  const request = (quit: boolean): Promise<WindowCloseResult> => {
    if (disposed) return Promise.resolve('cancelled')
    if (quitting) return Promise.resolve('quit-requested')
    // 安装先接手时，别再跑第二轮退出清理、提前 app.quit() 打断复核。系统关机仍走原来的限时收尾。
    if (preparingUpdate && !systemShuttingDown()) {
      return preparingUpdate.then(() => 'quit-requested', () => 'cancelled')
    }
    if (quit) explicitQuit = true
    if (inFlight) {
      if (quit) options.dismissCloseDecision?.()
      return inFlight
    }
    const result = Promise.resolve().then(performClose).catch((error): WindowCloseResult => {
      quitting = false
      if (!disposed) { show(); reportError(error) }
      return 'failed'
    })
    inFlight = result.finally(() => { inFlight = null; explicitQuit = false })
    return inFlight
  }

  const lifecycle: WindowLifecycle = {
    get isQuitting() { return quitting },
    get pendingClose() { return inFlight },
    get isSystemShuttingDown() { return systemShuttingDown() },
    requestClose: () => request(false),
    requestQuit: () => request(true),
    prepareUpdateQuit() {
      if (quitting) return undefined
      if (disposed) return Promise.reject(new Error('窗口已关闭，无法安装更新'))
      preparingUpdate ??= prepareQuit('install-update').then(() => {
        if (disposed) throw new Error('窗口已关闭，无法安装更新')
        quitting = true
        updateQuit = true
      }).finally(() => { preparingUpdate = undefined })
      return preparingUpdate
    },
    abortUpdateQuit() {
      if (!updateQuit || disposed) return false
      updateQuit = false
      quitting = false
      try { options.onUpdateQuitAborted?.() } catch (error) { reportError(error) }
      return true
    },
    noteSystemPowerOff() {
      powerOff = true
      endUpdateHandoff?.()
      if (disposed) return
      if (powerOffExpiry) clearTimeout(powerOffExpiry)
      powerOffExpiry = setTimeout(() => { powerOff = false; powerOffExpiry = undefined }, powerOffQuitWindowMs)
    },
    attach(window, application) {
      if (disposed) return () => {}
      const onClose: LifecycleListener = (event) => {
        if (quitting) return
        event.preventDefault()
        void lifecycle.requestClose()
      }
      const onBeforeQuit: LifecycleListener = (event) => {
        if (quitting) return
        event.preventDefault()
        void lifecycle.requestQuit()
        // 关机通知之后系统真来让程序退出了：开着的询问框、确认框不等回答。只听到关机
        // 通知还不算，关机可能被别的程序拦下取消，那时框还留着给用户答。
        if (powerOff) stopWaitingForAnswer?.()
      }
      // Windows 关机 / 重启 / 注销先问一句 query-session-end，再发 session-end；
      // 收到 session-end 之后 Electron 立刻结束进程，before-quit 和
      // prepareToQuit 都不会跑。所以必须做完的清理（开着加速时还原系统代理）
      // 只能在问的这一下推迟关机、当场做完再退；没有要做的就不拦，关机照常。
      // 另一程序可能拦下关机，只有 session-end 才能永久放行（#1410）。macOS 没有这两个事件，
      // 关机 / 重启 / 注销由宿主听到 powerMonitor 'shutdown' 后调 noteSystemPowerOff。
      const onQuerySessionEnd: LifecycleListener = (event) => {
        sessionEndQueryUntil = performance.now() + powerOffQuitWindowMs
        if (quitting) return
        let hold = false
        try { hold = options.needsShutdownCleanup?.() === true } catch (error) { reportError(error) }
        if (!hold) return
        event.preventDefault()
        quitForShutdown()
      }
      const onSessionEnd: LifecycleListener = () => { sessionEnded = true }
      window.on('close', onClose)
      window.on('query-session-end', onQuerySessionEnd)
      window.on('session-end', onSessionEnd)
      application.on('before-quit', onBeforeQuit)
      const detach = () => {
        window.removeListener('close', onClose)
        window.removeListener('query-session-end', onQuerySessionEnd)
        window.removeListener('session-end', onSessionEnd)
        application.removeListener('before-quit', onBeforeQuit)
        detachListeners.delete(detach)
      }
      detachListeners.add(detach)
      return detach
    },
    dispose() {
      disposed = true
      if (powerOffExpiry) clearTimeout(powerOffExpiry)
      for (const detach of detachListeners) detach()
    },
  }
  return lifecycle
}
