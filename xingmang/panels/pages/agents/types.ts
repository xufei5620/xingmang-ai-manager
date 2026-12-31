import type { AgentsSnapshot } from '../../../core/agents-contract'
import type { InstallDownloadIssue } from '../../../core/first-run-contract'
import type { DesktopPlatform } from '../../app/types'
import type { ProviderLogoName } from '../../ui/ProviderLogo'

/** 封面图的编号，图在 `assets/agents/`。 */
export type AgentCover = 'deepseek' | 'codex' | 'claude' | 'grok' | 'antigravity'

export type InstallStep = 'runtime' | 'download' | 'install' | 'configure' | 'cancelling' | 'official-download'

export interface AgentProgress {
  kind: 'waiting' | 'running'
  /** 主程序报不出百分比时传 null，界面只写走到哪一步，不编数字。 */
  percent: number | null
  step: InstallStep
  /** 已经装好，正在换成新版本。 */
  updating?: boolean
  /** 正在卸载，没有安装那几步。 */
  uninstalling?: boolean
  /** 已经交给系统安装程序，停不下来了，这时不给取消。 */
  uncancellable?: boolean
}

export interface AgentFailure {
  kind: 'failed'
  downloadIssue?: InstallDownloadIssue
  /** 卡片上那几个字，例如“C 盘空间不足”。 */
  shortLabel: string
  title: string
  detail: string
  /** 再点一次会做什么，例如“重试”“安装到 D 盘”。再点也没用的（要先重启电脑）不给，不摆按钮。 */
  retryLabel?: string
  /** 按钮先去登录或充值，尚不会重试更新。 */
  needsAccount?: true
  /** 要先重启电脑才能用的给它，按钮点了去重启电脑。 */
  restartLabel?: string
  /** 更新或重新安装没成，原来那份还在，照样能打开。不给就是没装上。 */
  installed?: boolean
}

export interface AgentInstalled {
  kind: 'installed'
  /** 读不出版本时不给。 */
  version?: string
  /** 有新版本时给它的版本号。 */
  updateVersion?: string
}

export type AgentStatus =
  | { kind: 'checking' }
  /** 没检测出来，不等于没装，所以不给安装按钮。 */
  | { kind: 'unknown' }
  /** interrupted：上次退出软件时还没装完。needsAuthorization：等客户同意 Windows 授权。 */
  | { kind: 'not-installed'; interrupted?: boolean; needsAuthorization?: boolean }
  | AgentProgress
  | AgentFailure
  | AgentInstalled

export type AgentSourceId = 'account' | 'official' | 'own-key'

export interface AgentSource {
  id: AgentSourceId
  label: string
  detail: string
}

export interface AgentChoice {
  id: string
  label: string
  hint?: string
}

export interface AgentTool {
  id: string
  name: string
  /** 桌面应用一排里用的短名字，不写就是 `name`。 */
  shortName?: string
  group: 'command-line' | 'desktop'
  logo: ProviderLogoName
  /** 没有封面的（WorkBuddy）详情顶上是一块素色。 */
  cover?: AgentCover
  status: AgentStatus
  /** 这台电脑没有对应的桌面端，改为引导客户使用命令行版。 */
  readonly desktopUnsupported?: true
  /** 能选的账号来源。只有一种时只写出来，不给选。 */
  sources: ReadonlyArray<AgentSource>
  /** 现在用的是哪一种。认不出来时不给，一个都不亮。 */
  sourceId?: AgentSourceId
  /** 已识别但不能在本页选择的来源，只显示说明。 */
  sourceNotice?: string
  configIssue?: 'broken' | 'incomplete'
  /** 只认主程序核实的结果，来源为空不代表另一个账号。 */
  usesAnotherAccount?: true
  /** 改过来源、而工具还开着：重新打开才生效。 */
  needsRestart?: boolean
  models?: ReadonlyArray<AgentChoice>
  modelId?: string
  /** 给客户看的安装位置。能不能打开文件夹由 `canOpenLocation` 定。 */
  locationLabel?: string
  canOpenLocation?: boolean
  /** 例如“最近备份：今天 18:05”。没有备份就不给，不显示这一行。 */
  backupLabel?: string
  /** 支持首页对话，也有独立终端的工具，详情里保留「在终端中打开」。 */
  canOpenInTerminal?: boolean
  canReinstall?: boolean
  canUninstall?: boolean
  /** 本次更新（包括失败后的重试）要先卸掉检测到的这一份。 */
  updateRequiresUninstall?: true
  uninstallTargetId?: string
  uninstallExternal?: boolean
}

export interface MoreTool {
  id: MoreToolId
  status: AgentStatus
}

export type MoreToolId = keyof typeof import('./more-tools').moreToolCatalog

export interface AgentsPageProps {
  platform: DesktopPlatform
  tools: ReadonlyArray<AgentTool>
  /** 自己有账号、不走星芒余额的那些。没接好就传空的，整段不显示。 */
  moreTools: ReadonlyArray<MoreTool>
  /** 开着详情的那一个，不给就是没开。 */
  openToolId?: string
  /** 列表没读到时仍保留当前型号和上次读到的选项。 */
  modelListError?: { message: string; retry(): void }
  /** 从首页点「去安装」过来的是哪一个：翻到它的卡片，停在那颗按钮上。 */
  arrivedToolId?: string
  /** 能选装到哪个盘时才给；主程序先挑好剩余空间最大的那个。 */
  drives?: ReadonlyArray<AgentChoice>
  driveId?: string
  onOpenTool(id: string | undefined): void
  onInstall(id: string): void
  onInstallAll(ids: ReadonlyArray<string>): void
  onRetry(id: string): void
  onCancel(id: string): void
  onUpdate(id: string, targetId?: string): void
  onReinstall(id: string): void
  onUninstall(id: string, targetId?: string): void
  onLaunch(id: string, destination: 'home' | 'original'): void
  onOpenInTerminal(id: string): void
  onRestart(id: string): void
  /** 软件不能替客户重启电脑时不给，按钮就不显示。 */
  onRestartComputer?(): void
  onRecheck(id: string): void
  switchingAccountIds?: ReadonlySet<string>
  imageSkillAccount?: AgentsSnapshot['imageSkillAccount']
  onSwitchImageSkill?(): void
  onSourceChange(id: string, source: Exclude<AgentSourceId, 'own-key'>, options?: { onlyIfAnotherAccount: true }): void
  /** 去填自有 API Key，填过的是去换一把。在 `OwnKeyDialog` 里填，这一页不经手密钥。 */
  onEnterOwnKey(id: string): void
  onModelChange(id: string, modelId: string): void
  onDriveChange(driveId: string): void
  onOpenLocation(id: string): void
  onShowBackups(id: string): void
  onSupport(id: string): void
  onCheckNetwork?(): void
}
