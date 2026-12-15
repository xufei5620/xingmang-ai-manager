import type { ExternalClientStatus, ExternalToolId } from '../../../../electron/ipc-contract'
import { clientConnections } from '../../registry/clients'
import { officialAccountNames } from '../../registry/tools'
import { detectionFailureMessage, snapshotErrorMessage } from '../../business-common'
import type { WindowOs } from '../app/window-os'

const noExternalClients: ExternalClientStatus[] = []

/**
 * Linux 上星芒装不了也打不开这几个桌面客户端（主进程那边一律「不支持此系统」），
 * 列出来只是一排点不动的按钮，所以整行不列（Linux 版拆分 ⑩）。
 */
export function visibleExternalClients(os: WindowOs, statuses: ExternalClientStatus[]): ExternalClientStatus[] {
  return os === 'linux' ? noExternalClients : statuses
}

/** Claude Desktop 被 CC Switch 换成它那份时，卡上中间那行（yoyo 2026-12-13「桌面端接管」）。 */
export const externalCcSwitchDetail = '正在使用 CC Switch 中的设置，未使用当前账号'

/**
 * 开机只读型号列表核出 Claude Desktop 的型号菜单该重新保存一次（账号上了新型号，或者菜单里的一个都对不上了，0.2.27
 * 复查 L1）：卡上中间那行、下面那个链接、点了以后右下角那句（字 yoyo 2026-12-15 回「模型同步句」定）。
 */
export const externalModelsOutdatedDetail = '可用模型已更新，模型列表尚未同步'
export const externalModelsSyncLabel = '立即同步'
export const externalModelsSyncNotice = '请在弹出的窗口中保存一次，即可同步模型列表'

const externalCcSwitchKeptKey = 'xingmang-v2:claude-desktop-cc-switch-kept:v1'

/**
 * 客户在 Claude Desktop 卡的「…」里点过「保留当前配置」：他就是要用 CC Switch 那份，不再提醒。
 * 只记在本机界面这一侧（同命令行工具的「保留当前配置」），一键恢复或重新保存成功后清掉。
 */
export function readExternalCcSwitchKept(storage: Pick<Storage, 'getItem'> | null): boolean {
  try { return storage?.getItem(externalCcSwitchKeptKey) === '1' } catch { return false }
}

export function writeExternalCcSwitchKept(storage: Pick<Storage, 'setItem' | 'removeItem'> | null, kept: boolean): void {
  try {
    if (kept) storage?.setItem(externalCcSwitchKeptKey, '1')
    else storage?.removeItem(externalCcSwitchKeptKey)
  } catch { /* 存不下就是下次还提醒，不碍事。 */ }
}

/**
 * 认下过 CC Switch 那份以后，真检测回来的 Claude Desktop 已经不在用它那份了（一键恢复了、重新保存了、在 CC Switch
 * 里切走了）：这个记号作废，下次再被接管照样提醒。开机先摆的上次结果、检测出错的那一行不算数。
 */
export function externalCcSwitchKeptExpired(statuses: readonly ExternalClientStatus[]): boolean {
  const desktop = statuses.find((entry) => entry.tool === 'claudeDesktop')
  return desktop !== undefined && desktop.installed && !desktop.cachedAt && !desktop.detectionError && !desktop.configurationError
    && desktop.ccSwitchProfile !== true
}

/**
 * Presentation only: external clients never enter the provider/configuration ToolId union.
 * ccSwitchKept：客户选过「保留当前配置」，CC Switch 那份照旧当作别处的设置，不说「已被接管」。
 */
export function presentExternalClients(statuses: ExternalClientStatus[], options: { ccSwitchKept?: boolean } = {}) {
  return clientConnections.flatMap((definition) => {
    const status = statuses.find((entry) => entry.tool === definition.id)
    if (!status) return []
    // Claude Desktop 选了官方登录：用的是客户自己的 Claude 账号，能直接打开，不是没连上。
    const official = status.officialAccount === true && !status.configurationError
    const ready = official || (!status.configurationError && (status.configurationReady ?? (status.configured || status.configurationSource === 'other')))
    // 正在用的是 CC Switch 加的那份（只认它固定的编号，主进程 ccSwitchProfile）：照样打得开，但没在用当前账号，
    // 以前这里是绿色「已配置」还写着别家的型号名，客户看不出被换过（「桌面端接管」）。
    const ccSwitch = ready && !official && status.ccSwitchProfile === true && !status.configured && options.ccSwitchKept !== true
    const configurationStatus: 'ready' | 'official' | 'unknownSource' | 'unconfigured' | 'ccSwitch' = !ready ? 'unconfigured' : official ? 'official'
      : ccSwitch ? 'ccSwitch'
      : status.configurationReady === true || status.configured ? 'ready' : 'unknownSource'
    // 用着当前账号那份、型号菜单该重新保存一次（0.2.27 复查 L1）：中间那行换成提示，下面给「立即同步」。开着等换线路、
    // 换密钥的那两句更要紧，先说那两句。
    const modelsOutdated = configurationStatus === 'ready' && status.configured && status.modelsOutdated === true
      && !(status.running && (status.routePending || status.keyPending))
    // WorkBuddy 星芒不装、不给下载（yoyo 2026-11-18「下线」）：没装时按钮是「重新检测」，客户自己装好后点一下就认得出。
    const action = status.detectionError || (!status.installed && status.tool === 'workbuddy') ? 'scan' : !status.installed ? 'install' : ready ? 'launch' : 'configure'
    const version = status.version ? `v${status.version.replace(/^v/, '')}` : '版本暂未识别'
    return [{ ...definition, status, ready, configurationStatus, modelsOutdated, action,
      disabled: action === 'install' ? !status.installSupported : action === 'launch' ? !status.launchSupported : false,
      detail: detectionFailureMessage(status.detectionError) ?? snapshotErrorMessage(status.configurationError) ?? (!status.installed ? status.installHint ?? definition.vendor
        : official ? [officialAccountNames.claude, version, status.running ? '运行中' : null].filter(Boolean).join(' · ')
        : ccSwitch ? externalCcSwitchDetail
        : modelsOutdated ? externalModelsOutdatedDetail
        : [version, status.running ? '运行中' : null,
          // 换了线路、客户端开着这次没换成（第四十三批 A）：这时摆模型名，客户看不出这一行还连着原来那条。
          status.running && status.routePending ? status.routeRecheck ? '正在运行，完全退出后将自动切换到当前线路' : '连接线路暂未变更，请完全退出后点击「重新检测」'
            // 借的那个工具换了 Key、客户端开着这次没换成（#1113）：摆模型名的话，客户看不出它还拿着旧那把。
            : status.running && status.keyPending ? '正在运行，完全退出后将自动更换为新密钥'
            : status.model ?? (status.tool === 'claudeDesktop' && status.configurationReady ? '自动获取模型'
              : status.configurationSource === 'other' ? status.configurationReady === false ? '正在使用其他来源的设置，尚未填写完整' : '正在使用其他来源的设置' : null)].filter(Boolean).join(' · ')),
    }]
  })
}

/**
 * 顶部搜索「工具」组里，没装的外接客户端那一条点了做什么：跟首页那张卡的主按钮（Home.tsx 的 externalPrimary）同一个认法。
 * install 一键安装；tutorial 是 Mac 上星芒装不了的，去教程里那一章；download 是 Windows 上一键装不了、主进程给了官网下载页的。
 * null 就不列这一条：WorkBuddy 星芒不装（卡上是「重新检测」）、没检测成的、一键装不了又没有去处的。以前这几种也列「安装 X」，
 * 点了主进程只回一句「当前系统不支持一键安装」（B11）。
 */
export function externalPaletteInstall(status: ExternalClientStatus, isMac: boolean): 'install' | 'tutorial' | 'download' | null {
  if (status.installed || status.detectionError || status.tool === 'workbuddy') return null
  if (status.installSupported) return 'install'
  if (isMac) return 'tutorial'
  return status.officialDownloadUrl ? 'download' : null
}

/** 这一行连好了没有，和首页卡片同一个认法：配置弹窗的标题靠它分「连接 X」还是「X 配置」。 */
export function externalClientReady(statuses: ExternalClientStatus[], tool: ExternalToolId): boolean {
  return presentExternalClients(statuses).find((client) => client.id === tool)?.ready ?? false
}
