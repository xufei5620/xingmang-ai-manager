import type { ChildProcess } from 'node:child_process'

// A session does not own its child yet while the CLI is still handshaking.
// Keep the actual child, never a pid that may have been recycled by the OS.
const children = new Map<ChildProcess, () => Promise<void>>()
let launchEpoch: symbol | null = Symbol()
let stopping: Promise<void> | null = null

export function nativeChatLaunchEpoch(): symbol | null {
  return launchEpoch
}

export function assertNativeChatLaunch(epoch = launchEpoch): void {
  if (!epoch || epoch !== launchEpoch) throw new Error('正在退出星芒，暂时无法开始对话。')
}

export interface NativeChatProcess {
  isAlive(): boolean
  killChild(signal?: NodeJS.Signals): void
}

export function trackNativeChatProcess(
  child: ChildProcess,
  platform: NodeJS.Platform,
  detached: boolean,
  killWindowsTree: (pid: number) => void,
): NativeChatProcess {
  let finish!: () => void
  let fallback: NodeJS.Timeout | undefined
  const exited = new Promise<void>((resolve) => { finish = resolve })
  const isAlive = () => children.has(child) && child.exitCode == null && child.signalCode == null
  const forget = () => {
    clearTimeout(fallback)
    children.delete(child)
    finish()
  }
  child.once('exit', forget)
  child.once('close', forget)
  child.once('error', () => {
    // A failed spawn has no pid and may never emit exit. An error after
    // launch (e.g. a failed signal) does not prove that a process has died.
    if (!child.pid) forget()
  })

  const killChild = (signal?: NodeJS.Signals) => {
    clearTimeout(fallback)
    if (!isAlive()) return
    try {
      child.kill(signal)
    } catch {
      // One inaccessible child must not prevent stopping other sessions.
    }
  }
  const stop = () => {
    const pid = child.pid
    if (!isAlive() || !pid || !Number.isSafeInteger(pid) || pid <= 1) return
    try {
      if (platform === 'win32') {
        // taskkill /T needs a live root. Give it time to enumerate the tree
        // but keep the handle fallback inside the app's 1.5 s quit budget.
        clearTimeout(fallback)
        fallback = setTimeout(() => killChild('SIGKILL'), 1_000)
        fallback.unref()
        killWindowsTree(pid)
      } else if (detached) {
        process.kill(-pid, 'SIGKILL')
      } else {
        killChild('SIGKILL')
      }
    } catch {
      // A group may no longer exist. Only fall back to this child's handle.
      killChild('SIGKILL')
    }
  }
  children.set(child, () => {
    if (isAlive()) {
      if (child.pid) stop()
      else child.off('spawn', stop).once('spawn', stop)
    }
    return exited
  })
  return { isAlive, killChild }
}

export function hasNativeChatProcesses(): boolean {
  return children.size > 0
}

export function forceStopNativeChatProcesses(): Promise<void> {
  launchEpoch = null
  // Snapshot before signalling. An update can be cancelled while these
  // exits are pending, and its replacement sessions belong to another run.
  stopping ??= Promise.all([...children.values()].map((stop) => stop())).then(() => undefined)
  return stopping
}

export function resumeNativeChatProcesses(): void {
  launchEpoch ??= Symbol()
  stopping = null
}
