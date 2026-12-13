import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { AccountSessionState, AccountSourceTarget, ExternalClientStatus, ExternalToolId, PlatformCapabilities } from '../../../../electron/ipc-contract'
import { isRemoteFeatureOffMessage } from '../../../../electron/remote-features'
import type { LatestRequest } from '../../latest-request'
import { operationFailureFrom } from '../../business-common'
import { operationTargetOf, presentOperationFailure } from '../../operation-error'
import type { ToolInstallOutcome } from '../../pages-maintenance'
import type { PageId } from '../../registry/pages'
import { macDesktopTutorialTopic } from '../../registry/business'
import { tools } from '../../registry/tools'
import type { AuthMode } from '../auth'
import type { OperationFailure } from '../app/OperationErrorDialog'
import type { AppApi, AppToast, PendingConfirmation, Perform, Toolbox, ToolsApi } from '../app/runtime-context'
import type { AccountBootstrap } from '../app/useAccountBootstrap'
import { offlineActionMessage } from '../shell/online-status'
import type { ToolInstallIntent } from './Home'
import { manualUninstallState, type ManualUninstallState } from './ManualUninstall'
import { managedSwitchVersion } from './managed-switch'
import { canSwitchToManagedInstall, isUnrecognizedInstall, presentTools, providerFor, recommendedVersionVerb, spacedName, type ToolId } from './model'
import { describeNodeReplaceOutcome } from './node-replace'
import { describeRuntimeInstallOutcome, type RuntimeInstallOutcome } from './runtime-install-outcome'
import { cliInstallStageLabel, cliNeedsNodeRuntime, planCliInstall, prepareSharedRuntime, runtimeStageFailureMessage, type InstallRuntimeId } from './runtime-readiness'
import { jobToolName, withoutTool } from './tool-jobs'
import { rememberRevertedToolUpdate } from './update-notice'
import { uninstallHandOffNotice } from './uninstall-handoff'
import { clientLaunchWaitLabel, externalLaunchWarning } from './launch-notice'
import { externalAutoConnectAttemptKey, externalAutoConnectEligible, externalDetectedAutoConnectTarget, type ExternalAutoConnectOutcome } from './external-client-auto-connect'
import { externalSetupAction } from './external-model'
import { externalClientConnectedText } from './external-client-notice'
import { installCheckPending, installedToolSyncLabel } from './useToolbox'
import { installAccountGateOf, type InstallAccountGate } from './install-gate'

interface ToolInstallOptions {
  app: AppApi
  toolsApi: ToolsApi
  toolbox: Toolbox
  toast: AppToast
  perform: Perform
  platform: PlatformCapabilities | null
  session: AccountSessionState
  scope: string
  latestScope: RefObject<string>
  offline: boolean
  offlineNow: RefObject<boolean>
  mounted: RefObject<boolean>
  accountEpoch: LatestRequest
  currentLogin: () => boolean
  /** 这个账号的密钥那一轮（登录、开机恢复）已经写完：认出 WorkBuddy 后自动连借的是那几家里当前账号的密钥。 */
  accountKeysReady: boolean
  runAccountBootstrap: AccountBootstrap['runAccountBootstrap']
  refreshRecent(): void
  navigate(page: PageId, section?: string): void
  setAuth: Dispatch<SetStateAction<AuthMode | null>>
  setConfirmation: Dispatch<SetStateAction<PendingConfirmation | null>>
  setOperationError: Dispatch<SetStateAction<OperationFailure | null>>
  setExternalClient: Dispatch<SetStateAction<ExternalToolId | null>>
  /** 没登录、余额为 $0 时不让装（install-gate.ts）：这时点安装、更新就交给 onInstallGate，不往下装。 */
  installGate: InstallAccountGate | null
  /** 说一句先登录、先充值，并打开登录框或充值页；主进程拦下的那一次也走这里。 */
  onInstallGate(gate: InstallAccountGate): void
}

/**
 * 装、更新、退回、卸载工具，准备运行环境，以及三个桌面客户端的装、开、换账号。进度挂在首页
 * 工具卡上（toolbox.run）；装完把账号密钥写进去再重新检测，这一段也算在同一个任务里。
 */
export function useToolInstall(options: ToolInstallOptions) {
  const { app, toolsApi, toolbox, toast, perform, platform, session, scope, latestScope, offline, offlineNow, mounted, accountEpoch, accountKeysReady, runAccountBootstrap, refreshRecent, navigate, setAuth, setConfirmation, setOperationError, setExternalClient, installGate, onInstallGate } = options
  // 首页卡片上正在装的是更新、回到推荐版本还是退回（v4 批 04）：进度那一行开头说清楚。
  const [installIntents, setInstallIntents] = useState<Partial<Record<ToolId, ToolInstallIntent>>>({})
  // 首页卡片上第一次装没装上的原因：卡片写「没装上：…，已撤回」，「看原因」再弹一次同一个错误框。
  const [installFailures, setInstallFailures] = useState<Partial<Record<ToolId, { reason: string; failure: OperationFailure }>>>({})
  // 国内下载线路还没跟上微软商店时，这次「更新」其实没换版本：说一句，并给出去商店的按钮。
  const [storeNewerVersion, setStoreNewerVersion] = useState<string | null>(null)
  const [manualUninstall, setManualUninstall] = useState<ManualUninstallState | null>(null)
  const [runtimeRestart, setRuntimeRestart] = useState(false)
  // 官方安装器装的 Claude Code 换成星芒装的之前那一问（第三十一批 B）；answer(false) = 不换。
  const [managedSwitch, setManagedSwitch] = useState<{ version: string; answer: (confirmed: boolean) => void } | null>(null)
  const pendingManagedSwitch = useRef<((confirmed: boolean) => void) | null>(null)
  /** done 传了就把「装完以后账号密钥写没写进去」记进去：首页装好时那句话要按它说（v4 批 04）。 */
  async function install(id: ToolId, version?: string, done?: { keyWritten?: boolean; canRevert?: boolean }): Promise<ToolInstallOutcome> {
    const state = toolbox.snapshot
    if (!state) throw new Error('请先完成工具检测')
    const epoch = accountEpoch.capture()
    const existing = id === 'codexDesktop' ? state.system.desktopApps.codex : state.system.clis[id]
    if (existing.detectionFailed || (id === 'codexDesktop' && state.platform.isMac && existing.installed)) {
      await toolbox.refresh(true).catch(() => undefined)
      return 'unconfirmed'
    }
    const management = id === 'codexDesktop' ? state.platform.codexDesktop.install : state.platform.cliInstall[id]
    // 这不是一次失败：macOS 上这几个桌面端本来就要客户自己下载。以前当错误抛出来，
    // 用户会同时看到红色错误框和一个跳到教程首页、又没有对应章节的页面（第七批 3）。
    // Linux 的教程里没有 Mac 那一章，跳过去只会落到第一章：只说一句，不跳。
    if (management === 'external' && state.platform.platform === 'linux') { toast.show(`${tools.find((tool) => tool.id === id)?.name ?? '该工具'}暂不支持在本机一键安装。`, 'neutral'); return 'skipped' }
    if (management === 'external') { navigate('tutorial', macDesktopTutorialTopic); toast.show('当前系统需手动下载安装，教程中提供完整步骤。', 'neutral'); return 'skipped' }
    if (offline) { toast.show(offlineActionMessage, 'warn'); return 'skipped' }
    if (installGate) { onInstallGate(installGate); return 'skipped' }
    const definition = tools.find((tool) => tool.id === id)
    const toolName = definition?.name ?? '工具'
    const plan = id === 'codexDesktop'
      ? { prepare: [], blocked: null }
      : planCliInstall({ runtime: state.system.runtime, needsNode: cliNeedsNodeRuntime(state.platform, id), nodeInstall: platform?.nodeRuntimeInstall })
    if (plan.blocked) throw new Error(plan.blocked)
    const current = presentTools(state).find((tool) => tool.id === id)
    // 官方安装器装的 Claude Code 星芒更新不了，只能先卸掉再装回星芒自己的（第三十一批 B）。
    // 卸之前问一句；问之前上面已经确认过没断网、运行环境装得上。
    const switchVersion = current && canSwitchToManagedInstall(id, current.status) ? managedSwitchVersion(current, version) : null
    if (switchVersion) {
      // 这一份已经在换（比如首页点过、又在卡片「…」里点「重新安装」）：再问一遍「先把它卸掉」
      // 只会让人糊涂。和 toolbox.run 撞锁一样，当作已经在装。
      if (toolbox.jobs[id] || pendingManagedSwitch.current) return 'skipped'
      if (!await confirmManagedSwitch(switchVersion)) return 'declined'
      // 确认框里写的是哪一版，就点名装哪一版。
      version = switchVersion
    }
    const total = plan.prepare.length + 1
    // 运行环境那一段主进程没有取消通道；这时按「取消」要说清楚，而不是回一句
    //「没有正在进行的安装」。换装开始移除后由主进程拒绝取消。装完以后同步 Key、重新检测
    // 那几秒也没有，主进程装完就不再登记这次安装（第四十批 C）。
    let preparing = plan.prepare.length > 0
    let finishing = false
    let unchanged = false
    let outcome: ToolInstallOutcome = 'installed'
    // 按钮没拦住、主进程查出来没登录或余额为 $0（install-account-gate.ts）：没装，也不算失败，任务结束后说一句、去登录或充值。
    const gated: { gate?: InstallAccountGate } = {}
    // 认不出来路的那份旁边另装一份（R1）是第一次装星芒自己的，不说成「已更新」。
    const updating = Boolean(current?.status.installed) && !isUnrecognizedInstall(current?.status)
    // 收尾必须留在同一个安装任务里。任务一结束工具行就回落到安装前的快照：
    // 同步 Key 和重新检测还没跑完，版本号已经退回旧值、「更新」按钮跟着回弹，
    // 用户看到的是「装完了又要装一次」（yoyo 2026-09-20 真机反馈①）。
    // 用户中途取消时安装那一步抛出，收尾自然不会跑：本来就没装上，不用写 Key。
    const finished = await toolbox.run(id, version ? `正在安装 ${version}` : preparing ? cliInstallStageLabel(plan.prepare[0], 0, total, toolName) : '正在安装', async (report, cancelled) => {
      for (const [index, runtime] of plan.prepare.entries()) {
        report(cliInstallStageLabel(runtime, index, total, toolName))
        // MSI 回 3010 时 Windows 要重启才算装完，接着装工具多半失败（第七批 5）：
        // 停在这里弹「现在重启」，重启后再点一次「安装」只剩装工具这一段。
        if ((await prepareRuntimeForInstall(runtime, toolName)).restartRequired) {
          await toolbox.refresh(true).catch(() => undefined)
          if (mounted.current) setRuntimeRestart(true)
          outcome = 'restart'
          return
        }
      }
      preparing = false
      if (switchVersion) {
        // 运行环境备齐了才卸：卸完到装上之间越短越好，环境要重启电脑时官方那份也还在。
        // 确认框可能开着放了好一阵，运行环境也可能刚装了几分钟：真动手卸之前再看一眼网，
        // 断了就先不卸，免得卸完装不回来。
        if (offlineNow.current) {
          if (mounted.current) toast.show(offlineActionMessage, 'warn')
          outcome = 'skipped'
          return
        }
        report('正在准备换装')
      }
      else if (plan.prepare.length > 0) report(cliInstallStageLabel('tool', total - 1, total, toolName))
      try {
        const result = await toolsApi.install(id, version, Boolean(switchVersion))
        if (result && 'outcome' in result) {
          if (result.outcome === 'manual-required') setManualUninstall(manualUninstallState(toolName, id, result.manualHelp))
          const handedOff = uninstallHandOffNotice(result)
          if (handedOff) {
            await toolbox.refresh(true).catch(() => undefined)
            if (mounted.current) toast.show(handedOff, 'neutral')
            outcome = 'skipped'
            return
          }
        }
        if (id === 'codexDesktop' && result && 'action' in result) {
          unchanged = result.action === 'unchanged'
          if (result.storeNewerVersion && mounted.current && epoch()) setStoreNewerVersion(result.storeNewerVersion)
        }
      }
      catch (cause) {
        // 换装由同一次安装请求完成。主进程在移除前核验账号，拦下时只需刷新已准备的环境。
        gated.gate = installAccountGateOf(cause) ?? undefined
        if (gated.gate) {
          if (plan.prepare.length > 0) void toolbox.refresh(true).catch(() => undefined)
          outcome = 'skipped'
          return
        }
        finishing = true
        report('正在重新检测安装状态')
        const scanned = await toolbox.rescan().catch(() => undefined)
        if (switchVersion) {
          const status = scanned?.system.clis.claude
          const state = !status || status.detectionFailed ? '无法确认当前版本，请重新检测。'
            : status.installed ? '检测到 Claude Code' + (status.version ? ' v' + status.version : '') + '，请核对安装来源后再试。'
            : '未检测到 Claude Code，请在首页重新安装，或使用官方安装器。'
          const reason = operationFailureFrom(cause, '换装').message
          if (reason.includes('安装已取消')) {
            if (mounted.current) toast.show('换装已取消。' + state, 'neutral')
            outcome = 'skipped'
            return
          }
          throw new Error('Claude Code 换装未完成。' + state + reason)
        }
        throw cause
      }
      finishing = true
      if (await cancelled()) {
        await toolbox.rescan().catch(() => undefined)
        return
      }
      report('安装完成，正在刷新工具状态')
      // 安装器已返回。复查失败只让用户重读，不能落回安装失败的重试回调。
      const verifyVersion = id !== 'codexDesktop' && version
      async function confirmInstall() {
        // 退出登录不影响已经落盘的工具。只读检测按调用时的账号发起，旧任务不能写配置或提示完成。
        if (!mounted.current) return false
        const status = await toolbox.checkInstalled(id)
        if (!mounted.current || !epoch()) return false
        if (!status) {
          toast.show(installCheckPending, 'warn')
          return false
        }
        if (verifyVersion && (status.version?.replace(/^v/, '') !== verifyVersion.replace(/^v/, '') || (switchVersion && status.installSource !== 'npm'))) {
          setOperationError({ tool: id, action: '重新检测', message: '安装结果与所选版本或来源不一致，请重新检测后核对',
            retry: () => void perform('重新检测', () => toolbox.refresh(true)) })
          return false
        }
        if (done) done.canRevert = !switchVersion && 'revertVersion' in status && Boolean(status.revertVersion)
        return true
      }
      // 点名版本和换来源必须先核验再配置，普通首装保持原来的写入、复查顺序。
      if (verifyVersion && !await confirmInstall()) { outcome = 'unconfirmed'; return }
      if (epoch() && mounted.current) {
        if (session.authenticated) report(installedToolSyncLabel)
        const written = await syncAfterToolInstalled(id)
        if (done) done.keyWritten = written
      }
      if ((!verifyVersion && !await confirmInstall()) || !epoch()) outcome = 'unconfirmed'
      else if (unchanged) {
        outcome = 'unchanged'
        toast.show('已检测到 Codex 桌面端，版本未变化。', 'neutral')
      }
    }, { cancel: async () => preparing ? { cancelled: false, reason: '正在准备运行环境，此步骤无法取消；准备完成后将继续安装工具。' } : finishing ? { cancelled: false, reason: '此步骤已无法取消。' } : toolsApi.cancelInstall(id), notice: { updating, unfinished: () => outcome !== 'installed' } })
    if (gated.gate && mounted.current) onInstallGate(gated.gate)
    // run 返回 false 只有两种：用户取消了，或同一个工具已经有一次安装在跑。
    return finished ? outcome : 'skipped'
  }
  /** 弹「改用星芒安装」确认框，等客户点；关掉框和点「取消」一样算不换。 */
  function confirmManagedSwitch(version: string): Promise<boolean> {
    pendingManagedSwitch.current?.(false)
    return new Promise<boolean>((resolve) => {
      const answer = (confirmed: boolean) => {
        if (pendingManagedSwitch.current !== answer) return
        pendingManagedSwitch.current = null
        setManagedSwitch(null)
        resolve(confirmed)
      }
      pendingManagedSwitch.current = answer
      setManagedSwitch({ version, answer })
    })
  }
  /**
   * 串在「安装」里的运行环境那一段。单独占一个 node 任务，运行环境卡上的进度条照常走；
   * 那个任务已经在跑（先点的另一个工具、运行环境卡）时不重复发起，跟着等它装完（BF3）。
   */
  async function prepareRuntimeForInstall(runtime: InstallRuntimeId, toolName: string): Promise<RuntimeInstallOutcome> {
    try {
      return await prepareSharedRuntime(
        (work) => toolbox.run(runtime, '正在准备运行环境', work),
        async () => describeRuntimeInstallOutcome(runtime, await toolsApi.prepareRuntime(runtime)),
      )
    } catch (cause) {
      // 原话留着不先翻成中文：外层的错误分类要靠 ENOSPC、ETIMEDOUT 这类原词认出
      //「磁盘满」「下载超时」，展示前 errorMessage 会统一脱敏。
      throw new Error(runtimeStageFailureMessage(runtime, toolName, cause))
    }
  }
  async function cancelInstall(id: ToolId | ExternalToolId) {
    const outcome = await toolbox.cancel(id)
    // 主进程拒绝取消时必须说清楚为什么，否则按钮看起来像坏了。
    if (!outcome.cancelled && outcome.reason) toast.show(outcome.reason, 'warn')
  }
  /**
   * 装完一个工具要做两件收尾：把账号 Key 写进刚装好的工具，再刷新检测结果。
   * 装工具的入口都必须共用这一段，否则装完只提示「工具状态已更新」，首页还停在「未安装」、
   * Key 也没写（R-G3）。
   */
  async function syncAfterToolInstalled(id: ToolId) {
    let keyWritten = false
    // 装到一半退出登录或换了账号：这一轮只会被「账号已变化」拦下，失败那条路还会把
    // 欢迎页换成未登录的首页。不跑；再登录时那一轮会给装好的工具写 Key（#1097）。
    if (session.authenticated && session.account && scope === latestScope.current) {
      const outcome = await runAccountBootstrap(session.account.userId, 'login', true, [providerFor(id)])
      keyWritten = Boolean(outcome?.result?.configured.includes(providerFor(id)))
    }
    // 以前「安装卸载」页装完走的是它自己的 bridge 调用，绕开了 toolsApi 那侧的作废，才补了这一刀；那一页拆掉了
    // （第 10 批），留着它不碍事：刷新「最近」只是多读一次，哪条安装入口以后再绕开 toolsApi 也不会漏。
    refreshRecent()
    return keyWritten
  }
  async function installRuntime(runtime: 'node' | 'python' | 'git') {
    if (offline) { toast.show(offlineActionMessage, 'warn'); return }
    // Git 按钮在 Windows 和 macOS 出现。以前点了是打开官网让客户自己下安装包，小白卡在
    // 这一步（yoyo 2026-09-24）。Windows 由主进程按当前用户代装；Mac 弹苹果自己的安装
    // 窗口，客户可能在那里点取消，那时主进程带回 installed: false 和要说的那句话（第十六批 2）。
    if (runtime === 'git') {
      const outcome: { message?: string } = {}
      const done = await toolbox.run('git', '正在准备安装 Git', async () => {
        const result = await toolsApi.installGit()
        if (!result.installed) outcome.message = result.message ?? '未安装 Git。如有需要，请再次点击「安装 Git」。'
      }, { notice: { unfinished: () => Boolean(outcome.message) } })
      await toolbox.refresh(true)
      if (done && mounted.current) toast.show(outcome.message ?? 'Git 已安装。', outcome.message ? 'warn' : 'ok')
      return
    }
    const mode = runtime === 'node' ? platform?.nodeRuntimeInstall : platform?.pythonRuntimeInstall
    if (mode !== 'managed') { await app.openExternal(runtime === 'node' ? 'https://nodejs.org/' : 'https://www.python.org/downloads/'); return }
    // 主进程装完带回「要重启 / 要刷新 PATH」两个标记，以前这里直接扔掉（第七批 5）。
    const done: { outcome?: RuntimeInstallOutcome } = {}
    await toolbox.run(runtime, '正在准备运行环境', async () => {
      done.outcome = describeRuntimeInstallOutcome(runtime, await toolsApi.prepareRuntime(runtime))
    }, { notice: { unfinished: () => Boolean(done.outcome?.restartRequired) } })
    await toolbox.refresh(true)
    if (!done.outcome || !mounted.current) return
    if (done.outcome.restartRequired) setRuntimeRestart(true)
    else toast.show(done.outcome.message, done.outcome.tone)
  }
  async function replaceNode(retry?: () => void) {
    if (offline) { toast.show(offlineActionMessage, 'warn'); return }
    const done: { outcome?: RuntimeInstallOutcome } = {}
    await toolbox.run('node', '正在更新 Node.js', async () => {
      done.outcome = describeNodeReplaceOutcome(await toolsApi.replaceNode(), Boolean(retry))
    }, { notice: { unfinished: () => Boolean(done.outcome?.restartRequired) } })
    await toolbox.refresh(true)
    if (!done.outcome || !mounted.current) return
    if (done.outcome.restartRequired) { setRuntimeRestart(true); return }
    toast.show(done.outcome.message, done.outcome.tone)
    retry?.()
  }
  async function installExternal(id: ExternalToolId) {
    if (installGate) { onInstallGate(installGate); return }
    const client = toolbox.externalClients.find((entry) => entry.tool === id)
    if (!client || client.installed || externalSetupAction(client, platform?.isMac === true) !== 'install') {
      await toolbox.refreshExternal(true)
      return
    }
    const epoch = accountEpoch.capture()
    const connect: { outcome?: ExternalAutoConnectOutcome } = {}
    let connecting = false
    const gated: { gate?: InstallAccountGate } = {}
    let confirmed = false
    try {
      // 装好以后从没配置过的，在同一个任务里替他连一次（决定单 D7），进度那一行用命令行工具装完时那句。
      // 没登录、换了账号、配过别家或开着的，照旧停在「确认连接」。
      const completed = await toolbox.run(id, '正在安装', async (report, cancelled) => {
        let status: ExternalClientStatus
        try { status = await toolsApi.installExternal(id) }
        catch (cause) {
          // 同 install：主进程查出没登录或余额为 $0，没装，不算失败。
          gated.gate = installAccountGateOf(cause) ?? undefined
          if (gated.gate) return
          throw cause
        }
        connecting = true
        if (await cancelled()) return
        if (scope !== latestScope.current || !epoch() || !mounted.current) return
        if (session.authenticated && session.account && externalAutoConnectEligible(status)) {
          report(installedToolSyncLabel)
          connect.outcome = await toolsApi.autoConnectExternal(status, 'install', epoch)
        }
        if (!mounted.current || !epoch()) return
        report('正在重新检测安装状态')
        confirmed = Boolean(await toolbox.checkExternalInstalled(id))
      }, { cancel: async () => connecting ? { cancelled: false, reason: '此步骤已无法取消。' } : toolsApi.cancelExternalInstall(id), notice: { unfinished: () => Boolean(gated.gate) || !confirmed } })
      if (gated.gate) { if (mounted.current) onInstallGate(gated.gate); return }
      if (!completed || !mounted.current || !epoch()) return
      if (!confirmed) { toast.show(installCheckPending, 'warn'); return }
      const outcome = connect.outcome
      const name = spacedName(jobToolName(id) ?? id)
      // 连好了用配置窗口保存成功时那句；写进去了但自检没过，同命令行工具装完没配好时只说装好了；没连就照旧。
      if (outcome?.kind === 'connected') toast.show(outcome.verified ? externalClientConnectedText(id, outcome.model) : `${name}已安装`, 'ok')
      else toast.show(`${name}已安装，请点击「确认连接」以使用当前账号`, 'ok')
    } catch (cause) { if (mounted.current && epoch()) throw cause }
  }
  // 自动连同一份安装只试一次（externalAutoConnectAttemptKey）：登录后那一轮和认出 WorkBuddy 后那一次谁先开始谁连，
  // 后开始的一方看到记过就跳过，免得两边都去写、后到的那次被主进程拦下来白记一行「没连成」。
  const autoConnectAttempts = useRef(new Set<string>())
  const autoConnecting = useRef(false)
  /**
   * 登录以后（不含开机恢复、切换账号）把已经装着、从没配置过的客户端替他连一次（决定单 D7）。登录那一轮账号密钥
   * 写完才叫，这样借得到 Claude Code、Codex 刚写好的那把。原因只记运行日志；首页卡片重新检测后自己会变。
   * WorkBuddy 连好了在角落说一句去它那里选哪个型号（yoyo 2026-11-18「改」），另两家照 D7 不说。
   */
  async function connectExternalAfterLogin() {
    if (!session.authenticated || !session.account || scope !== latestScope.current || offlineNow.current) return
    const epoch = accountEpoch.capture()
    const loginScope = scope
    autoConnecting.current = true
    try {
      // 必须在登录写入后现读，不能拿登录前的配置判断自动连接。同步更新首页，避免首扫再发一次。
      const statuses = await toolbox.refreshExternal().catch(() => undefined)
      if (!statuses || !mounted.current || !epoch()) return
      let connected = false
      let workBuddyModel: string | null = null
      // 一家一家来：主进程写配置本来就排一个队，同时发只是一起等。
      for (const status of statuses.filter(externalAutoConnectEligible)) {
        if (!mounted.current || !epoch()) return
        // 密钥那一轮一写完首页先重画，认出 WorkBuddy 的那一次往往已经在连（还没写完，这里读到的仍是从没配置过）。
        // 同一份安装只试一次：再连一遍会被主进程拦下，运行日志里多一行「连接失败」，客服看了以为没连上。
        const attempt = externalAutoConnectAttemptKey(loginScope, status)
        if (autoConnectAttempts.current.has(attempt)) continue
        autoConnectAttempts.current.add(attempt)
        const outcome = await toolsApi.autoConnectExternal(status, 'login', epoch)
        if (outcome.kind !== 'connected') continue
        connected = true
        if (status.tool === 'workbuddy' && outcome.verified) workBuddyModel = outcome.model
      }
      if (!connected || !mounted.current || !epoch()) return
      await toolbox.refreshExternal().catch(() => undefined)
      if (workBuddyModel !== null && mounted.current && epoch()) toast.show(externalClientConnectedText('workbuddy', workBuddyModel), 'ok')
    } finally { autoConnecting.current = false }
  }
  /**
   * 客户自己装好的 WorkBuddy 被认出来以后（开机、点「重新检测」、回到星芒窗口），替他连一次（yoyo 2026-11-18「改」）。
   * 等这个账号的密钥那一轮写完才连：借的是 Claude Code、Codex 里当前账号的那把，不能拿上一个账号留下的。
   * 没连成的照旧停在「确认连接」，原因进运行日志（不出新字）。
   */
  async function connectDetectedClient(status: ExternalClientStatus) {
    const epoch = accountEpoch.capture()
    autoConnecting.current = true
    try {
      const outcome = await toolsApi.autoConnectExternal(status, 'detect', epoch)
      if (outcome.kind !== 'connected' || !mounted.current || !epoch()) return
      await toolbox.refreshExternal(false, { quiet: true }).catch(() => undefined)
      if (outcome.verified && mounted.current && epoch()) toast.show(externalClientConnectedText(status.tool, outcome.model), 'ok')
    } finally { autoConnecting.current = false }
  }
  const detected = session.authenticated && session.account && accountKeysReady && !offline && !toolbox.jobs.workbuddy
    ? externalDetectedAutoConnectTarget(toolbox.externalClients)
    : null
  const detectedKey = detected ? externalAutoConnectAttemptKey(scope, detected) : null
  const latestDetected = useRef(detected)
  latestDetected.current = detected
  useEffect(() => {
    const status = latestDetected.current
    if (!status || !detectedKey || autoConnecting.current || offlineNow.current || autoConnectAttempts.current.has(detectedKey)) return
    autoConnectAttempts.current.add(detectedKey)
    void connectDetectedClient(status)
  }, [detectedKey])
  // 登录那一轮跑完时手上的是登录前那次渲染的闭包（还没登录、旧的检测作用域），只认最新这一份。
  const latestConnectAfterLogin = useRef(connectExternalAfterLogin)
  latestConnectAfterLogin.current = connectExternalAfterLogin
  async function launchExternal(id: ExternalToolId) {
    const epoch = accountEpoch.capture()
    try {
      // 只等这一家自己正在装的那一次，别的工具在装不等（I11 的登记例外）。
      const waitLabel = clientLaunchWaitLabel(toolbox.jobs, id, jobToolName)
      const outcome: { result?: Awaited<ReturnType<typeof toolsApi.launchExternal>> } = {}
      const launched = await toolbox.run(`launch:${id}`, waitLabel, async () => { outcome.result = await toolsApi.launchExternal(id) })
      if (!launched || !mounted.current || !epoch()) return
      // 打开以后变的只有这一行的「运行中」：不再整轮重扫，那会让三行按钮一起变灰（第三十一批 C）。
      toolbox.noteExternalLaunched(id)
      const warning = externalLaunchWarning(outcome.result)
      if (warning) toast.show(warning, 'warn')
    } catch (cause) { if (mounted.current && epoch()) throw cause }
  }
  // Claude Desktop 卡上的「切回官方账号 / 改用当前账号」：只改它登录页那个选择。星芒那份配置用不上了
  // （不在了、不是当前账号的密钥）时主进程一个字没写，这里接着打开「连接 Claude Desktop」重新保存。
  async function switchExternalSource(id: ExternalToolId, target: AccountSourceTarget) {
    if (target === 'account' && (!session.authenticated || !session.account)) { setAuth('login'); return }
    const epoch = accountEpoch.capture()
    const outcome: { result?: Awaited<ReturnType<typeof toolsApi.switchExternalSource>> } = {}
    try {
      await toolbox.run(`switch:${id}`, target === 'account' ? '正在改用当前账号' : '正在切回官方账号', async () => {
        try {
          outcome.result = await toolsApi.switchExternalSource(id, target)
        } finally {
          await toolbox.refreshExternal(true).catch(() => undefined)
        }
      })
    } catch (cause) { if (mounted.current && epoch()) throw cause }
    const result = outcome.result
    if (!result || !mounted.current || !epoch()) return
    if (result.outcome === 'reconnect') {
      // 弹框前先说一句为什么弹（#1111 第 1 条）：客户点的是「改用当前账号」，看到的却是一个配置框。
      // 不点按钮名：配置框的主按钮会跟着检测结果在「检测并保存」「保存配置」之间变。
      toast.show('原连接已不可用，请在弹出的窗口中保存一次，即可改用当前账号', 'neutral')
      setExternalClient(id)
    } else toast.show(result.message, 'ok')
  }
  function finishExternalConfigSave() {
    const epoch = accountEpoch.capture()
    void toolbox.refreshExternal().catch(() => {
      if (mounted.current && epoch()) toast.show('配置已保存，但尚未获取其当前状态，请点击「重新检测」。', 'warn')
    })
  }
  function requestUninstall(id: ToolId) {
    if (!options.currentLogin()) return
    const definition = tools.find((tool) => tool.id === id)!
    setConfirmation({ currentLogin: options.currentLogin, title: `卸载 ${definition.name}？`, body: `将删除 ${spacedName(definition.name)}程序，配置和历史会话均会保留，重新安装后可直接使用。`, label: `卸载 ${definition.name}`, danger: true, tool: id, work: async () => {
      let uninstalled = false
      await toolbox.run(id, '正在卸载', async () => {
        const result = await toolsApi.uninstall(id)
        if (result.outcome === 'manual-required') {
          setManualUninstall(manualUninstallState(definition.name, id, result.manualHelp))
          return
        }
        // 管理员模式下卸载转交给普通窗口：是预料之中的一步，给中性提示，不当失败弹红框。
        const handedOff = uninstallHandOffNotice(result)
        if (handedOff && mounted.current) toast.show(handedOff, 'neutral')
        uninstalled = result.outcome === 'uninstalled'
      }, { kind: 'uninstall' })
      // 真卸掉了、紧接着的检测没读到（已知32）：卸载本身做成了，不弹「操作没有完成」，确认框
      // 照常关，免得客户以为没卸成又点一次「卸载工具」。首页顶上检测自己的那句照旧。转交给
      // 命令窗口的、要自己手动卸的，照旧当没做完。
      const refreshed = await toolbox.refresh(true).then(() => true, (cause: unknown) => {
        if (!uninstalled) throw cause
        if (mounted.current) toast.show(`${definition.name} 已卸载，但最新状态尚未获取。请重新检测，无需重复卸载。`, 'warn')
        return false
      })
      // 转交给命令窗口的、要自己手动卸的不说这句（照字表）：那时程序还没卸掉。
      if (uninstalled && refreshed && mounted.current) toast.show(`${spacedName(definition.name)}已卸载，配置已保留`, 'ok')
    } })
  }
  function requestRevert(id: ToolId, version: string) {
    const name = tools.find((tool) => tool.id === id)?.name ?? '工具'
    const latestVersion = toolbox.snapshot ? presentTools(toolbox.snapshot).find((tool) => tool.id === id)?.latestVersion ?? null : null
    const shown = version.replace(/^v/, '')
    setConfirmation({ title: `退回 v${shown}？`, body: `将把 ${spacedName(name)}回退到更新前的 v${shown}，配置和历史会话均会保留。回退后仍会提示有新版本，建议待更新说明注明已修复后再更新。`, label: `退回 v${shown}`, tool: id, work: async () => {
      // 确认框马上关掉，进度交给工具卡片，和「更新」一样可以看进度、可以取消。
      void perform('退回工具版本', async () => {
        rememberRevertedToolUpdate(id, latestVersion)
        setInstallIntents((current) => ({ ...current, [id]: { kind: 'revert', version: shown } }))
        try {
          if (await install(id, version) === 'installed' && mounted.current) toast.show(`${spacedName(name)}已退回 v${shown}`, 'ok')
        } finally {
          if (mounted.current) setInstallIntents((current) => withoutTool(current, id))
        }
      }, id)
    } })
  }
  /**
   * 首页卡片上的安装、更新、回到推荐版本、重新安装（v4 批 04），走的就是上面那个 install。
   * 推荐版本比装着的旧时先问一句再回去；进度那一行开头写「更新到 / 回到 v…」；做完照字表说一句。
   */
  function installFromHome(id: ToolId, version?: string, intent?: 'update' | 'rollback') {
    const current = toolbox.snapshot ? presentTools(toolbox.snapshot).find((tool) => tool.id === id) : undefined
    const name = tools.find((tool) => tool.id === id)?.name ?? current?.name ?? '工具'
    const target = version?.replace(/^v/, '')
    const goingBack = intent === 'rollback' && current !== undefined && recommendedVersionVerb(current) === '回到'
    if (goingBack && target && current?.currentVersion) {
      // 拦着时先说先登录、先充值，别先问一句「回到推荐版本？」点了确认才说装不了。
      if (installGate) { onInstallGate(installGate); return }
      const installed = current.currentVersion.replace(/^v/, '')
      setConfirmation({ title: `回到推荐版本 v${target}？`, label: `回到 v${target}`, tool: id,
        body: <><p>{`现在装的是 v${installed}，比星芒验证过的版本新。遇到问题时可以回到 v${target}。`}</p><p>配置和历史会话均会保留。</p></>,
        // 确认框马上关掉，进度交给工具卡片，同「退回」。
        work: async () => { void runHomeInstall(id, name, version, 'rollback', true) } })
      return
    }
    void runHomeInstall(id, name, version, goingBack ? 'rollback' : intent || current?.status.installed ? 'update' : undefined, Boolean(current?.status.installed))
  }
  async function runHomeInstall(id: ToolId, name: string, version: string | undefined, kind: 'update' | 'rollback' | undefined, wasInstalled: boolean) {
    const target = version?.replace(/^v/, '')
    // 重新安装（装着、没点名版本）不算更新：进度那一行不加开头，装完也不说「已更新到」。
    const shownKind = kind === 'update' && !version ? undefined : kind
    if (shownKind && target) setInstallIntents((current) => ({ ...current, [id]: { kind: shownKind, version: target } }))
    setInstallFailures((current) => withoutTool(current, id))
    setOperationError(null)
    const done: { keyWritten?: boolean; canRevert?: boolean } = {}
    try {
      const outcome = await install(id, version, done)
      if (outcome !== 'installed' || !mounted.current) return
      if (id === 'grok' && platform?.platform === 'windows' && !wasInstalled) {
        toast.show('Grok 已安装。请新开终端运行 grok --version，找不到命令或版本不符时可从星芒打开。', 'ok')
      }
      else if (!wasInstalled && done.keyWritten) toast.show(`${spacedName(name)}已安装，并已关联您的账号`, 'ok', undefined, 'linked')
      else if (!wasInstalled) toast.show(`${spacedName(name)}已安装`, 'ok')
      else if (shownKind === 'rollback' && target) toast.show(`${spacedName(name)}已回到推荐版本 v${target}`, 'ok')
      else if (shownKind === 'update' && target) toast.show(`${spacedName(name)}已更新到 v${target}${done.canRevert ? '，有问题可以在右边「…」里退回' : ''}`, 'ok')
    } catch (cause) {
      const action = '安装工具'
      const operationTarget = operationTargetOf(action)
      const failure: OperationFailure = { ...operationFailureFrom(cause, action), action, retry: () => void runHomeInstall(id, name, version, kind, wasInstalled), tool: id, ...(operationTarget ? { target: operationTarget } : {}) }
      if (!mounted.current) return
      setOperationError(failure)
      // 第一次装没装上：卡片上留一句原因和「看原因」。Codex 桌面端装不上时错误框里有自己的出路（去商店），卡片照旧。
      // 状态文件关掉了安装的（remote-features.ts）不留：根本没开始装，「已撤回」说的不是这回事。
      if (!wasInstalled && id !== 'codexDesktop' && !isRemoteFeatureOffMessage(failure.message)) {
        const reason = presentOperationFailure(failure)?.title ?? failure.message.replace(/[。.\s]+$/, '')
        setInstallFailures((current) => ({ ...current, [id]: { reason, failure } }))
      }
    } finally {
      if (mounted.current) setInstallIntents((current) => withoutTool(current, id))
    }
  }
  /** 首页卡片上的「取消」：停下来以后照字表说一句，主进程不让停时说为什么。 */
  async function cancelHomeInstall(id: ToolId) {
    const current = toolbox.snapshot ? presentTools(toolbox.snapshot).find((tool) => tool.id === id) : undefined
    const name = tools.find((tool) => tool.id === id)?.name ?? current?.name ?? '工具'
    const outcome = await toolbox.cancel(id)
    if (!outcome.cancelled) { if (outcome.reason) toast.show(outcome.reason, 'warn'); return }
    if (!mounted.current) return
    if (!canSwitchToManagedInstall(id, current?.status)) toast.show(`正在停止安装 ${name}，请以重新检测结果为准`, 'neutral')
  }
  return {
    installIntents, installFailures, storeNewerVersion, setStoreNewerVersion, manualUninstall, setManualUninstall, runtimeRestart, setRuntimeRestart, managedSwitch,
    install, cancelInstall, installRuntime, replaceNode, installExternal, launchExternal, switchExternalSource, finishExternalConfigSave,
    requestUninstall, requestRevert, installFromHome, cancelHomeInstall,
    connectExternalAfterLogin: () => latestConnectAfterLogin.current(),
  }
}
