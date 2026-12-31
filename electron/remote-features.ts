// @renderer-importable: bundled into the renderer, so no Node or Electron here or in what it value-imports (I6).
import type { ActiveProviderId } from './catalog'
import type { ActiveExternalToolId } from './external-client-contract'

/**
 * 远程开关的第二批（商业级差距 G04，在线热更新方案路线 A）：状态文件的 featuresOff 里写上某个功能，
 * 认这一项的客户端就把它关掉，不用发版。第一批是已知问题提示和充值方式开关（service-status.ts）。
 *
 * 只能关、不能开：名单写死在这里，状态文件只能从里面挑几样关掉，挑不出程序里没有的东西，也打不开
 * 任何本来没开的能力（这份文件没有签名，被人改了最坏也只是关掉几样功能）。要加一样能关的，先发一版。
 * 下架的工具不在名单上（OpenCode 2026-12-06 下架）：星芒已经不装不开它，状态文件里还写着也认不出、不理。
 *
 * 零依赖：渲染层照这里的说法认出「这个功能暂时停用了」（operation-error.ts），主进程照这里拼话。
 */
export const remoteFeatureTools = ['claude', 'codex', 'grok', 'codexDesktop', 'claudeDesktop', 'workbuddy', 'antigravityCli', 'antigravityDesktop'] as const satisfies readonly (ActiveProviderId | 'codexDesktop' | ActiveExternalToolId | 'antigravityCli' | 'antigravityDesktop')[]
export type RemoteFeatureTool = typeof remoteFeatureTools[number]

/**
 * - video-studio：视频剪辑页（写分镜、出片段）。已经交出去的片段照常取回，那是付过钱的。
 * - codex-remote：手机遥控 Codex。开着的渠道当场停掉。
 * - mac-idle-install：Mac 上趁电脑闲着自己装更新（update-install-prompt.ts）。退出时、下次打开时照常装。
 * - tray-release：缩到托盘久了关掉界面省内存（renderer-release.ts）。
 * - acceleration：网络加速的新连接（加速页、托盘、打开桌面端时替他连的那次）。连着的照常用、照常能断。
 * - codex-desktop-chinese：打开 Codex 桌面端时的中文补丁（Windows 上经调试端口打的那个）。
 * - claude-desktop-code-seed：打开 Claude Desktop 前替它放好 Claude Code 程序（Windows 从 npm 镜像，Mac 从星芒的
 *   下载站）。关掉就照常打开，让它自己去官网下（客户看不到任何话）。
 * - claude-desktop-workspace-seed：装好 Claude Desktop、开机、从星芒打开它时，从下载站替它放好 Cowork 工作区
 *   （约 1.3 GB）和工作区里那份 Linux 版 Claude Code。关掉就不放，让它自己去官网下（客户看不到任何话）。
 * - install:工具 / launch:工具：某个工具的安装和更新、从星芒打开它。Antigravity 的命令行和桌面端各算一个工具
 *   （antigravityCli、antigravityDesktop）：谷歌那边自动更新快，哪一样被它改坏了可以单独关。
 * - mail-digest：每日邮件汇报。关掉就不连邮箱、不整理、不起草不翻译，正在整理的停下；以前的汇报照看，邮箱照断。
 * - deepseek-models：星芒自己发给 DeepSeek 的（首页、分工、群聊、自动任务、Bot、邮件）。关掉就当账号没有 DeepSeek：
 *   默认换成别的 AI，新客户也不替他装 DeepSeek；以前的对话照看。站上 DeepSeek 还没配好、出了事时用，不用发版。
 * - orca-workbench / canvas-runtime / computer-use / speech-local / remote-control：1.0 融合能力远端停用开关。
 */
export const remoteFeatureIds = [
  'video-studio',
  'codex-remote',
  'mac-idle-install',
  'tray-release',
  'acceleration',
  'codex-desktop-chinese',
  'claude-desktop-code-seed',
  'claude-desktop-workspace-seed',
  'orca-workbench',
  'canvas-runtime',
  'computer-use',
  'speech-local',
  'remote-control',
  'mail-digest',
  'deepseek-models',
  ...remoteFeatureTools.map((tool) => `install:${tool}` as const),
  ...remoteFeatureTools.map((tool) => `launch:${tool}` as const),
] as const

export type RemoteFeatureId = typeof remoteFeatureIds[number]

/** 状态文件里写的名字认成哪一样：不分大小写（install:codexdesktop 也算），认不出给 null。 */
export function resolveRemoteFeatureId(value: unknown): RemoteFeatureId | null {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return remoteFeatureIds.find((id) => id.toLowerCase() === name) ?? null
}

/** 每句停用的话都带着这半句：渲染层靠它认出是开关关的，不是真出了错（operation-error.ts）。 */
export const remoteFeatureOffMarker = '修复后将自动恢复'

// Electron 只把 `${name}: ${message}` 交过 IPC，名字是唯一原样过去的字段（external-url-blocked.ts 同理）；
// 渲染层的 rawErrorMessage 会把它剥掉，上屏的只有那句话。
export const remoteFeatureOffErrorName = 'RemoteFeatureOffError'

export class RemoteFeatureOffError extends Error {
  constructor(message: string) {
    super(message)
    this.name = remoteFeatureOffErrorName
  }
}

export function isRemoteFeatureOffMessage(message: string): boolean {
  return message.includes(remoteFeatureOffMarker)
}

// 名字以字母、数字结尾时跟「的」之间空一格：Codex CLI 的、Codex 桌面端的。
function possessive(name: string): string {
  return /[A-Za-z0-9]$/.test(name) ? `${name} 的` : `${name}的`
}

// 客户看得到的这几句是 yoyo 2026-10-28 回「停用改」批的，正式口吻那版 11-23 随正式化补漏 2 一起请他确认；改字要先问他。
export const videoStudioOffMessage = `视频剪辑已暂时停用，${remoteFeatureOffMarker}。`
export const codexRemoteOffMessage = `遥控已暂时停用，${remoteFeatureOffMarker}。`
export const accelerationOffMessage = `网络加速已暂时停用，${remoteFeatureOffMarker}。`
export const codexDesktopChineseOffMessage = `Codex 已打开，中文界面已暂时停用，本次使用英文界面，${remoteFeatureOffMarker}。`

export const deepSeekOffMessage = 'DeepSeek 已暂时停用，请先用别的 AI。'
export const mailDigestOffMessage = `邮件汇报已暂时停用，${remoteFeatureOffMarker}。`

export function toolInstallOffMessage(toolName: string): string {
  return `${possessive(toolName)}安装和更新已暂时停用，${remoteFeatureOffMarker}。`
}

export function toolLaunchOffMessage(toolName: string): string {
  return `暂时无法从星芒打开 ${toolName}，${remoteFeatureOffMarker}。`
}
