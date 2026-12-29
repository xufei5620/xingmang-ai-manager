import { useEffect, useState } from 'react'
import type { AgentsDomainService, AgentsSnapshot, AgentToolStatus, ConversationToolId } from '../../../core/agents-contract'
import type { ToastMessage } from '../../ui/Toast'
import type { UiDomainApi } from '../bridge'
import { launchTool } from '../pages/launch-tool'

/** 每家的原版是哪一个，前面的先用。 */
const nativeTools: Readonly<Record<string, ReadonlyArray<ConversationToolId>>> = {
  codex: ['codex-desktop', 'codex'], claude: ['claude'], dsh: ['deepseek-desktop', 'deepseek'],
}

function isInstalled(status: AgentToolStatus): boolean {
  return status.kind === 'installed' || (status.kind === 'failed' && status.installed === true)
}

/** 没装、还没检测出来的都不算有。 */
export function findNativeTool(snapshot: AgentsSnapshot | null, providerId: string): ConversationToolId | undefined {
  return nativeTools[providerId]?.find((toolId) => snapshot?.tools.some(({ id, status }) => id === toolId && isInstalled(status)))
}

/** 打开这个工具自己的软件。没装时没有，那一行就不显示。 */
export function useNativeApp(agents: UiDomainApi<AgentsDomainService> | undefined, providerId: string, showToast: (message: ToastMessage) => void, conversationId?: string): (() => void) | undefined {
  const [snapshot, setSnapshot] = useState<AgentsSnapshot | null>(null)
  useEffect(() => {
    if (!agents) return undefined
    let current = true
    let pushed = false
    const stop = agents.subscribe((event) => {
      if (event.type !== 'snapshot-changed') return
      pushed = true
      setSnapshot(event.snapshot)
    })
    void agents.getSnapshot()
      // 等它回来的时候已经推来更新的一份了，不拿旧的盖回去。
      .then((result) => { if (current && !pushed && result.ok) setSnapshot(result.data) })
      .catch(() => undefined)
    return () => {
      current = false
      stop()
    }
  }, [agents])
  const toolId = findNativeTool(snapshot, providerId)
  return agents && toolId !== undefined ? () => void launchTool(agents, toolId, showToast, conversationId) : undefined
}
