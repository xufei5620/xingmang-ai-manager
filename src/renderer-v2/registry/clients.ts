import type { ActiveExternalToolId, AntigravityTarget, ProviderId } from '../../../electron/ipc-contract'
import type { ActiveProviderId } from '../../../electron/catalog'

// OpenCode 2026-12-06 下架（yoyo「整个下架」）：首页、检查页、配置弹窗都不再有它，已经装好的留在客户电脑上不动。
export const clientConnections: ReadonlyArray<{
  id: ActiveExternalToolId
  name: string
  vendor: string
  brandIcon: string
  /** 首页卡片第二行写「命令行工具」还是「桌面应用」。 */
  kind: 'cli' | 'desktop'
  description: string
  preferredProvider: ProviderId
}> = [
  { id: 'workbuddy', name: 'WorkBuddy', vendor: '腾讯', brandIcon: 'WorkBuddy', kind: 'desktop', description: '腾讯 WorkBuddy 自定义模型', preferredProvider: 'codex' },
  { id: 'claudeDesktop', name: 'Claude Desktop', vendor: 'Anthropic', brandIcon: 'Claude', kind: 'desktop', description: 'Claude 桌面端第三方推理网关', preferredProvider: 'claude' },
]

/**
 * 首页 Antigravity 的两张卡。它们不是外接客户端（不借哪个工具的密钥、不进配置弹窗），主进程按 target 认是哪一个；
 * 编号只在界面里用，跟 ExternalToolId、ProviderId 都不重名。
 */
export type AntigravityToolId = 'antigravityCli' | 'antigravity'
export const antigravityTools: ReadonlyArray<{ id: AntigravityToolId; target: AntigravityTarget; name: string; vendor: string; brandIcon: string; kind: 'cli' | 'desktop' }> = [
  { id: 'antigravityCli', target: 'cli', name: 'Antigravity 命令行', vendor: 'Google', brandIcon: 'Antigravity', kind: 'cli' },
  { id: 'antigravity', target: 'desktop', name: 'Antigravity', vendor: 'Google', brandIcon: 'Antigravity', kind: 'desktop' },
]

// 外部客户端能借用哪个工具的 Key。已下线的 CLI（Gemini）不在其中：界面不再替它做任何事。
export const clientKeySources: ReadonlyArray<{ id: ActiveProviderId; name: string }> = [
  { id: 'codex', name: 'Codex' },
  { id: 'claude', name: 'Claude Code' },
  { id: 'grok', name: 'Grok CLI' },
]
