import type { UiRecoveryInfo, UiRecoveryPage, UiRecoveryService } from '../ui-bridge/contract'
import { redactSecretShapes } from '../redaction-patterns'
import type { RuntimeLogStore } from '../runtime-log'

/** 离上一次显示兜底页不到这么久又坏了，就算「重新加载后又失败」。 */
const REPEAT_WINDOW_MS = 10 * 60_000
/** 页面加载完，界面最慢也该在这段时间里画出东西；脚本缺了、坏了的，加载本身不算失败，只能这样看。 */
const EMPTY_INTERFACE_CHECK_MS = 5_000
const MAX_MESSAGE_LENGTH = 500

export type UiFailureSource = 'code-error' | 'process-gone' | 'load-failed' | 'empty'

export interface UiCrashPageQuery {
  readonly failedAgain: boolean
  readonly canReturnToClassic: boolean
}

export interface UiRecoveryOptions {
  readonly runtimeLog: Pick<RuntimeLogStore, 'log' | 'exception'>
  loadInterface(): Promise<void>
  loadCrashPage(query: UiCrashPageQuery): Promise<void>
  /** 界面挂载点里有没有东西。 */
  isInterfaceEmpty(): Promise<boolean>
  readonly canReturnToClassic: boolean
  /** 登录界面与首页共用同一页，点击时只认主进程当前的登录状态。 */
  isSignedOut?(): boolean
  returnToClassic(from: UiRecoveryPage): Promise<boolean>
  /** 问不到就回 undefined，不能当成 0：0 会让客户不经询问就停掉任务。 */
  countRunningTasks(): number | undefined
  createSupportQr(): Promise<string>
  /** 客户点了取消回 null。folderName 给界面看，完整路径只留在主进程。 */
  exportReport(): Promise<{ readonly filePath: string; readonly folderName: string } | null>
  revealReport(filePath: string): void
  /** 兜底页也打不开时用系统自带的对话框。 */
  promptUnavailable(): Promise<'restart' | 'quit'>
  /** 真要重开、真要退了回 true；客户在后面那一问里选了等待，回 false。 */
  restart(): Promise<boolean>
  quit(): Promise<boolean>
  /** 窗口收在托盘里时先不弹，等客户打开窗口。返回取消等待。 */
  whenWindowVisible(run: () => void): () => void
  readonly now?: () => number
}

export interface UiRecovery {
  readonly service: UiRecoveryService
  /** 界面坏了，换到兜底页；兜底页自己坏了，弹系统对话框。failedPage 缺省是正在显示的那一页。 */
  fail(source: UiFailureSource, failure?: { readonly failedPage?: UiRecoveryPage; readonly message?: string }): void
  /** 主框架加载完一页。从托盘叫回来也会重新加载，不只这里换页，所以以真的加载了哪一页为准。 */
  pageLoaded(loadedPage: UiRecoveryPage): void
  /** 正在显示兜底页时，界面进程退出不走「自动重新加载」那一套。 */
  readonly showingCrashPage: boolean
  dispose(): void
}

export function createUiRecovery(options: UiRecoveryOptions): UiRecovery {
  const now = options.now ?? Date.now
  let page: UiRecoveryPage | 'dialog' = 'interface'
  let lastShownAt: number | undefined
  let reportPath: string | null = null
  let emptyCheck: ReturnType<typeof setTimeout> | undefined
  let cancelWaiting: (() => void) | undefined
  let disposed = false

  function showInterface(): Promise<void> {
    page = 'interface'
    clearTimeout(emptyCheck)
    return options.loadInterface()
  }

  function showUnavailable(): void {
    if (page === 'dialog') return
    page = 'dialog'
    askWhatNow()
  }

  function askWhatNow(): void {
    cancelWaiting = options.whenWindowVisible(() => {
      cancelWaiting = undefined
      void options.promptUnavailable().then(async (choice) => {
        if (disposed) return
        const leaving = await (choice === 'restart' ? options.restart() : options.quit())
        // 窗口里没有别的按钮，没走成就再问一次。
        if (!leaving && !disposed) askWhatNow()
      }).catch((error) => options.runtimeLog.exception('renderer', 'ui-recovery.prompt-failed', error))
    })
  }

  function fail(source: UiFailureSource, { failedPage = page === 'dialog' ? undefined : page, message }: { failedPage?: UiRecoveryPage; message?: string } = {}): void {
    // 界面一次能连着报好几个错，换页期间晚到的那几个不能算成兜底页坏了。
    if (disposed || failedPage !== page) return
    options.runtimeLog.log('error', 'renderer', 'ui-recovery.failed', page === 'crash' ? '兜底页打不开' : '界面加载失败', {
      source,
      page,
      ...(message ? { error: redactSecretShapes(message).slice(0, MAX_MESSAGE_LENGTH) } : {}),
    })
    if (page !== 'interface') { showUnavailable(); return }
    clearTimeout(emptyCheck)
    page = 'crash'
    const at = now()
    const failedAgain = lastShownAt !== undefined && at - lastShownAt < REPEAT_WINDOW_MS
    lastShownAt = at
    void options.loadCrashPage({ failedAgain, canReturnToClassic: options.canReturnToClassic }).catch((error) => {
      options.runtimeLog.exception('renderer', 'ui-recovery.page-failed', error)
    })
  }

  const service: UiRecoveryService = {
    async reportFailure({ page: failedPage, message }) {
      fail('code-error', { failedPage, message })
      return { ok: true, data: { recorded: true } }
    },
    async getInfo() {
      const runningTasks = options.countRunningTasks()
      const supportQrUrl = await options.createSupportQr().catch((error) => {
        options.runtimeLog.exception('renderer', 'ui-recovery.support-qr-failed', error)
        return undefined
      })
      const info: UiRecoveryInfo = {
        ...(runningTasks === undefined ? {} : { runningTasks }),
        ...(supportQrUrl === undefined ? {} : { supportQrUrl }),
      }
      return { ok: true, data: info }
    },
    async reload() {
      // 换页以后这次调用收不到回音，先回话再换。
      setImmediate(() => {
        if (disposed || page !== 'crash') return
        void showInterface().catch((error) => options.runtimeLog.exception('renderer', 'ui-recovery.reload-failed', error))
      })
      return { ok: true, data: { reloading: true } }
    },
    async exportReport() {
      const saved = await options.exportReport()
      if (saved === null) return { ok: true, data: { folderName: null } }
      reportPath = saved.filePath
      return { ok: true, data: { folderName: saved.folderName } }
    },
    async openReportFolder() {
      if (reportPath === null) throw new Error('还没有导出过诊断报告')
      options.revealReport(reportPath)
      return { ok: true, data: { opened: true } }
    },
    async returnToClassic() {
      if (disposed || !options.canReturnToClassic || page === 'dialog' || (page === 'interface' && !options.isSignedOut?.())) {
        throw new Error('现在不能切回经典界面')
      }
      const from = page
      const restarting = await options.returnToClassic(from)
      // 登录页还会问一次是否退出。兜底页已经问过，收到成功回复就会一直等重启。
      if (!restarting && from === 'crash') throw new Error('没有切回经典界面')
      return { ok: true, data: { restarting } }
    },
  }

  return {
    service,
    fail,
    pageLoaded(loadedPage) {
      clearTimeout(emptyCheck)
      if (disposed || page === 'dialog') return
      page = loadedPage
      emptyCheck = setTimeout(() => {
        void options.isInterfaceEmpty().then((empty) => { if (empty) fail('empty', { failedPage: loadedPage }) }, () => undefined)
      }, EMPTY_INTERFACE_CHECK_MS)
    },
    get showingCrashPage() { return page !== 'interface' },
    dispose() {
      disposed = true
      clearTimeout(emptyCheck)
      cancelWaiting?.()
    },
  }
}
