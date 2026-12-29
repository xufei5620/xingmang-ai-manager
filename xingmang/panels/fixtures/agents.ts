import { moreToolCatalog } from '../pages/agents/more-tools'
import type { AgentChoice, AgentSource, AgentTool, MoreTool, MoreToolId } from '../pages/agents/types'

// 界面稿里的示例数据，只给截图比对和离线预览用。
export const agentDrives: ReadonlyArray<AgentChoice> = [
  { id: 'c', label: 'C 盘', hint: '剩余 2.4 GB' },
  { id: 'd', label: 'D 盘', hint: '剩余 126 GB' },
]

function sourcesWith(official: string | undefined, ownKey = '使用其他服务商'): ReadonlyArray<AgentSource> {
  return [
    { id: 'account', label: '星芒账号', detail: '余额 $128.50' },
    ...(official ? [{ id: 'official' as const, label: '官方账号', detail: official }] : []),
    { id: 'own-key', label: '自有 API Key', detail: ownKey },
  ]
}

const installedCommandLine = { group: 'command-line', sourceId: 'account', locationLabel: 'D:\\星芒 AI\\工具', canOpenLocation: true, backupLabel: '最近备份：今天 18:05', canReinstall: true, canUninstall: true } as const
const installedDesktop = { ...installedCommandLine, group: 'desktop', locationLabel: 'C:\\Program Files' } as const

export const agentTools: ReadonlyArray<AgentTool> = [
  { ...installedCommandLine, id: 'deepseek', name: 'DeepSeek Harness', logo: 'deepseek', cover: 'deepseek', status: { kind: 'installed', version: '0.8.2' }, sources: sourcesWith(undefined, 'DeepSeek 开放平台'), models: [{ id: 'v4-pro', label: 'V4 Pro' }, { id: 'v4-flash', label: 'V4 Flash' }], modelId: 'v4-pro' },
  { ...installedCommandLine, id: 'codex', name: 'Codex', canOpenInTerminal: true, logo: 'openai', cover: 'codex', status: { kind: 'installed', version: '1.42.0', updateVersion: '1.43.0' }, sources: sourcesWith('ChatGPT 账号'), models: [{ id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' }, { id: 'gpt-6.2-luna', label: 'GPT-6.2-Luna' }], modelId: 'gpt-6.2-sol' },
  { ...installedCommandLine, id: 'claude', name: 'Claude Code', canOpenInTerminal: true, logo: 'claude-code', cover: 'claude', status: { kind: 'installed', version: '2.9.1' }, sources: sourcesWith('Claude 账号'), models: [{ id: 'opus', label: 'Opus 5.6' }, { id: 'sonnet', label: 'Sonnet 5.6' }], modelId: 'opus' },
  { ...installedCommandLine, id: 'grok', name: 'Grok', logo: 'grok', cover: 'grok', status: { kind: 'installed', version: '0.6.4' }, sources: sourcesWith('xAI 账号') },
  { ...installedCommandLine, id: 'antigravity', name: 'Antigravity', logo: 'antigravity', cover: 'antigravity', status: { kind: 'failed', shortLabel: 'C 盘空间不足', title: 'C 盘空间不足', detail: '安装需要 1.2 GB，C 盘剩余 640 MB。D 盘剩余 126 GB。', retryLabel: '安装到 D 盘' }, sources: sourcesWith('Google 账号') },
  { id: 'deepseek-desktop', name: 'DeepSeek 桌面版', group: 'desktop', logo: 'deepseek', cover: 'deepseek', status: { kind: 'installed', version: '2.7.1' }, sources: [], canUninstall: true },
  { ...installedDesktop, id: 'codex-desktop', name: 'Codex 桌面端', shortName: 'Codex', logo: 'openai', cover: 'codex', status: { kind: 'installed', version: '26.1218' }, sources: sourcesWith('ChatGPT 账号') },
  { ...installedDesktop, id: 'claude-desktop', name: 'Claude Desktop', logo: 'claude', cover: 'claude', status: { kind: 'installed', version: '1.9.3' }, sources: sourcesWith('Claude 账号') },
  { id: 'workbuddy', name: 'WorkBuddy', group: 'desktop', logo: 'workbuddy', status: { kind: 'installed', version: '3.4.0' }, sources: sourcesWith(undefined).slice(0, 1), sourceId: 'account', canReinstall: true, canUninstall: true },
  { ...installedDesktop, id: 'antigravity-desktop', name: 'Antigravity 桌面端', shortName: 'Antigravity', logo: 'antigravity', cover: 'antigravity', status: { kind: 'running', percent: 62, step: 'download' }, sources: sourcesWith('Google 账号') },
]

export const agentMoreTools: ReadonlyArray<MoreTool> = (Object.keys(moreToolCatalog) as MoreToolId[]).map((id) => ({ id, status: { kind: 'not-installed' } }))

export function withStatus<Tool extends { id: string }>(tools: ReadonlyArray<Tool>, id: string, change: Partial<Tool>): ReadonlyArray<Tool> {
  return tools.map((tool) => tool.id === id ? { ...tool, ...change } : tool)
}
