import { moreToolCatalog } from './more-tools'
import type { AgentStatus, AgentTool, InstallStep, MoreTool } from './types'

/** 桌面端和命令行两张卡都能回到 Codex 对话，真正发消息时由首页判断是否还要装命令行。 */
export function agentChatProvider(id: string): string | undefined {
  switch (id) {
    case 'deepseek': return 'dsh'
    case 'codex-desktop':
    case 'codex': return 'codex'
    case 'claude': return 'claude'
  }
}

export const deepSeekInstalled = '已装好，可以在星芒里用，也可以打开原版'
export const deepSeekDesktopNotice = 'DeepSeek 目前提供的是候选版'

/** 首页用提供商编号，智能体页用工具编号。安装前的可用空间门槛与装好后的大小不同。 */
export function installSpaceHint(id?: string): string | undefined {
  if (id === 'deepseek' || id === 'dsh') return '安装需要至少 1 GB 可用空间'
}

export const installSteps: ReadonlyArray<{ id: InstallStep; label: string }> = [
  { id: 'runtime', label: '准备运行环境' },
  { id: 'download', label: '下载' },
  { id: 'install', label: '安装' },
  { id: 'configure', label: '配置 API Key' },
]

/** DeepSeek 桌面端和更多工具用各家自己的账号，没有“配置 API Key”这一步。 */
export function installStepsFor(ownAccount: boolean): typeof installSteps {
  return ownAccount ? installSteps.filter(({ id }) => id !== 'configure') : installSteps
}

/** 中文名字后面直接接字，英文名字后面空一格。 */
export function spaceAfter(name: string): string {
  return /[a-z\d]$/i.test(name) ? `${name} ` : name
}

export function isBusy(status: AgentStatus): status is Extract<AgentStatus, { kind: 'waiting' | 'running' }> {
  return status.kind === 'waiting' || status.kind === 'running'
}

/** 后台检测会刷新同一张卡片，不能把对上一份安装的确认沿用到新的一份。 */
function sameInstallation(selected: AgentTool, current: AgentTool): boolean {
  return !current.desktopUnsupported && selected.id === current.id && selected.uninstallTargetId === current.uninstallTargetId
    && selected.uninstallExternal === current.uninstallExternal && selected.locationLabel === current.locationLabel
}

export function sameUninstallTarget(selected: AgentTool, current: AgentTool): boolean {
  return current.status.kind === 'installed' && current.canUninstall === true && sameInstallation(selected, current)
}

/** 更新失败时不能单独卸载，但重试仍可能需要先卸。同一张卡上切回普通更新时也要撤销确认。 */
export function sameUpdateTarget(selected: AgentTool, current: AgentTool): boolean {
  if (!selected.updateRequiresUninstall || !current.updateRequiresUninstall || !sameInstallation(selected, current)) return false
  const { status } = current
  if (status.kind === 'installed' && selected.status.kind === 'installed') {
    return !!status.updateVersion && status.updateVersion === selected.status.updateVersion && status.version === selected.status.version
  }
  return status.kind === 'failed' && selected.status.kind === 'failed' && !status.needsAccount
    && !!status.retryLabel && status.retryLabel === selected.status.retryLabel && status.installed === selected.status.installed
}

export function updateTargetId(tool: AgentTool): string | undefined {
  const { locationLabel, uninstallTargetId, uninstallExternal } = tool
  return tool.updateRequiresUninstall && locationLabel?.trim() && typeof uninstallExternal === 'boolean'
    && uninstallTargetId && /^[0-9a-f]{64}$/.test(uninstallTargetId) ? uninstallTargetId : undefined
}

function withPercent(text: string, percent: number | null): string {
  return percent === null ? text : `${text} ${percent}%`
}

/** 进度条旁边那几个字。报不出百分比的那几步只写正在做什么。 */
export function describeProgress(status: Extract<AgentStatus, { kind: 'waiting' | 'running' }>): string {
  if (status.uninstalling) return status.kind === 'waiting' ? '等待卸载' : '正在卸载'
  if (status.kind === 'waiting') return status.updating ? '等待更新' : '等待安装'
  if (status.step === 'cancelling') return '已取消，正在等待系统安装结束'
  if (status.uncancellable && !status.updating) {
    if (status.step === 'install') return '正在安装，请稍等'
    if (status.step === 'configure') return '正在配置 API Key，请稍等'
  }
  if (status.step === 'official-download') return withPercent('正在从官网下载', status.percent)
  if (status.updating) return withPercent('正在更新', status.percent)
  return withPercent(`正在${installSteps.find(({ id }) => id === status.step)?.label ?? '安装'}`, status.percent)
}

/** 给读屏软件念的：换了步骤才变，百分比一直在动，不念。 */
export function announceProgress(tools: ReadonlyArray<Pick<AgentTool, 'name' | 'status'>>): string {
  return tools.flatMap(({ name, status }) => (isBusy(status) ? [`${spaceAfter(name)}${describeProgress({ ...status, percent: null })}`] : [])).join('，')
}

/** 详情标题下面那一行。 */
export function describeStatus(status: AgentStatus): string {
  switch (status.kind) {
    case 'checking': return '正在检测'
    case 'unknown': return '未能检测安装状态'
    case 'not-installed': return status.needsAuthorization ? '需要 Windows 授权' : status.interrupted ? '上次没装完' : '未安装'
    case 'failed': return status.installed ? '已安装' : '未安装'
    case 'waiting':
    case 'running': return status.uninstalling ? describeProgress(status) : status.updating ? '正在更新' : '正在安装'
    case 'installed': {
      const version = status.version ? `版本 ${status.version}` : '已安装'
      return status.updateVersion ? `${version}，${status.updateVersion} 可更新` : version
    }
  }
}

// 旧版提示和工具官网仍会出现这些名字。按卡片编号匹配，避免搜命令行时也选中同名桌面端。
const toolAliases = new Map<string, readonly string[]>([
  ['deepseek', ['DeepSeek Harness']],
  ['codex', ['Codex CLI', 'Codex 命令行版']],
  ['claude', ['Claude CLI', 'Claude 命令行版', 'Claude Code CLI', 'Claude Code 命令行版']],
  ['grok', ['Grok CLI', 'Grok 命令行版']],
  ['antigravity', ['Antigravity CLI', 'Antigravity 命令行版']],
  ['deepseek-desktop', ['DeepSeek Desktop', 'DeepSeek 桌面版']],
  ['codex-desktop', ['Codex Desktop', 'Codex 桌面版']],
  ['claude-desktop', ['Claude Desktop', 'Claude 桌面版']],
  ['antigravity-desktop', ['Antigravity Desktop', 'Antigravity 桌面版']],
])

function searchText(text: string): string {
  return text.replace(/\s+/g, '').toLowerCase()
}

export function filterTools(tools: ReadonlyArray<AgentTool>, query: string): ReadonlyArray<AgentTool> {
  const keyword = searchText(query)
  return tools.filter(({ id, name }) => searchText(name).includes(keyword)
    || toolAliases.get(id)?.some((alias) => searchText(alias).includes(keyword)))
}

export function filterMoreTools(tools: ReadonlyArray<MoreTool>, query: string): ReadonlyArray<MoreTool> {
  const keyword = searchText(query)
  return tools.filter(({ id }) => searchText(moreToolCatalog[id].name).includes(keyword))
}

/** 停在半路的：上次没装完，或者等客户同意授权。卡片上要写出来，按钮写“继续安装”。 */
export function isPaused(status: AgentStatus): boolean {
  return status.kind === 'not-installed' && (status.interrupted === true || status.needsAuthorization === true)
}

export function installLabel(status: AgentStatus): string {
  return isPaused(status) ? '继续安装' : '安装'
}

/** 只检测客户装好的程序，不提供下载。 */
export function requiresManualInstall(id: string): boolean {
  return id === 'workbuddy'
}

/** DeepSeek 桌面端是候选版，只有客户单独点它才装。未检测出来、更新失败但原版还在的也不批量装。 */
export function missingToolIds(tools: ReadonlyArray<AgentTool>): ReadonlyArray<string> {
  return tools.filter(({ id, status, updateRequiresUninstall }) => !updateRequiresUninstall && id !== 'deepseek-desktop' && !requiresManualInstall(id)
    && (status.kind === 'not-installed' || (status.kind === 'failed' && !status.installed))).map(({ id }) => id)
}
