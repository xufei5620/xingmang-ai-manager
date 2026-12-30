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

function stopRemainingGroup(pid: number): void {
  // A detached POSIX child starts its own session. Its process group may
  // still own pipes after the leader is reaped. Never target a replacement
  // leader, and never retry this numeric id later on close or a timer.
  try {
    process.kill(pid, 0)
    return
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ESRCH') return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // Usually the group is already empty.
  }
}

export function trackNativeChatProcess(
  child: ChildProcess,
  platform: NodeJS.Platform,
  detached: boolean,
  killWindowsTree: (pid: number) => void,
): NativeChatProcess {
  let finish!: () => void
  let fallback: NodeJS.Timeout | undefined
  let groupStopped = false
  const exited = new Promise<void>((resolve) => { finish = resolve })
  const isAlive = () => children.has(child) && child.exitCode == null && child.signalCode == null
  const forget = () => {
    clearTimeout(fallback)
    children.delete(child)
    finish()
  }
  child.once('exit', () => {
    const pid = child.pid
    if (children.has(child) && !groupStopped && platform !== 'win32' && detached
      && pid && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) {
      stopRemainingGroup(pid)
    }
    forget()
  })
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
        groupStopped = true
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
