// 不要改这里。这一份抄自 xingmang/core/agents-contract.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { UiResult, UiUnsubscribe } from './common'
import type { FirstRunDiskSpace, FirstRunInstallFailureKind, InstallDownloadIssue } from './first-run-contract'

/** AI 智能体页的工具。命令行和桌面端各算一个。 */
export const AGENT_TOOL_IDS = [
  'deepseek',
  'codex',
  'claude',
  'grok',
  'antigravity',
  'deepseek-desktop',
  'codex-desktop',
  'claude-desktop',
  'workbuddy',
  'antigravity-desktop',
] as const

export type AgentToolId = (typeof AGENT_TOOL_IDS)[number]

/** 能从一条对话里打开的原版。页面按这张表挑，入口按这张表收，两边不会对不上。 */
export const CONVERSATION_TOOL_IDS = ['codex-desktop', 'codex', 'claude', 'deepseek-desktop', 'deepseek'] as const satisfies readonly AgentToolId[]
export type ConversationToolId = (typeof CONVERSATION_TOOL_IDS)[number]

export type AgentInstallStep = 'runtime' | 'download' | 'install' | 'configure' | 'cancelling' | 'official-download'

export interface AgentToolProgress {
  readonly kind: 'waiting' | 'running'
  readonly task: 'install' | 'update' | 'uninstall'
  readonly step: AgentInstallStep
  /** 报不出百分比时是 null，不编数字。 */
  readonly percent: number | null
  /** 已经交给系统安装程序，或者这个工具本来就停不下来。 */
  readonly cancellable: boolean
}

/**
 * 跟首页同一套原因，字由界面那一处出，两页是同一句话、同样的按钮。
 * needs-restart：重启电脑以前再装也没用。administrator-required：这个电脑账号自己授不了权。
 */
export type AgentInstallFailureReason = Exclude<FirstRunInstallFailureKind, 'unknown'> | 'administrator-required' | 'needs-restart'

export interface AgentToolFailure {
  readonly kind: 'failed'
  /** 失败的是哪一件，“重试”就再做这一件。 */
  readonly task: 'install' | 'update'
  /** 原来那份还在，照样能打开。 */
  readonly installed?: true
  /** 认不出是哪一类时不给，用下面三句。 */
  readonly reason?: AgentInstallFailureReason
  readonly downloadIssue?: InstallDownloadIssue
  /** 安装被账号条件拦下时，两页都先去解决同一件事。 */
  readonly actionHint?: 'sign-in' | 'topup'
  /** 首页重试已判明是网络超时。不能只凭 network 把它写成连接中断。 */
  readonly networkTimeout?: true
  /** 只在空间不足、现在也确实不够时给。 */
  readonly diskSpace?: FirstRunDiskSpace
  readonly shortLabel: string
  readonly title: string
  readonly detail: string
}

export type AgentToolStatus =
  | { readonly kind: 'checking' }
  /** 没检测出来，不等于没装。 */
  | { readonly kind: 'unknown' }
  /** interrupted：上次退出软件时还没装完，这次还没再装过。needsAuthorization：首页要装它，等客户同意 Windows 授权。 */
  | { readonly kind: 'not-installed'; readonly interrupted?: true; readonly needsAuthorization?: true }
  | AgentToolProgress
  | AgentToolFailure
  | {
      readonly kind: 'installed'
      readonly version: string | null
      readonly updateVersion: string | null
    }

/** 星芒账号、这家自己的官方账号，或者客户自己填的密钥。说不准是哪一种时是 null，不替他改。 */
export type AgentSourceId = 'account' | 'official' | 'customer-own-credential'

export interface AgentToolSnapshot {
  readonly id: AgentToolId
  /** 这台电脑没有适配的桌面端，仍可用对应的命令行版。 */
  readonly desktopUnsupported?: true
  readonly status: AgentToolStatus
  readonly sources: readonly AgentSourceId[]
  readonly source: AgentSourceId | null
  /** 只报主进程已核实的结果，不给界面另一账号的身份。 */
  readonly usesAnotherAccount?: true
  /** 旧版 Codex 已有的来源，只读展示，不能用 setSource 选回。 */
  readonly codexDeepSeek?: true
  /** 仅提示客户重新选择来源，不传文件内容。 */
  readonly configIssue?: 'broken' | 'incomplete'
  /** 改过来源或型号时工具还开着，重新打开才生效。 */
  readonly needsRestart: boolean
  /** 当前型号；这里改不了的工具是 null。 */
  readonly modelId: string | null
  /** 安装位置，用户文件夹已经换成代号，不是完整路径。 */
  readonly locationLabel: string | null
  readonly canOpenLocation: boolean
  readonly canReinstall: boolean
  readonly canUninstall: boolean
  /** 此次更新（包括重试）必须先让客户确认要移除的那一份。 */
  readonly updateRequiresUninstall?: true
  /** 这次检测到的命令行安装。确认卸载时原样交回，不收界面传来的路径。 */
  readonly uninstallTargetId?: string
  /** 外部安装须由客户单独确认。 */
  readonly uninstallExternal?: boolean
}

export interface AgentsSnapshot {
  /** 界面上怎么称呼现在登录的这种账号。 */
  readonly accountLabel: string
  readonly tools: readonly AgentToolSnapshot[]
  /** 各工具共享一份画图技能，只报状态，不提供原账号或配置。 */
  readonly imageSkillAccount?: 'another' | 'paused' | 'unverified' | 'unreadable' | 'switching'
}

export type AgentsErrorCode =
  | 'TOOL_BUSY'
  | 'NOT_SUPPORTED'
  | 'NOT_CANCELLABLE'
  | 'CREDENTIAL_NOT_SAVED'
  | 'READ_FAILED'

export interface AgentToolInput {
  readonly toolId: AgentToolId
}

export interface AgentUninstallInput extends AgentToolInput {
  readonly targetId?: string
}

export interface AgentLaunchInput extends AgentToolInput {
  /** 仅 Codex、Claude Code、DeepSeek 命令行版和 Codex 桌面端，DeepSeek 桌面端只管打开。由主进程按当前账号和对话查项目，不收路径。 */
  readonly conversationId?: string
}

export interface AgentInstallInput {
  readonly toolIds: readonly AgentToolId[]
}

export interface AgentSetSourceInput extends AgentToolInput {
  /** 自己填的密钥走 `saveOwnKey`，不在这里选。 */
  readonly source: Exclude<AgentSourceId, 'customer-own-credential'>
  /** 卡片的快捷切换只适用于仍在用另一账号的工具。 */
  readonly onlyIfAnotherAccount?: true
}

export interface AgentSaveOwnKeyInput extends AgentToolInput {
  /** 只进不出，见 `saveOwnKey`。 */
  readonly ownApiKey: string
}

export interface AgentSetModelInput extends AgentToolInput {
  readonly modelId: string
}

export interface AgentsAccepted {
  readonly accepted: true
  /** 当前设置已生效，不会再发变更结果。 */
  readonly noChange?: true
  /** 保存后旧窗口可能仍在使用之前的设置，仅含固定的退出指引。 */
  readonly restartHint?: string
}

export type AgentsDomainEvent =
  | {
      readonly type: 'snapshot-changed'
      readonly sessionRevision: number
      readonly snapshot: AgentsSnapshot
    }
  /** 客户取消打开时只结束等待，不显示提示。 */
  | {
      readonly type: 'launch-cancelled'
      readonly sessionRevision: number
      readonly toolId: AgentToolId
      readonly conversationId?: string
    }
  /** 客户在确认框里取消了更改，只结束等待，不显示提示。 */
  | {
      readonly type: 'change-cancelled'
      readonly sessionRevision: number
      readonly toolId: AgentToolId
    }
  /** 做完了、没做成，或者要客户自己动手的一句话。 */
  | {
      readonly type: 'notice'
      readonly sessionRevision: number
      readonly toolId: AgentToolId
      /** 打开结果要能跟着切页；设置变更的自检结果和退出指引要完整显示。 */
      readonly action?: 'launch' | 'change'
      /** 打开成功但有账号、工作目录或退出提醒，需要保留这条消息。 */
      readonly warning?: true
      /** 只在从已有对话打开原版时带上，跟发起的那次匹配。 */
      readonly conversationId?: string
      readonly tone: 'success' | 'problem'
      readonly message: string
      /** 跟自检结果分开显示，避免长提示把余额或额度说明挤掉。 */
      readonly restartHint?: string
    }

/**
 * AI 智能体页。装、更新、卸载、切换、打开都先回“开始了”，进度走 `snapshot-changed`，结果走 `notice`。
 * 工具编号只能从上方列表中选，路径、命令都不经过这里。密钥只有 `saveOwnKey` 收，只进不出：任何返回内容和事件里都没有。
 */
export interface AgentsDomainService {
  /** 手上现有的情况，马上就回；还没检测完的那几个是 `checking`。 */
  getSnapshot(): Promise<UiResult<AgentsSnapshot, AgentsErrorCode>>
  /** 重新看一遍装没装、有没有新版本。针对刚卸载且结果不明的工具，只复查安装。 */
  recheck(input?: AgentToolInput): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  install(input: AgentInstallInput): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  cancelInstall(input: AgentToolInput): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  update(input: AgentUninstallInput): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  reinstall(input: AgentToolInput): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  /** 只卸程序，工具的配置和历史对话留在本机。 */
  uninstall(input: AgentUninstallInput): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  /** 从对话打开时跟随它的项目。没有指定项目时，桌面端交给系统打开，命令行版在选定的项目文件夹里打开。 */
  launch(input: AgentLaunchInput): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  /** 换之前先备份，换不成退回原样。 */
  setSource(input: AgentSetSourceInput): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  /** 只切换共用的画图技能。主进程核对当前账号并写完后才返回。 */
  switchImageSkillAccount(): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  /**
   * 客户自己填的密钥。先核对能不能用，再写进这个工具的配置；写不成，原来的设置不动。
   * 填过的只能再填一把新的，看不到原来那把。等做完才回，填错了界面留在原处改。
   */
  saveOwnKey(input: AgentSaveOwnKeyInput): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  /** 当前账号能给这个工具用的型号。 */
  listModels(input: AgentToolInput): Promise<UiResult<readonly string[], AgentsErrorCode>>
  setModel(input: AgentSetModelInput): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  openLocation(input: AgentToolInput): Promise<UiResult<AgentsAccepted, AgentsErrorCode>>
  subscribe(listener: (event: AgentsDomainEvent) => void): UiUnsubscribe
}
