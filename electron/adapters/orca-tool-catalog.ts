import { isActiveProviderId, isRetiredProviderId, type ActiveProviderId } from '../catalog'

/** 只接收可信工作台目录中的原始 ID 和本地化名称，不用命令或搜索别名认工具。 */
export interface OrcaToolSource {
  readonly id: string
  readonly label: string
}

export type OrcaToolAvailability = 'available' | 'not-installed' | 'unsupported' | 'disabled' | 'unknown'

/** 同一执行主机上的两次独立判断。聊天程序可用不代表终端命令存在。 */
export interface OrcaToolHostStatus {
  readonly terminal: OrcaToolAvailability
  readonly chat: OrcaToolAvailability | 'too-old'
}

export type OrcaBindableToolId = ActiveProviderId | 'dsh' | 'antigravity'

export type OrcaToolCatalogEntry = OrcaToolSource & OrcaToolHostStatus & (
  | { readonly kind: 'bindable', readonly id: OrcaBindableToolId }
  | { readonly kind: 'related', readonly id: 'claude-agent-teams', readonly relatedTo: 'claude' }
  | { readonly kind: 'more', readonly accountSource: 'tool', readonly billingNotice: string }
)

function isBindableToolId(id: unknown): id is OrcaBindableToolId {
  return isActiveProviderId(id) || id === 'dsh' || id === 'antigravity'
}

export function buildOrcaToolCatalog(
  catalog: readonly OrcaToolSource[],
  availabilityById: ReadonlyMap<string, OrcaToolHostStatus>,
): OrcaToolCatalogEntry[] {
  const result: OrcaToolCatalogEntry[] = []
  for (const { id, label } of catalog) {
    if (isRetiredProviderId(id)) continue
    const status = availabilityById.get(id)
    const terminal = status?.terminal ?? 'unknown'
    const chat = status?.chat ?? 'unknown'
    if (terminal === 'unsupported' && chat === 'unsupported') continue

    // 只复制允许展示的字段。工作台原始条目还可能带启动参数和账号环境。
    const display = { label, terminal, chat }
    if (isBindableToolId(id)) {
      result.push({ ...display, id, kind: 'bindable' })
    } else if (id === 'claude-agent-teams') {
      result.push({ ...display, id, kind: 'related', relatedTo: 'claude' })
    } else {
      result.push({
        ...display, id, kind: 'more', accountSource: 'tool',
        billingNotice: '使用该工具自己的账号，不扣星芒余额',
      })
    }
  }
  return result
}

/** 只判定本次主机目录中的独立绑定资格，实际启动仍须按所选入口复核可用性和授权。 */
export function resolveOrcaToolBinding(
  catalog: readonly OrcaToolCatalogEntry[],
  id: unknown,
): OrcaBindableToolId | null {
  if (!isBindableToolId(id)) return null
  return catalog.some(tool => tool.kind === 'bindable' && tool.id === id) ? id : null
}
