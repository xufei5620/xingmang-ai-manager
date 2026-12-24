import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ActiveIdentity } from './active-identity'

// 双击画布项目文件（D92）：安装包把 .xingcanvas 关联到星芒，系统把文件路径交给主进程——
// Windows、Linux 放在启动参数里（已经开着就是 second-instance 的 argv），Mac 发 open-file。
// 路径从系统直接进主进程，不经过任何渲染层，也不新开 canvas-host 通道，所以不是 I15 说的
// 「第二个由 renderer 提供绝对路径的通道」。这里只接收意图，文件检查和只读预览在主进程完成。

export const canvasProjectFileExtension = '.xingcanvas'

const maximumArgumentLength = 32_768
const pendingLifetimeMs = 10 * 60_000
const repeatWindowMs = 2_000
const maximumPendingFiles = 32

/**
 * The canvas project file a launch argument names, as an absolute path, or
 * null for every other argument. Chromium switches (`--foo=a.xingcanvas`) and
 * relative paths are never files the system handed over: the file manager
 * always passes an absolute path, and on Linux a desktop entry with %U may
 * pass a local file: URL instead.
 */
export function resolveCanvasProjectFileArgument(raw: unknown, platform: NodeJS.Platform): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > maximumArgumentLength) return null
  if (raw.includes('\0') || raw.startsWith('-')) return null
  let candidate = raw
  if (platform === 'linux' && /^file:/i.test(raw)) {
    try {
      const url = new URL(raw)
      if (url.protocol !== 'file:' || (url.hostname && url.hostname !== 'localhost') || url.search || url.hash) return null
      candidate = fileURLToPath(url, { windows: false })
    } catch {
      return null
    }
    if (candidate.includes('\0')) return null
  }
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (!pathApi.isAbsolute(candidate)) return null
  // \\?\ and \\.\ reach devices and skip the path normalisation everything else relies on.
  if (platform === 'win32' && /^[\\/]{2}[?.][\\/]/.test(candidate)) return null
  if (pathApi.extname(candidate).toLowerCase() !== canvasProjectFileExtension) return null
  return candidate
}

/**
 * The launch arguments a relaunch should carry: everything but a canvas
 * project file. Restarting (after an update setting, or after an unexpected
 * exit) reuses this launch's arguments. It must not replay a file request
 * from the previous process or session.
 */
export function withoutCanvasProjectFileArguments(args: readonly string[], platform: NodeJS.Platform): string[] {
  return args.filter((argument) => resolveCanvasProjectFileArgument(argument, platform) === null)
}

export interface CanvasProjectFileInboxDependencies {
  capture(): ActiveIdentity | null
  assertCurrent(identity: ActiveIdentity): void
  confirm(filePath: string, identity: ActiveIdentity, signal: AbortSignal): Promise<boolean>
  /** Check the signal and lease again after I/O and immediately before displaying anything. */
  preview(filePath: string, identity: ActiveIdentity, signal: AbortSignal): Promise<void>
  onError(error: unknown): void
}

interface PendingFile {
  readonly id: number
  readonly filePath: string
  readonly key: string
  readonly expires: number
  readonly identity: ActiveIdentity | null
}

interface FileDrain {
  controller?: AbortController
  readonly done: Promise<void>
}

export interface CanvasProjectFileInbox {
  accept(raw: unknown): boolean
  acceptArguments(argv: readonly string[]): boolean
  hasPending(): boolean
  connect(deps: CanvasProjectFileInboxDependencies): void
  drain(): Promise<void>
  invalidate(): void
  suspendForQuit(): void
  resumeAfterAbortedQuit(): void
  dispose(): void
}

// The queue includes the item being confirmed/read. Admission never opens a
// file. Keep the original identity object: assertCurrent checks its issuer,
// not just a tuple of values that could be copied or reused after re-login.
export function createCanvasProjectFileInbox(platform: NodeJS.Platform, now: () => number = Date.now): CanvasProjectFileInbox {
  const pending: PendingFile[] = []
  const recent: { key: string; until: number }[] = []
  let nextId = 0
  let deps: CanvasProjectFileInboxDependencies | undefined
  let lease: ActiveIdentity | null = null
  let running: FileDrain | undefined
  let timer: NodeJS.Timeout | undefined
  let state: 'active' | 'suspended' | 'disposed' = 'active'

  function invalidate() {
    const previous = running
    running = undefined
    clearTimeout(timer)
    pending.length = 0
    recent.length = 0
    lease = null
    // Abort listeners may synchronously enqueue work for the new session.
    previous?.controller?.abort()
  }

  function armExpiry() {
    clearTimeout(timer)
    const deadline = Math.min(pending[0]?.expires ?? Infinity, recent[0]?.until ?? Infinity)
    if (!Number.isFinite(deadline)) {
      lease = null
      return
    }
    timer = setTimeout(() => {
      expire()
      armExpiry()
    }, Math.max(1, deadline - now()))
    timer.unref()
  }

  function expire() {
    const time = now()
    while (recent.length && recent[0].until <= time) recent.shift()
    if (!pending.length || pending[0].expires > time) return
    while (pending.length && pending[0].expires <= time) pending.shift()
    // The remaining files still belong to this batch and keep their own deadlines.
    running?.controller?.abort()
  }

  function isCurrent(owner: CanvasProjectFileInboxDependencies, identity: ActiveIdentity): boolean {
    try {
      owner.assertCurrent(identity)
      return true
    } catch {
      invalidate()
      return false
    }
  }

  // A failed capture cannot be retried as signed-out intent for the next user.
  function capture(owner: CanvasProjectFileInboxDependencies): ActiveIdentity | null | undefined {
    try {
      return owner.capture()
    } catch (error) {
      invalidate()
      owner.onError(error)
      return undefined
    }
  }

  function accept(raw: unknown): boolean {
    const filePath = resolveCanvasProjectFileArgument(raw, platform)
    if (!filePath) return false
    expire()
    if (deps && lease) isCurrent(deps, lease)
    // Both checks above can synchronously run abort listeners.
    if (state !== 'active') return false
    const key = platform === 'win32' ? path.win32.normalize(filePath).toLowerCase() : filePath
    if (pending.length >= maximumPendingFiles || recent.some((item) => item.key === key) || pending.some((item) => item.key === key)) return false
    const identity = deps ? capture(deps) : null
    if (identity === undefined) return false
    lease ??= identity
    const time = now()
    pending.push({ id: ++nextId, filePath, key, expires: time + pendingLifetimeMs, identity })
    // A double-click may arrive through two OS entry points even if the
    // first preview has already finished. Bound this separate short history.
    if (recent.length >= maximumPendingFiles) recent.shift()
    recent.push({ key, until: time + repeatWindowMs })
    armExpiry()
    return true
  }

  async function consume(owner: CanvasProjectFileInboxDependencies, target: ActiveIdentity, run: FileDrain) {
    try {
      while (running === run && pending.length) {
        const item = pending[0]
        run.controller = new AbortController()
        const { signal } = run.controller
        // A target for the batch prevents a later unbound file from silently
        // following a session switch. Each still needs its own consent.
        const identity = item.identity ?? target
        function valid() {
          if (signal.aborted || pending[0]?.id !== item.id) return false
          if (item.expires <= now()) {
            expire()
            armExpiry()
            return false
          }
          return isCurrent(owner, identity)
        }
        async function open() {
          const approved = item.identity !== null || await owner.confirm(item.filePath, identity, signal)
          if (approved && valid()) await owner.preview(item.filePath, identity, signal)
        }
        if (!valid()) continue
        // An OS dialog may answer long after cancellation. Only that file
        // loses its turn on expiry; the same drain continues with the next.
        const stopped = new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
        try {
          await Promise.race([open(), stopped])
        } catch (error) {
          if (!valid()) continue
          owner.onError(error)
        }
        if (!valid()) continue
        pending.shift()
        armExpiry()
      }
    } finally {
      if (running === run) running = undefined
    }
  }

  function drain(): Promise<void> {
    const owner = deps
    if (!owner || state !== 'active') return Promise.resolve()
    expire()
    if (!pending.length || (lease && !isCurrent(owner, lease))) return Promise.resolve()
    if (running) return running.done
    const target = lease ?? capture(owner)
    if (!target) return Promise.resolve()
    lease = target
    // Publish the runner before invoking a potentially reentrant dialog.
    const run: FileDrain = { done: Promise.resolve().then(() => consume(owner, target, run)) }
    running = run
    return run.done
  }

  return {
    accept,
    acceptArguments(argv) {
      let accepted = false
      for (const argument of argv) if (accept(argument)) accepted = true
      return accepted
    },
    hasPending() {
      expire()
      return pending.length > 0
    },
    connect(next) {
      if (state === 'disposed') return
      if (deps && deps !== next) invalidate()
      deps = next
    },
    drain,
    invalidate,
    suspendForQuit() {
      if (state !== 'active') return
      state = 'suspended'
      // An aborted quit allows new double-clicks, never a replay of old consent.
      invalidate()
    },
    resumeAfterAbortedQuit() {
      if (state === 'suspended') state = 'active'
    },
    dispose() {
      state = 'disposed'
      deps = undefined
      invalidate()
    },
  }
}

export interface CanvasProjectFileOpenFailurePrompt {
  title: string
  message: string
  detail: string
  buttons: string[]
}

/**
 * What the user sees when a double-clicked project cannot be opened. The
 * checks along the way already speak Chinese; a raw system error (the file
 * was moved, no permission) carries an English code and the full path, so it
 * goes to the runtime log only and the user gets one plain sentence instead.
 */
export function buildCanvasProjectFileOpenFailurePrompt(error: unknown): CanvasProjectFileOpenFailurePrompt {
  const systemError = typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
  const reason = !systemError && error instanceof Error && error.message.trim()
    ? error.message.trim()
    : '无法读取该文件，文件可能已被移动或删除，或星芒没有读取权限。'
  return {
    title: '无法打开画布项目',
    message: '无法打开该画布项目文件。',
    detail: reason,
    buttons: ['知道了'],
  }
}
