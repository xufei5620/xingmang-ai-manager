import { useCallback, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { AccountSessionState, AccountSourceSwitchResult, AccountSourceTarget, ClaudeCommandConfirmationChoice, ProviderId } from '../../../../electron/ipc-contract'
import { offersCodexDesktopRestart } from '../../../../electron/running-tools'
import type { LatestRequest } from '../../latest-request'
import type { ToolConfigConfirmation } from '../../pages-account'
import { tools } from '../../registry/tools'
import type { AuthMode } from '../auth'
import { markDiagnosticsStale } from '../app/environment-status'
import type { AppToast, Toolbox, ToolsApi } from '../app/runtime-context'
import { commandConfirmationAskedNotice } from './CommandConfirmationDialog'
import type { ConfigSaveOutcome } from './ConfigDialog'
import { readGrokConfigForLaunch } from './broken-config-launch'
import { remindsAfterCcSwitchRestore } from './cc-switch-restore'
import { brokenConfigDetails, brokenConfigOf, brokenConfigRepairTarget, providerFor, spacedName, type ToolId } from './model'
import { applyManualSourceMarker, getSourceMarkerStorage } from './source-marker'
import { jobToolName } from './tool-jobs'

interface ToolAccountActionsOptions {
  toolsApi: ToolsApi
  toolbox: Toolbox
  toast: AppToast
  session: AccountSessionState
  mounted: RefObject<boolean>
  accountEpoch: LatestRequest
  configTool: ToolId | null
  setConfigTool: Dispatch<SetStateAction<ToolId | null>>
  setAuth: Dispatch<SetStateAction<AuthMode | null>>
  setCcSwitchReminder: Dispatch<SetStateAction<boolean>>
  setSwitchRestartOffer: Dispatch<SetStateAction<AccountSourceTarget | null>>
  /** 客户自己把这个工具连好了：首页横幅、引导里上一轮替它写密钥没写成的那一条收起（useAccountBootstrap）。 */
  settleToolKeyFailure(provider: ProviderId): void
}

/** 首页工具卡上改配置的那几件：切到当前账号 / 切回官方、就用现在这份、修提醒设置、重置坏掉的配置，以及配置弹窗保存之后。 */
export function useToolAccountActions({ toolsApi, toolbox, toast, session, mounted, accountEpoch, configTool, setConfigTool, setAuth, setCcSwitchReminder, setSwitchRestartOffer, settleToolKeyFailure }: ToolAccountActionsOptions) {
  const [toolConfigConfirmed, setToolConfigConfirmed] = useState<ToolConfigConfirmation | null>(null)
  // 切回官方账号以后那一问「要不要让官方 Claude Code 先问再执行？」（CommandConfirmationDialog）：主进程说要问才弹，
  // answering = 回答正在交给主进程，框不让关。
  const [commandConfirmation, setCommandConfirmation] = useState<'asking' | 'answering' | null>(null)
  /**
   * 首页「就用现在这份」：用户自己改过配置又不想被提醒时，把这个工具记成手动来源。
   * 写的是配置对话框里「手动填写密钥」同一个本机标记，所以以后在配置里改回星芒
   * 账号时会被自动清掉，不需要另开一条通道来撤销。
   */
  const keepCurrentToolConfig = useCallback(async (tool: ToolId) => {
    const provider = providerFor(tool)
    const current = toolbox.snapshot?.config.providers[provider]
    if (!current) throw new Error('请先完成工具检测')
    const warning = applyManualSourceMarker(getSourceMarkerStorage(), current.baseUrl, provider, true)
    if (warning) toast.show(warning, 'warn')
    else toast.show(`已确认，${spacedName(tools.find((entry) => entry.id === tool)?.name ?? '工具')}将保持当前配置，不再提醒`, 'ok')
    await toolbox.refreshConfig().catch(() => undefined)
  }, [toast, toolbox.refreshConfig, toolbox.snapshot])
  function isCurrent(sameAccount: () => boolean): boolean {
    return mounted.current && sameAccount()
  }
  /**
   * 首页「切到当前账号 / 切回官方账号」。主进程一次做完备份、写入、自检和失败
   * 回滚，成功与失败都只说一句话；失败的那句走统一的错误条（perform）。
   */
  const switchToolAccount = useCallback(async (tool: ToolId, target: AccountSourceTarget, options: { afterCcSwitchExit?: boolean } = {}): Promise<AccountSourceSwitchResult | null> => {
    if (target === 'account' && (!session.authenticated || !session.account)) { setAuth('login'); return null }
    const sameAccount = accountEpoch.capture()
    const provider = providerFor(tool)
    // CC Switch 普通方式接管的，客户在它里面再切一次就又改掉了。一闪而过的提示容易看漏，改完用一个
    // 要点「知道了」的框说（方案盘查第 5 条）；退不退由用户定。转发方式的点之前已经请客户退出过（先退再恢复）。
    const ccSwitchLeftover = target === 'account' && remindsAfterCcSwitchRestore(toolbox.snapshot?.config.providers[provider], options.afterCcSwitchExit === true)
    const baseUrl = toolbox.snapshot?.config.providers[provider].baseUrl
    // 引导要按这次的结果决定第 4 步怎么说（自检没通过时不能写「已准备好」）。
    const outcome: { result?: AccountSourceSwitchResult } = {}
    // 登记成工具行上的任务（全面检测 Q35）：切换要备份、写入、自检，失败还要回滚，
    // 一次得好几秒。以前没有忙态，连点两下就是两次切换叠在一起跑；现在同一个工具
    // 在切的时候行上显示「切换中」、菜单收起，再点也进不来。
    await toolbox.run(`switch:${tool}`, target === 'account' ? '正在改用当前账号' : '正在切回官方账号', async () => {
      try {
        const result = await toolsApi.switchSource(tool, target)
        if (!isCurrent(sameAccount)) return
        outcome.result = result
        // 切过去了（改用当前账号或切回官方）：上一轮自动写密钥没写成的那一条不再挂着（总单 17）。
        settleToolKeyFailure(provider)
        // 与配置对话框保存时一样：换了来源就清掉「手动填写密钥」的本机标记。
        const markerWarning = baseUrl ? applyManualSourceMarker(getSourceMarkerStorage(), baseUrl, provider, false) : ''
        toast.show(result.message, result.loginRequired || (target === 'account' && !result.verified) ? 'warn' : 'ok')
        if (markerWarning) toast.show(markerWarning, 'warn')
        if (ccSwitchLeftover) setCcSwitchReminder(true)
        // Codex CLI 与 Codex 桌面端读的是同一份配置：从哪一行点的，两行都一起换了。
        if (provider === 'codex' && target === 'account') toast.show('Codex CLI 与 Codex 桌面端共用一份设置，已同步修改。', 'neutral')
        if (provider === 'codex' && offersCodexDesktopRestart(result.runningTools)) setSwitchRestartOffer(target)
        if (result.askCommandConfirmation) setCommandConfirmation('asking')
      } catch (cause) {
        if (!isCurrent(sameAccount)) return
        throw cause
      } finally {
        if (isCurrent(sameAccount)) await toolbox.refresh(true).catch(() => undefined)
      }
    })
    return outcome.result ?? null
  }, [accountEpoch, mounted, session.account, session.authenticated, toast, toolbox.refresh, toolbox.run, toolbox.snapshot, toolsApi, setAuth, setCcSwitchReminder, setSwitchRestartOffer, settleToolKeyFailure])
  /**
   * 首页「提醒设置要修」的「立即修复」。主进程先备份、只改钩子与状态行、再查一遍；
   * 没修好会抛中文原因，走统一的错误条（perform）。
   */
  const repairToolHooks = useCallback(async (tool: ToolId) => {
    const sameAccount = accountEpoch.capture()
    await toolbox.run(`repair-hooks:${tool}`, '正在修提醒设置', async () => {
      try {
        await toolsApi.repairHooks(tool)
        if (!isCurrent(sameAccount)) return
        toast.show('提醒设置已修改，原设置已备份。', 'ok')
      } catch (cause) {
        if (!isCurrent(sameAccount)) return
        throw cause
      } finally {
        if (isCurrent(sameAccount)) await toolbox.refreshConfig().catch(() => undefined)
      }
    })
  }, [accountEpoch, mounted, toast, toolbox.refreshConfig, toolbox.run, toolsApi])
  /**
   * 首页「立即修复」：主进程先备份，再按原来源重建工具读不了的文件。Grok 在写入前会复核
   * config.toml，已经修好的按合并处理；Codex 只坏了 auth.json 时保留 config.toml 里的自定义设置。
   * 看得出用官方登录的照旧用官方账号，其余按当前账号（brokenConfigRepairTarget），没登录就先去登录。
   */
  const repairBrokenToolConfig = useCallback(async (tool: ToolId): Promise<boolean> => {
    const provider = providerFor(tool)
    const scanned = toolbox.snapshot?.config.providers[provider]
    if (!scanned) throw new Error('请先完成工具检测')
    const issue = brokenConfigOf(scanned, provider)
    if (!issue && provider !== 'grok') return false
    const sameAccount = accountEpoch.capture()
    let written = false
    // 按工具家族登记：两行 Codex 共用一份配置，一行在修时另一行也是「修复中」，不会两次重置叠着跑。
    await toolbox.run(`repair-config:${provider}`, issue ? brokenConfigDetails[issue] : '正在修复', async () => {
      let attempted = false
      try {
        // 打开 Grok 时可能才发现问题，首页还是旧状态。把重读也放进同一把锁，修不修、用哪边的账号都看这一份。
        const config = provider === 'grok' ? (await readGrokConfigForLaunch(toolsApi.readConfig)).providers.grok : scanned
        if (!isCurrent(sameAccount)) return
        const broken = brokenConfigOf(config, provider)
        if (!broken) {
          if (issue) await toolbox.refreshConfig().catch(() => undefined)
          return
        }
        const target = brokenConfigRepairTarget(broken, config)
        if (target === 'account' && (!session.authenticated || !session.account)) { setAuth('login'); return }
        attempted = true
        if (target === 'official') {
          await toolsApi.official(tool, 'repair')
          if (!isCurrent(sameAccount)) return
        } else {
          // 还读得出模型的照旧用它，同配置里的重置；读不出就用账号的默认模型。
          const result = await toolsApi.configureManaged(tool, config.model.trim() || undefined, 'repair')
          if (!isCurrent(sameAccount)) return
          if (result.failed.length) throw new Error(result.failed.map((item) => item.message).join('；'))
          if (!result.configured.includes(provider)) throw new Error('工具未返回配置写入结果，请重新检测后重试。')
        }
        written = true
        settleToolKeyFailure(provider)
        // 与配置对话框重置时一样：密钥换成了这次选的账号那边的，「手动填写密钥」的本机标记跟着清掉。
        const markerWarning = config.baseUrl ? applyManualSourceMarker(getSourceMarkerStorage(), config.baseUrl, provider, false) : ''
        toast.show(`已重置 ${spacedName(jobToolName(tool) ?? tool)}的配置，原来的配置已备份`, 'ok')
        if (markerWarning) toast.show(markerWarning, 'warn')
      } catch (cause) {
        if (!isCurrent(sameAccount)) return
        throw cause
      } finally {
        if (attempted && isCurrent(sameAccount)) await toolbox.refresh(true).catch(() => undefined)
      }
    })
    return written && isCurrent(sameAccount)
  }, [accountEpoch, mounted, session.account, session.authenticated, toast, toolbox.refresh, toolbox.refreshConfig, toolbox.run, toolbox.snapshot, toolsApi, setAuth, settleToolKeyFailure])
  // 设置窗口写进了新 Key：读回配置成功才告诉密钥页，好收起那条「还在用刚撤销的密钥」（#546），首页横幅里上一轮
  // 替它写密钥没写成的那一条也一起收起（总单 17：点「确认连接」连好了，黄条还挂到重开软件）。只留着原来那把 Key
  // 的保存不走这里，没写成的那一条照旧挂着。读回失败就不收，警告宁可多留一会儿。
  function confirmToolKeyWritten(tool: ToolId) {
    const sameAccount = accountEpoch.capture()
    const provider = providerFor(tool)
    void toolsApi.readConfig().then((config) => {
      if (!mounted.current || !sameAccount() || config.providers[provider].configurationOwnership === 'missing') return
      setToolConfigConfirmed((current) => ({ provider, sequence: (current?.sequence ?? 0) + 1 }))
      settleToolKeyFailure(provider)
    }, () => undefined)
  }
  /**
   * 那一问的回答。改不改、改之前备份、记下问过都在主进程；改了检查页那一项（Claude Code 跑命令前问不问）就过期了。
   * 交不上就抛给错误框，框留着，客户可以再点一次。
   */
  const answerCommandConfirmation = useCallback(async (choice: ClaudeCommandConfirmationChoice) => {
    setCommandConfirmation('answering')
    try {
      const result = await toolsApi.answerCommandConfirmation(choice)
      if (!mounted.current) return
      setCommandConfirmation(null)
      if (choice !== 'ask') return
      if (result.changed) markDiagnosticsStale()
      toast.show(commandConfirmationAskedNotice(result.changed), 'ok')
    } catch (cause) {
      if (mounted.current) setCommandConfirmation('asking')
      throw cause
    }
  }, [mounted, toast, toolsApi])
  function finishConfigSave(warning?: string, outcome: ConfigSaveOutcome = 'saved', askCommandConfirmation = false) {
    const sameAccount = accountEpoch.capture()
    const name = configTool ? jobToolName(configTool) ?? configTool : '工具'
    markDiagnosticsStale()
    setConfigTool(null)
    // 配置弹窗的保存不带连接自检（主进程只写文件），这里不说「自检通过」。
    toast.show(outcome === 'reset' ? `已重置 ${spacedName(name)}的配置，原来的配置已备份` : outcome === 'official' ? '已切回官方账号，原来的配置已备份' : `${spacedName(name)}的配置已保存`, 'ok')
    if (warning) toast.show(warning, 'warn')
    if (askCommandConfirmation) setCommandConfirmation('asking')
    void toolbox.refresh(true).catch(() => {
      if (mounted.current && sameAccount()) {
        toast.show('配置已保存，但最新状态尚未获取。请重新检测，无需重复保存。', 'warn')
      }
    })
  }
  return { toolConfigConfirmed, keepCurrentToolConfig, switchToolAccount, repairToolHooks, repairBrokenToolConfig, confirmToolKeyWritten, finishConfigSave, commandConfirmation, answerCommandConfirmation }
}
