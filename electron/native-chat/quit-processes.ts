import { ChildProcess } from 'node:child_process'
import path from 'node:path'
import { trackWindowsWriters } from './windows-project-writers'
import { trackPosixWriters } from './posix-project-writers'

// A session does not own its child yet while the CLI is still handshaking.
// Keep the actual child, never a pid that may have been recycled by the OS.
const children = new Map<ChildProcess, () => Promise<void>>()
const remaining = new Set<ProjectWriters>()
let sweep: NodeJS.Timeout | undefined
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
  killChild(signal?: NodeJS.Signals): boolean
}

export interface ProjectWriters {
  active(): boolean
  stopWriters(): Promise<void>
  dispose(): void
}

function prune(): void {
  for (const group of remaining) {
    if (group.active()) continue
    remaining.delete(group)
    group.dispose()
  }
  if (!remaining.size) {
    clearInterval(sweep)
    sweep = undefined
  }
}

async function stopWriters(group: ProjectWriters): Promise<void> {
  try {
    await group.stopWriters()
  } catch {
    // Missing evidence is never a reason to signal the whole tree.
  } finally {
    group.dispose()
  }
}

export function trackNativeChatProcess(
  child: ChildProcess,
  platform: NodeJS.Platform,
  detached: boolean,
  cwd?: string,
  stopWindowsChild?: (pid: number) => void,
): NativeChatProcess {
  let finish!: () => void
  let fallback: NodeJS.Timeout | undefined
  let quitting = false
  const exited = new Promise<void>((resolve) => { finish = resolve })
  const isAlive = () => children.has(child) && child.exitCode == null && child.signalCode == null

  // Only local OS children have a verifiable identity. A process adapter,
  // an absent project or a failed probe gets direct-child shutdown only.
  const pid = child.pid
  const project = child instanceof ChildProcess && platform === process.platform
    && pid && pid > 1 && pid !== process.pid && cwd && path.isAbsolute(cwd) ? path.resolve(cwd) : undefined
  const job = platform === 'win32' && project && pid ? trackWindowsWriters(pid, project) : undefined
  const forget = () => {
    if (!children.delete(child)) return
    clearTimeout(fallback)
    const group = job ?? (platform !== 'win32' && detached && project && pid
      ? trackPosixWriters(pid, project) : undefined)
    if (group?.active()) {
      if (quitting) {
        void stopWriters(group).then(finish)
        return
      }
      // Normal conversation completion is observation only. A user may
      // keep the app open for hours, so release empty groups periodically.
      remaining.add(group)
      sweep ??= setInterval(prune, 30_000).unref()
    } else {
      group?.dispose()
    }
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
    if (!isAlive()) return false
    try {
      return child.kill(signal)
    } catch {
      return false
    }
  }
  const stop = () => {
    const pid = child.pid
    if (!isAlive() || !pid || !Number.isSafeInteger(pid) || pid <= 1) return
    if (platform === 'win32' && stopWindowsChild) {
      clearTimeout(fallback)
      fallback = setTimeout(() => killChild('SIGKILL'), 1_000)
      fallback.unref()
      try {
        stopWindowsChild(pid)
        return
      } catch {
        // Fall through to the original child's handle.
      }
    }
    killChild('SIGKILL')
  }
  children.set(child, () => {
    quitting = true
    if (isAlive()) {
      if (child.pid) stop()
      else child.off('spawn', stop).once('spawn', stop)
    }
    return exited
  })
  return { isAlive, killChild }
}

export function hasNativeChatProcesses(): boolean {
  return children.size > 0 || remaining.size > 0
}

export function forceStopNativeChatProcesses(): Promise<void> {
  launchEpoch = null
  if (stopping) return stopping
  // Snapshot before signalling. An update can be cancelled while these
  // exits are pending, and its replacement sessions belong to another run.
  const groups = [...remaining]
  remaining.clear()
  clearInterval(sweep)
  sweep = undefined
  stopping = Promise.all([
    ...[...children.values()].map((stop) => stop()),
    ...groups.map(stopWriters),
  ]).then(() => undefined)
  return stopping
}

export function resumeNativeChatProcesses(): void {
  launchEpoch ??= Symbol()
  stopping = null
}
