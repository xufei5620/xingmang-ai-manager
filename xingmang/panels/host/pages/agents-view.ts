import type { AgentsSnapshot, AgentToolFailure, AgentToolId, AgentToolSnapshot, AgentToolStatus } from '../../../core/agents-contract'
import type { DesktopPlatform } from '../../app/types'
import { agentChatProvider } from '../../pages/agents/agents-state'
import type { AgentCover, AgentFailure, AgentSource, AgentStatus, AgentTool } from '../../pages/agents/types'
import { describeFailure, describeInstall, installAccountAction, installFailures, toInstallDisk } from '../../pages/first-run/install-copy'
import type { ProviderLogoName } from '../../ui/ProviderLogo'

interface AgentLook {
  readonly name: string
  readonly group: AgentTool['group']
  readonly logo: ProviderLogoName
  readonly cover?: AgentCover
  /** 这家自己的账号叫什么。 */
  readonly official?: string
}

export const agentLooks: Readonly<Record<AgentToolId, AgentLook>> = {
  deepseek: { name: 'DeepSeek', group: 'command-line', logo: 'deepseek', cover: 'deepseek' },
  codex: { name: 'Codex', group: 'command-line', logo: 'openai', cover: 'codex', official: 'ChatGPT 账号' },
  claude: { name: 'Claude Code', group: 'command-line', logo: 'claude-code', cover: 'claude', official: 'Claude 账号' },
  grok: { name: 'Grok', group: 'command-line', logo: 'grok', cover: 'grok', official: 'xAI 账号' },
  antigravity: { name: 'Antigravity', group: 'command-line', logo: 'antigravity', cover: 'antigravity', official: 'Google 账号' },
  'deepseek-desktop': { name: 'DeepSeek 桌面端', group: 'desktop', logo: 'deepseek', cover: 'deepseek' },
  'codex-desktop': { name: 'Codex 桌面端', group: 'desktop', logo: 'openai', cover: 'codex', official: 'ChatGPT 账号' },
  'claude-desktop': { name: 'Claude 桌面端', group: 'desktop', logo: 'claude', cover: 'claude', official: 'Claude 账号' },
  workbuddy: { name: 'WorkBuddy', group: 'desktop', logo: 'workbuddy' },
  'antigravity-desktop': { name: 'Antigravity 桌面端', group: 'desktop', logo: 'antigravity', cover: 'antigravity', official: 'Google 账号' },
}

export function isAgentToolId(id: string): id is AgentToolId {
  return Object.hasOwn(agentLooks, id)
}

/** 首页对话里的这一家，在「AI 智能体」是哪张卡片。 */
export function findAgentToolId(chatProviderId: string): AgentToolId | undefined {
  return Object.keys(agentLooks).filter(isAgentToolId).find((id) => agentLooks[id].group === 'command-line' && agentChatProvider(id) === chatProviderId)
}

/** 认得出原因的，标题、说明、按钮都用首页那一份。 */
function toFailure({ reason, actionHint, networkTimeout, diskSpace, task, installed, shortLabel, title, detail }: AgentToolFailure, platform: DesktopPlatform, credited: boolean): AgentFailure {
  const kept = installed ? { installed } : {}
  if (actionHint) {
    const copy = installAccountAction(actionHint, credited)
    const needsAccount = actionHint === 'sign-in' || !credited
    return { kind: 'failed', shortLabel: copy.title, title: copy.title, detail: copy.detail ?? detail, retryLabel: copy.label, needsAccount: needsAccount || undefined, ...kept }
  }
  if (!reason) return { kind: 'failed', shortLabel, title, detail, retryLabel: '重试', ...kept }
  const copy = reason === 'needs-restart'
    ? describeInstall({ status: 'restart' }, '', platform)
    : describeFailure(reason === 'administrator-required' ? 'administrator' : installFailures[reason], {
      platform, networkTimeout, disk: diskSpace && toInstallDisk(diskSpace), verb: task === 'update' ? '更新' : '安装',
    })
  return {
    kind: 'failed', shortLabel: copy.title, title: copy.title, detail: copy.detail ?? detail,
    retryLabel: copy.actions.find(({ id }) => id === 'install')?.label,
    restartLabel: copy.actions.find(({ id }) => id === 'restart')?.label,
    ...kept,
  }
}

export function toAgentStatus(status: AgentToolStatus, platform: DesktopPlatform, credited = false): AgentStatus {
  switch (status.kind) {
    case 'checking':
    case 'unknown': return { kind: status.kind }
    case 'not-installed': return { kind: 'not-installed', ...(status.interrupted ? { interrupted: true } : {}), ...(status.needsAuthorization ? { needsAuthorization: true } : {}) }
    case 'waiting':
    case 'running': return {
      kind: status.kind,
      percent: status.percent,
      step: status.step,
      updating: status.task === 'update',
      uninstalling: status.task === 'uninstall',
      uncancellable: !status.cancellable,
    }
    case 'failed': return toFailure(status, platform, credited)
    case 'installed': return { kind: 'installed', version: status.version ?? undefined, updateVersion: status.updateVersion ?? undefined }
  }
}

function toSources(tool: AgentToolSnapshot, accountLabel: string): AgentSource[] {
  return tool.sources.map((id) => {
    switch (id) {
      case 'account': return { id, label: accountLabel, detail: '使用账号余额或订阅' }
      case 'official': return { id, label: '官方账号', detail: agentLooks[tool.id].official ?? '在工具中登录' }
      case 'customer-own-credential': return { id: 'own-key', label: '自有 API Key', detail: '使用指定的密钥' }
    }
  })
}

export function toAgentTools(snapshot: AgentsSnapshot, models: Readonly<Partial<Record<AgentToolId, readonly string[]>>>, platform: DesktopPlatform, credited?: (toolId: string) => boolean): AgentTool[] {
  const deepSeekDesktop = snapshot.tools.some(({ id, status }) => id === 'deepseek-desktop' && status.kind === 'installed')
  return snapshot.tools.map((tool) => {
    const { official: _official, ...look } = agentLooks[tool.id]
    // 型号还没读到时先只列现在用的这个；现在用的不在名单里也照样列出来。
    const listed = tool.modelId === null ? [] : [...new Set([tool.modelId, ...models[tool.id] ?? []])]
    return {
      id: tool.id,
      ...look,
      status: toAgentStatus(tool.status, platform, credited?.(tool.id)),
      desktopUnsupported: tool.desktopUnsupported,
      sources: toSources(tool, snapshot.accountLabel),
      sourceNotice: tool.codexDeepSeek ? '正在使用 DeepSeek 开放平台（自己的密钥）' : undefined,
      configIssue: tool.configIssue,
      usesAnotherAccount: tool.usesAnotherAccount,
      sourceId: tool.configIssue ? undefined : tool.source === 'customer-own-credential' ? 'own-key' : tool.source ?? undefined,
      needsRestart: tool.needsRestart,
      models: listed.map((id) => ({ id, label: id })),
      modelId: tool.modelId ?? undefined,
      locationLabel: tool.locationLabel ?? undefined,
      canOpenLocation: tool.canOpenLocation,
      // DeepSeek 的「打开原版」优先用桌面端，不能固定写成「在终端中打开」。
      canOpenInTerminal: look.group === 'command-line' && agentChatProvider(tool.id) !== undefined && tool.id !== 'deepseek',
      opensDesktopApp: tool.id === 'deepseek' && deepSeekDesktop ? true : undefined,
      canReinstall: tool.canReinstall,
      canUninstall: tool.canUninstall,
      updateRequiresUninstall: tool.updateRequiresUninstall,
      uninstallTargetId: tool.uninstallTargetId,
      uninstallExternal: tool.uninstallExternal,
    }
  })
}

/** 还没读到第一份时是检测中，读不到时是未知，卡片上能点重新检测。 */
export function blankSnapshot(kind: 'checking' | 'unknown'): AgentsSnapshot {
  return {
    accountLabel: '当前账号',
    tools: (Object.keys(agentLooks) as AgentToolId[]).map((id) => ({
      id,
      status: { kind },
      sources: [],
      source: null,
      needsRestart: false,
      modelId: null,
      locationLabel: null,
      canOpenLocation: false,
      canReinstall: false,
      canUninstall: false,
    })),
  }
}
