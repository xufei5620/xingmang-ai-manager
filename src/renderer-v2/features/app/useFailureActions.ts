import { useCallback, type Dispatch, type SetStateAction } from 'react'
import type { ProviderId } from '../../../../electron/ipc-contract'
import { claudeDesktopDownloadPageUrl, claudeDesktopOfflinePackagesUrlFor } from '../../../../electron/claude-desktop-install-failure'
import type { PackageSite } from '../../../../electron/package-site'
import { codexDesktopStoreUrl } from '../../../../electron/codex-desktop-install-failure'
import { isExternalUrlBlockedError } from '../../../../electron/external-url-blocked'
import { operationLogSection, rewriteKeyAction, type OperationActionId } from '../../operation-error'
import type { ToolInstallOutcome } from '../../pages-maintenance'
import { macDesktopTutorialTopic } from '../../registry/business'
import type { PageId } from '../../registry/pages'
import type { AuthMode } from '../auth'
import type { ToolboxSnapshot, ToolId } from '../tools/model'
import type { OperationFailure } from './OperationErrorDialog'
import type { AppApi, AppToast, PendingConfirmation, Perform, ToolsApi } from './runtime-context'

interface FailureActionsOptions {
  app: AppApi
  toolsApi: ToolsApi
  toast: AppToast
  perform: Perform
  navigate(page: PageId, section?: string): void
  operationError: OperationFailure | null
  setOperationError: Dispatch<SetStateAction<OperationFailure | null>>
  rewriteAccountKeys(providers?: readonly ProviderId[]): Promise<boolean>
  install(id: ToolId): Promise<ToolInstallOutcome>
  snapshot: ToolboxSnapshot | null
  setConfirmation: Dispatch<SetStateAction<PendingConfirmation | null>>
  setNodeReplace: Dispatch<SetStateAction<{ retry?: () => void } | null>>
  setAuth: Dispatch<SetStateAction<AuthMode | null>>
  setHelp: Dispatch<SetStateAction<boolean>>
  /** 首页「配置文件坏了」那颗「立即修复」；修好了再跑 retry（错误框里那次没打开的打开）。 */
  repairBrokenConfig(tool: ToolId, retry?: () => void): void
  /** 错误框里的「立即重启」：弹重启确认框（RuntimeRestartDialog 的 codexDesktop 那一版），不直接重启。 */
  requestComputerRestart(): void
  /** 这一包是哪个站的（package-site.ts）：「下载离线安装包」去那个站的教程页。缺省 = 星芒站（旧行为）。 */
  packageSite?: PackageSite
}

export const codexDesktopStoreUnavailableMessage = '无法打开微软商店，本机可能未安装。请返回星芒再次点击安装，将改用 OpenAI 官网离线安装包或国内线路安装；如仍失败，请联系客服。'

/**
 * 错误框里的「打开微软商店」。商店链接在主进程外链白名单里（全等匹配）。系统没接住时说清楚
 * 自己去哪儿找，不留一颗按了没反应的按钮。打不开多半是这台电脑没有商店（第二十一批 2，
 * LTSC、精简版），那就别再叫人去开始菜单里找它，回星芒重装会改走 OpenAI 官网的离线安装包或国内线路。
 *
 * 系统打不开时主进程是抛错，不是回 false：`external:open` 成功只回 true，Electron 的
 * `shell.openExternal` 打不开就 reject（L6）。以前只看返回值，那句指路永远出不来，
 * 客户只看到「打开微软商店没有完成」。被外链名单拦下另算：那是星芒自己的毛病（商店地址
 * 本该在名单里），照原样报，不说成「这台电脑没有商店」。
 */
export async function openCodexDesktopStoreOrExplain(openExternal: (url: string) => Promise<boolean>): Promise<void> {
  let opened = false
  try { opened = await openExternal(codexDesktopStoreUrl) }
  catch (cause) { if (isExternalUrlBlockedError(cause)) throw cause }
  if (!opened) throw new Error(codexDesktopStoreUnavailableMessage)
}

/** 错误框和新手引导里那些「改用…」「去…」的出口按钮，各自通到哪（operation-error 的目录）。 */
export function useFailureActions({ app, toolsApi, toast, perform, navigate, operationError, setOperationError, rewriteAccountKeys, install, snapshot, setConfirmation, setNodeReplace, setAuth, setHelp, repairBrokenConfig, requestComputerRestart, packageSite }: FailureActionsOptions) {
  const openCodexDesktopStore = useCallback(() => openCodexDesktopStoreOrExplain(app.openExternal), [app])
  // 错误框里的「重置 Codex」：清掉的是 Codex 桌面端自己的登录和缓存，先问一句再动手；
  // 重置完接着把刚才没打开的那一次再跑一遍，客户不用再回首页点「打开」。
  const requestCodexDesktopReset = useCallback((retry?: () => void) => {
    setConfirmation({ title: '重置 Codex 桌面端？', body: '将清除 Codex 桌面端的登录状态和缓存，星芒写入的连接设置不受影响。重置完成后将自动重新打开。', label: '重置', danger: true, tool: 'codexDesktop', work: async () => {
      await toolsApi.resetCodexDesktop()
      if (retry) retry()
      else toast.show('Codex 桌面端已重置，请返回首页点击「打开」。', 'ok')
    } })
  }, [toast, toolsApi, setConfirmation])
  const runOperationAction = useCallback((action: OperationActionId) => {
    const failure = operationError
    setOperationError(null)
    if (action === 'retry') failure?.retry?.()
    else if (action === 'log') navigate('feedback', failure ? operationLogSection(failure) : 'log')
    else if (action === 'network') navigate('health')
    else if (action === 'recharge') navigate('account', 'recharge')
    else if (action === 'backups') navigate('backups')
    else if (action === 'relogin') setAuth('login')
    // 目录里 keyInvalid 的「一键修复」就是这件事：对当前账号把已配置的工具重新
    // 写一次 Key。一次点击只重写一次，连续失败的出口仍旧是「联系客服」。
    else if (action === 'repair') void perform(rewriteKeyAction, () => rewriteAccountKeys())
    else if (action === 'repairConfig' && failure?.tool) repairBrokenConfig(failure.tool, failure.retry)
    else if (action === 'replaceNode') setNodeReplace(failure?.retry ? { retry: failure.retry } : {})
    else if (action === 'openStore') void perform('打开微软商店', openCodexDesktopStore)
    else if (action === 'resetCodexDesktop') requestCodexDesktopReset(failure?.retry)
    else if (action === 'restartComputer') requestComputerRestart()
    else if (action === 'useCodexCli') switchToCodexCli()
    else if (action === 'installGuide') navigate('tutorial', macDesktopTutorialTopic)
    // Windows 上 Claude Desktop 一键安装没装上时的两个出口（D64）；两个页面都在主进程外链白名单里（全等匹配）。
    else if (action === 'claudeDesktopOfflinePackages') void perform('打开下载页', () => app.openExternal(claudeDesktopOfflinePackagesUrlFor(packageSite)))
    else if (action === 'claudeDesktopDownload') void perform('打开下载页', () => app.openExternal(claudeDesktopDownloadPageUrl))
    else setHelp(true)
  }, [app, navigate, openCodexDesktopStore, operationError, packageSite, perform, repairBrokenConfig, requestCodexDesktopReset, requestComputerRestart, rewriteAccountKeys, setAuth, setHelp, setNodeReplace, setOperationError])
  // 引导里「改用」或安装失败时的出口：和错误框同一张表，只是没有「重试」
  //（引导自己有）。去充值、去设置 › 备份迁移会离开引导，进度照旧留着；换 Node.js 不离开，
  // 换完接着重跑引导里失败的那一步。
  const runGuideFailureAction = useCallback((action: OperationActionId, retry?: () => void) => {
    if (action === 'replaceNode') setNodeReplace(retry ? { retry } : {})
    else if (action === 'recharge') navigate('account', 'recharge')
    else if (action === 'backups') navigate('backups')
    else if (action === 'log') navigate('feedback', 'log')
    else if (action === 'network') navigate('health')
    else if (action === 'relogin') setAuth('login')
    else if (action === 'repair') void perform(rewriteKeyAction, () => rewriteAccountKeys())
    else if (action === 'openStore') void perform('打开微软商店', openCodexDesktopStore)
    else if (action === 'resetCodexDesktop') requestCodexDesktopReset(retry)
    else if (action === 'restartComputer') requestComputerRestart()
    else if (action === 'useCodexCli') switchToCodexCli()
    else if (action === 'installGuide') navigate('tutorial', macDesktopTutorialTopic)
    else if (action === 'claudeDesktopOfflinePackages') void perform('打开下载页', () => app.openExternal(claudeDesktopOfflinePackagesUrlFor(packageSite)))
    else if (action === 'claudeDesktopDownload') void perform('打开下载页', () => app.openExternal(claudeDesktopDownloadPageUrl))
    else setHelp(true)
  }, [app, navigate, openCodexDesktopStore, packageSite, perform, requestCodexDesktopReset, requestComputerRestart, rewriteAccountKeys, setAuth, setHelp, setNodeReplace])
  // Codex 桌面端这一版已知打不开时的「改用 Codex CLI」：回到首页 Codex 那一行；
  // 还没装就直接开始装，装好了由客户自己点「打开」（第十九批 7）。
  function switchToCodexCli() {
    navigate('home')
    if (snapshot?.system.clis.codex.installed) toast.show('Codex CLI 位于首页，点击对应的「打开」即可使用。', 'neutral')
    else void perform('安装工具', () => install('codex'), 'codex')
  }
  return { openCodexDesktopStore, runOperationAction, runGuideFailureAction }
}
