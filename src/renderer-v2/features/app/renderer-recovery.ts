/**
 * 界面进程中断（内存不够被系统回收、崩了）以后主进程自动重新加载主窗口（electron/renderer-crash-recovery.ts）。
 * 一分钟里第一次中断，那次加载的地址带着 `recovered=<退出原因>`（electron/main.ts 的 resolveMainWindowUrl）：
 * 界面据此回到中断前那一页、不再把开机那几句和开机检查来一遍，并说一句「界面已自动恢复」。
 * 以前回首页、什么都不说，客户以为正在看的聊天记录没了（2026-12-14 客户「对话框突然消失」）。
 */

// 跟 electron/main.ts 的 resolveMainWindowUrl 是同一个名字：主进程不进渲染层，只能各写一份。
const recoveredKey = 'recovered'

export interface RendererRecovery {
  /** 界面重新加载起来的那一刻，「复制给客服」写的就是它。 */
  at: Date
  /** Electron 报的退出原因（oom、crashed、killed……），主进程已经只留小写单词。 */
  reason: string
}

/** 地址里带着中断后重新加载的标记就读出来；没有或者不像主进程给的，都当没有。 */
export function parseRendererRecovery(search: string, at: Date): RendererRecovery | null {
  const reason = new URLSearchParams(search).get(recoveredKey)
  return reason && /^[a-z][a-z-]{0,31}$/.test(reason) ? { at, reason } : null
}

/** 去掉标记后的地址；本来就没有返回 null。别的参数（深浅色、字号那些）原样留着。 */
export function withoutRendererRecovery(href: string): string | null {
  const url = new URL(href)
  if (!url.searchParams.has(recoveredKey)) return null
  url.searchParams.delete(recoveredKey)
  return url.toString()
}

interface RecoveryTarget {
  location: { href: string; search: string }
  history: { state: unknown; replaceState(data: unknown, unused: string, url?: string | null): void }
}

let taken: { recovery: RendererRecovery | null } | null = null

/**
 * 这次加载是不是中断后自动重新加载的：只认一次。读完马上从地址里去掉，之后哪里再按这个地址
 * 重新加载都当普通开机，不会又说一遍。开机那一趟没成、点「重试」再来时还是这一份。
 */
export function takeRendererRecovery(target: RecoveryTarget = window): RendererRecovery | null {
  if (taken) return taken.recovery
  const recovery = parseRendererRecovery(target.location.search, new Date())
  taken = { recovery }
  const stripped = withoutRendererRecovery(target.location.href)
  if (stripped) target.history.replaceState(target.history.state, '', stripped)
  return recovery
}

/** 只给测试用：换一个页面重新来。 */
export function resetRendererRecoveryForTest(): void {
  taken = null
}
