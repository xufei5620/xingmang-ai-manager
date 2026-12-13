import { useRef } from 'react'
import type { Dispatch, RefObject, SetStateAction } from 'react'
import type { AccountSessionState, AntigravitySourceTarget, AntigravityDesktopLaunchResult, AntigravityInstallResult, AntigravitySourceSwitchResult, AntigravityTarget } from '../../../../electron/ipc-contract'
import type { LatestRequest } from '../../latest-request'
import type { AuthMode } from '../auth'
import type { AppToast, Toolbox, ToolsApi } from '../app/runtime-context'
import { antigravityCloseFirstNotice, antigravityInstallNotice, antigravityJobKey, antigravityPreparingLabel, antigravityWorkspaceGoneNotice, openAntigravityCliIn } from './antigravity'
import { cliLaunchWaitsOn, desktopLaunchWaitsOn, launchDeclined, launchWarning, launchWaitLabel } from './launch-notice'
import { installAccountGateOf, type InstallAccountGate } from './install-gate'
import { jobToolName } from './tool-jobs'

interface AntigravityActionsOptions {
  toolsApi: ToolsApi
  toolbox: Toolbox
  toast: AppToast
  session: AccountSessionState
  mounted: RefObject<boolean>
  accountEpoch: LatestRequest
  setAuth: Dispatch<SetStateAction<AuthMode | null>>
  /** 没登录、余额为 $0 时不让装（install-gate.ts），同首页别的卡。 */
  installGate: InstallAccountGate | null
  onInstallGate(gate: InstallAccountGate): void
}

/**
 * 首页 Antigravity 两张卡上的「安装」「打开」「切回官方账号 / 改用当前账号」。进度挂在卡片上（toolbox.run，编号同卡片）；
 * 安装、打开在主进程过安装队列（I11）：同一张卡的装和开一前一后，命令行那张另等运行环境；被挡着时「打开」那一行说在等谁，
 * 桌面端的安装排在别的系统安装程序后面时卡片写「排队中」。
 */
export function useAntigravityActions(options: AntigravityActionsOptions) {
  const { toolsApi, toolbox, toast, session, mounted, accountEpoch, setAuth, installGate, onInstallGate } = options
  const refresh = useRef(toolbox.refreshAntigravity)
  refresh.current = toolbox.refreshAntigravity

  // 装好以后主进程接着按当前账号写设置；没写成（没登录、服务暂时不可用）也算装好了，那句原因随结果回来。
  async function install(target: AntigravityTarget) {
    if (installGate) { onInstallGate(installGate); return }
    const epoch = accountEpoch.capture()
    const outcome: { result?: AntigravityInstallResult; gate?: InstallAccountGate } = {}
    try {
      const completed = await toolbox.run(antigravityJobKey(target), antigravityPreparingLabel, async () => {
        try { outcome.result = await toolsApi.installAntigravity(target) }
        catch (cause) {
          // 按钮没拦住、主进程查出没登录或余额为 $0：没装，不算失败。
          outcome.gate = installAccountGateOf(cause) ?? undefined
          if (!outcome.gate) throw cause
        }
      })
      if (outcome.gate) { if (mounted.current) onInstallGate(outcome.gate); return }
      const result = outcome.result
      if (!completed || !result || !mounted.current) return
      if (!epoch()) {
        void refresh.current()
        toast.show('账号已变化，请在当前账号下重新确认 Antigravity 的连接设置。', 'warn')
        return
      }
      const detected = target === 'cli' ? result.status.cliInstalled : result.status.desktopInstalled
      toolbox.noteAntigravityStatus(detected ? result.status : { ...result.status, configured: false, incomplete: true })
      const notice = antigravityInstallNotice(target, result)
      toast.show(notice.text, notice.tone)
    } catch (cause) {
      if (!mounted.current) return
      void refresh.current()
      if (epoch()) throw cause
      toast.show('账号已变化，已停止原账号的设置。请重新检测 Antigravity。', 'warn')
    }
  }

  /**
   * 打开前主进程现签密钥、现写设置，没登录写不了，先去登录；切回了官方账号的不签不写，用不着登录。命令行在记住的那个项目文件夹里开，
   * 没记住过或客户点了「选择其他文件夹…」就先弹选择窗口；记住的那个不在了，提示一句再弹（openAntigravityCliIn）。
   */
  async function open(target: AntigravityTarget, chooseFolder = false) {
    if (toolbox.antigravity?.incomplete) {
      await toolbox.refreshAntigravity()
      return
    }
    const official = toolbox.antigravity?.official === true
    if (!official && (!session.authenticated || !session.account)) { setAuth('login'); return }
    const epoch = accountEpoch.capture()
    const key = `launch:${antigravityJobKey(target)}`
    const current = () => mounted.current && epoch()
    try {
      if (target === 'cli') {
        const opened = await openAntigravityCliIn(chooseFolder ? undefined : toolbox.snapshot?.config.rememberedWorkspace, {
          choose: () => toolsApi.chooseWorkspace(),
          open: async (workspace) => {
            let opened = false
            await toolbox.run(key, launchWaitLabel(toolbox.jobs, jobToolName, cliLaunchWaitsOn(antigravityJobKey('cli'))), async () => {
              const result = await toolsApi.openAntigravityCli(workspace)
              if (!current() || launchDeclined(result)) return
              opened = true
              const warning = launchWarning(result)
              if (warning) toast.show(warning, 'warn')
              // 目录提醒也能选另一个项目，主进程已按同一记忆策略存好。
              if (result) void toolbox.refreshSavedConfig(current).catch(() => undefined)
            })
            return opened
          },
          current,
          missing: () => toast.show(antigravityWorkspaceGoneNotice, 'warn'),
          // 主进程选完就记下了，首页手上那份配置里还是旧的（多半就是刚才那个不在的）：重读一次，
          // 下次点「打开」直接进新选的这个，不再提示、不再弹选择窗口。
          chosen: () => { void toolbox.refreshSavedConfig(current).catch(() => undefined) },
        })
        if (opened && mounted.current) void toolbox.refreshAntigravity()
        return
      }
      const outcome: { result?: AntigravityDesktopLaunchResult } = {}
      const opened = await toolbox.run(key, launchWaitLabel(toolbox.jobs, jobToolName, desktopLaunchWaitsOn(antigravityJobKey('desktop'))), async () => { outcome.result = await toolsApi.openAntigravityDesktop() })
      if (!opened || !mounted.current) return
      void toolbox.refreshAntigravity()
      if (epoch() && outcome.result?.closeFirst) toast.show(antigravityCloseFirstNotice, 'warn')
    } catch (cause) {
      if (mounted.current) void refresh.current()
      if (current()) throw cause
    }
  }

  /**
   * 两张卡读同一份设置，一起切：切回官方账号撤掉星芒写的设置（不用登录），改用当前账号按当前账号写一份（没登录先去登录）。
   * 进度挂在点的那张卡上，两张卡的新状态随结果回来；主进程那句提示照原样上屏（同 Claude Desktop 卡上的切换）。
   */
  async function switchSource(id: AntigravityTarget, target: AntigravitySourceTarget) {
    if (target === 'account' && (!session.authenticated || !session.account)) { setAuth('login'); return }
    const epoch = accountEpoch.capture()
    const outcome: { result?: AntigravitySourceSwitchResult } = {}
    try {
      await toolbox.run(`switch:${antigravityJobKey(id)}`, target === 'restore' ? '正在恢复原配置' : target === 'account' ? '正在改用当前账号' : '正在切回官方账号', async () => {
        try {
          outcome.result = await toolsApi.switchAntigravitySource(target)
        } finally {
          // 没切成也重读一次：主进程可能已经记下了客户选的那个，只是设置没改完。
          if (!outcome.result && mounted.current) void refresh.current()
        }
      })
    } catch (cause) {
      if (!mounted.current || !epoch()) return
      if (cause instanceof Error && cause.message.includes('已保留 Antigravity 的外部配置。')) {
        toast.show('已保留 Antigravity 的外部配置。', 'warn')
        return
      }
      throw cause
    }
    const result = outcome.result
    if (!result || !mounted.current) return
    if (!epoch()) { void refresh.current(); return }
    toolbox.noteAntigravityStatus(result.status)
    const confirmed = target === 'restore' ? result.status.external : target === 'account' ? result.status.configured : result.status.official
    if (!confirmed || result.status.incomplete) toast.show('Antigravity 切换未完成，请重新检测。', 'warn')
    else toast.show(result.message, 'ok')
  }

  return { installAntigravity: install, openAntigravity: open, switchAntigravitySource: switchSource }
}
