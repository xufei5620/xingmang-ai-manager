import type { ToolUninstallResult } from '../../../../electron/ipc-contract'

export const uninstallHandOffMessage = '已打开卸载窗口，请在该窗口中完成卸载后，返回点击「重新检测」。'

/**
 * 本软件以管理员身份运行时，卸载会转交给一个普通权限的窗口去做（主进程回
 * `delegated`）。这是预料之中的一步，不是失败（全面检测 Q49）：以前首页把它当错误
 * 抛出去，弹红色的「操作没有完成」。这里只挑出这一种，给一句中性的提示；
 * 其余结果返回 null，由调用方照旧处理。
 */
export function uninstallHandOffNotice(result: ToolUninstallResult): string | null {
  return result.outcome === 'delegated' ? uninstallHandOffMessage : null
}

/** 复查和首页刷新是两件事。首页没刷出来，也要保留主进程已核实的两个位置。 */
export function uninstallCopyNotice(result: ToolUninstallResult, options: {
  name: string
  directory?: string
  refreshFailed?: boolean
  switchStopped?: boolean
}): { text: string; tone: 'ok' | 'warn' } | null {
  if (result.outcome === 'delegated' || result.outcome === 'not-installed') return null
  const directory = result.removedDirectory ?? options.directory
  if (!directory && !result.remainingDirectory && !result.remainingUnknown) return null
  const removed = directory ? `已卸载「${directory}」中的 ${options.name}。` : '已卸载选中的这一份。'
  const retained = result.remainingDirectory && !result.remainingUnknown ? `「${result.remainingDirectory}」中的另一份已保留。` : ''
  const stopped = options.switchStopped ? '已停止换装。' : ''
  const problem = result.remainingUnknown ? '尚未确认是否还有其他副本。' : options.refreshFailed ? '首页状态尚未更新。' : ''
  const followUp = problem ? '请重新检测，无需重复卸载。' : ''
  return {
    text: removed + retained + stopped + problem + followUp,
    tone: problem || stopped || result.outcome === 'manual-required' ? 'warn' : 'ok',
  }
}
