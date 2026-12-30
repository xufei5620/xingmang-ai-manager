import type { ToolStatus } from '../../../../electron/ipc-contract'
import type { PendingConfirmation } from '../app/runtime-context'

export interface UninstallTarget {
  targetId: string
  directory: string
  external: boolean
}

export const missingUninstallTarget = '无法确认要卸载的是哪一份，请重新检测。'

/** undefined 是没有这组字段的旧快照。新快照缺失标识或位置时不能退回到不指定目标的卸载。 */
export function uninstallTarget(status?: ToolStatus): UninstallTarget | null | undefined {
  const capability = status?.uninstall
  if (!capability || (capability.targetId === undefined && capability.external === undefined && capability.displayDirectory === undefined)) return undefined
  // 主进程知道实际的用户文件夹。旧快照只有常规安装路径时也不把登录名写进确认框。
  const directory = capability.displayDirectory || status?.installDirectory?.replace(/^(?:[a-z]:[\\/]Users[\\/]|\/(?:Users|home)\/)[^\\/]+/i, '用户文件夹')
  if (!capability.targetId || !directory) return null
  return { targetId: capability.targetId, directory, external: capability.external === true }
}

export type UninstallPrompt = Pick<PendingConfirmation, 'body' | 'requireAck' | 'ackLabel'>

export function uninstallPrompt(target: UninstallTarget, version?: string): UninstallPrompt {
  return {
    body: <>
      <p>{version
        ? `本机的 Claude Code 由官方安装器安装，星芒无法直接更新。星芒只卸载下面这一份，确认没有其他副本后再安装 ${version}。`
        : '只卸载下面这一份程序。'}</p>
      <pre className="v2-business-code">{target.directory}</pre>
      <p>其他副本不受影响，{version ? '工具配置、账号数据和历史记录' : '配置和历史会话'}均会保留。</p>
    </>,
    ...(target.external ? { requireAck: true, ackLabel: '这份程序可能是自行安装的，我确认卸载' } : {}),
  }
}
