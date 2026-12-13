import type { AntigravityPresentation } from './antigravity'
import type { ToolPresentation } from './model'

/**
 * 标题和状态栏只数检测已安装的工具。排队、下载单列，更新中的原版仍只计一次。
 */
export function installedToolCount(
  tools: readonly Pick<ToolPresentation, 'id' | 'status'>[],
  external: readonly { id: string; status: { installed: boolean } }[],
  antigravity: readonly Pick<AntigravityPresentation, 'id' | 'installed'>[],
  jobs: Readonly<Record<string, unknown>>,
  state: 'installed' | 'installing' = 'installed',
): number {
  const count = (id: string, installed: boolean) => state === 'installed' ? installed : !installed && Boolean(jobs[id])
  return tools.filter((tool) => count(tool.id, tool.status.installed)).length
    + external.filter((tool) => count(tool.id, tool.status.installed)).length
    + antigravity.filter((card) => count(card.id, card.installed)).length
}
