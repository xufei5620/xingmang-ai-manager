import type { CliLaunchResult, CodexDesktopLaunchResult, ExternalClientLaunchProgress, ExternalClientLaunchResult } from '../../../../electron/ipc-contract'
import { spacedName } from './model'

const unverifiedChineseLocale = 'Codex 已打开，中文界面尚未确认生效，请在配置中再次启用。'
const readOnlyWorkspace = '该文件夹为只读，AI 无法修改其中的文件，建议更换文件夹。'

/**
 * 打开成功之后还要提醒用户的那一句。两套结果各带各的：Codex 桌面端是中文界面
 * 没确认生效；各家 CLI 是文件夹写不进去（D17），或者项目文件夹中的设置会盖过当前账号，
 * 两样都有就前后接着说。都没有就返回 null，首页不弹任何东西。测试夹具与旧版主进程可能
 * 什么都不回，一并按「没有」处理。
 */
export function launchWarning(result: CodexDesktopLaunchResult | CliLaunchResult | void | undefined): string | null {
  if (!result) return null
  if ('chineseLocale' in result && result.chineseLocale && result.chineseLocale.status !== 'verified')
    return result.chineseLocale.message || unverifiedChineseLocale
  const readOnly = 'workspaceReadOnly' in result && result.workspaceReadOnly === true ? readOnlyWorkspace : ''
  const override = 'configOverrideNotice' in result && result.configOverrideNotice ? result.configOverrideNotice : ''
  return (readOnly + override) || null
}

/**
 * 主进程在「不建议在此文件夹中打开」那一问里被用户拒了，工具没有启动（全面检测
 * Q39）。只认明说的 declined：测试夹具和旧版主进程什么都不回时仍按「打开了」算。
 */
export function launchDeclined(result: CodexDesktopLaunchResult | CliLaunchResult | void | undefined): boolean {
  return Boolean(result && 'declined' in result && result.declined === true)
}

/**
 * 记录页「继续对话」成功后那句话。用户选了「暂不打开」就什么都不说，
 * 不能再说「已打开」。
 */
export function resumeSessionNotice(result: CliLaunchResult | void | undefined, toolName: string, cwd: string): string | null {
  if (launchDeclined(result)) return null
  // 记录页上点哪条接哪条（0.2.25 S1），不再说「最近的一条」。
  const opened = `已打开${toolName}，在 ${cwd} 中继续这次对话`
  const warning = launchWarning(result)
  return warning ? `${opened}。${warning}` : opened
}

// 这几类任务不拿来说在等谁：另一个工具的「打开」几秒就完；「改用当前账号」「修提醒设置」、
// 配置文件坏了的「立即修复」只改配置、不进安装队列，「打开」根本不等它们，以前却会说成
// 「正在等待 另一个工具 安装完成」。
const notWaitedOn = ['launch:', 'switch:', 'repair-hooks:', 'repair-config:']

// 首页「运行环境」那张卡上的三样：命令行工具跑在它们上面。
const runtimeJobKeys = new Set(['node', 'python', 'git'])

/**
 * 命令行工具（含 Antigravity 命令行）的「打开」在主进程里等的（electron/installation-queue.ts 的
 * resolveInstallationQueueClaims）：它自己正在装、卸的那一次，和正在准备的 Node.js、Python、Git。
 * 别的工具在装不挡它（yoyo 2026-12-04：Codex 桌面端在下载时别的工具都打不开）。
 */
export function cliLaunchWaitsOn(tool: string): (key: string) => boolean {
  return (key) => key === tool || runtimeJobKeys.has(key)
}

/** Codex 桌面端、Antigravity 桌面端、三个桌面客户端的「打开」只等这一家自己正在装的那一次。 */
export function desktopLaunchWaitsOn(tool: string): (key: string) => boolean {
  return (key) => key === tool
}

/**
 * 「打开」前面还有别的任务没做完时，只能等它做完，装一个工具最长要十几分钟。工具行以前只写
 * 「正在打开工具」，用户以为卡死了（全面检测 Q15）。这里挑出真挡着它（waitsOn）、还在跑的那一项，
 * 说清在等谁；前面没人挡时说 idle（桌面客户端那几家见 clientLaunchWaitLabel）。
 */
export function launchWaitLabel(
  jobs: Record<string, { label: string }>,
  nameOf: (key: string) => string | undefined,
  waitsOn: (key: string) => boolean,
  idle = '正在打开工具',
): string {
  const ahead = Object.entries(jobs).find(([key]) => waitsOn(key) && !notWaitedOn.some((prefix) => key.startsWith(prefix)))
  if (!ahead) return idle
  const [key, job] = ahead
  // Git 不在工具表里，和 Node.js、Python 一样摆在首页「运行环境」那张卡上。
  if (runtimeJobKeys.has(key)) return '正在等待运行环境准备完成，完成后将立即打开'
  const action = /卸载/.test(job.label) ? '卸载' : '安装'
  return `正在等待 ${nameOf(key) ?? '另一个工具'} ${action}完成，完成后将立即打开`
}

/**
 * WorkBuddy、Claude Desktop、OpenCode 的「打开」不排那条队（I11 的登记例外），只等这一家
 * 自己正在装的那一次。以前装着 Claude Code 点 Claude Desktop 要等它装完，首页别的「打开」
 * 也跟着灰掉（yoyo 2026-10-16 真机）。别家在装时照常写「正在打开客户端」，不说在等谁。
 */
export function clientLaunchWaitLabel(
  jobs: Record<string, { label: string }>,
  client: string,
  nameOf: (key: string) => string | undefined,
): string {
  return launchWaitLabel(jobs, nameOf, desktopLaunchWaitsOn(client), '正在打开客户端')
}

/**
 * 点了「打开」Claude Desktop、真正打开之前，Windows 上星芒先从国内 npm 镜像替它放好聊天要用的 Claude Code
 * 程序（electron/claude-desktop-code-seed.ts），要下一百多 MB。这段时间工具行不再只写「正在打开客户端」，
 * 免得以为卡死了。字是 yoyo 2026-11-04 回「放程序字改」批的；不知道包多大、已经在解包时不写百分比。
 */
export function clientLaunchProgressLabel(event: ExternalClientLaunchProgress): string {
  const percent = event.percent === null ? '' : `（${event.percent}%）`
  return `正在为 Claude Desktop 准备聊天所需程序${percent}，完成后将立即打开`
}

/**
 * 桌面客户端打开以后还要提醒的那一句。现在只有 Windows 上星芒是右键「以管理员身份运行」时打开 Claude Desktop：
 * 星芒有意不往它的文件夹里放程序（electron/claude-desktop-code-seed.ts 的 not-same-user），客户不知道就只看到
 * Claude 一直转圈。字是 yoyo 2026-11-19 回「提示改」批的。测试夹具和旧版主进程什么都不回时按「没有」处理。
 */
export function externalLaunchWarning(result: ExternalClientLaunchResult | void | undefined): string | null {
  if (result?.preparationSkipped === 'elevated')
    return '星芒当前以管理员身份运行，无法为 Claude Desktop 准备程序。请关闭星芒后直接双击打开，再点击「打开」。'
  return null
}

// Git 不在工具表里，和 Node.js、Python 一样挂在首页「运行环境」那张卡上，名字只能在这里给。
const runtimeNames: Record<string, string> = { node: 'Node.js', python: 'Python', git: 'Git' }

/**
 * 退出登录确认框在「已配置的工具将保留。」后面补的那句（#1097 第 2 部分）。退出不打断
 * 正在装、卸的工具，装完也不会再替原来的账号写密钥（第 1 部分），说一句免得以为装了一半
 * 的会被丢掉。「打开」「改用当前账号」这类几秒就完的不算；都没有时回空串，确认框照旧只有
 * 原来那句（v4 交接包定的）。
 */
export function logoutJobsNote(
  jobs: Record<string, { kind?: 'uninstall' }>,
  nameOf: (key: string) => string | undefined,
): string {
  const installing: string[] = []
  const uninstalling: string[] = []
  for (const [key, job] of Object.entries(jobs)) {
    if (notWaitedOn.some((prefix) => key.startsWith(prefix))) continue
    const name = runtimeNames[key] ?? nameOf(key)
    if (!name) continue
    if (job.kind === 'uninstall') uninstalling.push(name)
    else installing.push(name)
  }
  const installNote = installing.length ? `正在安装的 ${spacedName(installing.join('、'))}将继续完成安装。` : ''
  const uninstallNote = uninstalling.length ? `正在卸载的 ${spacedName(uninstalling.join('、'))}将继续完成卸载。` : ''
  return installNote + uninstallNote
}
