import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { AppSettingsV2, XingmangApi } from '../../../../electron/ipc-contract'
import { errorMessage } from '../../business-common'
import { diagnosticsCountsOf } from './diagnostic-group'
import { diagnosticsRevision, publishDiagnosticsCounts } from './environment-status'
import { platformApi } from '../../platform-api'
import { closedProxyNotice, codexPayloadNotice, crashReportingNotice, displayRelaunchNotice, startupCheckFailure, startupCheckLogContext, startupDiagnosticsIssues, toolRouteRestartNotice, usageStatsNotice, withStartupNotice, withoutStartupNotice, type StartupCheckId, type StartupNotice } from './startup-notice'
import type { AppApi, AppToast, Perform } from './runtime-context'

const routeRestartHintKey = 'xingmang-v2-route-restart-hint'
const codexPayloadNoticeKey = 'xingmang-v2-codex-payload-notice'

function readShownNoticeId(key: string): number | null {
  try {
    const value = Number(window.sessionStorage.getItem(key))
    return Number.isSafeInteger(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

function rememberShownNoticeId(key: string, id: number) {
  try { window.sessionStorage.setItem(key, String(id)) } catch { /* 记不下最多重新加载后再说一次。 */ }
}

/** 角落那一摞启动提示（StartupNotices）：谁都能往里挂一条，用户随手能关。 */
export function useStartupNotices(native: XingmangApi, mounted: RefObject<boolean>) {
  const [startupNotices, setStartupNotices] = useState<readonly StartupNotice[]>([])
  // 启动时自动跑的检查不许弹模态框：用户什么都没点，却会被挡在欢迎页上点不动
  // 任何东西。坏消息改挂在角落、随手能关，检查本身照跑、失败照样进运行日志
  // ——主进程按通道记一条，这里再记一条写明是哪一次启动检查。
  const noteStartupCheck = useCallback((notice: StartupNotice) => {
    if (!mounted.current) return
    setStartupNotices((current) => withStartupNotice(current, notice))
    if (!notice.failure) return
    void native.reportRendererError({ message: `${notice.title}：${notice.body}`, context: startupCheckLogContext(notice.id), level: 'warn' }).catch(() => undefined)
  }, [native, mounted])
  // 换线路的重开提示每条只弹一次：窗口重载、同一条提示又被读到时不再弹。缩到托盘关掉界面再重新加载
  // 也算同一个窗口，记在 sessionStorage 里，重新加载以后还认得。
  const shownRouteRestartHint = useRef<number | null>(null)
  // Codex 有个对话太大、要新开对话的那条（主进程 codex-payload-limit.ts）跟着设置一起读到，同样每条只弹一次。
  const shownCodexPayloadNotice = useRef<number | null>(null)
  const showRouteRestartHint = useCallback((next: AppSettingsV2) => {
    const payload = next.codexPayloadNotice
    if (payload) {
      shownCodexPayloadNotice.current ??= readShownNoticeId(codexPayloadNoticeKey)
      if (shownCodexPayloadNotice.current !== payload.id) {
        shownCodexPayloadNotice.current = payload.id
        rememberShownNoticeId(codexPayloadNoticeKey, payload.id)
        noteStartupCheck(codexPayloadNotice(payload))
      }
    }
    const hint = next.toolRouteRestartHint
    if (!hint) return
    shownRouteRestartHint.current ??= readShownNoticeId(routeRestartHintKey)
    if (shownRouteRestartHint.current === hint.id) return
    shownRouteRestartHint.current = hint.id
    rememberShownNoticeId(routeRestartHintKey, hint.id)
    const notice = toolRouteRestartNotice(hint)
    if (notice) noteStartupCheck(notice)
  }, [noteStartupCheck])
  const dismissStartupNotice = useCallback((id: StartupCheckId) => {
    setStartupNotices((current) => withoutStartupNotice(current, id))
  }, [])
  return { startupNotices, noteStartupCheck, showRouteRestartHint, dismissStartupNotice }
}

interface StartupChecksOptions {
  native: XingmangApi
  app: AppApi
  boot: 'loading' | 'ready' | 'failed'
  settings: AppSettingsV2 | null
  setSettings: Dispatch<SetStateAction<AppSettingsV2 | null>>
  authenticated: boolean
  noteStartupCheck(notice: StartupNotice): void
  perform: Perform
  toast: AppToast
  mounted: RefObject<boolean>
  /** 缩到托盘关掉界面以后重新加载的这一次：开机环境检查、错误报告和使用统计告知这次运行里已经做过，不再来。 */
  restoredBoot?: boolean
  /** 首页扫描说 Codex 桌面端装着（上次的检测结果也算）；缺省 = 不知道，不查失效的代理。 */
  codexDesktopInstalled?: boolean
}

/** 登录进来以后那几件只做一次的检查：开机环境检查、错误报告告知；外加角落里兼容显示、错误报告两张卡上的二选一。 */
export function useStartupChecks({ native, app, boot, settings, setSettings, authenticated, noteStartupCheck, perform, toast, mounted, restoredBoot = false, codexDesktopInstalled }: StartupChecksOptions) {
  const diagnosticsStarted = useRef(false)
  useEffect(() => {
    if (boot !== 'ready' || restoredBoot || !authenticated || !settings?.runDiagnosticsOnStartup || diagnosticsStarted.current) return
    diagnosticsStarted.current = true
    // 开机这次紧跟着首页扫描，让主进程直接用那轮的探测结果，不再重跑一遍子进程。
    const started = diagnosticsRevision()
    void native.runDiagnostics({ reuseRecentScan: true }).then((report) => {
      if (!mounted.current) return
      const counts = diagnosticsCountsOf(report)
      publishDiagnosticsCounts(counts, started)
      const notice = startupDiagnosticsIssues(counts)
      if (notice) noteStartupCheck(notice)
    }).catch((cause) => { if (mounted.current) noteStartupCheck(startupCheckFailure('diagnostics', errorMessage(cause, '启动环境检查未完成'))) })
  }, [boot, native, noteStartupCheck, authenticated, settings?.runDiagnosticsOnStartup, mounted, restoredBoot])
  // 失效的代理（yoyo 12-04 选的「开机提醒」）：开机环境检查默认关着，大多数客户进检查页之前看不到那一行；
  // Codex 桌面端绕不开它，装着桌面端时顺手查这一条。只读主进程的环境、试连本机端口，不起子进程；一次运行只查一回。
  // 开机环境检查开着时它那张提示已经数了这一项，不重复。查不出来不说话：这只是顺手的提醒，检查页照旧会列。
  const closedProxyChecked = useRef(false)
  useEffect(() => {
    if (boot !== 'ready' || restoredBoot || !authenticated || !settings || settings.runDiagnosticsOnStartup
      || codexDesktopInstalled !== true || closedProxyChecked.current) return
    closedProxyChecked.current = true
    void native.getClosedProxyHint().then((hint) => {
      if (mounted.current && hint) noteStartupCheck(closedProxyNotice(hint.port))
    }).catch(() => undefined)
  }, [boot, native, noteStartupCheck, authenticated, settings, codexDesktopInstalled, mounted, restoredBoot])
  // 兼容显示提示里的二选一：两颗都写进设置，主进程据此清掉崩溃记录。「一直用」现在
  // 已经是兼容方式，不用重开；「恢复」要重开才生效，接着给一颗「现在重开」。
  const chooseDisplayCompat = useCallback((choice: 'keep' | 'restore') => perform('保存显示方式', async () => {
    setSettings(await app.savePreferences({ version: 2, hardwareAcceleration: choice === 'restore' }))
    if (choice === 'restore') noteStartupCheck(displayRelaunchNotice())
    else toast.show('已设为始终使用兼容方式显示。如需恢复，请在「设置 › 外观显示」中开启「使用显卡加速显示」。', 'ok')
  }), [app, noteStartupCheck, perform, setSettings, toast])
  // 错误报告告知：登录进来后说一次，这次运行里只出一回。两颗按钮都记下「已告知」，
  // 「不想发送」同时把上报关掉，和设置页那个开关是同一个设置。
  const crashNoticeOffered = useRef(false)
  useEffect(() => {
    if (boot !== 'ready' || restoredBoot || crashNoticeOffered.current) return
    const notice = crashReportingNotice(settings, authenticated)
    if (!notice) return
    crashNoticeOffered.current = true
    noteStartupCheck(notice)
  }, [boot, noteStartupCheck, authenticated, settings, restoredBoot])
  const chooseCrashReporting = useCallback((choice: 'keep' | 'off') => perform('保存错误报告设置', async () => {
    setSettings(await app.savePreferences({ version: 2, crashReportingNoticeShown: true, ...(choice === 'off' ? { crashReporting: false } : {}) }))
    if (choice === 'off') toast.show('已关闭，出错或无响应时不再发送错误报告。如需重新开启，请前往「设置 › 隐私数据」。', 'ok')
  }), [app, perform, setSettings, toast])
  // 匿名使用统计告知：一次打开只说一件这种事，错误报告那张这次出过就等下次打开，同样一次运行只出一回。
  // 开关在系统界面设置那边，要先读一下现在是不是开着：亲手关过的不用再说。
  const usageNoticeOffered = useRef(false)
  useEffect(() => {
    if (boot !== 'ready' || restoredBoot || usageNoticeOffered.current || crashNoticeOffered.current || !usageStatsNotice(settings, authenticated, true)) return
    const platform = platformApi()
    if (!platform) return
    let current = true
    void platform.getState().then((state) => {
      if (!current || usageNoticeOffered.current) return
      usageNoticeOffered.current = true
      const notice = usageStatsNotice(settings, authenticated, state.preferences.privacy?.anonymousUsage !== false)
      if (notice) noteStartupCheck(notice)
    }).catch(() => undefined)
    return () => { current = false }
  }, [boot, noteStartupCheck, authenticated, settings, restoredBoot])
  const chooseUsageStats = useCallback((choice: 'keep' | 'off') => perform('保存使用统计设置', async () => {
    if (choice === 'off') {
      const platform = platformApi()
      if (platform) await platform.setPrivacyPreference('anonymousUsage', false)
    }
    setSettings(await app.savePreferences({ version: 2, usageStatsNoticeShown: true }))
    if (choice === 'off') toast.show('已关闭，不再发送使用数据', 'ok')
  }), [app, perform, setSettings, toast])
  return { chooseDisplayCompat, chooseCrashReporting, chooseUsageStats }
}
