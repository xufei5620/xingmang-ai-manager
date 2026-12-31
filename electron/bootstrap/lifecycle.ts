import { resolveCanvasProjectFileArgument, withoutCanvasProjectFileArguments } from '../canvas-project-file-launch'
import { hasLoginLaunchArgument, loginLaunchArgument } from '../login-launch'
import type { QuitReason, WindowLifecycle } from '../window-lifecycle'

interface QuitReopenOptions {
  lifecycle: Pick<WindowLifecycle, 'quitReason' | 'isSystemShuttingDown'>
  crashing(): boolean
  platform: NodeJS.Platform
  args: readonly string[]
  relaunch(args: string[]): void
}

/** 第二次启动还会交给占着单实例锁的旧进程。等它清理完再约一次重开，安装和异常恢复各自接管。 */
export function createQuitReopen(options: QuitReopenOptions) {
  const { lifecycle, platform } = options
  const projects = new Set<string>()
  let requested = false
  let finishing = false
  let scheduled = false

  function finish(restart: boolean): void {
    finishing = true
    if (scheduled || (!requested && !restart) || lifecycle.quitReason !== 'quit'
      || lifecycle.isSystemShuttingDown || options.crashing()) return
    const args = withoutCanvasProjectFileArguments(options.args, platform)
    // 点图标要在前台打开，不能重复执行上一次的链接。第二次启动只接收原有入口认可的项目路径。
    const next = requested ? args.filter(arg => arg !== loginLaunchArgument && !/^xingmang:/i.test(arg)) : args
    scheduled = true
    options.relaunch([...next, ...projects])
  }

  function defer(args: readonly string[] = []): boolean {
    if (options.crashing()) return true
    if (!lifecycle.quitReason) return false
    if (scheduled || lifecycle.isSystemShuttingDown || lifecycle.quitReason === 'install-update' || hasLoginLaunchArgument(args)) return true
    requested = true
    for (const arg of args) {
      if (projects.size >= 32) break
      const file = resolveCanvasProjectFileArgument(arg, platform)
      if (file) projects.add(file)
    }
    // app.quit 发出以后、单实例锁释放以前也可能再来一次。
    if (finishing) finish(false)
    return true
  }
  return { defer, finish }
}

interface ChatQuitOptions {
  prepare(reason: QuitReason | 'crash'): Promise<void> | undefined
  stopProcesses(): Promise<void>
  suspendHost(): Promise<void>
  /** 异常退出没有安装撤回，也不会再走正常的释放流程。 */
  disposeAfterCrash?(): Promise<void>
  onError(error: unknown): void
}

/** 正常停止要靠共享宿主送回最后的回执。超时以后只从这里收树一次，
 * 不能把关宿主挂在迟到的回执上，安装取消后它可能已经在为新对话工作。 */
export function createChatQuit(options: ChatQuitOptions) {
  function report(error: unknown): void {
    try { options.onError(error) } catch { /* A broken logger must not prevent shutdown. */ }
  }
  return async (reason: QuitReason | 'crash'): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('对话停止超时，正在结束后台进程')), reason === 'crash' ? 1_000 : 2_000)
        }),
        options.prepare(reason),
      ])
    } catch (error) {
      report(error)
    } finally {
      clearTimeout(timer)
    }
    // Each branch may fail synchronously. The caller bounds the whole wait,
    // including the time for Windows to finish terminating the process tree.
    const closeHost = reason === 'crash' && options.disposeAfterCrash ? options.disposeAfterCrash : options.suspendHost
    await Promise.all([
      Promise.resolve().then(options.stopProcesses).catch(report),
      Promise.resolve().then(closeHost).catch(report),
    ])
  }
}

// 主进程退出时（will-quit）要收拾的东西排成一张清单，按 main.ts 登记的先后挨个跑（#1070 第 4 步）。
// 以前是散在 main.ts 里的 7 个 app.once('will-quit')，谁先谁后全靠注册顺序，没写下来也没测试；
// 现在先后由 main.test.ts 按源码钉住。加速那几步按「先停各个提醒、再叫加速服务断开、最后放掉独立加速进程」
// 的先后发出去；后两步都是发出去就走，不等对方做完。独立加速进程被放掉后自己还原系统代理，整个退出只放一次。

/**
 * One will-quit listener runs every registered step in registration order.
 *
 * Steps are isolated from each other: when one throws, the failure is reported
 * by name and the remaining steps still run. With one will-quit listener per
 * group, a throw skipped the rest of its group and every later listener
 * (EventEmitter stops at the first throwing listener), and as an uncaught
 * exception it could reach the unexpected-exit handler before `appWillQuit`
 * was set, which relaunches an app the user had just asked to quit.
 */
export interface QuitCleanup {
  /**
   * Registers a step. A step registered after the cleanup ran never runs,
   * exactly like an app.once('will-quit') listener added after the event.
   */
  add(name: string, step: () => void): void
  /** Runs every registered step once, in registration order. Later calls do nothing. */
  run(): void
}

export interface QuitCleanupOptions {
  onStepFailed: (name: string, error: unknown) => void
}

export function createQuitCleanup(options: QuitCleanupOptions): QuitCleanup {
  const steps: Array<{ name: string, step: () => void }> = []
  let ran = false
  return {
    add(name, step) {
      if (ran) return
      steps.push({ name, step })
    },
    run() {
      if (ran) return
      ran = true
      for (const { name, step } of steps.splice(0)) {
        try {
          step()
        } catch (error) {
          // Reporting runs while the process is going away; it must not stop the remaining steps either.
          try { options.onStepFailed(name, error) } catch { /* nothing left to report to */ }
        }
      }
    },
  }
}
