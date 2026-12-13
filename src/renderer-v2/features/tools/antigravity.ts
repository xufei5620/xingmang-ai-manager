import type { AntigravityInstallResult, AntigravityProgress, AntigravityStatus, AntigravityTarget } from '../../../../electron/ipc-contract'
import { installationQueueWaitingMessage } from '../../../../electron/installation-queue-copy'
import { redactSecretPatterns } from '../../../../electron/redaction-patterns'
import { speaksChinese, userFacingErrorMessage } from '../../business-common'
import { antigravityTools, type AntigravityToolId } from '../../registry/clients'
import { spacedName } from './model'
import { isMissingWorkspace } from './recent-workspaces'

/**
 * 首页 Antigravity 那两张卡。这台电脑用不了（Linux 先不做，主进程那边 supported 为假）或还没检测回来时
 * 一张都不摆：摆出来只是两颗点不动的按钮。
 */
export function presentAntigravity(status: AntigravityStatus | null) {
  if (!status?.supported) return []
  return antigravityTools.map((definition) => ({
    ...definition,
    installed: definition.target === 'cli' ? status.cliInstalled : status.desktopInstalled,
    configured: status.configured && !status.external && !status.incomplete,
    external: status.external === true,
    incomplete: status.incomplete === true,
    canRestore: status.canRestore === true,
    // 两张卡读同一份设置，切回官方账号是一起切的。
    official: status.official === true && !status.external && !status.incomplete,
  }))
}

export type AntigravityPresentation = ReturnType<typeof presentAntigravity>[number]

/** 工具行任务的编号就是卡片的编号，主进程的进度按 target 回来，在这里换成卡片。 */
export function antigravityJobKey(target: AntigravityTarget): AntigravityToolId {
  return target === 'cli' ? 'antigravityCli' : 'antigravity'
}

function antigravityName(target: AntigravityTarget): string {
  return antigravityTools.find((tool) => tool.target === target)?.name ?? 'Antigravity'
}

/** 点了「安装」、主进程第一条进度回来之前那一句。 */
export const antigravityPreparingLabel = '正在确认安装版本…'

// 下载、校验、装上那三句和命令行工具装的时候同一套（install-stage-text.ts），排队那句和别的安装同一句
// （installation-queue-copy.ts），只有写设置那一步是 Antigravity 自己的。
const phaseText: Record<AntigravityProgress['phase'], string> = {
  queued: installationQueueWaitingMessage,
  preparing: antigravityPreparingLabel,
  downloading: '正在下载，首次下载可能需要几分钟，请勿关闭窗口…',
  verifying: '正在校验下载文件的完整性…',
  installing: '正在装到电脑上…',
  configuring: '正在写入当前账号的连接设置…',
}

export function antigravityProgressLabel(progress: Pick<AntigravityProgress, 'phase'>): string {
  return phaseText[progress.phase]
}

// 设置没写成、主进程交来的又不是一句中文时（PowerShell 的整条命令行、Mac 上英文的文件报错）接在「已安装」后面的话。
// yoyo 12-04 定的字（确认词「红框换句」）：以前原话照贴，Windows 上弹出一整屏命令。
const unwrittenSettingsNotice = '但当前账号的连接设置未能写入。点击「打开」时将重新写入；如仍失败，请在「反馈与客服」页将报告发送给客服。'

/**
 * 装完那一句。设置没写成（没登录、服务暂时不可用）时程序照样装好了，只是还连不上：
 * 把主进程那句原因接在后面，用提醒的颜色。原因先脱敏（I13，路径里有用户名）；是中文的照接（再过一遍密钥打码），
 * 不是的不上屏，换成 unwrittenSettingsNotice（同 keySyncFailureReason）。
 */
export function antigravityInstallNotice(
  target: AntigravityTarget,
  result: Pick<AntigravityInstallResult, 'configureError' | 'terminalPathFailed'> & { status?: Partial<AntigravityStatus> },
): { text: string; tone: 'ok' | 'warn' } {
  const detected = target === 'cli' ? result.status?.cliInstalled : result.status?.desktopInstalled
  if (detected === false) return { text: `${spacedName(antigravityName(target))}安装步骤已结束，最新状态未确认，请重新检测。`, tone: 'warn' }
  const notice = antigravityConnectionNotice(target, result)
  if (!result.terminalPathFailed) return notice
  return { tone: 'warn', text: notice.text + ' 终端入口未设置，可从星芒「打开」。如需在终端使用，请检查用户 Path 中的 %LOCALAPPDATA%\\agy\\bin，重开终端后运行 where agy 核对。' }
}

function antigravityConnectionNotice(
  target: AntigravityTarget,
  result: Pick<AntigravityInstallResult, 'configureError'> & { status?: Partial<AntigravityStatus> },
): { text: string; tone: 'ok' | 'warn' } {
  const name = spacedName(antigravityName(target))
  if (result.configureError) {
    const reason = userFacingErrorMessage(result.configureError)
    if (speaksChinese(reason)) return { text: `${name}已安装。${redactSecretPatterns(reason)}`, tone: 'warn' }
    return { text: `${name}已安装，${unwrittenSettingsNotice}`, tone: 'warn' }
  }
  if (result.status?.external) return { text: name + '已安装，已保留外部配置。请从系统打开或在卡片上接管配置。', tone: 'warn' }
  // 选了官方账号：主进程装好就完，没写设置，打开后客户自己登录谷歌账号。
  if (result.status?.official && !result.status.incomplete) return { text: `${name}已安装，打开后请使用您自己的 Google 账号登录`, tone: 'ok' }
  if (!result.status?.configured || result.status.incomplete) return { text: name + '已安装，连接状态尚未确认，请重新检测。', tone: 'warn' }
  return { text: `${name}已安装，并已关联当前账号`, tone: 'ok' }
}

/**
 * 桌面端已经开着、开着的那一份拿不到这次写下的设置（它只认启动时带的设置，又只许开一个）：
 * 主进程这时不打开，请客户先退出再点。
 */
export const antigravityCloseFirstNotice = 'Antigravity 正在运行，新的连接设置需重新启动后生效。请先完全退出 Antigravity，再点击「打开」。'

/** 打开命令行的几步，由首页那个 hook 接到选择窗口、工具行任务和提示上。 */
export interface AntigravityCliOpenSteps {
  /** 弹选择文件夹的窗口；客户关掉窗口是 null。主进程选完就记下了这个文件夹（launch.ts 的 rememberWorkspace）。 */
  choose(): Promise<string | null>
  /** 在这个文件夹里打开命令行；false = 这次没真去开（同一张卡已经在开）。 */
  open(workspace: string): Promise<boolean>
  /** 这一下还算数：首页还在、没换账号。 */
  current(): boolean
  /** 记住的那个文件夹不在了，选择窗口弹出来之前先说一句。 */
  missing(): void
  /** 刚从选择窗口选好了文件夹。 */
  chosen(workspace: string): void
}

/**
 * 命令行在记住的那个项目文件夹里开，没记住过（或客户点了「选择其他文件夹…」）就先弹选择窗口。
 * 记住的那个被删掉、改了名，主进程报「项目文件夹不存在」：跟 Claude Code、Codex 那几张卡一样（useToolLaunch 的
 * launchRemembered）先提示一句再弹选择窗口，用选好的那个接着开。以前这句错误直接进错误框，「重试」拿的还是那个不在的
 * 文件夹，客户怎么点都打不开。
 */
export async function openAntigravityCliIn(remembered: string | undefined, steps: AntigravityCliOpenSteps): Promise<boolean> {
  if (remembered) {
    try { return await steps.open(remembered) }
    catch (cause) {
      if (!steps.current() || !isMissingWorkspace(cause)) throw cause
      steps.missing()
    }
  }
  const workspace = await steps.choose()
  if (!workspace || !steps.current()) return false
  steps.chosen(workspace)
  return steps.open(workspace)
}

/** 记住的项目文件夹不在了，选择窗口弹出来之前那一句；和别的命令行工具同一句（useToolLaunch 的 launchRemembered）。 */
export const antigravityWorkspaceGoneNotice = '上次使用的目录已不存在，请重新选择。'
