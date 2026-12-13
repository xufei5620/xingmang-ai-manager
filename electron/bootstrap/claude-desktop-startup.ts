import { claudeDesktopVmPlatformKey } from '../claude-desktop-component-keys'
import type { SystemService } from '../system-service'

interface DesktopStartupOptions {
  platform: NodeJS.Platform
  quiet: Promise<void>
  online(): boolean
  downloadingUpdate(): boolean
  system: Pick<SystemService, 'recentScan' | 'inspectInstallationQueue' | 'seedClaudeDesktopWorkspace'>
}

// 开机只准备工作区。补型号涉及实测，在用户单次确认的配置操作里执行。
// 先让首页和用户手头的下载走完。只推迟尚未开始的工作，做过（包括失败）就不在这里重试。
export function scheduleClaudeDesktopStartup(options: DesktopStartupOptions): () => void {
  if (!claudeDesktopVmPlatformKey(options.platform)) return () => undefined
  const { system } = options
  const timers = new Set<ReturnType<typeof setTimeout>>()
  let stopped = false
  function later(work: () => Promise<void> | undefined) {
    if (stopped) return
    const timer = setTimeout(() => {
      timers.delete(timer)
      void run(work).catch(() => undefined)
    }, 30_000)
    timer.unref?.()
    timers.add(timer)
  }
  async function run(work: () => Promise<void> | undefined) {
    // 只搭上当前的检测，不新起一轮，也不拿扫描结果当作文件或账号的依据。
    await system.recentScan(0)?.catch(() => undefined)
    if (stopped) return
    const queue = system.inspectInstallationQueue()
    if (queue.activeKeys.length || queue.pendingKeys.length || !options.online() || options.downloadingUpdate()) {
      later(work)
      return
    }
    await work()
  }
  // 工作区不依赖登录，也不需要发送模型请求。
  void options.quiet.then(() => later(() => system.seedClaudeDesktopWorkspace?.())).catch(() => undefined)
  return () => {
    stopped = true
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }
}
