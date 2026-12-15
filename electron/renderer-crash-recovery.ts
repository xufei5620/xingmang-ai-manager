export type RendererCrashChoice = 'reload' | 'dismiss'
export type RendererCrashEvent = 'reload.auto' | 'reload.reopen' | 'reload.limit' | 'prompt.shown' | 'prompt.reload' | 'prompt.dismiss'

/**
 * 自动重载这一次要不要回到中断前那一页：一分钟里第一次中断才回去。第二次说明可能就是那一页
 * 让它崩的，回首页免得反复崩在同一页（yoyo 2026-12-15「崩溃回原页」）。
 */
export interface RendererCrashRestore {
  /** Electron 报的退出原因，原样（oom、crashed、killed……）；进地址前要过 rendererRecoveryReason。 */
  reason: string
}

export interface RendererCrashRecoveryOptions {
  // 不带 restore 的（用户在询问框里点的、重新打开窗口时补的、一分钟里第二次自动的）照开机那样回首页。
  reload(restore?: RendererCrashRestore): void
  // 不给的窗口（画布）到了次数就停在空白页，等用户自己再打开它时由 handleReopen 接着救。
  prompt?(): Promise<RendererCrashChoice>
  log(event: RendererCrashEvent): void
  onError(error: unknown): void
  now?: () => number
}

export interface RendererCrashRecovery {
  handleGone(reason: string): void
  handleReopen(rendererGone: boolean): void
  dispose(): void
}

// 页面进程被系统回收（内存紧张时常见）或崩了以后，窗口只剩一块空白，旧版本
// 只记日志，用户只能从托盘退出重开。偶尔一次直接重载就好；一分钟里第三次
// 说明重载也救不回来，再自动重载只会一直闪，改成问用户。
const automaticReloadLimit = 2
const automaticReloadWindowMs = 60_000

/**
 * 退出原因要拼进主窗口地址交给界面（复制给客服时带上），只留 Electron 那种小写单词，
 * 别的一律记成 crashed：地址里不该出现任何没见过的东西。
 */
export function rendererRecoveryReason(reason: string): string {
  return /^[a-z][a-z-]{0,31}$/.test(reason) ? reason : 'crashed'
}

export function createRendererCrashRecovery(options: RendererCrashRecoveryOptions): RendererCrashRecovery {
  const now = options.now ?? Date.now
  const reloads: number[] = []
  let prompting = false
  let disposed = false

  const report = (error: unknown) => {
    try { options.onError(error) } catch { /* Error reporting cannot throw out of an event handler. */ }
  }
  const write = (event: RendererCrashEvent) => {
    try { options.log(event) } catch (error) { report(error) }
  }
  const reload = (restore?: RendererCrashRestore) => {
    if (disposed) return
    try { options.reload(restore) } catch (error) { report(error) }
  }

  return {
    handleGone(reason) {
      // An orderly teardown reaches `render-process-gone` on some shutdown
      // paths; there is nothing to bring back.
      if (disposed || reason === 'clean-exit' || prompting) return
      const at = now()
      while (reloads.length > 0 && at - reloads[0] >= automaticReloadWindowMs) reloads.shift()
      if (reloads.length < automaticReloadLimit) {
        reloads.push(at)
        write('reload.auto')
        reload(reloads.length === 1 ? { reason } : undefined)
        return
      }
      const prompt = options.prompt
      if (!prompt) { write('reload.limit'); return }
      prompting = true
      write('prompt.shown')
      void Promise.resolve()
        .then(() => prompt())
        .then((choice) => {
          if (choice !== 'reload') { write('prompt.dismiss'); return }
          write('prompt.reload')
          // The user asked for this one: it starts a fresh count.
          reloads.length = 0
          reloads.push(now())
          reload()
        }, report)
        .finally(() => { prompting = false })
    },
    handleReopen(rendererGone) {
      // 询问框里选了「先不管」或者自动重载停下以后，窗口一直是空白的。用户再从托盘、
      // 桌面图标或入口按钮把它叫出来，就是要用了；询问框还挂着时让它来定。
      if (disposed || prompting || !rendererGone) return
      write('reload.reopen')
      // The user asked for this one too: it starts a fresh count.
      reloads.length = 0
      reloads.push(now())
      reload()
    },
    dispose() { disposed = true },
  }
}
