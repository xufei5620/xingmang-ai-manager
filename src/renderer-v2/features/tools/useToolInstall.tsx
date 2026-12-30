import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { AccountSessionState, AccountSourceTarget, ExternalClientStatus, ExternalToolId, PlatformCapabilities, ToolUninstallResult } from '../../../../electron/ipc-contract'
import { isRemoteFeatureOffMessage } from '../../../../electron/remote-features'
import { useLatestRequest, type LatestRequest } from '../../latest-request'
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
import { remindsAfterExternalCcSwitchRestore } from './cc-switch-restore'
import { managedSwitchVersion } from './managed-switch'
import { canSwitchToManagedInstall, isUnrecognizedInstall, presentTools, providerFor, recommendedVersionVerb, spacedName, type ToolId } from './model'
import { describeNodeReplaceOutcome } from './node-replace'
import { describeRuntimeInstallOutcome, type RuntimeInstallOutcome } from './runtime-install-outcome'
import { cliInstallStageLabel, cliNeedsNodeRuntime, planCliInstall, prepareSharedRuntime, runtimeStageFailureMessage, type InstallRuntimeId } from './runtime-readiness'
import { jobToolName, withoutTool } from './tool-jobs'
import { rememberRevertedToolUpdate } from './update-notice'
import { missingUninstallTarget, rescannedUninstallTarget, uninstallPrompt, uninstallTarget, type UninstallTarget } from './uninstall-confirmation'
import { uninstallCopyNotice, uninstallHandOffNotice } from './uninstall-handoff'
import { clientLaunchWaitLabel, externalLaunchWarning } from './launch-notice'
import { externalAutoConnectAttemptKey, externalAutoConnectEligible, externalDetectedAutoConnectTarget, type ExternalAutoConnectOutcome } from './external-client-auto-connect'
import { externalClientConnectedText } from './external-client-notice'
import { grokRollbackFailed, installedToolSyncLabel } from './useToolbox'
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
  /** 这个账号的密钥那一轮（登录、开机恢复）已经写完：认出 WorkBuddy 后自动连借的是那几家里当前账号的密钥。 */
  accountKeysReady: boolean
  runAccountBootstrap: AccountBootstrap['runAccountBootstrap']
  refreshRecent(): void
  navigate(page: PageId, section?: string): void
  setAuth: Dispatch<SetStateAction<AuthMode | null>>
  setConfirmation: Dispatch<SetStateAction<PendingConfirmation | null>>
  setOperationError: Dispatch<SetStateAction<OperationFailure | null>>
  setExternalClient: Dispatch<SetStateAction<ExternalToolId | null>>
  /** Claude Desktop 从 CC Switch 那份一键恢复成了：弹命令行工具那边同一个「已恢复为当前账号」框。 */
  setCcSwitchReminder: Dispatch<SetStateAction<boolean>>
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
  const { app, toolsApi, toolbox, toast, perform, platform, session, scope, latestScope, offline, offlineNow, mounted, accountEpoch, accountKeysReady, runAccountBootstrap, refreshRecent, navigate, setAuth, setConfirmation, setOperationError, setExternalClient, setCcSwitchReminder, installGate, onInstallGate } = options
  // 首页卡片上正在装的是更新、回到推荐版本还是退回（v4 批 04）：进度那一行开头说清楚。
  const [installIntents, setInstallIntents] = useState<Partial<Record<ToolId, ToolInstallIntent>>>({})
  // 首页卡片上第一次装没装上的原因：卡片写「没装上：…，已撤回」，「看原因」再弹一次同一个错误框。
  const [installFailures, setInstallFailures] = useState<Partial<Record<ToolId, { reason: string; failure: OperationFailure }>>>({})
  // 国内下载线路还没跟上微软商店时，这次「更新」其实没换版本：说一句，并给出去商店的按钮。
  const [storeNewerVersion, setStoreNewerVersion] = useState<string | null>(null)
  const [manualUninstall, setManualUninstall] = useState<ManualUninstallState | null>(null)
  const [runtimeRestart, setRuntimeRestart] = useState(false)
  // 官方安装器装的 Claude Code 换成星芒装的之前那一问（第三十一批 B）；answer(false) = 不换。
  const [managedSwitch, setManagedSwitch] = useState<{ version: string; target: UninstallTarget; answer: (confirmed: boolean) => void } | null>(null)
  const pendingManagedSwitch = useRef<((confirmed: boolean) => void) | null>(null)
  const uninstallRequest = useLatestRequest()
  // refresh 更新的是下次渲染的快照。这里要直接核对这一次强制检测的结果，不读旧闭包里的位置。
  async function rescanUninstallTarget(id: ToolId) {
    if (id === 'codexDesktop') return null
    const previous = toolbox.snapshot?.system.clis[id]
    const current = uninstallRequest.begin()
    const sameAccount = accountEpoch.capture()
    const result = await toolsApi.read(true).catch(() => null)
    if (!current() || !sameAccount() || !mounted.current) return undefined
    const system = result?.snapshot?.system
    if (!previous || !system || system.cachedAt) return null
    return rescannedUninstallTarget(previous, system.clis[id])
  }
  // 换装时官方那份已经卸掉、正在装星芒那份的工具（L1）：这时点「取消」，原来那个版本已经不在了。
  const switchUninstalled = useRef(new Set<ToolId>())
  // 正在跑的那次安装（toolbox.run 的结果）：取消收下以后，等它真结束了再说结果（接手 #2375 的 A01）。
  const installRuns = useRef(new Map<ToolId, Promise<boolean>>())
  /** done 传了就把「装完以后账号密钥写没写进去」记进去：首页装好时那句话要按它说（v4 批 04）。 */
  async function install(id: ToolId, version?: string, done?: { keyWritten?: boolean }): Promise<ToolInstallOutcome> {
    const state = toolbox.snapshot
    if (!state) throw new Error('请先完成工具检测')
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
    uninstallRequest.invalidate()
    let switchTarget = switchVersion ? uninstallTarget(current?.status) : null
    if (switchVersion) {
      // 这一份已经在换（比如首页点过、又在卡片「…」里点「重新安装」）：再问一遍「先把它卸掉」
      // 只会让人糊涂。和 toolbox.run 撞锁一样，当作已经在装。
      if (toolbox.jobs[id]) return 'skipped'
      if (switchTarget === undefined) switchTarget = await rescanUninstallTarget(id)
      if (switchTarget === null) toast.show(missingUninstallTarget, 'warn')
      if (!switchTarget) return 'skipped'
      if (!await confirmManagedSwitch(switchVersion, switchTarget)) return 'declined'
      // 确认框里写的是哪一版，就点名装哪一版。
      version = switchVersion
    }
    const total = plan.prepare.length + 1
    // 运行环境那一段主进程没有取消通道；这时按「取消」要说清楚，而不是回一句
    //「没有正在进行的安装」。换装时卸载那一步同样没有；装完以后同步 Key、重新检测
    // 那几秒也没有，主进程装完就不再登记这次安装（第四十批 C）。
    let preparing = plan.prepare.length > 0
    let uninstalling = false
    let finishing = false
    let outcome: ToolInstallOutcome = 'installed'
    // 主进程收下了取消（接手 #2375 的 A01）：要是安装照样做完了，这次不替它配账号。
    const cancel = { accepted: false }
    // 按钮没拦住、主进程查出来没登录或余额为 $0（install-account-gate.ts）：没装，也不算失败，任务结束后说一句、去登录或充值。
    const gated: { gate?: InstallAccountGate } = {}
    // 装好了、收尾那一轮检测没成（接手 #2375 的 B02）：不当成安装失败往外抛，任务照装好结束，再单说检测没完成。
    const finalScan: { failed?: boolean; cause?: unknown } = {}
    // 认不出来路的那份旁边另装一份（R1）是第一次装星芒自己的，不说成「已更新」。
    const updating = Boolean(current?.status.installed) && !isUnrecognizedInstall(current?.status)
    // 收尾必须留在同一个安装任务里。任务一结束工具行就回落到安装前的快照：
    // 同步 Key 和重新检测还没跑完，版本号已经退回旧值、「更新」按钮跟着回弹，
    // 用户看到的是「装完了又要装一次」（yoyo 2026-09-20 真机反馈①）。
    // 用户中途取消时安装那一步抛出，收尾自然不会跑：本来就没装上，不用写 Key。
    const running = toolbox.run(id, switchVersion && !preparing ? '正在卸载' : version ? `正在安装 ${version}` : preparing ? cliInstallStageLabel(plan.prepare[0], 0, total, toolName) : '正在安装', async (report) => {
      switchUninstalled.current.delete(id)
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
      if (switchTarget) {
        // 运行环境备齐了才卸：卸完到装上之间越短越好，环境要重启电脑时官方那份也还在。
        // 确认框可能开着放了好一阵，运行环境也可能刚装了几分钟：真动手卸之前再看一眼网，
        // 断了就先不卸，免得卸完装不回来。
        if (offlineNow.current) {
          if (mounted.current) toast.show(offlineActionMessage, 'warn')
          outcome = 'skipped'
          return
        }
        uninstalling = true
        report('正在卸载')
        try {
          if (!await uninstallBeforeSwitch(id, toolName, switchTarget)) { outcome = 'skipped'; return }
          switchUninstalled.current.add(id)
        }
        catch (cause) {
          // 主进程先看账号再卸：拦下时官方那份还在，不用刷新。
          gated.gate = installAccountGateOf(cause) ?? undefined
          if (gated.gate) { outcome = 'skipped'; return }
          void toolbox.refresh(true).catch(() => undefined)
          throw cause
        }
        finally { uninstalling = false }
        report(plan.prepare.length > 0 ? cliInstallStageLabel('tool', total - 1, total, toolName) : `正在安装 ${version}`)
      }
      else if (plan.prepare.length > 0) report(cliInstallStageLabel('tool', total - 1, total, toolName))
      try {
        const result = await toolsApi.install(id, version)
        if (id === 'codexDesktop' && result && 'storeNewerVersion' in result && result.storeNewerVersion && mounted.current) setStoreNewerVersion(result.storeNewerVersion)
      }
      catch (cause) {
        // 环境已经装好、工具没装上：刷新一次，下次再点只剩装工具这一段。
        // 换装时官方那份已经卸掉了：刷新后这一行变回「安装」，再点一次就好。
        if (plan.prepare.length > 0 || switchVersion) void toolbox.refresh(true).catch(() => undefined)
        gated.gate = installAccountGateOf(cause) ?? undefined
        if (gated.gate) { outcome = 'skipped'; return }
        throw cause
      }
      finishing = true
      // 取消已经收下、主进程却装完了：以前照样同步密钥、写进这个工具，跟客户点的「取消」对不上。现在只重新检测，
      // 照实说装好了，账号留给他自己连（接手 #2375 的 A01）。
      if (cancel.accepted) { await toolbox.refresh(true).catch(() => undefined); return }
      report(installedToolSyncLabel)
      const keyWritten = await syncAfterToolInstalled(id, finalScan)
      if (done) done.keyWritten = keyWritten
    }, { cancel: async () => {
      if (preparing) return { cancelled: false, reason: '正在准备运行环境，此步骤无法取消；准备完成后将继续安装工具。' }
      if (uninstalling || finishing) return { cancelled: false, reason: '此步骤已无法取消。' }
      const result = await toolsApi.cancelInstall(id)
      if (result.cancelled) cancel.accepted = true
      return result
    }, notice: { updating, unfinished: () => outcome !== 'installed' } })
    // 同一个工具已经在装时 run 当场回 false：别拿它盖掉正在跑的那一次。
    if (!installRuns.current.has(id)) installRuns.current.set(id, running)
    const finished = await running.finally(() => { if (installRuns.current.get(id) === running) installRuns.current.delete(id) })
    if (gated.gate && mounted.current) onInstallGate(gated.gate)
    if (finished && finalScan.failed && mounted.current) showFinalScanFailure(id, finalScan.cause)
    // run 返回 false 只有两种：用户取消了，或同一个工具已经有一次安装在跑。
    return finished ? outcome : 'skipped'
  }
  /** 弹「改用星芒安装」确认框，等客户点；关掉框和点「取消」一样算不换。 */
  function confirmManagedSwitch(version: string, target: UninstallTarget): Promise<boolean> {
    pendingManagedSwitch.current?.(false)
    return new Promise<boolean>((resolve) => {
      const answer = (confirmed: boolean) => {
        if (pendingManagedSwitch.current !== answer) return
        pendingManagedSwitch.current = null
        setManagedSwitch(null)
        resolve(confirmed)
      }
      pendingManagedSwitch.current = answer
      setManagedSwitch({ version, target, answer })
    })
  }
  /**
   * 「改用星芒安装」的前一半：和「卸载」走同一条路、同一套结果处理，只多带 reinstall，
   * 主进程先看盘够不够装回来再动手。转交给了别的窗口或还有别的副本时，这次先不装。
   */
  async function uninstallBeforeSwitch(id: ToolId, name: string, target: UninstallTarget): Promise<boolean> {
    const result = await toolsApi.uninstall(id, { reinstall: true, targetId: target.targetId })
    if (result.outcome === 'not-installed') {
      if (mounted.current) toast.show(missingUninstallTarget, 'warn')
      void toolbox.refresh(true).catch(() => undefined)
      return false
    }
    // 程序已经卸掉，只剩几个旧版本文件没删掉（多半是 Claude Code 还开着）：照常装上，清理那一步交给客户。
    if (result.outcome === 'manual-required') setManualUninstall(manualUninstallState(name, id, result.manualHelp))
    const handedOff = uninstallHandOffNotice(result)
    const switchStopped = Boolean(result.remainingDirectory || result.remainingUnknown)
    const notice = uninstallCopyNotice(result, { name, directory: switchStopped ? target.directory : undefined, switchStopped })
    if (notice && mounted.current) toast.show(notice.text, notice.tone)
    if (!handedOff && !switchStopped) return true
    // 同「卸载」：转交出去时官方那份可能已经卸掉了，刷新一次，这一行照实际情况显示。
    void toolbox.refresh(true).catch(() => undefined)
    if (handedOff && mounted.current) toast.show(handedOff, 'neutral')
    return false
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
  /**
   * 装好了、最后那一轮检测没成：以前整次安装当失败，卡片写「安装失败：检测未完成…，已还原」，点「重试」又装一遍。
   * 现在错误框说检测没完成，「重试」只重新检测；卡片不留安装失败那一句（接手 #2375 的 B02）。
   */
  function showFinalScanFailure(id: ToolId | undefined, cause: unknown) {
    const action = '检测工具'
    setOperationError({ ...operationFailureFrom(cause, action), action, tool: id,
      retry: () => { void toolbox.refresh(true).catch((next: unknown) => { if (mounted.current) showFinalScanFailure(id, next) }) } })
  }
  async function syncAfterToolInstalled(id: ToolId, scan: { failed?: boolean; cause?: unknown }): Promise<boolean> {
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
    await toolbox.refresh(true).catch((cause: unknown) => { scan.failed = true; scan.cause = cause })
    return keyWritten
  }
  // 运行环境已经装好。终检失败只能重试检测，不能让外层 perform 再跑一次安装器（N07）。
  // 3010 先弹重启框，检测失败留在首页「重新检测」那一行，别再叠一个错误框。
  async function finishRuntimeInstall(outcome?: RuntimeInstallOutcome, retry?: () => void) {
    if (!outcome || !mounted.current) return
    if (outcome.restartRequired) setRuntimeRestart(true)
    else if (!retry) toast.show(outcome.message, outcome.tone)
    try {
      await toolbox.refresh(true)
    } catch (cause) {
      if (mounted.current && !outcome.restartRequired) showFinalScanFailure(undefined, cause)
      return
    }
    // 从证书错误框换新版时，只有检测成功且无需重启，才能接着重试原来的工具操作。
    if (retry && !outcome.restartRequired && mounted.current) {
      toast.show(outcome.message, outcome.tone)
      retry()
    }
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
    await finishRuntimeInstall(done.outcome)
  }
  async function replaceNode(retry?: () => void) {
    if (offline) { toast.show(offlineActionMessage, 'warn'); return }
    const done: { outcome?: RuntimeInstallOutcome } = {}
    await toolbox.run('node', '正在更新 Node.js', async () => {
      done.outcome = describeNodeReplaceOutcome(await toolsApi.replaceNode(), Boolean(retry))
    }, { notice: { unfinished: () => Boolean(done.outcome?.restartRequired) } })
    await finishRuntimeInstall(done.outcome, retry)
  }
  async function installExternal(id: ExternalToolId) {
    if (installGate) { onInstallGate(installGate); return }
    const epoch = accountEpoch.capture()
    const connect: { outcome?: ExternalAutoConnectOutcome } = {}
    let connecting = false
    const gated: { gate?: InstallAccountGate } = {}
    try {
      // 装好以后从没配置过的，在同一个任务里替他连一次（决定单 D7），进度那一行用命令行工具装完时那句。
      // 没登录、换了账号、配过别家或开着的，照旧停在「确认连接」。
      const completed = await toolbox.run(id, '正在安装', async (report) => {
        let status: ExternalClientStatus
        try { status = await toolsApi.installExternal(id) }
        catch (cause) {
          // 同 install：主进程查出没登录或余额为 $0，没装，不算失败。
          gated.gate = installAccountGateOf(cause) ?? undefined
          if (gated.gate) return
          throw cause
        }
        if (!session.authenticated || !session.account || scope !== latestScope.current || !epoch() || !externalAutoConnectEligible(status)) return
        connecting = true
        report(installedToolSyncLabel)
        connect.outcome = await toolsApi.autoConnectExternal(status, 'install', epoch)
      }, { cancel: async () => connecting ? { cancelled: false, reason: '此步骤已无法取消。' } : toolsApi.cancelExternalInstall(id), notice: { unfinished: () => Boolean(gated.gate) } })
      if (gated.gate) { if (mounted.current) onInstallGate(gated.gate); return }
      if (!completed || !mounted.current || !epoch()) return
      await toolbox.refreshExternal()
      if (!mounted.current || !epoch()) return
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
      const statuses = await toolsApi.readExternal().catch((): ExternalClientStatus[] => [])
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
    // 点之前那一刻用的是不是 CC Switch 那份：切完会重新检测，那时它已经不是了。
    const before = toolbox.externalClients.find((client) => client.tool === id)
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
    } else {
      toast.show(result.message, 'ok')
      if (remindsAfterExternalCcSwitchRestore(before, target, result.outcome)) setCcSwitchReminder(true)
    }
  }
  function finishExternalConfigSave() {
    const epoch = accountEpoch.capture()
    void toolbox.refreshExternal().catch(() => {
      if (mounted.current && epoch()) toast.show('配置已保存，但尚未获取其当前状态，请点击「重新检测」。', 'warn')
    })
  }
  async function requestUninstall(id: ToolId) {
    const definition = tools.find((tool) => tool.id === id)!
    // 确认时和排队结束时可以是两次不同的检测，只把弹框时看到的标识交给主进程复核。
    uninstallRequest.invalidate()
    let target: UninstallTarget | null | undefined
    if (id !== 'codexDesktop') {
      target = uninstallTarget(toolbox.snapshot?.system.clis[id])
      if (target === undefined) target = await rescanUninstallTarget(id)
      if (target === null) toast.show(missingUninstallTarget, 'warn')
      if (!target) return
    }
    const prompt = target ? uninstallPrompt(target) : { body: `将删除 ${spacedName(definition.name)}程序，配置和历史会话均会保留，重新安装后可直接使用。` }
    setConfirmation({ title: `卸载 ${definition.name}？`, ...prompt, confirmationKey: target ? `uninstall:${target.targetId}` : undefined,
      label: `卸载 ${definition.name}`, danger: true, tool: id, work: async () => {
      const completed: { result?: ToolUninstallResult } = {}
      await toolbox.run(id, '正在卸载', async () => {
        const result = target ? await toolsApi.uninstall(id, { targetId: target.targetId }) : await toolsApi.uninstall('codexDesktop')
        completed.result = result
        if (target && result.outcome === 'not-installed' && mounted.current) toast.show(missingUninstallTarget, 'warn')
        if (result.outcome === 'manual-required') {
          setManualUninstall(manualUninstallState(definition.name, id, result.manualHelp))
          return
        }
        // 管理员模式下卸载转交给普通窗口：是预料之中的一步，给中性提示，不当失败弹红框。
        const handedOff = uninstallHandOffNotice(result)
        if (handedOff && mounted.current) toast.show(handedOff, 'neutral')
      }, { kind: 'uninstall' })
      const result = completed.result
      const uninstalled = result?.outcome === 'uninstalled' || (result?.outcome === 'manual-required' && Boolean(result.removedDirectory || result.remainingUnknown))
      // 检测出错只在首页重试检测。确认过具体目标的转交和手动清理也不能再跑一遍卸载，
      // 它们各有自己的提示。桌面端仍按原来的「已知32」规则处理。
      const refreshed = await toolbox.refresh(true).then(() => true, (cause: unknown) => {
        if (!uninstalled && !(target && result)) throw cause
        return false
      })
      if (!uninstalled || !mounted.current) return
      const notice = uninstallCopyNotice(result, { name: definition.name, directory: target?.directory, refreshFailed: !refreshed })
      if (notice) toast.show(notice.text, notice.tone)
      else if (!refreshed) toast.show(`${definition.name} 已卸载，但最新状态尚未获取。请重新检测，无需重复卸载。`, 'warn')
      else toast.show(`${spacedName(definition.name)}已卸载，配置已保留`, 'ok')
    } })
  }
  function requestRevert(id: ToolId, version: string) {
    uninstallRequest.invalidate()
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
    const done: { keyWritten?: boolean } = {}
    try {
      const outcome = await install(id, version, done)
      if (outcome !== 'installed' || !mounted.current) return
      if (!wasInstalled) toast.show(done.keyWritten ? `${spacedName(name)}已安装，并已关联您的账号` : `${spacedName(name)}已安装`, 'ok')
      else if (shownKind === 'rollback' && target) toast.show(`${spacedName(name)}已回到推荐版本 v${target}`, 'ok')
      else if (shownKind === 'update' && target) toast.show(`${spacedName(name)}已更新到 v${target}，有问题可以在右边「…」里退回`, 'ok')
    } catch (cause) {
      const action = '安装工具'
      const operationTarget = operationTargetOf(action)
      const failure: OperationFailure = { ...operationFailureFrom(cause, action), action, retry: () => void runHomeInstall(id, name, version, kind, wasInstalled), tool: id, ...(operationTarget ? { target: operationTarget } : {}) }
      if (!mounted.current) return
      setOperationError(failure)
      // 第一次装没装上：卡片上留一句原因和「看原因」。Codex 桌面端装不上时错误框里有自己的出路（去商店），卡片照旧。
      // 状态文件关掉了安装的（remote-features.ts）不留：根本没开始装，「已撤回」说的不是这回事。
      if (!wasInstalled && id !== 'codexDesktop' && !isRemoteFeatureOffMessage(failure.message) && !grokRollbackFailed(id, cause)) {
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
    // 换装卸完官方那份以后取消：检测结果还是卸之前那份，不能再说「仍为 v…」，卡片刷新后是「未安装」（接手 #2375 的 L1）。
    const switched = switchUninstalled.current.has(id)
    const running = installRuns.current.get(id)
    const outcome = await toolbox.cancel(id)
    if (!outcome.cancelled) { if (outcome.reason) toast.show(outcome.reason, 'warn'); return }
    // 安装照样做完（A01）、或 Grok 的旧版本回滚失败，都由安装那头说结果，不再说「已取消」。
    if (running && await running.then((completed) => completed, (cause: unknown) => grokRollbackFailed(id, cause))) return
    if (!mounted.current) return
    if (switched || !current?.status.installed) toast.show(`已取消安装 ${name}，未残留文件`, 'neutral')
    else if (current.currentVersion) toast.show(`已取消，${spacedName(name)}仍为 v${current.currentVersion.replace(/^v/, '')}`, 'neutral')
  }
  return {
    installIntents, installFailures, storeNewerVersion, setStoreNewerVersion, manualUninstall, setManualUninstall, runtimeRestart, setRuntimeRestart, managedSwitch,
    install, cancelInstall, installRuntime, replaceNode, installExternal, launchExternal, switchExternalSource, finishExternalConfigSave,
    requestUninstall, requestRevert, installFromHome, cancelHomeInstall,
    connectExternalAfterLogin: () => latestConnectAfterLogin.current(),
  }
}
