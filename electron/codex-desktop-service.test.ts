import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MacosCodexAppInspection } from './macos-codex-app'
import { scanPowerShell, unbalancedBracket } from './powershell-script-scan.test-support'
import { buildPowerShellJsonOutputStatements, powerShellUtf8OutputStatement } from './powershell-constrained-language'
import { customerSentence } from './agents/install-progress'
import { AppSettingsStore } from './app-settings'
import { setPageNamesUi } from './ui-page-names'
import type { DesktopBucketPackageId } from './desktop-package-bucket'
import { createMacosDesktopLatestVersionLookup } from './macos-desktop-app-update'
import { InstallationQueue } from './installation-queue'
import { installationQueueWaitingMessage } from './installation-queue-copy'
import { createAccountWorkGate } from './account-work-gate'
import { CommandRunnerError } from './command-runner'
import { InstallCancelledError, isInstallCancelledError } from './install-cancellation'
import { codexDesktopPackageProbeAccountMessage, parseWindowsProcessesJson } from './codex-desktop'
import { isCodexDesktopProbeFailure } from './codex-desktop-probe-failure'
import { powerShellLiteral } from './windows-elevation'
import type { NativeConfigInspection } from './config-files'
import {
  assertCodexDesktopUninstalled,
  buildCodexDesktopDarwinStatus,
  withCodexDesktopDarwinUpdate,
  createCodexDesktopService,
  buildCodexDesktopLaunchPlan,
  buildCodexDesktopCombinedProbeFailure,
  buildCodexDesktopCombinedProbeScript,
  codexDesktopCombinedProbeModules,
  buildCodexDesktopPackageInspectionScript,
  buildCodexDesktopPackageProbeScript,
  buildCodexDesktopProcessProbeScript,
  codexDesktopProcessCheckFailedMessage,
  collectCodexDesktopProcesses,
  buildCodexDesktopWorkspaceLaunchPlan,
  buildCodexDesktopWorkspaceUrl,
  buildCodexDesktopWindowsProbes,
  buildDesktopUpdateStatus,
  canAttemptCodexDesktopFirstInstallFallback,
  codexDesktopChineseLocaleAfterPlainFallback,
  initialCodexDesktopChineseLocale,
  buildCodexDesktopActivationFailureSummary,
  describeCodexDesktopLaunchFailure,
  resolveCodexDesktopStartMenuName,
  describeCodexDesktopLaunchWait,
  buildCodexDesktopResetScript,
  buildCodexDesktopStartAppProbeScript,
  buildCodexDesktopUninstallScript,
  codexDesktopAppxCommandModules,
  codexDesktopPackageInspectionModules,
  codexDesktopPackageProbeModules,
  codexDesktopProcessProbeModules,
  codexDesktopStartAppProbeModules,
  describeCodexDesktopResetFailure,
  startCodexDesktopLaunchHeartbeat,
  codexDesktopLaunchHeartbeatIntervalMs,
  codexDesktopNotStartedPrefix,
  processExistsFromSignalError,
  buildCodexDesktopSessionProcessProbeScript,
  parseCodexDesktopSessionProcessIds,
  isCodexDesktopAppExecutable,
  codexDesktopRunningFromProbeOutput,
  buildCodexDesktopStoreInstallCommand,
  describeCodexDesktopOfficialDownload,
  describeCodexDesktopStoreNotice,
  describeCodexDesktopStoreFailure,
  codexDesktopStoreExitCode,
  parseCodexDesktopStoreProgress,
  buildCodexDesktopStoreWaitMessage,
  codexDesktopStoreHeartbeatMs,
  shouldTryCodexDesktopStoreUpdate,
  describeCodexDesktopProbeProcessFailure,
  inspectCodexDesktopBeforeInstall,
  codexDesktopPackageProbeError,
  desktopMirrorUpdateAvailable,
  newestCodexDesktopVersion,
  buildCodexDesktopManifestBundle,
  resolveCodexDesktopUnchangedOutcome,
  fetchCodexDesktopOfficialVersion,
  downloadCodexDesktopPackage,
  downloadCodexDesktopOfficialPackage,
  downloadCodexDesktopBucketPackage,
  measureCodexDesktopOfficialSpeed,
  shouldContinueAfterCodexDesktopBucketInstall,
  shouldRetryCodexDesktopBucketWhenStale,
  toCodexDesktopInstallFailure,
  CodexDesktopInstallFailure,
  buildCodexDesktopOfficialPackageSource,
  codexDesktopOfficialDownloadLimitMs,
  codexDesktopSlowDownloadGraceMs,
  estimateCodexDesktopDownloadRemainingMs,
  isCodexDesktopDownloadTooSlow,
  inspectCodexDesktopPackageFile,
  launchThenWaitOutsideAccountWork,
  parseCodexDesktopCombinedProbeJson,
  validateCodexDesktopResourceUrl,
  toCodexDesktopMacInstallFailure,
  type CodexDesktopServiceOptions,
  type CodexDesktopWindowsProbes,
} from './codex-desktop-service'
import { codexDesktopInstallFailureReasons } from './codex-desktop-install-failure'
import { codexDesktopActivationBrokenMarker, codexDesktopActivationOfflineMarker, codexDesktopKnownIssueMarker, codexDesktopWindowsUpdateBlockedMarker } from './codex-desktop-known-issues'
import {
  desktopBucketIndexUrl, desktopPackageBucketOrigin, DesktopBucketIndexStaleError, DesktopBucketUnavailableError, downloadDesktopBucketPackage,
} from './desktop-package-bucket'
import { installMacosDesktopApp, MacosDesktopInstallError } from './macos-desktop-app-installer'
import { isMacosDesktopInstallFailure, macosDesktopNameTakenMessage, macosDesktopUpdateFailedMessage } from './macos-desktop-install-failure'
import { buildPowerShellModuleImportStatement } from './powershell-module-imports'

// The real bucket download runs; the spy only lets a test read back what this service handed it.
vi.mock('./desktop-package-bucket', async (importOriginal) => {
  const original = await importOriginal<typeof import('./desktop-package-bucket')>()
  return { ...original, downloadDesktopBucketPackage: vi.fn(original.downloadDesktopBucketPackage) }
})

const temporaryDirectories: string[] = []

describe('Codex Desktop AppModel launch diagnostics', () => {
  it('resets only the probed package, passing its name as a PowerShell literal', () => {
    const script = buildCodexDesktopResetScript("OpenAI.Codex_26.917.6896.0_x64__2p2nqsd0c76g0'; Remove-Item C:\\")
    expect(script).toContain("Reset-AppxPackage -Package 'OpenAI.Codex_26.917.6896.0_x64__2p2nqsd0c76g0''; Remove-Item C:\\'")
    expect(script).not.toMatch(/Remove-AppxPackage/)
    const scan = scanPowerShell(script)
    expect(scan.unterminated).toBe(false)
    expect(unbalancedBracket(scan.code)).toBeNull()
    expect(scan.code).not.toContain('Remove-Item')
  })

  it('points a failed reset at the same button in Windows settings, in plain words', () => {
    const generic = describeCodexDesktopResetFailure(new Error('Reset-AppxPackage : The term is not recognized'))
    const slow = describeCodexDesktopResetFailure(Object.assign(new Error('timeout'), { killed: true }))
    for (const message of [generic, slow]) {
      expect(message).toContain('「高级选项」→「重置」')
      expect(message).not.toMatch(/Reset-AppxPackage|PowerShell|AppX|Appx|0x[0-9A-F]{8}/i)
    }
    expect(slow).toContain('两分钟')
  })

  it('gives the three steps a customer can take', () => {
    const generic = describeCodexDesktopLaunchFailure()
    expect(generic.startsWith(codexDesktopNotStartedPrefix)).toBe(true)
    expect(generic).toContain('点击「重试」')
    expect(generic).toContain('开始菜单中搜索「Codex」')
    expect(generic).toContain('联系客服')
  })

  it.each([true, false])('keeps the actual launch outcome in the 1.0 agent notice (process seen: %s)', (processSeen) => {
    setPageNamesUi('1.0')
    try {
      for (const name of ['Codex', 'ChatGPT', 'X'.repeat(40)]) {
        const reason = describeCodexDesktopLaunchFailure({ waitedSeconds: 38, processSeen }, null, false, name)
        const shown = customerSentence(new Error(reason), '请重试或联系客服。')
        expect(shown).toBe(reason)
        expect(shown).toContain(processSeen ? '启动后随即退出' : '未能启动')
        expect(shown).toContain('等待 38 秒')
        expect(shown).toContain('点击「打开原版」')
        expect(shown).toContain(`搜索「${name}」`)
        expect(shown).toContain('「命令行」下的 Codex')
        expect(shown).toContain('联系客服')
      }
    } finally {
      setPageNamesUi('classic')
    }
  })

  it('says how long it waited and gives a start-menu check the customer can do alone', () => {
    // The approved wording (「开始菜单改」), word for word, with the name Windows shows in the Start menu.
    const notStarted = describeCodexDesktopLaunchFailure({ waitedSeconds: 38, processSeen: false }, null, false, 'ChatGPT')
    expect(notStarted).toBe('Codex 桌面端未能打开：等待 38 秒，Codex 未能启动。请关闭所有 Codex 窗口后点击「重试」。'
      + '如需确认是否为 Codex 自身问题，可在开始菜单中搜索「ChatGPT」并直接打开：如同样无法打开，则为 Codex 当前版本的问题，'
      + '可等待微软商店更新，或先使用 Codex CLI；如开始菜单中可以打开而星芒中无法打开，请联系客服。')

    // Windows handed back a process id and it was gone by the end: it started and quit on its own.
    const exited = describeCodexDesktopLaunchFailure({ waitedSeconds: 38, processSeen: true }, null, false, 'ChatGPT')
    expect(exited.startsWith('Codex 桌面端未能打开：等待 38 秒，Codex 启动后随即退出，未出现窗口。请关闭所有 Codex 窗口后点击「重试」。')).toBe(true)
    expect(exited.slice(exited.indexOf('请关闭'))).toBe(notStarted.slice(notStarted.indexOf('请关闭')))
    expect(exited).not.toContain('Codex 未能启动')
  })

  it('names the Start menu entry the way Windows shows it, and falls back to Codex when that name is unusable', () => {
    function searched(name?: string | null): string {
      const message = describeCodexDesktopLaunchFailure({ waitedSeconds: 45, processSeen: false }, null, false, name)
      return /开始菜单中搜索「([^」]*)」/.exec(message)?.[1] ?? ''
    }
    expect(searched('ChatGPT')).toBe('ChatGPT')
    expect(searched('  Codex Beta ')).toBe('Codex Beta')
    for (const unusable of [undefined, null, '', '   ', 'a\nb', 'ab\u0007', '「ChatGPT」', 'x'.repeat(41)]) {
      expect(searched(unusable)).toBe('Codex')
    }
    expect(resolveCodexDesktopStartMenuName('x'.repeat(40))).toBe('x'.repeat(40))
  })

  // Windows only refuses sandboxed store apps on these accounts; Codex Desktop
  // is a full-trust package and opened on the built-in Administrator test
  // machine. A failure there has the same causes as anywhere else.
  it('never blames the Windows account for a failed launch', () => {
    for (const message of [
      describeCodexDesktopLaunchFailure(),
      describeCodexDesktopLaunchFailure({ waitedSeconds: 45, processSeen: false }),
      describeCodexDesktopLaunchFailure({ waitedSeconds: 45, processSeen: true }, '26.924.2738.0'),
    ]) {
      expect(message).not.toMatch(/Administrator|用户账户控制|普通账户/)
    }
  })

  it('names the known-broken version and points to the command-line Codex instead of the start-menu check', () => {
    const message = describeCodexDesktopLaunchFailure({ waitedSeconds: 51, processSeen: false }, '26.924.2738.0')
    expect(message.startsWith(codexDesktopNotStartedPrefix)).toBe(true)
    expect(message).toContain('等待 51 秒，Codex 未成功启动')
    expect(message).toContain('您安装的版本（26.924.2738.0）')
    expect(message).toContain(codexDesktopKnownIssueMarker)
    expect(message).toContain('「改用 Codex CLI」')
    expect(message).not.toContain('开始菜单')
    expect(message).not.toMatch(/wsreset|AppModel|AppX|Appx|UAC|0x[0-9A-F]{8}|SID|Microsoft Store/i)

    const noOutcome = describeCodexDesktopLaunchFailure(undefined, '26.924.2738.0')
    expect(noOutcome).toContain('等待近一分钟')
    expect(noOutcome).toContain(codexDesktopKnownIssueMarker)

    expect(describeCodexDesktopLaunchFailure({ waitedSeconds: 45, processSeen: false }, null)).not.toContain(codexDesktopKnownIssueMarker)
  })

  it('asks for a restart, and nothing else, when Windows refused to start an installed Codex', () => {
    const message = describeCodexDesktopLaunchFailure({ waitedSeconds: 38, processSeen: false }, null, true)
    expect(message).toBe('Codex 桌面端未能打开：Codex 已安装，但 Windows 未能启动它，等待 38 秒仍未检测到 Codex 运行。重启电脑后通常可以恢复。')
    expect(message).toContain(codexDesktopActivationBrokenMarker)
    // The code stays in the runtime log; the customer sees no hex and no start-menu detour.
    expect(message).not.toMatch(/0x[0-9A-F]{8}|AppModel|AppX|Appx|开始菜单/i)
    // A known-broken version is a different problem (it times out after starting); the Windows refusal wins.
    expect(describeCodexDesktopLaunchFailure({ waitedSeconds: 38, processSeen: false }, '26.924.2738.0', true))
      .not.toContain(codexDesktopKnownIssueMarker)
    expect(describeCodexDesktopLaunchFailure(undefined, null, true)).toBe('Codex 桌面端未能打开：Codex 已安装，但 Windows 未能启动它，未检测到 Codex 运行。重启电脑后通常可以恢复。')
    // Without the flag nothing changes.
    expect(describeCodexDesktopLaunchFailure({ waitedSeconds: 45, processSeen: false })).not.toContain(codexDesktopActivationBrokenMarker)
  })

  it('calls it a Windows refusal only when the activation said not installed and never handed back a process', () => {
    const refused = new Error('Codex Desktop AppX 激活失败：(Exception from HRESULT: 0x80270254)')
    const timedOut = new Error('Codex Desktop AppX 激活失败：(Exception from HRESULT: 0x8027025A)')

    expect(buildCodexDesktopActivationFailureSummary([timedOut, refused], null)).toEqual({ windowsActivationBroken: true, windowsActivationOffline: false, windowsUpdateSuspect: false, cause: refused })
    // A process id means Windows did start it: that is the 「启动后随即退出」 case, not this one.
    expect(buildCodexDesktopActivationFailureSummary([refused], 18420)).toEqual({ windowsActivationBroken: false, windowsActivationOffline: false, windowsUpdateSuspect: false, cause: refused })
    expect(buildCodexDesktopActivationFailureSummary([timedOut], null)).toEqual({ windowsActivationBroken: false, windowsActivationOffline: false, windowsUpdateSuspect: false, cause: timedOut })
    // Nothing failed (plain Explorer launch, nothing came up): no cause to attach, and Windows gave no reason, so the update service is worth a look.
    expect(buildCodexDesktopActivationFailureSummary([], null)).toEqual({ windowsActivationBroken: false, windowsActivationOffline: false, windowsUpdateSuspect: true })
  })

  it('calls it a failed online check only when the activation hit a network code and never handed back a process', () => {
    const offline = new Error('Codex Desktop AppX 激活失败：(Exception from HRESULT: 0x80072EE2)')
    const refused = new Error('Codex Desktop AppX 激活失败：(Exception from HRESULT: 0x80270254)')

    expect(buildCodexDesktopActivationFailureSummary([offline], null)).toEqual({ windowsActivationBroken: false, windowsActivationOffline: true, windowsUpdateSuspect: false, cause: offline })
    // The Chinese launch failed offline, the plain activation then said not installed: both are reported, the message picks.
    expect(buildCodexDesktopActivationFailureSummary([offline, refused], null)).toEqual({ windowsActivationBroken: true, windowsActivationOffline: true, windowsUpdateSuspect: false, cause: refused })
    // One of the attempts did start a process: the online check went through after all.
    expect(buildCodexDesktopActivationFailureSummary([offline], 18420)).toEqual({ windowsActivationBroken: false, windowsActivationOffline: false, windowsUpdateSuspect: false, cause: offline })
  })

  it('sends the customer to the network, ahead of a restart, when Windows could not verify Codex online', () => {
    const message = describeCodexDesktopLaunchFailure({ waitedSeconds: 58, processSeen: false }, null, false, 'ChatGPT', true)
    expect(message).toBe('Codex 桌面端未能打开：Windows 打开 Codex 前需要联网向微软验证，本次验证超时，等待 58 秒仍未检测到 Codex 运行。网络恢复后重新打开即可。')
    expect(message).toContain(codexDesktopActivationOfflineMarker)
    expect(message).not.toMatch(/0x[0-9A-F]{8}|AppModel|AppX|Appx|开始菜单|重启/i)
    // Both codes seen: the network comes first, a later attempt with a working network falls to the restart card on its own.
    expect(describeCodexDesktopLaunchFailure({ waitedSeconds: 58, processSeen: false }, '26.924.2738.0', true, 'ChatGPT', true)).toBe(message)
    expect(describeCodexDesktopLaunchFailure(undefined, null, false, null, true)).toBe('Codex 桌面端未能打开：Windows 打开 Codex 前需要联网向微软验证，本次验证超时，未检测到 Codex 运行。网络恢复后重新打开即可。')
    // Without the flag nothing changes.
    expect(describeCodexDesktopLaunchFailure({ waitedSeconds: 45, processSeen: false }, null, true)).not.toContain(codexDesktopActivationOfflineMarker)
  })

  it('looks at the Windows Update service only when Windows timed out or said nothing, and never started Codex', () => {
    const timedOut = new Error('Codex Desktop AppX 激活失败：(异常来自 HRESULT:0x800705B4)')
    const refused = new Error('Codex Desktop AppX 激活失败：(Exception from HRESULT: 0x80270254)')
    const offline = new Error('Codex Desktop AppX 激活失败：(Exception from HRESULT: 0x80072EE2)')
    const other = new Error('Codex Desktop AppX 激活失败：(Exception from HRESULT: 0x80004005)')

    // The 21H2 machine whose Windows Update had been blocked: activation timed out and no process ever came.
    expect(buildCodexDesktopActivationFailureSummary([timedOut], null)).toEqual({ windowsActivationBroken: false, windowsActivationOffline: false, windowsUpdateSuspect: true, cause: timedOut })
    expect(buildCodexDesktopActivationFailureSummary([other, timedOut], null).windowsUpdateSuspect).toBe(true)
    // Windows started it after all, or named a reason that already has its own card.
    expect(buildCodexDesktopActivationFailureSummary([timedOut], 18420).windowsUpdateSuspect).toBe(false)
    expect(buildCodexDesktopActivationFailureSummary([timedOut, refused], null).windowsUpdateSuspect).toBe(false)
    expect(buildCodexDesktopActivationFailureSummary([offline, timedOut], null).windowsUpdateSuspect).toBe(false)
    // Some other code: not this case, keep the generic card without spending the probe.
    expect(buildCodexDesktopActivationFailureSummary([other], null).windowsUpdateSuspect).toBe(false)
  })

  it('sends the customer to turn Windows Update on once, after the network and restart cases and ahead of a known-broken version', () => {
    const message = describeCodexDesktopLaunchFailure({ waitedSeconds: 62, processSeen: false }, null, false, 'ChatGPT', false, true)
    // yoyo 2026-11-24（「更新框改」）批的原文。
    expect(message).toBe('Codex 桌面端未能打开：本机的 Windows 更新服务无法启动，Codex 首次启动所需的验证未能完成，等待 62 秒仍未检测到 Codex 运行。临时开启 Windows 更新并成功打开一次 Codex 后，可重新关闭更新。')
    expect(message).toContain(codexDesktopWindowsUpdateBlockedMarker)
    expect(message).not.toMatch(/0x[0-9A-F]{8}|AppModel|AppX|Appx|wuauserv|开始菜单|重启|重置/i)
    expect(describeCodexDesktopLaunchFailure(undefined, null, false, null, false, true)).toBe('Codex 桌面端未能打开：本机的 Windows 更新服务无法启动，Codex 首次启动所需的验证未能完成，未检测到 Codex 运行。临时开启 Windows 更新并成功打开一次 Codex 后，可重新关闭更新。')
    // With updates blocked no version opens, so this comes before the known-broken one.
    expect(describeCodexDesktopLaunchFailure({ waitedSeconds: 62, processSeen: false }, '26.924.2738.0', false, 'ChatGPT', false, true)).toBe(message)
    // The two cases Windows names by code keep their own sentence.
    expect(describeCodexDesktopLaunchFailure({ waitedSeconds: 62, processSeen: false }, null, false, 'ChatGPT', true, true)).toContain(codexDesktopActivationOfflineMarker)
    expect(describeCodexDesktopLaunchFailure({ waitedSeconds: 62, processSeen: false }, null, true, 'ChatGPT', false, true)).toContain(codexDesktopActivationBrokenMarker)
    // Without the flag nothing changes.
    expect(describeCodexDesktopLaunchFailure({ waitedSeconds: 62, processSeen: false }, null, false, 'ChatGPT', false)).not.toContain(codexDesktopWindowsUpdateBlockedMarker)
  })

  it('describes the launch wait in plain words and adds the start-menu hint after twenty seconds', () => {
    expect(describeCodexDesktopLaunchWait('preparing', 5)).toBe('正在准备打开 Codex 桌面端，已等待 5 秒。')
    expect(describeCodexDesktopLaunchWait('waiting-window', 15)).toBe('正在等待 Codex 桌面端的窗口出现，已等待 15 秒。Codex 首次打开有时需要一分钟。')
    expect(describeCodexDesktopLaunchWait('waiting-window', 20)).toBe('正在等待 Codex 桌面端的窗口出现，已等待 20 秒。Codex 首次打开有时需要一分钟，可先在开始菜单中查看其是否已打开。')
    for (const stage of ['preparing', 'waiting-window', 'switching-language'] as const) {
      expect(describeCodexDesktopLaunchWait(stage, 30)).not.toMatch(/PowerShell|AppModel|AppX|进程|PID|调试端口|CDP/i)
    }
  })

  it('says Codex is already open while its interface is switched to Chinese and never sends the customer to the start menu', () => {
    expect(describeCodexDesktopLaunchWait('switching-language', 8)).toBe('Codex 桌面端已打开，正在切换为中文界面，已等待 8 秒。')
    expect(describeCodexDesktopLaunchWait('switching-language', 25)).toBe('Codex 桌面端已打开，正在切换为中文界面，已等待 25 秒。')
    for (const elapsed of [5, 20, 45, 90]) {
      const message = describeCodexDesktopLaunchWait('switching-language', elapsed)
      expect(message).not.toContain('开始菜单')
      expect(message).not.toContain('Codex 桌面端的窗口出现')
    }
  })

  it('moves the heartbeat to the Chinese-switch sentence once the stage changes', () => {
    vi.useFakeTimers()
    try {
      let clock = 0
      const reports: Array<{ elapsedSeconds: number; message: string }> = []
      const heartbeat = startCodexDesktopLaunchHeartbeat((progress) => reports.push(progress), { now: () => clock })
      heartbeat.setStage('waiting-window')
      clock = 4 * codexDesktopLaunchHeartbeatIntervalMs
      vi.advanceTimersByTime(4 * codexDesktopLaunchHeartbeatIntervalMs)
      heartbeat.setStage('switching-language')
      clock = 5 * codexDesktopLaunchHeartbeatIntervalMs
      vi.advanceTimersByTime(codexDesktopLaunchHeartbeatIntervalMs)
      expect(reports.at(-2)?.message).toBe(describeCodexDesktopLaunchWait('waiting-window', 20))
      expect(reports.at(-1)).toEqual({ elapsedSeconds: 25, message: 'Codex 桌面端已打开，正在切换为中文界面，已等待 25 秒。' })
      heartbeat.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports elapsed time every interval and stays silent once stopped', () => {
    vi.useFakeTimers()
    try {
      let clock = 0
      const reports: Array<{ elapsedSeconds: number; message: string }> = []
      const heartbeat = startCodexDesktopLaunchHeartbeat((progress) => reports.push(progress), { now: () => clock })
      clock = codexDesktopLaunchHeartbeatIntervalMs
      vi.advanceTimersByTime(codexDesktopLaunchHeartbeatIntervalMs)
      expect(reports).toEqual([{ elapsedSeconds: 5, message: describeCodexDesktopLaunchWait('preparing', 5) }])
      heartbeat.setStage('waiting-window')
      clock = 4 * codexDesktopLaunchHeartbeatIntervalMs
      vi.advanceTimersByTime(codexDesktopLaunchHeartbeatIntervalMs)
      expect(reports[1]).toEqual({ elapsedSeconds: 20, message: describeCodexDesktopLaunchWait('waiting-window', 20) })
      expect(heartbeat.elapsedSeconds()).toBe(20)
      heartbeat.stop()
      clock = 10 * codexDesktopLaunchHeartbeatIntervalMs
      vi.advanceTimersByTime(5 * codexDesktopLaunchHeartbeatIntervalMs)
      expect(reports).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps Windows internals out of every sentence a customer can see', () => {
    for (const processSeen of [true, false]) {
      expect(describeCodexDesktopLaunchFailure({ waitedSeconds: 45, processSeen })).not.toMatch(/wsreset|AppModel|AppX|Appx|UAC|0x[0-9A-F]{8}|SID|Microsoft Store|反馈与诊断/i)
    }
    expect(describeCodexDesktopLaunchFailure()).not.toMatch(/wsreset|AppModel|AppX|Appx|UAC|0x[0-9A-F]{8}|SID|Microsoft Store|反馈与诊断/i)
  })

  it('counts a process that refuses the liveness probe as still running', () => {
    expect(processExistsFromSignalError(Object.assign(new Error('denied'), { code: 'EPERM' }))).toBe(true)
    expect(processExistsFromSignalError(Object.assign(new Error('gone'), { code: 'ESRCH' }))).toBe(false)
    expect(processExistsFromSignalError(null)).toBe(false)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

describe('Codex Desktop launch trust', () => {
  it('encodes a Windows workspace in the official Desktop deep link', () => {
    expect(buildCodexDesktopWorkspaceUrl('C:\\Users\\tester\\My Project')).toBe(
      'codex://threads/new?path=C%3A%5CUsers%5Ctester%5CMy+Project',
    )
    expect(() => buildCodexDesktopWorkspaceUrl('')).toThrow('项目文件夹无效')
    expect(() => buildCodexDesktopWorkspaceUrl('relative\\project')).toThrow('项目文件夹无效')
    expect(() => buildCodexDesktopWorkspaceUrl(`C:\\${'x'.repeat(32_767)}`)).toThrow('项目文件夹无效')
  })

  it.runIf(process.platform === 'win32')('keeps workspace launch on the trusted Explorer path', () => {
    const plan = buildCodexDesktopWorkspaceLaunchPlan(
      'OpenAI.Codex_123!App',
      'C:\\Users\\tester\\My Project',
      {
        ...process.env,
        PATH: 'C:\\Users\\tester\\AppData\\Roaming\\npm',
      },
    )

    expect(path.win32.isAbsolute(plan.executable)).toBe(true)
    expect(plan.executable.toLowerCase()).toMatch(/\\windows\\explorer\.exe$/)
    expect(plan.args).toEqual(['codex://threads/new?path=C%3A%5CUsers%5Ctester%5CMy+Project'])
    expect(plan.env.PATH).not.toContain('C:\\Users\\tester')
  })

  it.runIf(process.platform === 'win32')('uses the canonical SystemRoot Explorer and drops user runtime injection variables', () => {
    const plan = buildCodexDesktopLaunchPlan(
      'OpenAI.Codex_123!App',
      {
        ...process.env,
        PATH: 'C:\\Users\\tester\\AppData\\Roaming\\npm',
        DOTNET_STARTUP_HOOKS: 'C:\\Users\\tester\\payload.dll',
      },
    )

    expect(path.win32.isAbsolute(plan.executable)).toBe(true)
    expect(plan.executable.toLowerCase()).toMatch(/\\windows\\explorer\.exe$/)
    expect(plan.cwd.toLowerCase()).toBe(path.dirname(plan.executable).toLowerCase())
    expect(plan.cwd).not.toContain('C:\\Users\\tester')
    expect(plan.args).toEqual(['shell:AppsFolder\\OpenAI.Codex_123!App'])
    expect(plan.env.PATH).not.toContain('C:\\Users\\tester')
    expect(plan.env.DOTNET_STARTUP_HOOKS).toBeUndefined()
  })
})

describe('Codex Desktop update state', () => {
  it('allows first install when only another Windows account has a running package', () => {
    const processes = parseWindowsProcessesJson(JSON.stringify({
      ProcessId: 101,
      ParentProcessId: 0,
      Name: 'ChatGPT.exe',
      ExecutablePath: 'C:\\WindowsApps\\OpenAI.Codex_26.715.0.0_x64__id\\ChatGPT.exe',
      OwnerSid: 'S-1-5-21-5678',
      CurrentOwnerSid: 'S-1-5-21-1234',
      SessionId: 2,
      CurrentSessionId: 2,
      PackageFamilyName: 'OpenAI.Codex_id',
    }))
    expect(canAttemptCodexDesktopFirstInstallFallback(null, null, processes, true)).toBe(true)
  })

  it('allows historical fallback only when every local install probe is empty', () => {
    expect(canAttemptCodexDesktopFirstInstallFallback(null, null, [])).toBe(true)
    expect(canAttemptCodexDesktopFirstInstallFallback(null, { name: 'Codex', appId: 'OpenAI.Codex!App' }, [])).toBe(false)
    expect(canAttemptCodexDesktopFirstInstallFallback(
      null,
      { name: '残留入口', appId: 'OpenAI.Codex_2p2nqsd0c76g0!App' },
      [],
      true,
    )).toBe(true)
    expect(canAttemptCodexDesktopFirstInstallFallback(null, null, [{
      processId: 1,
      parentProcessId: 0,
      name: 'Codex.exe',
      executablePath: 'C:\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__abc\\Codex.exe',
    }])).toBe(false)
    expect(canAttemptCodexDesktopFirstInstallFallback({
      name: 'OpenAI.Codex',
      version: '1.0.0.0',
      packageFullName: 'OpenAI.Codex_1.0.0.0_x64__abc',
      packageFamilyName: 'OpenAI.Codex_abc',
      installLocation: 'C:\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__abc',
    }, null, [])).toBe(false)
  })

  it('only marks an update installable when the domestic line (the bucket) has a newer package', () => {
    expect(desktopMirrorUpdateAvailable(null, '26.721.3996.0')).toBe(true)
    expect(desktopMirrorUpdateAvailable('26.715.8383.0', '26.721.3996.0')).toBe(true)
    expect(desktopMirrorUpdateAvailable('26.721.3996.0', '26.721.3996.0')).toBe(false)
    expect(desktopMirrorUpdateAvailable('26.721.4979.0', '26.721.3996.0')).toBe(false)
    expect(desktopMirrorUpdateAvailable('invalid', '26.721.3996.0')).toBeNull()
    expect(desktopMirrorUpdateAvailable('26.721.3996.0', null)).toBeNull()
  })

  it('reads the bucket as the domestic line and takes the newer of it and the official feed as latest', () => {
    const checkedAt = '2026-11-24T00:00:00.000Z'
    expect(buildCodexDesktopManifestBundle(
      { status: 'fulfilled', value: '26.1120.1.0' },
      { status: 'fulfilled', value: '26.1110.1.0' },
      checkedAt,
    )).toEqual({
      bundle: {
        latest: { status: 'checked', version: '26.1120.1.0', source: 'official-manifest', checkedAt, error: null },
        mirror: { version: '26.1110.1.0', checkedAt, error: null },
        officialVersion: '26.1120.1.0',
      },
      failed: false,
    })
    // 官网读不到时，桶里那一版照样是首页的最新版，首页照样能说「可更新」。
    expect(buildCodexDesktopManifestBundle(
      { status: 'rejected', reason: new Error('查询超时') },
      { status: 'fulfilled', value: '26.1110.1.0' },
      checkedAt,
    )).toEqual({
      bundle: {
        latest: { status: 'checked', version: '26.1110.1.0', source: 'official-manifest', checkedAt, error: null },
        mirror: { version: '26.1110.1.0', checkedAt, error: null },
        officialVersion: null,
      },
      failed: true,
    })
  })

  it('keeps a bucket failure on the domestic line without hiding the official version', () => {
    const checkedAt = '2026-11-24T00:00:00.000Z'
    const { bundle, failed } = buildCodexDesktopManifestBundle(
      { status: 'fulfilled', value: '26.1120.1.0' },
      { status: 'rejected', reason: new Error('读取存储桶清单超时') },
      checkedAt,
    )
    expect(failed).toBe(true)
    expect(bundle.latest).toMatchObject({ status: 'checked', version: '26.1120.1.0', error: null })
    expect(bundle.mirror).toEqual({ version: null, checkedAt, error: '国内下载线路：读取存储桶清单超时' })
    // 桶没读到就不说「可更新」：官网领先的那一版星芒这次未必拿得到。
    expect(desktopMirrorUpdateAvailable('26.1110.1.0', bundle.mirror.version)).toBeNull()
  })

  it('reports both failures when neither the official feed nor the bucket can be read', () => {
    const checkedAt = '2026-11-24T00:00:00.000Z'
    const { bundle, failed } = buildCodexDesktopManifestBundle(
      { status: 'rejected', reason: new Error('返回 HTTP 503') },
      { status: 'rejected', reason: new Error('存储桶清单返回 HTTP 404') },
      checkedAt,
    )
    expect(failed).toBe(true)
    expect(bundle.latest).toEqual({
      status: 'failed',
      version: null,
      source: 'official-manifest',
      checkedAt,
      error: 'OpenAI 官方源：返回 HTTP 503；国内下载线路：存储桶清单返回 HTTP 404',
    })
    expect(bundle.officialVersion).toBeNull()
  })

  it('treats a service without the bucket as having no domestic line rather than a failed one', () => {
    const checkedAt = '2026-11-24T00:00:00.000Z'
    const { bundle, failed } = buildCodexDesktopManifestBundle(
      { status: 'fulfilled', value: '26.1120.1.0' },
      { status: 'fulfilled', value: null },
      checkedAt,
    )
    expect(failed).toBe(false)
    expect(bundle.mirror).toEqual({ version: null, checkedAt, error: null })
    expect(bundle.latest.version).toBe('26.1120.1.0')
  })

  it('picks the newer of the official and bucket versions, trusting the official one when they cannot be compared', () => {
    expect(newestCodexDesktopVersion('26.1120.1.0', '26.1110.1.0')).toBe('26.1120.1.0')
    expect(newestCodexDesktopVersion('26.1110.1.0', '26.1120.1.0')).toBe('26.1120.1.0')
    expect(newestCodexDesktopVersion(null, '26.1110.1.0')).toBe('26.1110.1.0')
    expect(newestCodexDesktopVersion('26.1120.1.0', null)).toBe('26.1120.1.0')
    expect(newestCodexDesktopVersion('26.1120.1.0', 'invalid')).toBe('26.1120.1.0')
    expect(newestCodexDesktopVersion(null, null)).toBeNull()
  })

  it('reports an update as unchanged once the bucket build is not newer than the installed one', () => {
    expect(resolveCodexDesktopUnchangedOutcome('26.1110.1.0', '26.1110.1.0', '26.1110.1.0', false)).toEqual({
      result: { action: 'unchanged', previousVersion: '26.1110.1.0', installedVersion: '26.1110.1.0' },
      message: 'Codex 桌面端 26.1110.1.0 已是国内下载线路上的最新版本',
    })
    expect(resolveCodexDesktopUnchangedOutcome('26.1120.1.0', '26.1110.1.0', '26.1110.1.0', false)?.message)
      .toBe('本机的 Codex 桌面端 26.1120.1.0 比国内下载线路上的版本更新，无需更新')
  })

  it('names the Store build when the official feed is ahead of the bucket, except on a machine without the Store', () => {
    expect(resolveCodexDesktopUnchangedOutcome('26.1110.1.0', '26.1110.1.0', '26.1120.1.0', false)).toEqual({
      result: { action: 'unchanged', previousVersion: '26.1110.1.0', installedVersion: '26.1110.1.0', storeNewerVersion: '26.1120.1.0' },
      message: 'Codex 桌面端 26.1110.1.0 已是国内下载线路上的最新版本；微软商店已提供 26.1120.1.0，国内下载线路尚未同步，可前往微软商店更新',
    })
    expect(resolveCodexDesktopUnchangedOutcome('26.1110.1.0', '26.1110.1.0', '26.1120.1.0', true)).toEqual({
      result: { action: 'unchanged', previousVersion: '26.1110.1.0', installedVersion: '26.1110.1.0' },
      message: 'Codex 桌面端 26.1110.1.0 已是国内下载线路上的最新版本',
    })
  })

  it('leaves a first install, an unread bucket and a newer bucket build to the failure path', () => {
    expect(resolveCodexDesktopUnchangedOutcome(null, '26.1110.1.0', '26.1110.1.0', false)).toBeNull()
    expect(resolveCodexDesktopUnchangedOutcome('26.1110.1.0', null, '26.1120.1.0', false)).toBeNull()
    expect(resolveCodexDesktopUnchangedOutcome('26.1100.1.0', '26.1110.1.0', '26.1110.1.0', false)).toBeNull()
    expect(() => resolveCodexDesktopUnchangedOutcome('invalid', '26.1110.1.0', null, false)).toThrow('无法比较已安装版本')
  })

  it('words the end of the line in plain words when no route had anything to install', () => {
    const attempt = { storeFailure: '无法连接微软商店', storeExitCode: null, updating: false, officialFailure: 'OpenAI 官网连接或下载超时' }
    expect(toCodexDesktopInstallFailure(new Error('国内下载线路暂时没有可安装的 Codex 桌面端版本'), attempt))
      .toMatchObject({ reason: 'unavailable' })
    expect(toCodexDesktopInstallFailure(new Error('读取存储桶清单超时'), attempt)).toMatchObject({ reason: 'unreachable' })
    expect(toCodexDesktopInstallFailure(new Error('存储桶清单里没有这台电脑能用的安装包，或清单格式对不上'), attempt))
      .toMatchObject({ reason: 'unavailable' })
  })

  it('lets the official manifest and package redirect only to the very same resource', () => {
    const original = 'https://persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix'
    expect(validateCodexDesktopResourceUrl(original, original).href).toBe(original)
    for (const target of [
      'https://attacker.example/codex-app-prod/ChatGPT-x64.msix',
      'https://persistent.oaistatic.com/codex-app-prod/ChatGPT-arm64.msix',
      `${original}?X-Amz-Signature=${'b'.repeat(64)}`,
      'http://persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix',
      'https://persistent.oaistatic.com:8443/codex-app-prod/ChatGPT-x64.msix',
      'https://user@persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix',
      // 第三方的国内镜像和它背后的对象存储 2026-11-24 起一律不认。
      'https://codexapp.agentsmirror.com/latest/win-x64',
      'https://fgws3-ocloud.ihep.ac.cn/20830-codex/latest/win-x64',
    ]) {
      expect(() => validateCodexDesktopResourceUrl(target, original)).toThrow('不受信任的重定向')
    }
    expect(() => validateCodexDesktopResourceUrl(`${original}?x=1`, `${original}?x=1`)).toThrow('不受信任的查询参数')
  })

  it('reads the official version from the OpenAI feed and nowhere else', async () => {
    const requested: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requested.push(String(input))
      expect(init).toMatchObject({ redirect: 'manual' })
      const response = new Response(JSON.stringify({
        schemaVersion: 1,
        buildVersion: '26.1120.1.0',
        storeProductId: '9PLM9XGG6VKS',
        packageIdentity: 'OpenAI.Codex',
      }), { headers: { 'Content-Type': 'application/json' } })
      Object.defineProperty(response, 'url', { value: String(input) })
      return response
    })
    await expect(fetchCodexDesktopOfficialVersion(fetchMock)).resolves.toBe('26.1120.1.0')
    expect(requested).toEqual(['https://persistent.oaistatic.com/codex-app-prod/windows-store-update.json'])
  })

  it('refuses an official feed that is not JSON, names another product, fails or redirects elsewhere', async () => {
    function respond(body: string | null, init: ResponseInit) {
      return vi.fn(async (input: string | URL | Request) => {
        const response = new Response(body, init)
        Object.defineProperty(response, 'url', { value: String(input) })
        return response
      })
    }
    const json = { headers: { 'Content-Type': 'application/json' } }
    await expect(fetchCodexDesktopOfficialVersion(respond('<html></html>', { headers: { 'Content-Type': 'text/html' } })))
      .rejects.toThrow('返回的不是 JSON 响应')
    await expect(fetchCodexDesktopOfficialVersion(respond(JSON.stringify({
      schemaVersion: 1,
      buildVersion: '26.1120.1.0',
      storeProductId: '9PLM9XGG6VKS',
      packageIdentity: 'Untrusted.App',
    }), json))).rejects.toThrow('schema、产品 ID 或包身份校验失败')
    await expect(fetchCodexDesktopOfficialVersion(respond(null, { ...json, status: 503 }))).rejects.toThrow('返回 HTTP 503')
    await expect(fetchCodexDesktopOfficialVersion(respond(null, {
      status: 302,
      headers: { Location: 'https://codexapp.agentsmirror.com/latest/manifest' },
    }))).rejects.toThrow('不受信任的重定向')
  })

  it('rejects an untrusted package redirect before writing a file', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-msix-redirect-'))
    temporaryDirectories.push(directory)
    const destination = path.join(directory, 'Codex.msix')
    const response = new Response(null, {
      status: 302,
      headers: { Location: 'https://attacker.example/Codex.msix' },
    })
    Object.defineProperty(response, 'url', {
      value: 'https://persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix',
    })
    const fetchMock = vi.fn().mockResolvedValue(response)

    await expect(downloadCodexDesktopPackage(
      buildCodexDesktopOfficialPackageSource('x64'),
      destination,
      () => undefined,
      fetchMock,
    )).rejects.toThrow('不受信任的重定向')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fs.existsSync(destination)).toBe(false)
  })

  it('streams an MSIX response to disk and reports bounded progress', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-msix-download-'))
    temporaryDirectories.push(directory)
    const destination = path.join(directory, 'Codex.msix')
    const bytes = Buffer.alloc(10 * 1024 * 1024, 0x41)
    const response = new Response(bytes, {
      headers: {
        'Content-Type': 'application/vnd.ms-appx',
        'Content-Length': String(bytes.byteLength),
      },
    })
    Object.defineProperty(response, 'url', { value: 'https://mirror.example.cn/Codex.msix' })
    const fetchMock = vi.fn().mockResolvedValue(response)
    const progress: number[] = []

    const result = await downloadCodexDesktopPackage(
      { label: '测试源', url: 'https://mirror.example.cn/Codex.msix' },
      destination,
      (value) => progress.push(value.percent),
      fetchMock,
    )

    expect(fs.statSync(destination).size).toBe(bytes.byteLength)
    expect(result).toEqual({
      transferred: bytes.byteLength,
      total: bytes.byteLength,
      sha256Base64: createHash('sha256').update(bytes).digest('base64'),
    })
    expect(progress.at(-1)).toBe(100)
    expect(progress.every((value) => value >= 0 && value <= 100)).toBe(true)
  })

  it('continues a dropped download from where it stopped and keeps the progress going', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-msix-resume-'))
    temporaryDirectories.push(directory)
    const destination = path.join(directory, 'Codex.msix')
    const bytes = Buffer.alloc(10 * 1024 * 1024, 0x42)
    const cut = 4 * 1024 * 1024
    const url = 'https://mirror.example.cn/Codex.msix'
    const ranges: Array<string | null> = []
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const range = new Headers(init?.headers).get('range')
      ranges.push(range)
      let sent = false
      const response = range
        ? new Response(new Uint8Array(bytes.subarray(cut)), {
          status: 206,
          headers: {
            'Content-Type': 'application/vnd.ms-appx',
            'Content-Range': `bytes ${cut}-${bytes.byteLength - 1}/${bytes.byteLength}`,
          },
        })
        : new Response(new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent) {
              controller.error(new TypeError('fetch failed'))
              return
            }
            sent = true
            controller.enqueue(new Uint8Array(bytes.subarray(0, cut)))
          },
        }), {
          headers: {
            'Content-Type': 'application/vnd.ms-appx',
            'Content-Length': String(bytes.byteLength),
            ETag: '"msix"',
          },
        })
      Object.defineProperty(response, 'url', { value: url })
      return response
    })
    const progress: Array<{ percent: number; resuming?: boolean }> = []

    const result = await downloadCodexDesktopPackage(
      { label: '测试源', url },
      destination,
      ({ percent, resuming }) => progress.push({ percent, resuming }),
      fetchMock,
      undefined,
      { wait: async () => undefined },
    )

    expect(ranges).toEqual([null, `bytes=${cut}-`])
    expect(result.transferred).toBe(bytes.byteLength)
    expect(fs.readFileSync(destination).equals(bytes)).toBe(true)
    expect(progress).toContainEqual({ percent: 40, resuming: true })
    const percents = progress.map((entry) => entry.percent)
    expect(percents.every((value, index) => index === 0 || value >= percents[index - 1])).toBe(true)
    expect(percents.at(-1)).toBe(100)
  })

  it('rejects an HTML response and leaves no partial package', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-msix-download-'))
    temporaryDirectories.push(directory)
    const destination = path.join(directory, 'Codex.msix')
    const response = new Response('<html>site fallback</html>', {
      headers: {
        'Content-Type': 'text/html',
        'Content-Length': '26',
      },
    })
    Object.defineProperty(response, 'url', { value: 'https://mirror.example.cn/Codex.msix' })

    await expect(downloadCodexDesktopPackage(
      { label: '测试源', url: 'https://mirror.example.cn/Codex.msix' },
      destination,
      () => undefined,
      vi.fn().mockResolvedValue(response),
    )).rejects.toThrow('返回的不是 MSIX 文件')
    expect(fs.existsSync(destination)).toBe(false)
  })

  // These two used to build a real MSIX with Compress-Archive and hand it to a real
  // powershell.exe, two cold starts per test; on a busy windows-latest runner the inspection
  // was killed at its own 90-second budget (run 35809812859). What they checked is what this
  // module hands PowerShell, what the script does before it touches the manifest, and what
  // comes back, so each of those is checked directly on every platform.
  it('hands PowerShell the package path only as quoted data and reads the metadata it prints', async () => {
    const hostilePath = "D:\\下载缓存\\O'Brien; $(Write-Output XINGMANG_TEST_INJECTION) & Codex.msix"
    const calls: Array<{ executable: string; argv: string[]; options: { env: NodeJS.ProcessEnv; timeoutMs: number; maxOutputBytes: number } }> = []
    const previousNodeOptions = process.env.NODE_OPTIONS
    process.env.NODE_OPTIONS = '--require C:\\Users\\Public\\hook.js'
    let metadata: Awaited<ReturnType<typeof inspectCodexDesktopPackageFile>>
    try {
      metadata = await inspectCodexDesktopPackageFile(hostilePath, {
        resolvePowerShell: () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
        run: async (executable, argv, options) => {
          calls.push({ executable, argv, options })
          return '{"name":"OpenAI.Codex","version":"26.721.3996.0","architecture":"x64","publisher":"CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B","hasSignature":true}\r\n'
        },
      })
    } finally {
      if (previousNodeOptions === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = previousNodeOptions
    }
    expect(metadata).toEqual({
      name: 'OpenAI.Codex',
      version: '26.721.3996.0',
      architecture: 'x64',
      publisher: 'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B',
      hasSignature: true,
    })
    expect(calls).toHaveLength(1)
    const [call] = calls
    expect(call.executable).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
    expect(call.argv).toEqual(['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', buildCodexDesktopPackageInspectionScript(hostilePath)])
    expect(call.options.env.NODE_OPTIONS).toBeUndefined()
    expect(call.options.timeoutMs).toBe(90_000)
    expect(call.options.maxOutputBytes).toBe(1024 * 1024)

    const scan = scanPowerShell(call.argv[4])
    expect(scan.unterminated).toBe(false)
    expect(unbalancedBracket(scan.code)).toBeNull()
    expect(scan.literals).toContain(hostilePath)
    expect(scan.code).not.toContain('XINGMANG_TEST_INJECTION')
    for (const body of scan.expandable) expect(body).not.toContain('XINGMANG_TEST_INJECTION')
  })

  it('checks the manifest size before decompressing it and parses it without DTDs or resolvers', () => {
    const scan = scanPowerShell(buildCodexDesktopPackageInspectionScript('C:\\Temp\\Codex.msix'))
    expect(scan.code).toContain('$archive = [System.IO.Compression.ZipFile]::OpenRead(\'\')')
    expect(scan.literals).toEqual(expect.arrayContaining(['C:\\Temp\\Codex.msix', 'AppxManifest.xml', 'AppxSignature.p7x']))
    expect(scan.code).toContain("$_.FullName -ieq ''")
    const sizeCheck = scan.code.indexOf('$manifestEntry.Length -gt 1048576')
    const open = scan.code.indexOf('$manifestEntry.Open()')
    const reader = scan.code.indexOf('[System.Xml.XmlReader]::Create($stream, $settings)')
    expect(sizeCheck).toBeGreaterThan(0)
    expect(sizeCheck).toBeLessThan(open)
    expect(scan.code.slice(scan.code.indexOf('$manifestEntry.Length -le 0'), open)).toContain("throw ''")
    for (const setting of [
      '$settings.DtdProcessing = [System.Xml.DtdProcessing]::Prohibit',
      '$settings.XmlResolver = $null',
      '$settings.MaxCharactersInDocument = 1048576',
    ]) {
      const at = scan.code.indexOf(setting)
      expect(at).toBeGreaterThan(open)
      expect(at).toBeLessThan(reader)
    }
    expect(scan.code).toContain('$manifest.XmlResolver = $null')
    expect(scan.literals).toContain('AppxManifest.xml 大小无效或超过 1 MiB 安全上限')
    expect(scan.code).toContain('hasSignature = ($null -ne $signatureEntry)')
    expect(scan.code).toContain('ConvertTo-Json -Compress')
  })

  it('reports an unreadable answer as unreadable and passes a refusal through untouched', async () => {
    const resolvePowerShell = () => 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
    await expect(inspectCodexDesktopPackageFile('C:\\Temp\\Codex.msix', { resolvePowerShell, run: async () => 'not json' }))
      .rejects.toThrow('无法读取 Codex Desktop 安装包元数据')
    await expect(inspectCodexDesktopPackageFile('C:\\Temp\\Codex.msix', {
      resolvePowerShell,
      run: async () => { throw new Error('AppxManifest.xml 大小无效或超过 1 MiB 安全上限') },
    })).rejects.toThrow('1 MiB 安全上限')
  })
})

describe('Codex Desktop progress notices', () => {
  it('says the store is missing instead of that it failed, before coming back to the bucket', () => {
    const notice = describeCodexDesktopStoreNotice({ storeFailure: null, storeUnavailable: true })
    expect(notice).toBe('本机没有微软商店，直接通过国内线路安装：')
    expect(notice).not.toContain('没装上')
  })

  it('names a missing store installer as a missing part, not a store failure', () => {
    expect(describeCodexDesktopStoreNotice({
      storeFailure: '本机的微软商店安装组件不可用',
      storeInstallerMissing: true,
    })).toBe('微软商店缺少安装组件，先通过国内线路安装：')
    expect(describeCodexDesktopStoreNotice({ storeFailure: null })).toBe('')
  })

  it('keeps the Microsoft Store failure in front of the bucket download', () => {
    expect(describeCodexDesktopStoreNotice({ storeFailure: '无法连接微软商店' }))
      .toBe('微软商店安装失败（无法连接微软商店），')
  })

  it('refuses a service built without the proxy-aware download fetch', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-fetch-'))
    temporaryDirectories.push(directory)
    const { downloadFetch, ...withoutDownloadFetch } = {
      platform: 'linux' as const,
      installationQueue: new InstallationQueue(),
      createInstallTemporaryDirectory: async () => { throw new Error('未使用') },
      detectMacosCodexApp: async () => { throw new Error('未使用') },
      executeCommand: async () => { throw new Error('未使用') },
      codexEnv: {},
      store: new AppSettingsStore(path.join(directory, 'settings.json'), directory),
      inspectNativeProviderConfig: () => relayCodexConfig(directory),
      spawnDetached: async () => { throw new Error('未使用') },
      downloadFetch: async () => { throw new Error('未使用') },
    } satisfies CodexDesktopServiceOptions
    expect(typeof downloadFetch).toBe('function')
    // 全局 fetch 不读系统代理，漏传就等于开着加速也走直连。这一行本该编译不过。
    // @ts-expect-error downloadFetch 是必填项
    const incomplete: CodexDesktopServiceOptions = withoutDownloadFetch
    expect(incomplete.platform).toBe('linux')
  })
})

describe('Codex Desktop update state', () => {
  it('reports the official newer Windows build as available', () => {
    expect(buildDesktopUpdateStatus('26.715.8383.0', {
      status: 'checked',
      version: '26.721.3996.0',
      source: 'official-manifest',
      checkedAt: '2026-07-24T00:00:00.000Z',
      error: null,
    })).toEqual({
      latestVersion: '26.721.3996.0',
      updateAvailable: true,
      updateSource: 'official-manifest',
      updateCheck: 'checked',
      updateState: 'available',
      updateCheckedAt: '2026-07-24T00:00:00.000Z',
      updateError: null,
    })
  })

  it('keeps manifest failures unknown instead of claiming latest', () => {
    expect(buildDesktopUpdateStatus('26.715.8383.0', {
      status: 'failed',
      version: null,
      source: 'official-manifest',
      checkedAt: '2026-07-24T00:00:00.000Z',
      error: '官方更新清单 schema 校验失败',
    })).toMatchObject({
      latestVersion: null,
      updateAvailable: null,
      updateCheck: 'failed',
      updateState: 'unknown',
      updateError: '官方更新清单 schema 校验失败',
    })
  })
})

describe('buildCodexDesktopWindowsProbes', () => {
  const match = { name: 'Codex', appId: 'OpenAI.Codex!App' }
  const processes = [{
    processId: 1,
    parentProcessId: 0,
    name: 'Codex.exe',
    executablePath: 'C:\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__abc\\Codex.exe',
  }]
  const packageProbe = { value: null, error: null }
  const mirrorProbe = { version: '1.0.0', checkedAt: '2026-08-08T00:00:00.000Z', error: null }

  it('keeps every probe result when all four branches resolve', () => {
    const result: CodexDesktopWindowsProbes = buildCodexDesktopWindowsProbes(
      { status: 'fulfilled', value: match },
      { status: 'fulfilled', value: processes },
      { status: 'fulfilled', value: packageProbe },
      { status: 'fulfilled', value: mirrorProbe },
    )
    expect(result).toEqual({
      match,
      processes,
      packageProbe,
      mirrorProbe,
      detectionFailed: false,
      detectionError: null,
    })
  })

  it('flags detectionFailed when an install-determining probe rejects', () => {
    const result = buildCodexDesktopWindowsProbes(
      { status: 'rejected', reason: new Error('Get-StartApps 超时') },
      { status: 'fulfilled', value: [] },
      { status: 'fulfilled', value: packageProbe },
      { status: 'fulfilled', value: mirrorProbe },
    )
    expect(result.match).toBeNull()
    expect(result.detectionFailed).toBe(true)
    expect(result.detectionError).toBe('Get-StartApps 超时')
  })

  it('does not flag detectionFailed when only the domestic-line version probe rejects', () => {
    // The bucket version probe already surfaces its own failure through mirrorError;
    // it must not also blank out an otherwise confidently known install state.
    const result = buildCodexDesktopWindowsProbes(
      { status: 'fulfilled', value: null },
      { status: 'fulfilled', value: [] },
      { status: 'fulfilled', value: packageProbe },
      { status: 'rejected', reason: new Error('存储桶清单下载超时') },
      '2026-08-08T00:00:00.000Z',
    )
    expect(result.detectionFailed).toBe(false)
    expect(result.detectionError).toBeNull()
    expect(result.mirrorProbe).toEqual({
      version: null,
      checkedAt: '2026-08-08T00:00:00.000Z',
      error: '存储桶清单下载超时',
    })
  })

  it('joins multiple install-detection failures into one message', () => {
    const result = buildCodexDesktopWindowsProbes(
      { status: 'rejected', reason: new Error('Get-StartApps 超时') },
      { status: 'fulfilled', value: [] },
      { status: 'rejected', reason: new Error('Get-AppxPackage 拒绝访问') },
      { status: 'fulfilled', value: mirrorProbe },
    )
    expect(result.detectionFailed).toBe(true)
    expect(result.detectionError).toBe('Get-StartApps 超时；Get-AppxPackage 拒绝访问')
    expect(result.packageProbe).toEqual({ value: null, error: 'Get-AppxPackage 拒绝访问' })
  })

  it('treats a fulfilled but inconclusive Appx probe as a detection failure', () => {
    const result = buildCodexDesktopWindowsProbes(
      { status: 'fulfilled', value: null },
      { status: 'fulfilled', value: [] },
      {
        status: 'fulfilled',
        value: {
          value: null,
          error: '当前用户未检测到 Codex Desktop，系统拒绝读取其他用户的安装信息。',
          source: null,
          confirmedAbsent: false,
        },
      },
      { status: 'fulfilled', value: mirrorProbe },
    )

    expect(result.detectionFailed).toBe(true)
    expect(result.detectionError).toBe('当前用户未检测到 Codex Desktop，系统拒绝读取其他用户的安装信息。')
  })

  it('does not let an Appx permission warning hide independent process evidence', () => {
    const result = buildCodexDesktopWindowsProbes(
      { status: 'fulfilled', value: null },
      { status: 'fulfilled', value: processes },
      {
        status: 'fulfilled',
        value: {
          value: null,
          error: '当前用户未检测到 Codex Desktop，系统拒绝读取其他用户的安装信息。',
          source: null,
          confirmedAbsent: false,
        },
      },
      { status: 'fulfilled', value: mirrorProbe },
    )

    expect(result.detectionFailed).toBe(false)
    expect(result.detectionError).toBeNull()
  })
})

describe('Codex Desktop Appx probe script', () => {
  it('uses only the current-user result so another account cannot block first install', () => {
    const script = buildCodexDesktopPackageProbeScript()
    const currentProbe = script.indexOf("Get-AppxPackage -Name 'OpenAI.Codex*'")

    expect(currentProbe).toBeGreaterThanOrEqual(0)
    expect(script).not.toContain("Get-AppxPackage -AllUsers -Name 'OpenAI.Codex*'")
    expect(script).toContain('$packages = $currentPackages')
    expect(script).toContain("$source = if ($currentPackages.Count -gt 0) { 'current-user' } else { $null }")
    expect(script).toContain('$currentProbeSucceeded = $null -eq $currentError')
    expect(script).toContain('$confirmedAbsent = $currentProbeSucceeded -and $currentPackages.Count -eq 0')
  })

  it('writes the one customer sentence the parser lets through', () => {
    // 解析时只认这一句原样上屏（codex-desktop.ts），脚本得照同一份拼。
    expect(buildCodexDesktopPackageProbeScript()).toContain(`$errorMessage = ${powerShellLiteral(codexDesktopPackageProbeAccountMessage)}`)
    expect(buildCodexDesktopCombinedProbeScript()).toContain(`$errorMessage = ${powerShellLiteral(codexDesktopPackageProbeAccountMessage)}`)
  })

  it('recovers a packaged process path from its command line when WMI omits ExecutablePath', () => {
    const script = buildCodexDesktopProcessProbeScript()
    expect(script).toContain('$_.CommandLine')
    expect(script).toContain("@('ChatGPT.exe', 'Codex.exe')")
    expect(script).toContain('WindowsApps\\\\OpenAI.Codex')
    expect(script).toContain('ExecutablePath = $candidate.Path')
  })

  it('checks owner SID and session before returning a process for termination', () => {
    const script = buildCodexDesktopProcessProbeScript()
    const scan = scanPowerShell(script)
    expect(scan.unterminated).toBe(false)
    expect(unbalancedBracket(scan.code)).toBeNull()
    expect(script).toContain('[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value')
    expect(script).toContain('[System.Diagnostics.Process]::GetCurrentProcess().SessionId')
    expect(script).toContain('Get-CimInstance -ClassName Win32_Process -Filter "SessionId=$currentSessionId')
    expect(script).toContain('Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -OperationTimeoutSec 5')
    expect(script).toContain('$owner.ReturnValue -eq 0')
    expect(script).toContain('$owner.Sid -eq $currentSid')
    expect(script).toContain('$_.SessionId -eq $currentSessionId')
    expect(script).toContain('PackageFamilyName = $packageFamilyName')
    // Same fields in the same order as the [pscustomobject] it replaced, so
    // ConvertTo-Json writes the same JSON in FullLanguage.
    expect(script).toContain('[ordered]@{ ProcessId = $process.ProcessId; ParentProcessId = $process.ParentProcessId; Name = $process.Name; ExecutablePath = $candidate.Path; OwnerSid = $owner.Sid; CurrentOwnerSid = $currentSid; SessionId = $process.SessionId; CurrentSessionId = $currentSessionId; PackageFamilyName = $candidate.PackageFamilyName }')
  })

  it('names this user and session through WMI where PowerShell is held to ConstrainedLanguage', () => {
    // 应用控制策略开着的电脑上，WindowsIdentity 和 Process 这两句 .NET 调用被拒，查进程那段整段失败，
    // 首页认不出「正在运行」（2026-11-10 客户电脑）。受限模式下改问 WMI 这个 PowerShell 进程自己是谁、
    // 在哪个会话；FullLanguage 照旧走原来那两句。
    const fullLanguageBranch = /if \(\$ExecutionContext\.SessionState\.LanguageMode -eq 'FullLanguage'\) \{[^}]*\}/g
    for (const script of [
      buildCodexDesktopProcessProbeScript('roots'),
      buildCodexDesktopProcessProbeScript('all', new Set([101])),
      buildCodexDesktopCombinedProbeScript(),
    ]) {
      const scan = scanPowerShell(script)
      expect(scan.unterminated).toBe(false)
      expect(unbalancedBracket(scan.code)).toBeNull()
      const branches = script.match(fullLanguageBranch) ?? []
      expect(branches.some((branch) => (
        branch.includes('$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value')
        && branch.includes('$currentSessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId')
      ))).toBe(true)
      const constrained = script.replace(fullLanguageBranch, '')
      expect(constrained).toContain('Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$PID" -ErrorAction Stop')
      expect(constrained).toContain('Invoke-CimMethod -InputObject $selfProcess -MethodName GetOwnerSid -OperationTimeoutSec 5 -ErrorAction Stop')
      expect(constrained).toContain('$selfOwner.ReturnValue -eq 0) { [string]$selfOwner.Sid }')
      expect(constrained).toContain('$currentSessionId = $selfProcess.SessionId')
      // Without our own SID, `$owner.Sid -eq $currentSid` must not get to compare against nothing.
      expect(constrained).toContain('if (-not $currentSid -or $null -eq $currentSessionId) { throw ')
      // What ConstrainedLanguage refuses is left only inside the FullLanguage branches:
      // .NET types other than [regex], and the hashtable-to-object conversion.
      expect(constrained).not.toContain('[pscustomobject]')
      expect(constrained).not.toContain('[System.')
      expect(constrained.replace(/\[regex\]::Match\(/g, '')).not.toContain('::')
    }
  })

  it('keeps status and launch scans quiet when the process check fails', async () => {
    const failingProbe = async (): Promise<string> => { throw new Error('WMI timed out') }
    await expect(collectCodexDesktopProcesses(failingProbe, 'roots', {})).resolves.toEqual([])
    await expect(collectCodexDesktopProcesses(failingProbe, 'all', {})).resolves.toEqual([])
  })

  it('refuses to close anything when the process check fails on a close path', async () => {
    const failingProbe = async (): Promise<string> => { throw new Error('WMI timed out') }
    await expect(collectCodexDesktopProcesses(failingProbe, 'all', { strict: true }))
      .rejects.toThrow(codexDesktopProcessCheckFailedMessage)
    expect(codexDesktopProcessCheckFailedMessage).not.toContain('星芒')
  })

  it('gives the close scan a longer budget than the status scan', async () => {
    const budgets: number[] = []
    const probe = async (_script: string, timeoutMs: number): Promise<string> => {
      budgets.push(timeoutMs)
      return ''
    }
    await collectCodexDesktopProcesses(probe, 'roots', {})
    await collectCodexDesktopProcesses(probe, 'all', { strict: true })
    expect(budgets).toEqual([8_000, 60_000])
  })

  it('limits status scans to the app executables but lets close scans see helpers from the package', () => {
    expect(buildCodexDesktopProcessProbeScript('roots'))
      .toContain(`-Filter "SessionId=$currentSessionId AND (Name='ChatGPT.exe' OR Name='Codex.exe')"`)
    const closeScript = buildCodexDesktopProcessProbeScript('all')
    expect(closeScript).toContain('-Filter "SessionId=$currentSessionId"')
    expect(closeScript).not.toContain("Name='ChatGPT.exe'")
    // Helpers are still admitted only from a Codex WindowsApps package path.
    expect(closeScript).toContain(String.raw`\\WindowsApps\\(?<name>OpenAI\.Codex(?:Beta)?)_`)
  })

  it('finds a launched window by session and package path alone, without the owner check the close paths need', () => {
    const script = buildCodexDesktopSessionProcessProbeScript()
    const scan = scanPowerShell(script)
    expect(scan.unterminated).toBe(false)
    expect(unbalancedBracket(scan.code)).toBeNull()
    expect(script).toContain('Get-CimInstance -ClassName Win32_Process -Filter "SessionId=$currentSessionId"')
    expect(script).toContain('$_.SessionId -eq $currentSessionId')
    expect(script).toContain('$_.CommandLine')
    // Opening never closes anything, so it must not drop a window whose owner
    // WMI cannot confirm, and it must not be limited to today's exe names.
    expect(script).not.toContain('GetOwnerSid')
    expect(script).not.toContain("Name='ChatGPT.exe'")
  })

  it('finds a launched window where PowerShell is held to ConstrainedLanguage', () => {
    // 应用控制策略开着的电脑上，等窗口这条查进程脚本以前用 Process 这句 .NET 调用问会话、
    // 用 [pscustomobject] 出结果，两句都被拒，Codex 已经开在屏幕上，星芒等满时间还说没启动。
    // 受限模式下改问 WMI 这个 PowerShell 进程自己在哪个会话；FullLanguage 照旧走原来那句。
    const script = buildCodexDesktopSessionProcessProbeScript()
    const scan = scanPowerShell(script)
    expect(scan.unterminated).toBe(false)
    expect(unbalancedBracket(scan.code)).toBeNull()
    expect(script.startsWith(powerShellUtf8OutputStatement)).toBe(true)
    const fullLanguageBranch = /if \(\$ExecutionContext\.SessionState\.LanguageMode -eq 'FullLanguage'\) \{[^}]*\}/g
    const branches = script.match(fullLanguageBranch) ?? []
    expect(branches.some((branch) => (
      branch.includes('$currentSessionId = [System.Diagnostics.Process]::GetCurrentProcess().SessionId')
    ))).toBe(true)
    const constrained = script.replace(fullLanguageBranch, '')
    expect(constrained).toContain('Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$PID" -ErrorAction Stop')
    expect(constrained).toContain('$currentSessionId = $selfProcess.SessionId')
    // An unknown session must fail the probe, not run a filter that names no session.
    expect(constrained).toContain('if ($null -eq $currentSessionId) { throw ')
    // Same two fields in the same order as before, so FullLanguage writes the same JSON.
    expect(constrained).toContain('[ordered]@{ ProcessId = $_.ProcessId; ExecutablePath = $path }')
    // What ConstrainedLanguage refuses is left only inside the FullLanguage branches.
    expect(constrained).not.toContain('[pscustomobject]')
    expect(constrained).not.toContain('[System.')
    expect(constrained.replace(/\[regex\]::Match\(/g, '')).not.toContain('::')
    // Outside FullLanguage the output stays in the console code page, so anything past ASCII is escaped.
    expect(script).toContain(buildPowerShellJsonOutputStatements('$items | ConvertTo-Json -Compress')[1])
    expect(script.trimEnd().endsWith('$xingmangJson')).toBe(true)
  })

  it('reduces the launch probe to PIDs of the expected package only', () => {
    const stable = String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_26.715.0.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe`
    const beta = String.raw`C:\Program Files\WindowsApps\OpenAI.CodexBeta_26.716.0.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe`
    const output = JSON.stringify([
      { ProcessId: 101, ExecutablePath: stable },
      { ProcessId: 102, ExecutablePath: beta },
      { ProcessId: 103, ExecutablePath: String.raw`C:\Tools\ChatGPT.exe` },
      { ProcessId: -1, ExecutablePath: stable },
      { ProcessId: 104 },
    ])
    expect(parseCodexDesktopSessionProcessIds(output, 'OpenAI.Codex_2p2nqsd0c76g0')).toEqual([101])
    expect(parseCodexDesktopSessionProcessIds(output, null)).toEqual([101, 102])
    expect(parseCodexDesktopSessionProcessIds(JSON.stringify({ ProcessId: 101, ExecutablePath: stable }), null)).toEqual([101])
    expect(parseCodexDesktopSessionProcessIds('', null)).toEqual([])
    expect(parseCodexDesktopSessionProcessIds('WARNING: not json', null)).toEqual([])
  })

  it('does not take the helpers Codex leaves behind for an open desktop app', () => {
    // 2026-12-17 无影云电脑：Codex 窗口早关了，沙盒服务和上一版包里的 node_repl 还挂着，「打开」以为 Codex
    // 开着，没带中文补丁也没走代取，新起的 Codex 是英文。
    const root = String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_26.1212.5555.0_x64__2p2nqsd0c76g0`
    const previous = String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_26.1209.5187.0_x64__2p2nqsd0c76g0`
    const helpers = [
      { ProcessId: 14860, ExecutablePath: String.raw`${root}\app\resources\codex-windows-sandbox-service.exe` },
      { ProcessId: 2964, ExecutablePath: String.raw`${previous}\app\resources\cua_node\bin\node_repl.exe` },
      { ProcessId: 5656, ExecutablePath: String.raw`${root}\app\resources\cua_node\bin\node.exe` },
      { ProcessId: 12576, ExecutablePath: String.raw`${root}\app\resources\codex.exe` },
      { ProcessId: 12577, ExecutablePath: String.raw`${root}\app\resources\rg.exe` },
    ]
    expect(parseCodexDesktopSessionProcessIds(JSON.stringify(helpers), 'OpenAI.Codex_2p2nqsd0c76g0')).toEqual([])
    expect(parseCodexDesktopSessionProcessIds(JSON.stringify(helpers), null)).toEqual([])
    expect(codexDesktopRunningFromProbeOutput(JSON.stringify(helpers))).toBe(false)

    // The app itself still counts, under either of the names OpenAI has used,
    // and whichever spelling of the path separators WMI hands back.
    const withApp = [...helpers, { ProcessId: 14904, ExecutablePath: String.raw`${root}\app\ChatGPT.exe` }]
    expect(parseCodexDesktopSessionProcessIds(JSON.stringify(withApp), 'OpenAI.Codex_2p2nqsd0c76g0')).toEqual([14904])
    expect(codexDesktopRunningFromProbeOutput(JSON.stringify(withApp))).toBe(true)
    expect(isCodexDesktopAppExecutable(String.raw`${root}\app\ChatGPT.exe`)).toBe(true)
    expect(isCodexDesktopAppExecutable(String.raw`${previous}\app\Codex.exe`)).toBe(true)
    expect(isCodexDesktopAppExecutable(`${root.replace(/\\/g, '/')}/app/ChatGPT.exe`)).toBe(true)
    expect(isCodexDesktopAppExecutable(String.raw`${root}\app\resources\codex.exe`)).toBe(false)
    expect(isCodexDesktopAppExecutable(String.raw`C:\Tools\ChatGPT.exe`)).toBe(false)
  })

  it('tells an unreadable exit probe apart from a closed desktop app', () => {
    const stable = String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_26.715.0.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe`
    expect(codexDesktopRunningFromProbeOutput(JSON.stringify({ ProcessId: 101, ExecutablePath: stable }))).toBe(true)
    expect(codexDesktopRunningFromProbeOutput(JSON.stringify([{ ProcessId: 103, ExecutablePath: String.raw`C:\Tools\ChatGPT.exe` }]))).toBe(false)
    expect(codexDesktopRunningFromProbeOutput('  \r\n')).toBe(false)
    // 读不懂的输出不能当「已经关了」：那会把正在用的人断掉。
    expect(codexDesktopRunningFromProbeOutput('WARNING: not json')).toBeNull()
  })

  it('keeps the three merged segments byte-identical to the standalone probe scripts', () => {
    const combined = buildCodexDesktopCombinedProbeScript()
    // The real run of this script is the Windows packaging job's PowerShell
    // probe smoke (e2e/windows-powershell-probes-smoke.mjs); here only its text.
    for (const script of [combined, buildCodexDesktopProcessProbeScript('all')]) {
      const scan = scanPowerShell(script)
      expect(scan.unterminated).toBe(false)
      expect(unbalancedBracket(scan.code)).toBeNull()
    }

    expect(combined).toContain("Get-StartApps | Where-Object { $_.AppID -like 'OpenAI.Codex*!App' }")
    expect(combined).toContain('Get-CimInstance -ClassName Win32_Process')
    expect(combined).toContain("Get-AppxPackage -Name 'OpenAI.Codex*' -ErrorAction Stop")
    expect(combined).not.toContain("Get-AppxPackage -AllUsers")
    // 每段各自 try/catch，任一段失败只写自己的 error 字段
    expect(combined).toContain('catch { $startAppsError = $_.Exception.Message }')
    expect(combined).toContain('catch { $processesError = $_.Exception.Message }')
    expect(combined).toContain('catch { $packageError = $_.Exception.Message }')
    // 嵌套一层后默认的 Depth 2 会把包条目压成字符串
    expect(combined).toContain('ConvertTo-Json -Compress -Depth 6')
  })

  it('lets the merged and package probes finish where PowerShell is held to ConstrainedLanguage', () => {
    // 应用控制策略（WDAC、AppLocker 一类）开着的电脑上，-Command 跑在受限语言模式里：
    // [pscustomobject]@{} 被拒，最后一句一失败整条就按退出码 1 退回，装着的 Codex 桌面端次次
    // 显示检测失败（2026-11-10 客户电脑）。查包和最后输出这两处不能碰被拒的写法；查进程那段
    // 见上面 names this user and session through WMI 那条。
    const combined = buildCodexDesktopCombinedProbeScript()
    const packageProbe = buildCodexDesktopPackageProbeScript()
    for (const script of [combined, packageProbe]) {
      expect(script.startsWith(powerShellUtf8OutputStatement)).toBe(true)
      expect(script.split(powerShellUtf8OutputStatement).join('')).not.toContain('UTF8Encoding]::new')
      expect(script).toContain(buildPowerShellJsonOutputStatements('$value')[1])
      expect(script.trimEnd().endsWith('$xingmangJson')).toBe(true)
    }
    expect(packageProbe).not.toContain('[pscustomobject]')
    const afterProcesses = combined.slice(combined.indexOf('$packageProbe = $null'))
    expect(afterProcesses.length).toBeGreaterThan(0)
    expect(afterProcesses).not.toContain('[pscustomobject]')
    expect(afterProcesses).not.toContain('::')
  })

  it('imports the module of every cmdlet the merged probe calls before the first one runs', () => {
    const combined = buildCodexDesktopCombinedProbeScript()
    // Under trustedCommandEnvironment() a single autoloaded cmdlet costs the
    // whole module analysis (#714), so one module left out is as slow as none.
    const cmdletModules: Record<string, string | null> = {
      'Where-Object': null,
      'ForEach-Object': null,
      'Import-Module': null,
      'Get-ItemProperty': 'Microsoft.PowerShell.Management',
      'Select-Object': 'Microsoft.PowerShell.Utility',
      'ConvertTo-Json': 'Microsoft.PowerShell.Utility',
      'Get-CimInstance': 'CimCmdlets',
      'Invoke-CimMethod': 'CimCmdlets',
      'Get-StartApps': 'StartLayout',
      'Get-AppxPackage': 'Appx',
    }
    const used = [...new Set(combined.match(/\b[A-Z][A-Za-z]+-[A-Z][A-Za-z]+\b/g) ?? [])]
    for (const cmdlet of used) {
      expect(Object.keys(cmdletModules), `${cmdlet} needs a module entry`).toContain(cmdlet)
      const module = cmdletModules[cmdlet]
      if (module) expect(codexDesktopCombinedProbeModules).toContain(module)
    }
    const importAt = combined.indexOf(buildPowerShellModuleImportStatement(codexDesktopCombinedProbeModules))
    expect(importAt).toBeGreaterThan(0)
    for (const cmdlet of used.filter((name) => cmdletModules[name])) {
      expect(combined.indexOf(cmdlet)).toBeGreaterThan(importAt)
    }
  })
})

describe('Codex Desktop uninstall verification', () => {
  const packageFullName = 'OpenAI.Codex_26.721.4979.0_x64__abc123'
  const installed = {
    name: 'OpenAI.Codex',
    version: '26.721.4979.0',
    packageFullName,
    packageFamilyName: 'OpenAI.Codex_abc123',
    installLocation: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.721.4979.0_x64__abc123',
  }

  it('accepts only a successful current-user absence probe', () => {
    expect(() => assertCodexDesktopUninstalled(packageFullName, {
      value: null, error: null, confirmedAbsent: true,
    })).not.toThrow()
  })

  it('rejects when the same package is still registered', () => {
    expect(() => assertCodexDesktopUninstalled(packageFullName, {
      value: installed, error: null, confirmedAbsent: false,
    })).toThrow('卸载未完成')
  })

  it('does not call a failed probe a confirmed uninstall', () => {
    expect(() => assertCodexDesktopUninstalled(packageFullName, {
      value: null, error: 'AppX probe failed', confirmedAbsent: false,
    })).toThrow('未能确认')
  })

  it('does not call an inconclusive or different package a confirmed uninstall', () => {
    for (const probe of [
      { value: null, error: null, confirmedAbsent: false },
      { value: { ...installed, packageFullName: 'OpenAI.CodexBeta_26.721.4979.0_x64__abc123' }, error: null, confirmedAbsent: false },
    ]) {
      expect(() => assertCodexDesktopUninstalled(packageFullName, probe)).toThrow('未能确认')
    }
  })
})

describe('parseCodexDesktopCombinedProbeJson', () => {
  const startApp = { Name: 'ChatGPT', AppID: 'OpenAI.Codex_stable!App' }
  const packageEntry = {
    Name: 'OpenAI.Codex',
    Version: '26.721.4979.0',
    PackageFullName: 'OpenAI.Codex_26.721.4979.0_x64__abc123',
    PackageFamilyName: 'OpenAI.Codex_abc123',
    InstallLocation: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.721.4979.0_x64__abc123',
  }
  const processEntry = {
    ProcessId: 4242,
    ParentProcessId: 1,
    Name: 'ChatGPT.exe',
    ExecutablePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.721.4979.0_x64__abc123\\ChatGPT.exe',
    OwnerSid: 'S-1-5-21-1234',
    CurrentOwnerSid: 'S-1-5-21-1234',
    SessionId: 2,
    CurrentSessionId: 2,
    PackageFamilyName: 'OpenAI.Codex_abc123',
  }

  function combinedOutput(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      startApps: [startApp],
      startAppsError: null,
      processes: [processEntry],
      processesError: null,
      package: {
        packages: [packageEntry],
        source: 'current-user',
        confirmedAbsent: false,
        error: null,
      },
      packageError: null,
      ...overrides,
    })
  }

  it('splits a complete result back into the three original shapes', () => {
    const probe = parseCodexDesktopCombinedProbeJson(combinedOutput())

    expect(probe.match).toEqual({ name: 'ChatGPT', appId: 'OpenAI.Codex_stable!App' })
    expect(probe.processes).toEqual([{
      processId: 4242,
      parentProcessId: 1,
      name: 'ChatGPT.exe',
      executablePath: processEntry.ExecutablePath,
      ownerSid: processEntry.OwnerSid,
      sessionId: processEntry.SessionId,
      packageFamilyName: processEntry.PackageFamilyName,
    }])
    expect(probe.packageProbe).toMatchObject({
      value: { name: 'OpenAI.Codex', version: '26.721.4979.0' },
      error: null,
      source: 'current-user',
      confirmedAbsent: false,
    })
  })

  it('reads a confirmed absence as a conclusive, error-free package probe', () => {
    const probe = parseCodexDesktopCombinedProbeJson(combinedOutput({
      startApps: [],
      processes: [],
      package: { packages: [], source: null, confirmedAbsent: true, error: null },
    }))

    expect(probe.match).toBeNull()
    expect(probe.processes).toEqual([])
    expect(probe.packageProbe).toMatchObject({ value: null, error: null, confirmedAbsent: true })
  })

  it('isolates a failed process segment without losing the other two', () => {
    const probe = parseCodexDesktopCombinedProbeJson(combinedOutput({
      processes: null,
      processesError: 'WMI 查询失败',
    }))

    expect(probe.processes).toEqual([])
    expect(probe.match).toEqual({ name: 'ChatGPT', appId: 'OpenAI.Codex_stable!App' })
    expect(probe.packageProbe.value?.version).toBe('26.721.4979.0')
  })

  it('isolates a failed Appx segment and keeps its PowerShell message for the log only', () => {
    const probe = parseCodexDesktopCombinedProbeJson(combinedOutput({
      package: null,
      packageError: 'Get-AppxPackage 被拒绝',
    }))

    expect(probe.packageProbe).toEqual({
      value: null,
      error: 'Codex desktop status probe: package step failed',
      source: null,
      confirmedAbsent: false,
      detail: 'Get-AppxPackage 被拒绝',
    })
    expect(probe.match).toEqual({ name: 'ChatGPT', appId: 'OpenAI.Codex_stable!App' })
    expect(probe.processes).toHaveLength(1)
  })

  it('isolates a failed start-menu segment', () => {
    const probe = parseCodexDesktopCombinedProbeJson(combinedOutput({
      startApps: null,
      startAppsError: 'Get-StartApps 不可用',
    }))

    expect(probe.match).toBeNull()
    expect(probe.processes).toHaveLength(1)
    expect(probe.packageProbe.value?.version).toBe('26.721.4979.0')
  })

  it('never reports a confirmed absence from output it could not parse', () => {
    const invalid = parseCodexDesktopCombinedProbeJson('not-json')
    expect(invalid).toEqual({
      match: null,
      processes: [],
      packageProbe: {
        value: null,
        error: 'Codex desktop package probe: unrecognized result (not JSON)',
        source: null,
        confirmedAbsent: false,
        detail: 'not-json',
      },
    })

    const empty = parseCodexDesktopCombinedProbeJson('   ')
    expect(empty.packageProbe).toEqual({
      value: null,
      error: 'Codex desktop package probe: unrecognized result (empty output)',
      source: null,
      confirmedAbsent: false,
    })
    expect(empty.processes).toEqual([])
  })

  it('treats a whole-script failure as inconclusive, not as "not installed"', () => {
    const spawnError = new Error('spawn powershell.exe ETIMEDOUT')
    const timedOut = buildCodexDesktopCombinedProbeFailure(spawnError)

    expect(timedOut).toEqual({
      match: null,
      processes: [],
      packageProbe: {
        value: null,
        error: 'spawn powershell.exe ETIMEDOUT',
        source: null,
        confirmedAbsent: false,
        cause: spawnError,
      },
    })
    expect(buildCodexDesktopCombinedProbeFailure(null).packageProbe.error)
      .toBe('Codex desktop status probe: failed without a reason')
    // detectionFailed 必须亮起来，界面才不会把「没看成」显示成「没装」
    const probes = buildCodexDesktopWindowsProbes(
      { status: 'fulfilled', value: timedOut.match },
      { status: 'fulfilled', value: timedOut.processes },
      { status: 'fulfilled', value: timedOut.packageProbe },
      { status: 'fulfilled', value: { version: null, checkedAt: '2026-09-22T00:00:00.000Z', error: null } },
    )
    expect(probes.detectionFailed).toBe(true)
    expect(probes.detectionError).toContain('ETIMEDOUT')
  })
})

describe('inspectCodexDesktopBeforeInstall', () => {
  it('asks about the store only after the combined probe has answered', async () => {
    const combinedProbe = buildCodexDesktopCombinedProbeFailure(null)
    let answer: (probe: typeof combinedProbe) => void = () => {}
    const storeAvailability = vi.fn(async () => true)
    const pending = inspectCodexDesktopBeforeInstall({
      combined: () => new Promise((resolve) => { answer = resolve }),
      storeAvailability,
    })

    await Promise.resolve()
    await Promise.resolve()
    expect(storeAvailability).not.toHaveBeenCalled()
    answer(combinedProbe)

    const result = await pending
    expect(result.combined).toBe(combinedProbe)
    expect(result.storeAvailable).toBe(true)
    expect(storeAvailability).toHaveBeenCalledTimes(1)
  })

  it('treats a store probe that throws as not knowing, so the store route stays first', async () => {
    const combinedProbe = buildCodexDesktopCombinedProbeFailure(null)

    const result = await inspectCodexDesktopBeforeInstall({
      combined: async () => combinedProbe,
      storeAvailability: async () => { throw new Error('store probe exploded') },
    })

    expect(result.storeAvailable).toBeNull()
  })

  it('keeps the PowerShell failure as the cause of the error the install throws', () => {
    const processError = Object.assign(
      new Error('Command failed: powershell.exe -NoLogo -NoProfile -NonInteractive -Command $OutputEncoding = ...'),
      { killed: true, signal: 'SIGTERM', code: null },
    )
    const failed = buildCodexDesktopCombinedProbeFailure(processError)
    const thrown = codexDesktopPackageProbeError(failed.packageProbe.error ?? '', failed.packageProbe)

    expect(thrown.message).toBe('Codex desktop status probe: PowerShell gave no answer within 24 s and was stopped')
    expect(thrown.cause).toBe(processError)
  })

  it('throws the summary and keeps the PowerShell words as the cause when only a detail is known', () => {
    const failed = parseCodexDesktopCombinedProbeJson(JSON.stringify({ package: null, packageError: '无法加载模块“Appx”。' }))
    const thrown = codexDesktopPackageProbeError(failed.packageProbe.error ?? '', failed.packageProbe)

    expect(thrown.message).toBe('Codex desktop status probe: package step failed')
    expect(thrown.cause).toEqual(new Error('无法加载模块“Appx”。'))
  })
})

describe('Codex desktop detection failure line', () => {
  function probesFor(packageProbe: Parameters<typeof buildCodexDesktopWindowsProbes>[2]) {
    return buildCodexDesktopWindowsProbes(
      { status: 'fulfilled', value: null },
      { status: 'fulfilled', value: [] },
      packageProbe,
      { status: 'fulfilled', value: { version: null, checkedAt: '2026-11-18T00:00:00.000Z', error: null } },
    )
  }

  it('logs the PowerShell words behind a summary the screen recognises', () => {
    const output = '{"packages":{"Name":"OpenAI.Codex","Version":"26.1105.1234.0","InstallLocation":null},"source":"current-user"}'
    const probes = probesFor({ status: 'fulfilled', value: parseCodexDesktopCombinedProbeJson(JSON.stringify({ package: JSON.parse(output) })).packageProbe })

    expect(probes.detectionFailed).toBe(true)
    // 原话还在，scan.completed / desktop.detection-failed 两行日志都记的是它。
    expect(probes.detectionError).toContain('"Version":"26.1105.1234.0"')
    expect(probes.detectionError).toContain('"InstallLocation":null')
    expect(isCodexDesktopProbeFailure(probes.detectionError ?? '')).toBe(true)

    const denied = probesFor({ status: 'fulfilled', value: parseCodexDesktopCombinedProbeJson(JSON.stringify({ package: null, packageError: '拒绝访问。' })).packageProbe })
    expect(denied.detectionError).toBe('Codex desktop status probe: package step failed: 拒绝访问。')
    expect(isCodexDesktopProbeFailure(denied.detectionError ?? '')).toBe(true)
  })

  it('keeps the customer sentence as the whole line', () => {
    const probes = probesFor({ status: 'fulfilled', value: parseCodexDesktopCombinedProbeJson(JSON.stringify({
      package: { packages: [], source: null, confirmedAbsent: false, error: codexDesktopPackageProbeAccountMessage },
    })).packageProbe })

    expect(probes.detectionError).toBe(codexDesktopPackageProbeAccountMessage)
  })
})

const execFileAsync = promisify(execFile)

/** A real execFile rejection, so the fields the summary reads are the ones Node actually sets. */
async function execFileFailure(script: string, timeoutMs = 0): Promise<unknown> {
  return execFileAsync(process.execPath, ['-e', script], { timeout: timeoutMs, windowsHide: true })
    .then(() => null, (error: unknown) => error)
}

describe('describeCodexDesktopProbeProcessFailure', () => {
  it('says a probe ran out of time instead of quoting the script it ran', async () => {
    const error = await execFileFailure('setTimeout(() => {}, 30_000)', 200)
    expect(error).toMatchObject({ killed: true })

    expect(describeCodexDesktopProbeProcessFailure('Codex desktop package probe', error, 8_000))
      .toBe('Codex desktop package probe: PowerShell gave no answer within 8 s and was stopped')
    expect(buildCodexDesktopCombinedProbeFailure(error).packageProbe.error)
      .toBe('Codex desktop status probe: PowerShell gave no answer within 24 s and was stopped')
  })

  it('gives the exit code and leaves the command line and stderr to the logged cause', async () => {
    const error = await execFileFailure("process.stderr.write('Get-AppxPackage : 拒绝访问。'); process.exit(1)")
    expect(error).toMatchObject({ code: 1, stderr: 'Get-AppxPackage : 拒绝访问。' })

    const summary = describeCodexDesktopProbeProcessFailure('Codex desktop package probe', error, 8_000)
    expect(summary).toBe('Codex desktop package probe: PowerShell exited with code 1')
    expect(summary).not.toContain(process.execPath)
  })

  it('reads a crashed PowerShell in hex and names a signal it was ended by', () => {
    const crashed = Object.assign(new Error('Command failed: powershell.exe -Command $x'), { code: -1073741502, killed: false, signal: null })
    const ended = Object.assign(new Error('Command failed: powershell.exe -Command $x'), { code: null, killed: false, signal: 'SIGKILL' })

    expect(describeCodexDesktopProbeProcessFailure('probe', crashed, 8_000)).toBe('probe: PowerShell exited with code -1073741502 (0xc0000142)')
    expect(describeCodexDesktopProbeProcessFailure('probe', ended, 8_000)).toBe('probe: PowerShell was ended by SIGKILL')
  })

  it('keeps a failure that carries no command line as it is', () => {
    expect(describeCodexDesktopProbeProcessFailure('probe', new Error('spawn powershell.exe ENOENT'), 8_000)).toBe('spawn powershell.exe ENOENT')
    expect(describeCodexDesktopProbeProcessFailure('probe', null, 8_000)).toBeNull()
    expect(describeCodexDesktopProbeProcessFailure('probe', new Error('  '), 8_000)).toBeNull()
  })

  it('never words a summary as a timeout, which the renderer would read as the network', async () => {
    const summaries = [
      describeCodexDesktopProbeProcessFailure('probe', await execFileFailure('setTimeout(() => {}, 30_000)', 200), 8_000),
      describeCodexDesktopProbeProcessFailure('probe', await execFileFailure('process.exit(3)'), 8_000),
    ]
    for (const summary of summaries) expect(summary).not.toMatch(/timed? ?out|超时/i)
  })
})

describe('buildCodexDesktopDarwinStatus', () => {
  const installedApp: MacosCodexAppInspection = {
    app: { path: '/Applications/Codex.app', version: '26.727.51351', running: true },
    detectionFailed: false,
    detectionError: null,
  }
  const confirmedAbsent: MacosCodexAppInspection = {
    app: null,
    detectionFailed: false,
    detectionError: null,
  }

  it('reports a confirmed, signature-verified app as installed', () => {
    const result = buildCodexDesktopDarwinStatus({ status: 'fulfilled', value: installedApp })
    expect(result).toMatchObject({
      installed: true,
      version: '26.727.51351',
      appVersion: '26.727.51351',
      path: '/Applications/Codex.app',
      installDirectory: '/Applications/Codex.app',
      running: true,
      mirrorVersion: null,
      mirrorUpdateAvailable: null,
      mirrorError: null,
      updateCheck: 'skipped',
      updateError: null,
      detectionFailed: false,
      detectionError: null,
    })
  })

  it('reports a confirmed absence as installed: false with detectionFailed: false', () => {
    // The three states this maps: this is the "confirmed not installed" one —
    // distinct from both a confirmed install and an inconclusive scan below.
    const result = buildCodexDesktopDarwinStatus({ status: 'fulfilled', value: confirmedAbsent })
    expect(result).toMatchObject({
      installed: false,
      version: null,
      path: null,
      running: false,
      detectionFailed: false,
      detectionError: null,
    })
  })

  it('reports an inconclusive scan as detectionFailed, never as a confirmed absence', () => {
    // The third state: inspectMacosCodexApp itself could not finish (e.g. a
    // codesign timeout deep inside the scan) — `installed: false` alone would
    // read identically to a real "not installed", which is exactly the bug
    // this type exists to prevent.
    const result = buildCodexDesktopDarwinStatus({
      status: 'fulfilled',
      value: { app: null, detectionFailed: true, detectionError: 'codesign 超时' },
    })
    expect(result).toMatchObject({
      installed: false,
      path: null,
      detectionFailed: true,
      detectionError: 'codesign 超时',
    })
  })

  it('does not let detectionFailed survive alongside a confirmed install', () => {
    // inspectMacosCodexApp's own contract guarantees this never actually
    // happens (a definitive match always carries detectionFailed: false), but
    // the mapping itself must not introduce a way to violate it either.
    const result = buildCodexDesktopDarwinStatus({
      status: 'fulfilled',
      value: { ...installedApp, detectionFailed: true, detectionError: 'stale probe' },
    })
    expect(result.installed).toBe(true)
    expect(result.detectionFailed).toBe(true)
    expect(result.detectionError).toBe('stale probe')
  })

  it('keeps running false for old readers but marks an unanswered running probe as unknown', () => {
    // C-2 (Mac): the running probe failed for an installed app. `running` stays a
    // boolean for the home page and diagnostics, while runningUnknown lets the
    // pre-save check treat it as "cannot tell" instead of a confirmed "not open".
    const unknown = buildCodexDesktopDarwinStatus({
      status: 'fulfilled',
      value: { ...installedApp, app: { path: '/Applications/Codex.app', version: '26.727.51351', running: null } },
    })
    expect(unknown).toMatchObject({ installed: true, running: false, runningUnknown: true, detectionFailed: false })

    const closed = buildCodexDesktopDarwinStatus({
      status: 'fulfilled',
      value: { ...installedApp, app: { path: '/Applications/Codex.app', version: '26.727.51351', running: false } },
    })
    expect(closed.running).toBe(false)
    expect(closed).not.toHaveProperty('runningUnknown')
    expect(buildCodexDesktopDarwinStatus({ status: 'fulfilled', value: installedApp })).not.toHaveProperty('runningUnknown')
    expect(buildCodexDesktopDarwinStatus({ status: 'fulfilled', value: confirmedAbsent })).not.toHaveProperty('runningUnknown')
  })

  it('degrades a rejected detector promise to detectionFailed instead of a confirmed absence', () => {
    // The detector is caller-injectable (CodexDesktopServiceOptions.detectMacosCodexApp);
    // a substitute that throws outright — as system-service.test.ts's darwin
    // fixtures do — must not be misread as "not installed" either.
    const result = buildCodexDesktopDarwinStatus({
      status: 'rejected',
      reason: new Error('detector crashed'),
    })
    expect(result).toMatchObject({
      installed: false,
      path: null,
      detectionFailed: true,
      detectionError: 'detector crashed',
    })
  })
})


function relayCodexConfig(dataDirectory: string): NativeConfigInspection {
  return {
    baseUrl: 'https://relay.example/v1',
    actualBaseUrl: 'https://relay.example/v1',
    exists: true,
    hasApiKey: true,
    matchesRelay: true,
    apiKey: 'sk-test',
    model: 'gpt-5-codex',
    dataDirectory,
    dataDirectoryExists: true,
    files: [],
    updatedAt: null,
  }
}

function queuedCodexDesktopFixture(installationQueue = new InstallationQueue()) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-queue-'))
  temporaryDirectories.push(directory)
  const inspectNativeProviderConfig = vi.fn(() => relayCodexConfig(directory))
  const service = createCodexDesktopService({
    // Only the queue ordering is under test, so the launch stops at the
    // platform gate before any Windows or macOS dependency is reached.
    platform: 'linux',
    installationQueue,
    createInstallTemporaryDirectory: async () => { throw new Error('未使用') },
    detectMacosCodexApp: async () => { throw new Error('未使用') },
    executeCommand: async () => { throw new Error('未使用') },
    codexEnv: {},
    store: new AppSettingsStore(path.join(directory, 'settings.json'), directory),
    inspectNativeProviderConfig,
    spawnDetached: async () => { throw new Error('未使用') },
    downloadFetch: async () => { throw new Error('未使用') },
  })
  return { service, installationQueue, inspectNativeProviderConfig, target: { isDestroyed: () => false, send: vi.fn() } }
}

describe('Codex Desktop install disk space precheck', () => {
  function diskSpaceFixture(assertInstallDiskSpace: (subject: string) => Promise<void>) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-disk-'))
    temporaryDirectories.push(directory)
    const service = createCodexDesktopService({
      // 预检跑在平台门之前，所以 linux 上「仅支持 Windows」那句正好当作
      // 「预检放行了」的证据。
      platform: 'linux',
      installationQueue: new InstallationQueue(),
      createInstallTemporaryDirectory: async () => { throw new Error('未使用') },
      detectMacosCodexApp: async () => { throw new Error('未使用') },
      executeCommand: async () => { throw new Error('未使用') },
      codexEnv: {},
      store: new AppSettingsStore(path.join(directory, 'settings.json'), directory),
      inspectNativeProviderConfig: vi.fn(() => relayCodexConfig(directory)),
      spawnDetached: async () => { throw new Error('未使用') },
      downloadFetch: async () => { throw new Error('未使用') },
      assertInstallDiskSpace: vi.fn(assertInstallDiskSpace),
    })
    return { service, target: { isDestroyed: () => false, send: vi.fn() } }
  }

  it('stops before downloading anything when the install disk is nearly full', async () => {
    const fixture = diskSpaceFixture(async (subject) => {
      throw new Error(`${subject}：C 盘空间不足，只剩 300 MB，至少需要 1.0 GB，请先清理 C 盘再试`)
    })

    await expect(fixture.service.installCodexDesktop(fixture.target)).rejects.toThrow('C 盘空间不足，只剩 300 MB，至少需要 1.0 GB，请先清理 C 盘再试')
  })

  it('goes on with the install when the precheck lets it through', async () => {
    const fixture = diskSpaceFixture(async () => undefined)

    await expect(fixture.service.installCodexDesktop(fixture.target)).rejects.toThrow('仅支持 Windows')
  })
})

describe('Codex Desktop launch queueing', () => {
  it('starts no launch while an install is still waiting in the shared queue', async () => {
    const queue = new InstallationQueue()
    let releaseBlocker = (): void => {}
    const blocker = new Promise<void>((resolve) => { releaseBlocker = resolve })
    const blocking = queue.enqueue('runtime:node', () => blocker)
    const install = queue.enqueue('desktop:codex:install', async () => undefined)
    const fixture = queuedCodexDesktopFixture(queue)

    const launch = fixture.service.launchCodexDesktop('open', fixture.target)
    await new Promise<void>((resolve) => setImmediate(resolve))
    // The busy flag an install sets when it begins running cannot describe an
    // install that is only enqueued; the queue itself has to hold the launch.
    expect(fixture.inspectNativeProviderConfig).not.toHaveBeenCalled()

    releaseBlocker()
    await blocking
    await install
    await expect(launch).rejects.toThrow('仅支持 Windows')
    expect(fixture.inspectNativeProviderConfig).toHaveBeenCalledWith('codex')
  })

  // #1085：排在安装后面的这段不算账号工作；换账号一开始还没轮到的就出队，一行都不跑。
  it('counts a launch as account work only once the queue starts it, and leaves the queue when the account changes first', async () => {
    let revision = 0
    const accountWork = createAccountWorkGate({ revision: () => revision, assertReady: () => undefined })
    const queue = new InstallationQueue()
    let releaseBlocker = (): void => {}
    const blocking = queue.enqueue('cli:install:claude', () => new Promise<void>((resolve) => { releaseBlocker = resolve }))
    const fixture = queuedCodexDesktopFixture(queue)

    const started = fixture.service.launchCodexDesktop('open', fixture.target, { accountWork: accountWork.queue() })
    await new Promise<void>((resolve) => setImmediate(resolve))
    await accountWork.whenIdle()
    revision++
    accountWork.abortQueued()
    await expect(started).rejects.toThrow('账号刚刚切换')
    expect(queue.snapshot().pendingKeys).toEqual([])

    const next = fixture.service.launchCodexDesktop('open', fixture.target, { accountWork: accountWork.queue() })
    releaseBlocker()
    await blocking
    await expect(next).rejects.toThrow('仅支持 Windows')
    expect(fixture.inspectNativeProviderConfig).toHaveBeenCalledTimes(1)
  })

  // #1085：Windows 上等窗口、换中文最长一分多钟，发出启动请求以后换账号不该陪它等到 30 秒超时。
  it('stops counting a launch as account work once the launch request is sent, while the window wait goes on', async () => {
    let revision = 0
    const accountWork = createAccountWorkGate({ revision: () => revision, assertReady: () => undefined })
    let sendRequest!: () => void
    const requestSent = new Promise<void>((resolve) => { sendRequest = resolve })
    let showWindow!: () => void
    const windowShown = new Promise<void>((resolve) => { showWindow = resolve })
    const launch = launchThenWaitOutsideAccountWork(accountWork.queue(), async () => {
      await requestSent
      return async () => { await windowShown; return 'opened' }
    })

    let drained = false
    const drain = accountWork.whenIdle().then(() => { drained = true })
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(drained).toBe(false)
    sendRequest()
    await drain
    revision++
    showWindow()
    await expect(launch).resolves.toBe('opened')
  })

  // 启动请求已经发出去了：安装队列要等 Codex 起来再放别的安装进来（I11），账号换了照旧报出来。
  it('still waits for the window before reporting an account change that began while the launch request was being sent', async () => {
    let revision = 0
    const accountWork = createAccountWorkGate({ revision: () => revision, assertReady: () => undefined })
    let showWindow!: () => void
    const windowShown = new Promise<void>((resolve) => { showWindow = resolve })
    let waited = false
    const launch = launchThenWaitOutsideAccountWork(accountWork.queue(), async () => {
      revision++
      return async () => { await windowShown; waited = true; return 'opened' }
    })
    let settled = false
    void launch.then(() => { settled = true }, () => { settled = true })

    await accountWork.whenIdle()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    showWindow()
    await expect(launch).rejects.toThrow('账号刚刚切换')
    expect(waited).toBe(true)
  })

  it('does not wait for a window when the launch request could not be sent', async () => {
    const accountWork = createAccountWorkGate({ revision: () => 0, assertReady: () => undefined })
    await expect(launchThenWaitOutsideAccountWork(accountWork.queue(), async () => {
      throw new Error('无法发送 Codex 桌面端启动请求')
    })).rejects.toThrow('无法发送 Codex 桌面端启动请求')
  })

  it('merges a repeated identical launch but keeps a different mode or locale intent separate', async () => {
    const fixture = queuedCodexDesktopFixture()
    const requests = [
      fixture.service.launchCodexDesktop('open', fixture.target),
      fixture.service.launchCodexDesktop('open', fixture.target),
      fixture.service.launchCodexDesktop('open', fixture.target, { injectChinese: true }),
      fixture.service.launchCodexDesktop('restart', fixture.target),
    ]
    for (const request of requests) await expect(request).rejects.toThrow('仅支持 Windows')
    expect(fixture.inspectNativeProviderConfig).toHaveBeenCalledTimes(3)
  })
})

describe('initialCodexDesktopChineseLocale', () => {
  it('says the Chinese patch is off only for a Codex it starts fresh', () => {
    const off = { status: 'failed', message: 'Codex 已打开，中文界面已暂时停用，本次使用英文界面，修复后将自动恢复。' }
    expect(initialCodexDesktopChineseLocale({ chineseSuspended: true }, true)).toEqual(off)
    expect(initialCodexDesktopChineseLocale({ chineseSuspended: true }, false)).toBeUndefined()
    expect(initialCodexDesktopChineseLocale({}, true)).toBeUndefined()
    expect(initialCodexDesktopChineseLocale({ injectChinese: true }, true)?.status).toBe('failed')
  })

  it('does not ask to restart an already open Codex, whether the customer asked for Chinese or it was given by default', () => {
    // Most often 星芒 patched it on the previous open; a reminder on every click would only nag (复查 D3).
    // Enabling Chinese in the config dialog restarts Codex by itself, so that stays the retry path.
    expect(initialCodexDesktopChineseLocale({ injectChinese: true }, false)).toBeUndefined()
    expect(initialCodexDesktopChineseLocale({ injectChinese: true, chineseByDefault: true }, false)).toBeUndefined()
    expect(initialCodexDesktopChineseLocale({ injectChinese: true, chineseByDefault: true }, true)?.status).toBe('failed')
  })
})

describe('codexDesktopChineseLocaleAfterPlainFallback', () => {
  it('explains the Windows restriction only to someone who requested the Chinese patch', () => {
    const pending = initialCodexDesktopChineseLocale({ injectChinese: true }, true)
    expect(codexDesktopChineseLocaleAfterPlainFallback({ injectChinese: true }, pending, true)).toEqual({
      status: 'failed',
      message: 'Codex 已打开。受这台电脑的系统策略限制，星芒无法为 Codex 切换中文界面。',
    })
    expect(codexDesktopChineseLocaleAfterPlainFallback({ injectChinese: true, chineseByDefault: true }, pending, true)).toBeUndefined()
    const off = initialCodexDesktopChineseLocale({ chineseSuspended: true }, true)
    expect(codexDesktopChineseLocaleAfterPlainFallback({}, off, true)).toBe(off)
    expect(codexDesktopChineseLocaleAfterPlainFallback({}, undefined, true)).toBeUndefined()
  })

  it('stays quiet when a default patch could not start Codex with the debugging port and it opened plainly instead', () => {
    // A PowerShell held to ConstrainedLanguage refuses the activation script every time, so 「重开 Codex 重试」
    // can never help; 0.2.26 showed these customers nothing because the patch was opt-in.
    const pending = initialCodexDesktopChineseLocale({ injectChinese: true, chineseByDefault: true }, true)
    expect(pending?.status).toBe('failed')
    expect(codexDesktopChineseLocaleAfterPlainFallback({ chineseByDefault: true }, pending)).toBeUndefined()
  })

  it('still tells a customer who asked for Chinese that this open is not Chinese', () => {
    const asked = initialCodexDesktopChineseLocale({ injectChinese: true }, true)
    expect(codexDesktopChineseLocaleAfterPlainFallback({}, asked)).toEqual(asked)
    const off = initialCodexDesktopChineseLocale({ chineseSuspended: true }, true)
    expect(codexDesktopChineseLocaleAfterPlainFallback({}, off)).toEqual(off)
    expect(codexDesktopChineseLocaleAfterPlainFallback({}, undefined)).toBeUndefined()
  })
})

describe('Codex Desktop Windows project launches', () => {
  function setup(prepareStartupRoute?: CodexDesktopServiceOptions['prepareStartupRoute']) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-project-'))
    temporaryDirectories.push(directory)
    const workspace = path.join(directory, '项目 & tools')
    fs.mkdirSync(workspace)
    const project = { workspace, verify: vi.fn(async () => undefined) }
    const target = { isDestroyed: () => false, send: vi.fn() }
    const activate = vi.fn(async (_appId: string, _args = '') => null)
    const patch = vi.fn(async () => 24)
    const inject = vi.fn(async () => ({ injectedTargets: 1, attempts: 1 }))
    const explorer = vi.fn(async () => undefined)
    const sessions = vi.fn(async () => [24])
    const wait = vi.fn(async () => [24])
    const service = createCodexDesktopService({
      platform: 'win32',
      installationQueue: new InstallationQueue(),
      createInstallTemporaryDirectory: async () => { throw new Error('未使用') },
      detectMacosCodexApp: async () => { throw new Error('未使用') },
      executeCommand: async () => { throw new Error('未使用') },
      codexEnv: {},
      store: new AppSettingsStore(path.join(directory, 'settings.json'), directory),
      inspectNativeProviderConfig: () => relayCodexConfig(directory),
      spawnDetached: explorer,
      downloadFetch: async () => { throw new Error('未使用') },
      activateCodexDesktop: activate,
      prepareStartupRoute,
      getAvailableLoopbackPort: async () => 43210,
      activateCodexDesktopWithCdp: patch,
      injectCodexDesktopChineseLocale: inject,
      windowsLaunchProbes: {
        inspect: async () => ({
          installed: true, running: true, path: 'OpenAI.Codex_stable!App', version: null,
          appVersion: null, installDirectory: null, mirrorVersion: null, mirrorError: null, mirrorUpdateAvailable: null,
        }),
        sessions, wait,
      },
    })
    return { project, service, target, activate, patch, inject, explorer, sessions, wait }
  }

  it('passes the exact fixed project to the running Windows app', async () => {
    const { project, service, target, activate, explorer } = setup()
    await service.launchCodexDesktop('open', target, { project })
    expect(activate).toHaveBeenCalledExactlyOnceWith('OpenAI.Codex_stable!App', buildCodexDesktopWorkspaceUrl(project.workspace))
    expect(explorer).not.toHaveBeenCalled()
  })

  it.each([true, false])('refuses Explorer fallback when project activation fails (running %s)', async running => {
    const { project, service, target, activate, explorer, sessions } = setup()
    sessions.mockResolvedValue(running ? [24] : [])
    activate.mockRejectedValue(new Error('activation failed'))
    await expect(service.launchCodexDesktop('open', target, { project })).rejects.toThrow('项目文件夹')
    expect(explorer).not.toHaveBeenCalled()
  })

  it('does not retry through Explorer after a project launch times out', async () => {
    const { project, service, target, wait, explorer } = setup()
    wait.mockResolvedValue([])
    await expect(service.launchCodexDesktop('open', target, { project })).rejects.toThrow('Codex')
    expect(wait).toHaveBeenCalledOnce()
    expect(explorer).not.toHaveBeenCalled()
  })

  it('delivers the project separately after the Chinese startup and retains the patch owner', async () => {
    const { project, service, target, patch, activate, inject, sessions, explorer } = setup()
    sessions.mockResolvedValue([])
    await expect(service.launchCodexDesktop('open', target, { project, injectChinese: true }))
      .resolves.toMatchObject({ chineseLocale: { status: 'verified' } })
    expect(patch).toHaveBeenCalledOnce()
    expect(activate).toHaveBeenCalledExactlyOnceWith('OpenAI.Codex_stable!App', buildCodexDesktopWorkspaceUrl(project.workspace))
    expect(inject).toHaveBeenCalledWith(43210, { expectedProcessId: 24 })
    expect(explorer).not.toHaveBeenCalled()
  })

  it('releases a prepared tunnel if the project changed before any Windows activation', async () => {
    const release = vi.fn()
    let changed = false
    const { project, service, target, patch, activate, sessions, explorer } = setup(async () => {
      changed = true
      return { kind: 'tunnel', hostResolverRules: 'MAP ab.chatgpt.com 127.0.0.1:43210', release, fallback: vi.fn() }
    })
    sessions.mockResolvedValue([])
    project.verify.mockImplementation(async () => {
      if (changed) throw new Error('项目文件夹已更换')
      return undefined
    })
    await expect(service.launchCodexDesktop('open', target, { project, injectChinese: true })).rejects.toThrow('项目文件夹已更换')
    expect(release).toHaveBeenCalledOnce()
    expect(patch).not.toHaveBeenCalled()
    expect(activate).not.toHaveBeenCalled()
    expect(explorer).not.toHaveBeenCalled()
  })
})

describe('Codex Desktop launch acceleration', () => {
  function darwinLaunchFixture(
    prepareAcceleration?: () => Promise<void>,
    startup: {
      running?: boolean
      prepareStartupRoute?: CodexDesktopServiceOptions['prepareStartupRoute']
      launchError?: Error
    } = {},
  ) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-accel-'))
    temporaryDirectories.push(directory)
    const order: string[] = []
    const launches: string[][] = []
    const service = createCodexDesktopService({
      // 桌面端只认系统代理，macOS 与 Windows 同理；这里用 macOS 那条路，因为
      // 它不需要 Windows 专用的进程探测就能走到真正的拉起。
      platform: 'darwin',
      installationQueue: new InstallationQueue(),
      createInstallTemporaryDirectory: async () => { throw new Error('未使用') },
      detectMacosCodexApp: async () => ({
        app: { path: '/Applications/Codex.app', version: '1.0.0', running: startup.running ?? false },
        detectionFailed: false,
        detectionError: null,
      }),
      executeCommand: async (spec) => {
        order.push('launch')
        launches.push([...spec.argv])
        if (startup.launchError) throw startup.launchError
        return {
          executable: '/usr/bin/open', argv: [], exitCode: 0, signal: null,
          stdout: '', stderr: '', outputBytes: 0, durationMs: 1,
        }
      },
      codexEnv: {},
      store: new AppSettingsStore(path.join(directory, 'settings.json'), directory),
      inspectNativeProviderConfig: vi.fn(() => relayCodexConfig(directory)),
      spawnDetached: async () => { throw new Error('未使用') },
      downloadFetch: async () => { throw new Error('未使用') },
      ...(prepareAcceleration
        ? { prepareAcceleration: async () => { order.push('accelerate'); await prepareAcceleration() } }
        : {}),
      ...(startup.prepareStartupRoute ? { prepareStartupRoute: startup.prepareStartupRoute } : {}),
    })
    return { service, directory, order, launches, target: { isDestroyed: () => false, send: vi.fn() } }
  }

  it('delivers each fixed project to the verified Mac app without sharing an ordinary launch', async () => {
    const fixture = darwinLaunchFixture(undefined, { running: true })
    const projects = ['项目 A #1', 'project & B'].map(name => {
      const workspace = path.join(fixture.directory, name)
      fs.mkdirSync(workspace)
      return { workspace, verify: vi.fn(async () => undefined) }
    })
    await Promise.all([
      fixture.service.launchCodexDesktop('open', fixture.target),
      ...projects.map(project => fixture.service.launchCodexDesktop('open', fixture.target, { project })),
    ])
    expect(fixture.launches).toHaveLength(3)
    for (const [index, project] of projects.entries()) {
      const args = fixture.launches[index + 1]
      expect(args.slice(0, 2)).toEqual(['-a', '/Applications/Codex.app'])
      expect(new URL(args[2]).searchParams.get('path')).toBe(project.workspace)
      expect(project.verify).toHaveBeenCalled()
    }
  })

  it('never opens the previous Mac project if the requested folder is missing', async () => {
    const fixture = darwinLaunchFixture()
    const project = { workspace: path.join(fixture.directory, 'missing'), verify: vi.fn(async () => undefined) }
    await expect(fixture.service.launchCodexDesktop('open', fixture.target, { project })).rejects.toThrow('项目文件夹')
    expect(fixture.launches).toEqual([])
  })

  it('rechecks the Mac project after preparing the startup route', async () => {
    let changed = false
    const fixture = darwinLaunchFixture(async () => { changed = true })
    const project = {
      workspace: fixture.directory,
      async verify() { if (changed) throw new Error('项目文件夹已更换') },
    }
    await expect(fixture.service.launchCodexDesktop('open', fixture.target, { project })).rejects.toThrow('项目文件夹已更换')
    expect(fixture.launches).toEqual([])
  })

  it('connects acceleration before the desktop app is started', async () => {
    const fixture = darwinLaunchFixture(async () => undefined)

    await fixture.service.launchCodexDesktop('open', fixture.target)

    expect(fixture.order).toEqual(['accelerate', 'launch'])
  })

  it('still opens the desktop app when connecting acceleration fails', async () => {
    // 加速是加分项：连不上只能少一层加速，绝不能变成打不开。
    const fixture = darwinLaunchFixture(async () => { throw new Error('加速连接失败') })

    await fixture.service.launchCodexDesktop('open', fixture.target)

    expect(fixture.order).toEqual(['accelerate', 'launch'])
  })

  it('launches unchanged when no acceleration hook is wired', async () => {
    const fixture = darwinLaunchFixture()

    await fixture.service.launchCodexDesktop('open', fixture.target)

    expect(fixture.order).toEqual(['launch'])
  })

  it('hands the startup route to a freshly started app instead of connecting acceleration itself', async () => {
    const release = vi.fn()
    const prepareStartupRoute = vi.fn(async () => ({
      kind: 'tunnel' as const,
      hostResolverRules: 'MAP ab.chatgpt.com 127.0.0.1:43210',
      release,
      fallback: async () => undefined,
    }))
    const fixture = darwinLaunchFixture(async () => undefined, { prepareStartupRoute })

    await fixture.service.launchCodexDesktop('open', fixture.target)

    expect(prepareStartupRoute).toHaveBeenCalledWith({ launchArgumentsUsable: true })
    expect(fixture.order).toEqual(['launch'])
    expect(fixture.launches[0].slice(-2)).toEqual(['--args', '--host-resolver-rules=MAP ab.chatgpt.com 127.0.0.1:43210'])
    expect(release).not.toHaveBeenCalled()
  })

  it('tells the route that a running app cannot take startup arguments', async () => {
    const prepareStartupRoute = vi.fn(async () => ({ kind: 'none' as const }))
    const fixture = darwinLaunchFixture(undefined, { running: true, prepareStartupRoute })

    await fixture.service.launchCodexDesktop('open', fixture.target)

    expect(prepareStartupRoute).toHaveBeenCalledWith({ launchArgumentsUsable: false })
    expect(fixture.launches[0]).not.toContain('--args')
  })

  it('still opens without arguments when preparing the route fails', async () => {
    const fixture = darwinLaunchFixture(undefined, {
      prepareStartupRoute: async () => { throw new Error('换票失败') },
    })

    await fixture.service.launchCodexDesktop('open', fixture.target)

    expect(fixture.launches).toHaveLength(1)
    expect(fixture.launches[0]).not.toContain('--args')
  })

  it('closes the tunnel when the app could not be opened', async () => {
    const release = vi.fn()
    const fixture = darwinLaunchFixture(undefined, {
      launchError: new Error('open failed'),
      prepareStartupRoute: async () => ({
        kind: 'tunnel',
        hostResolverRules: 'MAP ab.chatgpt.com 127.0.0.1:43210',
        release,
        fallback: async () => undefined,
      }),
    })

    await expect(fixture.service.launchCodexDesktop('open', fixture.target)).rejects.toThrow('open failed')
    expect(release).toHaveBeenCalledTimes(1)
  })
})

describe('Codex Desktop install on macOS', () => {
  function macInstallFixture(overrides: Partial<CodexDesktopServiceOptions> = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-mac-install-'))
    temporaryDirectories.push(directory)
    const routed: string[] = []
    const downloadFetch = vi.fn<typeof fetch>()
    const executeCommand = vi.fn<CodexDesktopServiceOptions['executeCommand']>(async (spec) => ({
      executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null,
      stdout: spec.executable === '/usr/sbin/sysctl' ? '1\n' : '', stderr: '', outputBytes: 0, durationMs: 1,
    }))
    const installMacosDesktopApp = vi.fn<NonNullable<CodexDesktopServiceOptions['installMacosDesktopApp']>>(async (options) => {
      // The installer takes the download route itself, and only for the vendor's package.
      await (options.withVendorDownloadRoute ?? ((operation: () => Promise<void>) => operation()))(async () => {
        options.onProgress?.({ phase: 'downloading', message: '正在下载 Codex 桌面端 26.930.31730', percent: 40 })
      })
      options.onProgress?.({ phase: 'checking', message: '正在校验下载的安装包是否为完整的官方版本', percent: null })
      await options.runProcess({ executable: '/usr/bin/codesign', argv: ['--verify'], timeoutMs: 1_000 })
      options.onProgress?.({ phase: 'installing', message: '正在放进「应用程序」', percent: null })
      return { version: '26.930.31730', path: '/Applications/ChatGPT.app' }
    })
    const service = createCodexDesktopService({
      platform: 'darwin',
      installationQueue: new InstallationQueue(),
      createInstallTemporaryDirectory: async () => { throw new Error('未使用') },
      detectMacosCodexApp: async () => ({ app: null, detectionFailed: false, detectionError: null }),
      executeCommand,
      codexEnv: {},
      store: new AppSettingsStore(path.join(directory, 'settings.json'), directory),
      inspectNativeProviderConfig: vi.fn(() => relayCodexConfig(directory)),
      spawnDetached: async () => { throw new Error('未使用') },
      downloadFetch,
      installMacosDesktopApp,
      withDownloadRoute: async (operation) => {
        routed.push('start')
        try { return await operation() } finally { routed.push('end') }
      },
      userHome: '/Users/tester',
      getuid: () => 501,
      architecture: 'arm64',
      ...overrides,
    })
    const target = { isDestroyed: () => false, send: vi.fn() }
    function progress(): unknown[][] {
      return target.send.mock.calls
        .filter(([channel]) => channel === 'desktop:codex-install-progress')
        .map(([, event]) => [event.phase, event.percent, event.message])
    }
    return { service, target, installMacosDesktopApp, executeCommand, downloadFetch, routed, progress }
  }

  it('installs through the shared Mac installer, which takes the download route only for the vendor package', async () => {
    const f = macInstallFixture()

    await expect(f.service.installCodexDesktop(f.target))
      .resolves.toEqual({ action: 'installed', previousVersion: null, installedVersion: '26.930.31730' })

    expect(f.routed).toEqual(['start', 'end'])
    expect(f.installMacosDesktopApp).toHaveBeenCalledWith(expect.objectContaining({
      tool: 'codexDesktop', architecture: 'arm64', userHome: '/Users/tester', fetch: f.downloadFetch, signal: expect.any(AbortSignal),
      withVendorDownloadRoute: expect.any(Function),
    }))
    expect(f.installMacosDesktopApp.mock.calls[0][0].bucket).toBeUndefined()

    const onFallback = vi.fn()
    const bucket = macInstallFixture({ bucketDownloads: { onFallback } })
    await bucket.service.installCodexDesktop(bucket.target)
    expect(bucket.installMacosDesktopApp).toHaveBeenCalledWith(expect.objectContaining({ bucket: { onFallback } }))
    expect(f.progress()).toEqual([
      ['downloading', 40, '正在下载 Codex 桌面端 26.930.31730'],
      ['validating', null, '正在校验下载的安装包是否为完整的官方版本'],
      ['installing', null, '正在放进「应用程序」'],
      ['completed', 100, 'Codex 桌面端 26.930.31730 已安装完成，在「应用程序」中名为 ChatGPT'],
    ])
    // The installer's own checks run through the same runner, never claiming trustedOnly on darwin.
    expect(f.executeCommand).toHaveBeenCalledWith(
      { executable: '/usr/bin/codesign', argv: ['--verify'] },
      expect.objectContaining({ trustedOnly: false, timeoutMs: 1_000, signal: expect.any(AbortSignal) }),
    )
    for (const [, options] of f.executeCommand.mock.calls) expect(options?.trustedOnly).toBe(false)
  })

  it('installs the Apple silicon package when an Intel build of the toolbox runs under Rosetta', async () => {
    const rosetta = macInstallFixture({ architecture: 'x64' })
    await rosetta.service.installCodexDesktop(rosetta.target)
    expect(rosetta.executeCommand).toHaveBeenCalledWith({ executable: '/usr/sbin/sysctl', argv: ['-n', 'hw.optional.arm64'] }, expect.objectContaining({ trustedOnly: false }))
    expect(rosetta.installMacosDesktopApp).toHaveBeenCalledWith(expect.objectContaining({ architecture: 'arm64' }))

    // Intel Macs report 0, or have no such key and sysctl fails.
    for (const answer of [async () => '0\n', async (): Promise<string> => { throw new Error('unknown oid') }]) {
      const intel = macInstallFixture({
        architecture: 'x64',
        executeCommand: async (spec) => ({
          executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null,
          stdout: spec.executable === '/usr/sbin/sysctl' ? await answer() : '', stderr: '', outputBytes: 0, durationMs: 1,
        }),
      })
      await intel.service.installCodexDesktop(intel.target)
      expect(intel.installMacosDesktopApp).toHaveBeenCalledWith(expect.objectContaining({ architecture: 'x64' }))
    }
  })

  it('leaves an installed desktop app alone', async () => {
    const f = macInstallFixture({
      detectMacosCodexApp: async () => ({
        app: { path: '/Applications/ChatGPT.app', version: '26.930.31730', running: false },
        detectionFailed: false,
        detectionError: null,
      }),
    })
    await expect(f.service.installCodexDesktop(f.target))
      .resolves.toEqual({ action: 'unchanged', previousVersion: '26.930.31730', installedVersion: '26.930.31730' })
    expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
    expect(f.progress()).toEqual([['completed', 100, 'Codex 桌面端已安装，无需重复安装']])
  })

  // 点「安装」那一刻检测没做完：照「没装」往下走的话，安装那一步会把「应用程序」里客户自己装好的
  // 正版 ChatGPT 说成「不是官方原版」，叫客户移到废纸篓。
  it('checks once more when the first detection did not finish, and leaves the app it then finds alone', async () => {
    const installed = {
      app: { path: '/Applications/ChatGPT.app', version: '26.930.31730', running: false },
      detectionFailed: false,
      detectionError: null,
    }
    const unfinished = { app: null, detectionFailed: true, detectionError: '核对 ChatGPT.app 的签名超时' }
    const firstAttempts: Array<() => Promise<MacosCodexAppInspection>> = [
      async () => unfinished,
      async () => { throw new Error('plutil 没有起来') },
    ]
    for (const first of firstAttempts) {
      const detectMacosCodexApp = vi.fn<CodexDesktopServiceOptions['detectMacosCodexApp']>()
        .mockImplementationOnce(first)
        .mockResolvedValueOnce(installed)
      const f = macInstallFixture({ detectMacosCodexApp })
      await expect(f.service.installCodexDesktop(f.target))
        .resolves.toEqual({ action: 'unchanged', previousVersion: '26.930.31730', installedVersion: '26.930.31730' })
      expect(detectMacosCodexApp).toHaveBeenCalledTimes(2)
      expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
      expect(f.progress()).toEqual([['completed', 100, 'Codex 桌面端已安装，无需重复安装']])
    }
  })

  // 没做完的原因不一定和 ChatGPT.app 有关（Spotlight 查不了、扫应用目录超时）：一律停下会让这类 Mac
  // 再也装不上。
  it('installs as before when the second detection does not finish either', async () => {
    const unfinished = { app: null, detectionFailed: true, detectionError: '应用目录扫描达到时间上限，Codex 检测未能完成' }
    const secondAttempts: Array<() => Promise<MacosCodexAppInspection>> = [
      async () => unfinished,
      async () => { throw new Error('plutil 没有起来') },
    ]
    for (const second of secondAttempts) {
      const detectMacosCodexApp = vi.fn<CodexDesktopServiceOptions['detectMacosCodexApp']>()
        .mockResolvedValueOnce(unfinished)
        .mockImplementationOnce(second)
      const f = macInstallFixture({ detectMacosCodexApp })
      await expect(f.service.installCodexDesktop(f.target))
        .resolves.toEqual({ action: 'installed', previousVersion: null, installedVersion: '26.930.31730' })
      expect(detectMacosCodexApp).toHaveBeenCalledTimes(2)
      expect(f.installMacosDesktopApp).toHaveBeenCalledTimes(1)
    }
  })

  // 两次都没做完、「应用程序」里又是自称正版的 ChatGPT：照「检测未完成」说，不再说它不是官方原版、
  // 叫客户移到废纸篓。安装那一步用真的，只把「应用程序」换成临时目录。
  it.skipIf(process.platform === 'win32')('says the detection did not finish when neither detection could check the ChatGPT already in Applications', async () => {
    const detectionUnfinishedMessage = 'Codex 桌面端检测未完成，请重新检测后再试'
    const applications = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-mac-applications-'))
    temporaryDirectories.push(applications)
    fs.mkdirSync(path.join(applications, 'ChatGPT.app', 'Contents'), { recursive: true })
    const installed = fs.realpathSync(path.join(applications, 'ChatGPT.app'))
    const unfinished = async (): Promise<MacosCodexAppInspection> => ({ app: null, detectionFailed: true, detectionError: '核对 ChatGPT.app 的签名超时' })
    const broken = async (): Promise<MacosCodexAppInspection> => { throw new Error('plutil 没有起来') }
    const finished = async (): Promise<MacosCodexAppInspection> => ({ app: null, detectionFailed: false, detectionError: null })
    const rejectedElsewhere = async (): Promise<MacosCodexAppInspection> => ({
      app: null,
      detectionFailed: true,
      detectionError: '核对 ChatGPT.app 的签名超时；已找到 Codex，但应用架构与此 Mac 不兼容',
      rejectedPaths: ['/Users/tester/Downloads/ChatGPT.app'],
    })
    const rejectedHere = async (): Promise<MacosCodexAppInspection> => ({
      app: null,
      detectionFailed: true,
      detectionError: '命令执行失败（退出码 1）：codesign',
      rejectedPaths: [installed],
    })
    const cases: Array<[Array<() => Promise<MacosCodexAppInspection>>, string]> = [
      [[unfinished, unfinished], detectionUnfinishedMessage],
      [[broken, broken], detectionUnfinishedMessage],
      // A copy elsewhere that was turned down says nothing about this one.
      [[rejectedElsewhere, rejectedElsewhere], detectionUnfinishedMessage],
      // A detection that finished and still did not find it has turned that app down,
      // and so has one that checked this very copy and found it is not the official app.
      [[finished], macosDesktopNameTakenMessage('ChatGPT')],
      [[unfinished, finished], macosDesktopNameTakenMessage('ChatGPT')],
      [[rejectedHere, rejectedHere], macosDesktopNameTakenMessage('ChatGPT')],
    ]
    for (const [attempts, message] of cases) {
      const detectMacosCodexApp = vi.fn<CodexDesktopServiceOptions['detectMacosCodexApp']>()
      for (const attempt of attempts) detectMacosCodexApp.mockImplementationOnce(attempt)
      const f = macInstallFixture({
        detectMacosCodexApp,
        executeCommand: async (spec) => ({
          executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null,
          stdout: spec.executable === '/usr/bin/plutil' ? 'com.openai.codex\n' : '', stderr: '', outputBytes: 0, durationMs: 1,
        }),
        installMacosDesktopApp: (options) => installMacosDesktopApp({ ...options, systemApplicationsDirectory: applications }),
      })
      const error = await f.service.installCodexDesktop(f.target).then(() => null, (reason: unknown) => reason)
      expect(error).toBeInstanceOf(MacosDesktopInstallError)
      expect((error as Error).message).toBe(message)
      expect(detectMacosCodexApp).toHaveBeenCalledTimes(attempts.length)
      expect(f.downloadFetch).not.toHaveBeenCalled()
      expect(fs.readdirSync(path.join(applications, 'ChatGPT.app'))).toEqual(['Contents'])
      expect(f.progress().at(-1)).toEqual(['error', null, message])
    }
  })

  it('does not detect a second time once the customer has cancelled during the first one', async () => {
    let finishFirst = (): void => {}
    const firstFinished = new Promise<void>((resolve) => { finishFirst = resolve })
    const detectMacosCodexApp = vi.fn<CodexDesktopServiceOptions['detectMacosCodexApp']>(async () => {
      await firstFinished
      return { app: null, detectionFailed: true, detectionError: '核对 ChatGPT.app 的签名超时' }
    })
    const f = macInstallFixture({ detectMacosCodexApp })
    const install = f.service.installCodexDesktop(f.target)
    await vi.waitFor(() => expect(detectMacosCodexApp).toHaveBeenCalledTimes(1))
    expect(f.service.cancelCodexDesktopInstall()).toEqual({ cancelled: true, reason: null })
    finishFirst()
    const error = await install.then(() => null, (reason: unknown) => reason)
    expect(isInstallCancelledError(error)).toBe(true)
    expect(detectMacosCodexApp).toHaveBeenCalledTimes(1)
    expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
    expect(f.progress().at(-1)).toEqual(['error', null, 'Codex 桌面端安装已取消'])
  })

  it('detects only once when the first detection finished and found nothing', async () => {
    const detectMacosCodexApp = vi.fn<CodexDesktopServiceOptions['detectMacosCodexApp']>(async () => ({
      app: null,
      detectionFailed: false,
      detectionError: null,
    }))
    const f = macInstallFixture({ detectMacosCodexApp })
    await expect(f.service.installCodexDesktop(f.target))
      .resolves.toEqual({ action: 'installed', previousVersion: null, installedVersion: '26.930.31730' })
    expect(detectMacosCodexApp).toHaveBeenCalledTimes(1)
  })

  it('will not install for root, whose copy the customer could never update', async () => {
    const f = macInstallFixture({ getuid: () => 0 })
    await expect(f.service.installCodexDesktop(f.target)).rejects.toThrow('请使用您日常登录 Mac 的账号重新打开星芒，再安装 Codex 桌面端。')
    expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
  })

  it('tells root that an app already there is installed instead of refusing', async () => {
    const f = macInstallFixture({
      getuid: () => 0,
      detectMacosCodexApp: async () => ({
        app: { path: '/Applications/ChatGPT.app', version: '26.930.31730', running: false },
        detectionFailed: false,
        detectionError: null,
      }),
    })
    await expect(f.service.installCodexDesktop(f.target))
      .resolves.toEqual({ action: 'unchanged', previousVersion: '26.930.31730', installedVersion: '26.930.31730' })
    expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
  })

  it('passes the Mac wording on as it is, never the Windows one that points at the Microsoft Store', async () => {
    const failure = new MacosDesktopInstallError('Codex 桌面端没下载下来，请检查网络后再点一次「安装」。', 'fetch failed')
    const failing = macInstallFixture({ installMacosDesktopApp: async () => { throw failure } })
    await expect(failing.service.installCodexDesktop(failing.target)).rejects.toBe(failure)
    expect(failing.progress().at(-1)).toEqual(['error', null, failure.message])

    const unexpected = macInstallFixture({ withDownloadRoute: async () => { throw new Error('连接超时') } })
    const error = await unexpected.service.installCodexDesktop(unexpected.target).then(() => null, (reason: unknown) => reason)
    expect(error).toBeInstanceOf(MacosDesktopInstallError)
    expect((error as MacosDesktopInstallError).message).toBe('Codex 桌面端安装失败，请再次点击「安装」。')
    expect((error as MacosDesktopInstallError).detail).toBe('连接超时')
  })

  it('says why a Mac install failed in plain words, keeping the ones already written for customers', () => {
    const disk = new Error('Codex 桌面端安装失败：磁盘空间不足，只剩 300 MB，至少需要 1.0 GB，请先清理磁盘再试')
    expect(toCodexDesktopMacInstallFailure(disk)).toBe(disk)
    const failure = toCodexDesktopMacInstallFailure(new Error('HTTP 503'))
    expect(failure.message).toBe('Codex 桌面端安装失败，请再次点击「安装」。')
    expect(isMacosDesktopInstallFailure(failure.message)).toBe(true)
    expect(failure.message).not.toContain('Codex 桌面端未能安装')
  })

  it('stops a cancelled install and reports it as cancelled', async () => {
    let release = (): void => {}
    const f = macInstallFixture({
      installMacosDesktopApp: async (options) => {
        await new Promise<void>((resolve) => { release = resolve })
        options.signal?.throwIfAborted()
        return { version: '26.930.31730', path: '/Applications/ChatGPT.app' }
      },
    })
    const install = f.service.installCodexDesktop(f.target)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.service.cancelCodexDesktopInstall()).toEqual({ cancelled: true, reason: null })
    release()
    const error = await install.then(() => null, (reason: unknown) => reason)
    expect(isInstallCancelledError(error)).toBe(true)
    expect(f.progress().at(-1)).toEqual(['error', null, 'Codex 桌面端安装已取消'])
  })

  it('takes an install still waiting in the queue out at once instead of waiting for the one ahead', async () => {
    const queue = new InstallationQueue()
    let release = (): void => {}
    const ahead = queue.enqueue('cli:install:claude', () => new Promise<void>((resolve) => { release = resolve }))
    const f = macInstallFixture({ installationQueue: queue })
    const install = f.service.installCodexDesktop(f.target).then(() => 'installed', (reason: unknown) => reason)
    expect(queue.snapshot().pendingKeys).toEqual(['desktop:codex:install'])

    expect(f.service.cancelCodexDesktopInstall()).toEqual({ cancelled: true, reason: null })
    await new Promise<void>((resolve) => setImmediate(resolve))

    const error = await Promise.race([install, Promise.resolve('still waiting for the install ahead')])
    expect(isInstallCancelledError(error)).toBe(true)
    expect((error as Error).message).toBe('Codex 桌面端安装已取消')
    // 排着队时卡片写「排队中」（yoyo 2026-12-04「排队字改」），取消后最后一句是「已取消」。
    expect(f.progress()).toEqual([['queued', null, installationQueueWaitingMessage], ['error', null, 'Codex 桌面端安装已取消']])
    expect(queue.snapshot()).toEqual({ activeKeys: ['cli:install:claude'], pendingKeys: [] })
    expect(f.installMacosDesktopApp).not.toHaveBeenCalled()
    expect(f.service.cancelCodexDesktopInstall().cancelled).toBe(false)
    release()
    await ahead
  })
})

describe('Codex Desktop updates on macOS', () => {
  const installed = (version: string | null, installedPath = '/Applications/ChatGPT.app', running = false): MacosCodexAppInspection => ({
    app: { path: installedPath, version, running },
    detectionFailed: false,
    detectionError: null,
  })

  it('marks an older copy in Applications as installable from the bucket, which is what the home row reads', () => {
    const status = buildCodexDesktopDarwinStatus({ status: 'fulfilled', value: installed('26.930.31730') })
    expect(withCodexDesktopDarwinUpdate(status, '26.1003.2', '/Users/tester')).toMatchObject({
      latestVersion: '26.1003.2', mirrorVersion: '26.1003.2', mirrorUpdateAvailable: true,
      updateAvailable: true, updateState: 'available', updateCheck: 'checked', updateError: null,
    })
    expect(withCodexDesktopDarwinUpdate(status, '26.930.31730', '/Users/tester')).toMatchObject({ updateAvailable: false, updateState: 'latest', mirrorUpdateAvailable: false })
    // A copy Spotlight found elsewhere, or one whose version cannot be read, is not offered.
    const elsewhere = buildCodexDesktopDarwinStatus({ status: 'fulfilled', value: installed('26.930.31730', '/Users/tester/Downloads/ChatGPT.app') })
    expect(withCodexDesktopDarwinUpdate(elsewhere, '26.1003.2', '/Users/tester')).toMatchObject({ updateAvailable: null, updateState: 'unknown', mirrorUpdateAvailable: false })
    const unreadable = buildCodexDesktopDarwinStatus({ status: 'fulfilled', value: installed(null) })
    expect(withCodexDesktopDarwinUpdate(unreadable, '26.1003.2', '/Users/tester').updateState).toBe('unknown')
    // Nothing read from the bucket: the status stays as detected.
    expect(withCodexDesktopDarwinUpdate(status, null, '/Users/tester')).toBe(status)
  })

  function updateFixture(app: MacosCodexAppInspection, overrides: Partial<CodexDesktopServiceOptions> = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-codex-mac-update-'))
    temporaryDirectories.push(directory)
    let processes = app.app?.running ? `  777   501 ${app.app.path}/Contents/MacOS/ChatGPT\n` : ''
    const executeCommand = vi.fn<CodexDesktopServiceOptions['executeCommand']>(async (spec) => ({
      executable: spec.executable, argv: [...spec.argv], exitCode: 0, signal: null,
      stdout: spec.executable === '/bin/ps' ? processes : '', stderr: '', outputBytes: 0, durationMs: 1,
    }))
    const installMacosDesktopApp = vi.fn<NonNullable<CodexDesktopServiceOptions['installMacosDesktopApp']>>(async (options) => {
      options.onProgress?.({ phase: 'downloading', message: '正在下载 Codex 桌面端 26.1003.2', percent: 40 })
      await options.replace?.beforeReplace()
      return { version: '26.1003.2', path: '/Applications/ChatGPT.app' }
    })
    const latest = vi.fn(async () => '26.1003.2')
    const signals: Array<[number, string]> = []
    const service = createCodexDesktopService({
      platform: 'darwin',
      installationQueue: new InstallationQueue(),
      createInstallTemporaryDirectory: async () => { throw new Error('未使用') },
      detectMacosCodexApp: async () => app,
      executeCommand,
      codexEnv: {},
      store: new AppSettingsStore(path.join(directory, 'settings.json'), directory),
      inspectNativeProviderConfig: vi.fn(() => relayCodexConfig(directory)),
      spawnDetached: async () => { throw new Error('未使用') },
      downloadFetch: vi.fn<typeof fetch>(),
      installMacosDesktopApp,
      userHome: '/Users/tester',
      getuid: () => 501,
      architecture: 'arm64',
      latestMacosDesktopVersions: { latest },
      quitMacosDesktopApp: { kill: (pid, signal) => { signals.push([pid, signal]); processes = '' }, wait: async () => undefined },
      ...overrides,
    })
    const target = { isDestroyed: () => false, send: vi.fn() }
    function progress(): unknown[] {
      return target.send.mock.calls.filter(([channel]) => channel === 'desktop:codex-install-progress').map(([, event]) => event.message)
    }
    return { service, target, installMacosDesktopApp, latest, signals, progress }
  }

  it('keeps desktop installation detection local for the skills list', async () => {
    const f = updateFixture(installed('26.930.31730'))
    await expect(f.service.inspectCodexDesktop({ localOnly: true })).resolves.toMatchObject({ installed: true, updateCheck: 'skipped' })
    expect(f.latest).not.toHaveBeenCalled()
  })

  it('reads the bucket for the scan, once per architecture lookup', async () => {
    const f = updateFixture(installed('26.930.31730'))
    await expect(f.service.inspectCodexDesktop()).resolves.toMatchObject({ installed: true, latestVersion: '26.1003.2', updateState: 'available', mirrorUpdateAvailable: true })
    expect(f.latest).toHaveBeenCalledWith('codexDesktop', 'arm64')
    // Not installed: nothing to compare, nothing read.
    const absent = updateFixture({ app: null, detectionFailed: false, detectionError: null })
    await expect(absent.service.inspectCodexDesktop()).resolves.toMatchObject({ installed: false, updateCheck: 'skipped' })
    expect(absent.latest).not.toHaveBeenCalled()
  })

  it('replaces the installed copy when asked to update, and closes it only with the customer\'s consent', async () => {
    const closed = updateFixture(installed('26.930.31730'))
    await expect(closed.service.installCodexDesktop(closed.target, { update: true, closeRunning: false }))
      .resolves.toEqual({ action: 'updated', previousVersion: '26.930.31730', installedVersion: '26.1003.2' })
    expect(closed.installMacosDesktopApp).toHaveBeenCalledWith(expect.objectContaining({
      tool: 'codexDesktop', architecture: 'arm64',
      replace: { installedPath: '/Applications/ChatGPT.app', installedVersion: '26.930.31730', beforeReplace: expect.any(Function), onReplaceStarting: expect.any(Function) },
    }))
    expect(closed.progress().at(-1)).toBe('Codex 桌面端已更新到 v26.1003.2')
    expect(closed.signals).toEqual([])

    const refused = updateFixture(installed('26.930.31730', '/Applications/ChatGPT.app', true))
    const refusal = await refused.service.installCodexDesktop(refused.target, { update: true, closeRunning: false }).catch((cause: unknown) => cause)
    expect(refusal).toBeInstanceOf(MacosDesktopInstallError)
    expect((refusal as MacosDesktopInstallError).message).toBe(macosDesktopUpdateFailedMessage)
    expect((refusal as MacosDesktopInstallError).detail).toContain('客户没同意关掉它')
    expect(refused.signals).toEqual([])

    const agreed = updateFixture(installed('26.930.31730', '/Applications/ChatGPT.app', true))
    await expect(agreed.service.installCodexDesktop(agreed.target, { update: true, closeRunning: true })).resolves.toMatchObject({ action: 'updated' })
    expect(agreed.signals).toEqual([[777, 'SIGTERM']])

    // A plain install still leaves the installed copy alone.
    const plain = updateFixture(installed('26.930.31730'))
    await expect(plain.service.installCodexDesktop(plain.target)).resolves.toMatchObject({ action: 'unchanged' })
    expect(plain.installMacosDesktopApp).not.toHaveBeenCalled()
  })

  it('refuses a cancel once the Mac installer starts swapping in the new copy, and closes nothing after an accepted one (F03)', async () => {
    let refusal: unknown
    const swapping = updateFixture(installed('26.930.31730'), {
      installMacosDesktopApp: async (options) => {
        await options.replace?.beforeReplace()
        options.replace?.onReplaceStarting?.()
        refusal = swapping.service.cancelCodexDesktopInstall()
        return { version: '26.1003.2', path: '/Applications/ChatGPT.app' }
      },
    })
    await expect(swapping.service.installCodexDesktop(swapping.target, { update: true, closeRunning: false })).resolves.toMatchObject({ action: 'updated' })
    expect(refusal).toEqual({ cancelled: false, reason: '正在安装 Codex 桌面端，此步骤中断将留下未安装完成的程序，请等待安装结束。' })

    const cancelled = updateFixture(installed('26.930.31730', '/Applications/ChatGPT.app', true), {
      installMacosDesktopApp: async (options) => {
        expect(cancelled.service.cancelCodexDesktopInstall()).toEqual({ cancelled: true, reason: null })
        await options.replace?.beforeReplace()
        return { version: '26.1003.2', path: '/Applications/ChatGPT.app' }
      },
    })
    const error = await cancelled.service.installCodexDesktop(cancelled.target, { update: true, closeRunning: true }).catch((cause: unknown) => cause)
    expect(isInstallCancelledError(error)).toBe(true)
    expect(cancelled.signals).toEqual([])
  })

  // B06: on a Mac the card menu offers 检查更新, which runs a forced scan. The bucket answer is kept for six
  // hours, so without forgetting it the click would only re-read the installed version.
  it('reads the bucket again for a forced update check', async () => {
    const readPackage = vi.fn(async (id: DesktopBucketPackageId) => ({
      id, version: '26.1003.2', url: `https://bucket.example/${id}`, bytes: 1, sha256: '0'.repeat(64), contentType: 'application/zip',
    }))
    const f = updateFixture(installed('26.930.31730'), {
      latestMacosDesktopVersions: createMacosDesktopLatestVersionLookup({ fetch: vi.fn<typeof fetch>(), readPackage }),
    })
    await f.service.inspectCodexDesktopUpdate()
    await f.service.inspectCodexDesktopUpdate()
    expect(readPackage).toHaveBeenCalledTimes(1)
    await expect(f.service.inspectCodexDesktopUpdate(true)).resolves.toMatchObject({ latestVersion: '26.1003.2', updateState: 'available' })
    expect(readPackage).toHaveBeenCalledTimes(2)
  })

  it('reports an update that found nothing newer as unchanged', async () => {
    const f = updateFixture(installed('26.930.31730'), {
      installMacosDesktopApp: async () => ({ version: '26.930.31730', path: '/Applications/ChatGPT.app', unchanged: true }),
    })
    await expect(f.service.installCodexDesktop(f.target, { update: true, closeRunning: false }))
      .resolves.toEqual({ action: 'unchanged', previousVersion: '26.930.31730', installedVersion: '26.930.31730' })
    expect(f.progress().at(-1)).toBe('Codex 桌面端已是最新版本，无需更新')
  })
})

describe('Codex Desktop Microsoft Store install', () => {
  const winget = 'C:\\Program Files\\WindowsApps\\Microsoft.DesktopAppInstaller_1.0_x64__8wekyb3d8bbwe\\winget.exe'

  function storeError(overrides: Partial<ConstructorParameters<typeof CommandRunnerError>[1]> = {}) {
    return new CommandRunnerError('命令执行失败：winget.exe', {
      code: 'EXIT_NON_ZERO', executable: winget, argv: ['install'], exitCode: 1, signal: null,
      stdout: '', stderr: '', outputBytes: 0, maxOutputBytes: 1024, durationMs: 1, ...overrides,
    })
  }

  it('installs the Store product with a fixed argv and no interactive prompts', () => {
    expect(buildCodexDesktopStoreInstallCommand(winget)).toEqual({
      executable: winget,
      argv: [
        'install', '--id', '9PLM9XGG6VKS', '--exact', '--source', 'msstore', '--silent',
        '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity',
      ],
    })
  })

  it('refuses anything that is not an absolute winget.exe path', () => {
    expect(() => buildCodexDesktopStoreInstallCommand('winget.exe')).toThrow('路径无效')
    expect(() => buildCodexDesktopStoreInstallCommand('C:\\Temp\\evil.exe')).toThrow('路径无效')
    expect(() => buildCodexDesktopStoreInstallCommand(`${winget}\0`)).toThrow('路径无效')
  })

  it('explains Store failures in plain words', () => {
    expect(describeCodexDesktopStoreFailure(storeError({ exitCode: 0x80072efd | 0 }))).toBe('无法连接微软商店')
    expect(describeCodexDesktopStoreFailure(storeError({ exitCode: 0x8a15002b | 0 }))).toBe('商店暂无更新的版本')
    expect(describeCodexDesktopStoreFailure(storeError({ exitCode: 0x8a150014 | 0 }))).toBe('商店中未找到 Codex 桌面端')
    expect(describeCodexDesktopStoreFailure(storeError({ code: 'TIMED_OUT', exitCode: null }))).toBe('等待时间过长，仍未安装完成')
    expect(describeCodexDesktopStoreFailure(storeError({ exitCode: 0x8a150084 | 0 }))).toBe('商店未说明原因')
    expect(codexDesktopStoreExitCode(storeError({ exitCode: 0x8a150084 | 0 }))).toBe('0x8a150084')
    expect(describeCodexDesktopStoreFailure(new Error('spawn failed'))).toBe('安装未完成')
  })

  it('reads the last percentage from Store progress output', () => {
    expect(parseCodexDesktopStoreProgress('  ██████      12%\r  ████████████  48%')).toBe(48)
    expect(parseCodexDesktopStoreProgress('已找到 Codex [9PLM9XGG6VKS]')).toBeNull()
    expect(parseCodexDesktopStoreProgress('999%')).toBeNull()
  })

  it('tells the user how long the Store install has been waiting', () => {
    expect(buildCodexDesktopStoreWaitMessage(0, null)).toBe('正在从微软商店下载并安装 Codex 桌面端，需要几分钟，请勿关闭窗口')
    expect(buildCodexDesktopStoreWaitMessage(3 * 60_000 + 5_000, null))
      .toBe('正在从微软商店下载并安装 Codex 桌面端，已等待 3 分 05 秒。商店有时需要十余分钟，请耐心等待，勿关闭窗口')
    expect(buildCodexDesktopStoreWaitMessage(codexDesktopStoreHeartbeatMs, 42)).toContain('（42%），已等待 15 秒')
  })

  it('says how much longer the Store gets before switching to the fallback download', () => {
    const timeoutMs = 15 * 60_000
    expect(buildCodexDesktopStoreWaitMessage(12 * 60_000, null, timeoutMs))
      .toBe('仍在等待微软商店，最多再等待 3 分钟；如仍未完成，星芒将自动改用 OpenAI 官网的离线安装包继续安装，请勿关闭窗口')
    expect(buildCodexDesktopStoreWaitMessage(14 * 60_000 + 30_000, 90, timeoutMs)).toContain('（90%），最多再等待 1 分钟')
    expect(buildCodexDesktopStoreWaitMessage(timeoutMs + 5_000, null, timeoutMs)).toContain('最多再等待 1 分钟')
    expect(buildCodexDesktopStoreWaitMessage(11 * 60_000, null, timeoutMs)).toContain('已等待 11 分 00 秒')
  })

  it('keeps install jargon out of the Store wait messages', () => {
    const samples = [0, 20_000, 5 * 60_000, 13 * 60_000].flatMap((elapsed) => [
      buildCodexDesktopStoreWaitMessage(elapsed, null),
      buildCodexDesktopStoreWaitMessage(elapsed, 50),
    ])
    for (const message of samples) {
      expect(message).not.toMatch(/winget|msstore|appx|msix|app installer|powershell/i)
    }
  })

  it('tries the Store for an update unless the official feed says nothing newer exists', () => {
    expect(shouldTryCodexDesktopStoreUpdate('26.900.1.0', '26.917.9434.0')).toBe(true)
    expect(shouldTryCodexDesktopStoreUpdate('26.917.9434.0', '26.917.9434.0')).toBe(false)
    expect(shouldTryCodexDesktopStoreUpdate('26.917.9434.0', null)).toBe(true)
  })
})

describe('Codex Desktop official offline package', () => {
  const manifestUrl = 'https://persistent.oaistatic.com/codex-app-prod/windows-store-update.json'
  const packageUrl = 'https://persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix'

  function officialMetadata(version: string, overrides: Partial<{ name: string; architecture: string; publisher: string; hasSignature: boolean }> = {}) {
    return {
      name: 'OpenAI.Codex',
      version,
      architecture: 'x64',
      publisher: 'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B',
      hasSignature: true,
      ...overrides,
    }
  }

  function officialFetch(options: { version?: string; contentType?: string | null; manifestStatus?: number } = {}) {
    const bytes = Buffer.alloc(10 * 1024 * 1024, 0x43)
    const requested: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      requested.push(url)
      let response: Response
      if (url === manifestUrl) {
        response = new Response(JSON.stringify({
          schemaVersion: 1,
          buildVersion: options.version ?? '26.930.1.0',
          storeProductId: '9PLM9XGG6VKS',
          packageIdentity: 'OpenAI.Codex',
        }), { status: options.manifestStatus ?? 200, headers: { 'Content-Type': 'application/json' } })
      } else if (url === packageUrl) {
        const headers: Record<string, string> = { 'Content-Length': String(bytes.byteLength) }
        if (options.contentType !== null) headers['Content-Type'] = options.contentType ?? 'application/octet-stream'
        response = new Response(bytes, { headers })
      } else {
        throw new Error(`unexpected request ${url}`)
      }
      Object.defineProperty(response, 'url', { value: url })
      return response
    })
    return { bytes, requested, fetchMock }
  }

  function officialDestination(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-official-msix-'))
    temporaryDirectories.push(directory)
    return path.join(directory, 'ChatGPT-x64.msix')
  }

  const staleSource = {
    url: packageUrl, etag: '"old-msix"', bytes: 10 * 1024 * 1024, version: '26.929.1.0', architecture: 'x64',
  } as const

  it('sends no package GET or progress when a freshly read manifest is ahead of the same old arm64 MSIX', async () => {
    const { fetchMock } = officialFetch()
    const url = buildCodexDesktopOfficialPackageSource('arm64').url
    const head = vi.fn<typeof fetch>(async () => new Response(null, { headers: {
      ETag: staleSource.etag, 'Content-Length': String(staleSource.bytes),
    } }))
    const destination = officialDestination()
    const onVersion = vi.fn()
    const onProgress = vi.fn()
    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'arm64', installedVersion: null, knownVersion: null, destination, onVersion, onProgress,
      staleBucketSource: { ...staleSource, architecture: 'arm64', url },
      fetchImplementation: (input, init) => String(input) === manifestUrl ? fetchMock(input) : head(input, init),
    })).resolves.toMatchObject({ status: 'behind-manifest', version: staleSource.version })
    expect(head).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({
      method: 'HEAD', redirect: 'manual', credentials: 'omit', cache: 'no-store', signal: expect.any(AbortSignal),
    }))
    expect(onVersion).not.toHaveBeenCalled()
    expect(onProgress).not.toHaveBeenCalled()
    expect(fs.existsSync(destination)).toBe(false)
  })

  it('does not probe an unmatched architecture, URL, weak tag or non-older build', async () => {
    for (const change of [
      { architecture: 'arm64' as const }, { url: packageUrl + '?token=untrusted' }, { url: 'https://elsewhere.example/a' },
      { etag: 'W/"weak"' }, { etag: '""' }, { etag: '"a", "b"' }, { etag: 'not-quoted' }, { etag: '"a\nb"' },
      { bytes: 1 }, { bytes: 2 * 1024 ** 3 }, { bytes: staleSource.bytes + 0.5 },
      { version: '26.930.1.0' }, { version: '26.931.1.0' }, { version: 'unknown' },
    ]) {
      const fetchImplementation = vi.fn<typeof fetch>(async () => new Response(null, { status: 403 }))
      await expect(downloadCodexDesktopOfficialPackage({
        architecture: 'x64', installedVersion: null, knownVersion: '26.930.1.0', destination: officialDestination(),
        staleBucketSource: { ...staleSource, ...change }, fetchImplementation,
      })).rejects.toThrow('HTTP 403')
      expect(fetchImplementation).toHaveBeenCalledExactlyOnceWith(packageUrl, expect.not.objectContaining({ method: 'HEAD' }))
    }
  })

  it('leaves the original GET in place when the HEAD result is inconclusive or untrusted', async () => {
    const headers = { ETag: staleSource.etag, 'Content-Length': String(staleSource.bytes) }
    for (const response of [
      new Response(null, { headers: { ETag: headers.ETag } }),
      new Response(null, { headers: { 'Content-Length': headers['Content-Length'] } }),
      new Response(null, { headers: { ...headers, 'Content-Length': String(staleSource.bytes + 1) } }),
      new Response(null, { headers: { ...headers, 'Content-Length': '10485760.0' } }),
      new Response(null, { headers: { ...headers, ETag: 'W/' + headers.ETag } }),
      new Response(null, { headers: { ...headers, 'Content-Type': 'text/html' } }),
      new Response(null, { headers: { ...headers, 'Content-Range': 'bytes 0-99/100' } }),
      new Response(null, { headers: { ...headers, 'Content-Encoding': 'gzip' } }),
      new Response(null, { status: 206, headers }),
      new Response(null, { status: 405, headers }),
      new Response(null, { status: 302, headers: { ...headers, Location: 'https://elsewhere.example/a' } }),
      Object.defineProperty(new Response(null, { headers }), 'url', { value: packageUrl + '?untrusted' }),
    ]) {
      const fetchImplementation = vi.fn<typeof fetch>(async (_input, init) => init?.method === 'HEAD'
        ? response : new Response(null, { status: 403 }))
      await expect(downloadCodexDesktopOfficialPackage({
        architecture: 'x64', installedVersion: null, knownVersion: '26.930.1.0', destination: officialDestination(),
        staleBucketSource: staleSource, fetchImplementation,
      })).rejects.toThrow('HTTP 403')
      expect(fetchImplementation.mock.calls.map(([input, init]) => [input, init?.method ?? 'GET']))
        .toEqual([[packageUrl, 'HEAD'], [packageUrl, 'GET']])
    }
  })

  it('discards an unexpected HEAD body without waiting for its cleanup or skipping the GET', async () => {
    const cancel = vi.fn(() => new Promise<void>(() => undefined))
    const fetchImplementation = vi.fn<typeof fetch>(async (_input, init) => init?.method === 'HEAD'
      ? new Response(new ReadableStream({ cancel }), { headers: { ETag: staleSource.etag, 'Content-Length': String(staleSource.bytes) } })
      : new Response(null, { status: 403 }))
    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'x64', installedVersion: null, knownVersion: '26.930.1.0', destination: officialDestination(),
      staleBucketSource: staleSource, fetchImplementation,
    })).rejects.toThrow('HTTP 403')
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('starts a normal GET after the bounded HEAD request times out even if the transport never settles', async () => {
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    const fetchImplementation = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method !== 'HEAD') return new Response(null, { status: 403 })
      deadline.abort()
      return new Promise<Response>(() => undefined)
    })
    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'x64', installedVersion: null, knownVersion: '26.930.1.0', destination: officialDestination(),
      staleBucketSource: staleSource, fetchImplementation,
    })).rejects.toThrow('HTTP 403')
    expect(timeout).toHaveBeenCalledWith(5_000)
    expect(fetchImplementation.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['HEAD', 'GET'])
  })

  it('propagates cancellation even when the HEAD request never settles', async () => {
    const controller = new AbortController()
    const reason = new InstallCancelledError()
    const fetchImplementation = vi.fn<typeof fetch>(async (_input, init) => {
      if (init?.method !== 'HEAD') return new Response(null, { status: 403 })
      controller.abort(reason)
      return new Promise<Response>(() => undefined)
    })
    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'x64', installedVersion: null, knownVersion: '26.930.1.0', destination: officialDestination(),
      staleBucketSource: staleSource, fetchImplementation, signal: controller.signal,
    })).rejects.toBe(reason)
    expect(fetchImplementation).toHaveBeenCalledOnce()
  })

  it('keeps a replacement placed during a failed signature inspection', async () => {
    const destination = officialDestination()
    const { fetchMock, requested } = officialFetch()
    const failure = new Error('signature rejected')
    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'x64', destination, installedVersion: null, knownVersion: '26.930.1.0', fetchImplementation: fetchMock,
      inspectPackage: async () => {
        fs.renameSync(destination, destination + '.old')
        fs.writeFileSync(destination, 'new job')
        throw failure
      },
    })).rejects.toBe(failure)
    expect(requested).toEqual([packageUrl])
    expect(fs.readFileSync(destination, 'utf8')).toBe('new job')
  })

  it('preserves a previous file when the official download did not acquire its destination', async () => {
    const destination = officialDestination()
    fs.writeFileSync(destination, 'TEST_CACHED')
    const { fetchMock, requested } = officialFetch()
    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'x64', destination, installedVersion: null, knownVersion: null, fetchImplementation: fetchMock,
      inspectPackage: async () => officialMetadata('26.930.1.0'),
    })).rejects.toMatchObject({ code: 'EEXIST' })
    expect(requested).toEqual([manifestUrl, packageUrl])
    expect(fs.readFileSync(destination, 'utf8')).toBe('TEST_CACHED')
  })

  it('words the official download step the way the customer was told', () => {
    const storeFailed = { storeFailure: '无法连接微软商店' }
    expect(describeCodexDesktopOfficialDownload(storeFailed, '26.930.1.0', { percent: 12 }))
      .toBe('微软商店安装失败（无法连接微软商店），正在从 OpenAI 官网下载 Codex 桌面端 26.930.1.0 的离线安装包（12%）')
    expect(describeCodexDesktopOfficialDownload({ storeFailure: null, storeUnavailable: true }, '26.930.1.0'))
      .toBe('本机没有微软商店，正在从 OpenAI 官网下载 Codex 桌面端 26.930.1.0 的离线安装包（0%）')
    expect(describeCodexDesktopOfficialDownload({
      storeFailure: '本机的微软商店安装组件不可用',
      storeInstallerMissing: true,
    }, '26.930.1.0', { percent: 40 }))
      .toBe('微软商店缺少安装组件，正在从 OpenAI 官网下载 Codex 桌面端 26.930.1.0 的离线安装包（40%）')
    expect(describeCodexDesktopOfficialDownload(storeFailed, '26.930.1.0', { percent: 40, resuming: true }))
      .toBe('网络曾短暂中断，正在继续从 OpenAI 官网下载 Codex 桌面端 26.930.1.0 的离线安装包（已下载 40%）')
    // 接线路、读官网清单那几秒还不知道版本：先把「正在等微软商店」换掉。
    expect(describeCodexDesktopOfficialDownload(storeFailed, null))
      .toBe('微软商店安装失败（无法连接微软商店），正在从 OpenAI 官网下载 Codex 桌面端的离线安装包')
  })

  it('names the failed official package, without the store reason, before coming back to the bucket', () => {
    const official = 'OpenAI 官网连接或下载超时'
    expect(describeCodexDesktopStoreNotice({ storeFailure: '无法连接微软商店', officialFailure: official }))
      .toBe('微软商店安装失败，OpenAI 官网的离线安装包也未能下载，')
    expect(describeCodexDesktopStoreNotice({ storeFailure: null, storeUnavailable: true, officialFailure: official }))
      .toBe('本机没有微软商店，OpenAI 官网的离线安装包也未能下载，')
    expect(describeCodexDesktopStoreNotice({
      storeFailure: '本机的微软商店安装组件不可用',
      storeInstallerMissing: true,
      officialFailure: official,
    })).toBe('微软商店缺少安装组件，OpenAI 官网的离线安装包也未能下载，')
    expect(describeCodexDesktopStoreNotice({ storeFailure: '无法连接微软商店', officialFailure: official })).not.toContain(official)
  })

  it('keeps install jargon out of every official download line', () => {
    const attempts = [
      { storeFailure: '无法连接微软商店' },
      { storeFailure: null, storeUnavailable: true },
      { storeFailure: '本机的微软商店安装组件不可用', storeInstallerMissing: true },
    ]
    for (const attempt of attempts) {
      for (const message of [
        describeCodexDesktopOfficialDownload(attempt, null),
        describeCodexDesktopOfficialDownload(attempt, '26.930.1.0', { percent: 3 }),
        describeCodexDesktopOfficialDownload(attempt, '26.930.1.0', { percent: 3, resuming: true }),
        describeCodexDesktopStoreNotice({ ...attempt, officialFailure: 'OpenAI 官网返回 HTTP 403' }),
      ]) {
        expect(message).not.toMatch(/winget|msstore|appx|msix|app installer|powershell|HTTP \d{3}/i)
      }
    }
  })

  it('downloads the package for this processor from the official site and checks it is the signed OpenAI build', async () => {
    const destination = officialDestination()
    const { bytes, requested, fetchMock } = officialFetch()
    const events: string[] = []
    const inspected: string[] = []

    const result = await downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination,
      installedVersion: null,
      knownVersion: null,
      fetchImplementation: fetchMock,
      onVersion: (version) => events.push(`version ${version}`),
      onProgress: (version, progress) => {
        if (progress.percent === 100) events.push(`downloaded ${version}`)
      },
      onValidating: () => events.push('validating'),
      inspectPackage: async (packagePath) => {
        inspected.push(packagePath)
        return officialMetadata('26.930.1.0')
      },
    })

    expect(requested).toEqual([manifestUrl, packageUrl])
    expect(result).toEqual({
      status: 'downloaded',
      version: '26.930.1.0',
      download: {
        transferred: bytes.byteLength,
        total: bytes.byteLength,
        sha256Base64: createHash('sha256').update(bytes).digest('base64'),
      },
    })
    expect(events).toEqual(['version 26.930.1.0', 'downloaded 26.930.1.0', 'validating'])
    expect(inspected).toEqual([destination])
    expect(fs.readFileSync(destination).equals(bytes)).toBe(true)
    expect(buildCodexDesktopOfficialPackageSource('arm64').url)
      .toBe('https://persistent.oaistatic.com/codex-app-prod/ChatGPT-arm64.msix')
  })

  it('installs the newer build the official package turns out to carry', async () => {
    const { fetchMock } = officialFetch({ version: '26.930.1.0' })

    const result = await downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination: officialDestination(),
      installedVersion: '26.900.1.0',
      knownVersion: null,
      fetchImplementation: fetchMock,
      inspectPackage: async () => officialMetadata('26.931.2.0'),
    })

    expect(result.status === 'downloaded' && result.version).toBe('26.931.2.0')
  })

  it('accepts whatever binary type the official CDN sends but not a web page', async () => {
    for (const contentType of [null, 'application/x-msix', 'application/vnd.ms-appx']) {
      const { fetchMock } = officialFetch({ contentType })
      await expect(downloadCodexDesktopOfficialPackage({
        architecture: 'x64',
        destination: officialDestination(),
        installedVersion: null,
        knownVersion: '26.930.1.0',
        fetchImplementation: fetchMock,
        inspectPackage: async () => officialMetadata('26.930.1.0'),
      })).resolves.toMatchObject({ status: 'downloaded' })
    }

    const destination = officialDestination()
    const page = officialFetch({ contentType: 'text/html; charset=utf-8' })
    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination,
      installedVersion: null,
      knownVersion: '26.930.1.0',
      fetchImplementation: page.fetchMock,
      inspectPackage: async () => officialMetadata('26.930.1.0'),
    })).rejects.toThrow('OpenAI 官网返回的不是 MSIX 文件（Content-Type: text/html; charset=utf-8）')
    expect(fs.existsSync(destination)).toBe(false)

    // 没放宽类型的来源照旧只认 MSIX 与二进制流。
    const strict = officialFetch({ contentType: null })
    await expect(downloadCodexDesktopPackage(
      { label: '测试源', url: packageUrl },
      officialDestination(),
      () => undefined,
      strict.fetchMock,
    )).rejects.toThrow('测试源返回的不是 MSIX 文件（Content-Type: 缺失）')
  })

  it('skips the download when the official build is not newer than the installed one', async () => {
    const asked = officialFetch({ version: '26.930.1.0' })
    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination: officialDestination(),
      installedVersion: '26.930.1.0',
      knownVersion: null,
      fetchImplementation: asked.fetchMock,
    })).resolves.toEqual({ status: 'not-newer', version: '26.930.1.0' })
    expect(asked.requested).toEqual([manifestUrl])

    const known = officialFetch()
    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination: officialDestination(),
      installedVersion: '26.931.0.0',
      knownVersion: '26.930.1.0',
      fetchImplementation: known.fetchMock,
    })).resolves.toEqual({ status: 'not-newer', version: '26.930.1.0' })
    expect(known.requested).toEqual([])
  })

  it('uses the version read when the install started instead of asking the official site again', async () => {
    const { requested, fetchMock } = officialFetch()

    await downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination: officialDestination(),
      installedVersion: '26.900.1.0',
      knownVersion: '26.930.1.0',
      fetchImplementation: fetchMock,
      inspectPackage: async () => officialMetadata('26.930.1.0'),
    })

    expect(requested).toEqual([packageUrl])
  })

  it('deletes the download and gives up on this route when the package is not the official build', async () => {
    for (const [metadata, reason] of [
      [officialMetadata('26.930.1.0', { publisher: 'CN=Someone Else' }), '发布者身份不匹配'],
      [officialMetadata('26.930.1.0', { name: 'Contoso.Codex' }), '产品身份不是 OpenAI.Codex'],
      [officialMetadata('26.930.1.0', { hasSignature: false }), '缺少 Appx 签名'],
      [officialMetadata('26.930.1.0', { architecture: 'arm64' }), '架构 arm64 与本机 x64 不匹配'],
      [officialMetadata('26.929.0.0'), '低于更新清单 26.930.1.0'],
    ] as const) {
      const destination = officialDestination()
      const { fetchMock } = officialFetch()
      await expect(downloadCodexDesktopOfficialPackage({
        architecture: 'x64',
        destination,
        installedVersion: null,
        knownVersion: null,
        fetchImplementation: fetchMock,
        inspectPackage: async () => metadata,
      })).rejects.toThrow(reason)
      expect(fs.existsSync(destination)).toBe(false)
    }
  })

  it('says why the route failed when the official version list cannot be read', async () => {
    const { requested, fetchMock } = officialFetch({ manifestStatus: 403 })

    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination: officialDestination(),
      installedVersion: null,
      knownVersion: null,
      fetchImplementation: fetchMock,
    })).rejects.toThrow('OpenAI 官网版本清单读取失败：返回 HTTP 403')
    expect(requested).toEqual([manifestUrl])
  })

  it('reports a cancellation as a cancellation and asks nothing more', async () => {
    const controller = new AbortController()
    controller.abort(new InstallCancelledError())
    const { requested, fetchMock } = officialFetch()

    const error = await downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination: officialDestination(),
      installedVersion: null,
      knownVersion: null,
      fetchImplementation: fetchMock,
      signal: controller.signal,
    }).catch((cause: unknown) => cause)

    expect(isInstallCancelledError(error)).toBe(true)
    expect(requested).toEqual([])
  })

  /**
   * 每读一块就把假时钟往前拨 secondsPerChunk 秒：下载「花了多久」全由它说了算，
   * 测试本身不用真等。cancelled 记下连接有没有被掐断（没掐断的话连接会一直挂着）。
   */
  function trickleFetch(secondsPerChunk: number, options: { chunks?: number; onChunk?: (sent: number) => void } = {}) {
    const chunks = options.chunks ?? 10
    const chunkBytes = 1024 * 1024
    const clock = { now: 0 }
    const stream = { sent: 0, cancelled: false }
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      // highWaterMark 0: a chunk "arrives" only when the download asks for it, so the
      // fake clock reads exactly the time the chunks handed out so far took.
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (stream.sent >= chunks) {
            controller.close()
            return
          }
          stream.sent += 1
          clock.now += secondsPerChunk * 1000
          controller.enqueue(new Uint8Array(chunkBytes).fill(0x43))
          options.onChunk?.(stream.sent)
        },
        cancel() {
          stream.cancelled = true
        },
      }, { highWaterMark: 0 })
      const response = new Response(body, {
        headers: { 'Content-Length': String(chunks * chunkBytes), 'Content-Type': 'application/octet-stream' },
      })
      Object.defineProperty(response, 'url', { value: url })
      return response
    })
    return { fetchMock, clock, stream, now: () => clock.now }
  }

  it('estimates how much longer a download takes at its average speed so far', () => {
    const megabytes = 1024 * 1024
    // 一分钟下了 30 MB，剩下 270 MB 还要九分钟。
    expect(estimateCodexDesktopDownloadRemainingMs(60_000, 30 * megabytes, 300 * megabytes)).toBe(9 * 60_000)
    expect(estimateCodexDesktopDownloadRemainingMs(60_000, 300 * megabytes, 300 * megabytes)).toBe(0)
    expect(estimateCodexDesktopDownloadRemainingMs(60_000, 0, 300 * megabytes)).toBeNull()
  })

  it('gives up on a download only after half a minute and only when ten more minutes are still ahead', () => {
    const megabytes = 1024 * 1024
    const limit = codexDesktopOfficialDownloadLimitMs
    expect(limit).toBe(10 * 60_000)
    // 前半分钟速度还没稳，再慢也不判。
    expect(isCodexDesktopDownloadTooSlow(codexDesktopSlowDownloadGraceMs - 1, 1, 300 * megabytes, limit)).toBe(false)
    // 半分钟下了 15 MB：剩下 285 MB 要 9.5 分钟，接着下。
    expect(isCodexDesktopDownloadTooSlow(30_000, 15 * megabytes, 300 * megabytes, limit)).toBe(false)
    // 半分钟只下了 12 MB：还要 12 分钟，换下一路。
    expect(isCodexDesktopDownloadTooSlow(30_000, 12 * megabytes, 300 * megabytes, limit)).toBe(true)
    // 半分钟一个字节都没收到。
    expect(isCodexDesktopDownloadTooSlow(30_000, 0, 300 * megabytes, limit)).toBe(true)
    // 前面慢过、已经下了二十分钟，但只差最后一点：不扔掉重下。
    expect(isCodexDesktopDownloadTooSlow(20 * 60_000, 299 * megabytes, 300 * megabytes, limit)).toBe(false)
  })

  it('drops the official download as too slow, not as cancelled, once ten more minutes are ahead and a route is left', async () => {
    const destination = officialDestination()
    // 两分钟才 1 MB：第一块到时已过了半分钟的观察期，剩下 9 MB 照这个速度还要 18 分钟，
    // 超过 10 分钟，第一块之后就停下。
    const slow = trickleFetch(120)

    const error = await downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination,
      installedVersion: null,
      knownVersion: '26.930.1.0',
      fetchImplementation: slow.fetchMock,
      abandonWhenSlow: true,
      inspectPackage: async () => officialMetadata('26.930.1.0'),
      resumeOptions: { now: slow.now },
    }).catch((cause: unknown) => cause)

    expect(isInstallCancelledError(error)).toBe(false)
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toBe('OpenAI 官网下载太慢：照目前的速度还要 18 分钟才下得完')
    // 顶多多向服务器要了一块，没写进文件。
    expect(slow.stream.sent).toBeLessThanOrEqual(2)
    expect(slow.stream.cancelled).toBe(true)
    expect(fs.existsSync(destination)).toBe(false)
  })

  it('lets a slow official download finish when what is left is short', async () => {
    // 十秒一块（每分钟 6 MB）：半分钟时还剩 7 MB、七十秒，不换。
    const steady = trickleFetch(10)

    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination: officialDestination(),
      installedVersion: null,
      knownVersion: '26.930.1.0',
      fetchImplementation: steady.fetchMock,
      abandonWhenSlow: true,
      inspectPackage: async () => officialMetadata('26.930.1.0'),
      resumeOptions: { now: steady.now },
    })).resolves.toMatchObject({ status: 'downloaded', version: '26.930.1.0' })
    expect(steady.stream.sent).toBe(10)
  })

  it('downloads the official package to the end, however slow, when no route is left behind it', async () => {
    // 同一个两分钟才 1 MB 的速度：后面没有过期的存储桶可退，放弃了客户只会看到装不上。
    const slow = trickleFetch(120)

    await expect(downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination: officialDestination(),
      installedVersion: null,
      knownVersion: '26.930.1.0',
      fetchImplementation: slow.fetchMock,
      inspectPackage: async () => officialMetadata('26.930.1.0'),
      resumeOptions: { now: slow.now },
    })).resolves.toMatchObject({ status: 'downloaded', version: '26.930.1.0' })
    expect(slow.stream.sent).toBe(10)
  })

  it('sets the ten-minute limit on the official source only when a route is left behind it', () => {
    expect(buildCodexDesktopOfficialPackageSource('x64')).toEqual({
      label: 'OpenAI 官网',
      url: packageUrl,
      acceptAnyBinaryContentType: true,
    })
    expect(buildCodexDesktopOfficialPackageSource('x64', true)).toEqual({
      label: 'OpenAI 官网',
      url: packageUrl,
      acceptAnyBinaryContentType: true,
      maximumRemainingMs: codexDesktopOfficialDownloadLimitMs,
    })
  })

  it('never drops a download for being slow when its source sets no limit', async () => {
    const slow = trickleFetch(120)

    await expect(downloadCodexDesktopPackage(
      { label: '测试源', url: packageUrl },
      officialDestination(),
      () => undefined,
      slow.fetchMock,
      undefined,
      { now: slow.now },
    )).resolves.toMatchObject({ transferred: 10 * 1024 * 1024 })
  })

  it('still reports the customer pressing cancel mid-download as a cancellation', async () => {
    const controller = new AbortController()
    const destination = officialDestination()
    const download = trickleFetch(10, { onChunk: (sent) => { if (sent === 2) controller.abort(new InstallCancelledError()) } })

    const error = await downloadCodexDesktopOfficialPackage({
      architecture: 'x64',
      destination,
      installedVersion: null,
      knownVersion: '26.930.1.0',
      fetchImplementation: download.fetchMock,
      signal: controller.signal,
      inspectPackage: async () => officialMetadata('26.930.1.0'),
      resumeOptions: { now: download.now },
    }).catch((cause: unknown) => cause)

    expect(isInstallCancelledError(error)).toBe(true)
    expect(download.stream.cancelled).toBe(true)
    expect(fs.existsSync(destination)).toBe(false)
  })
})

describe('Codex Desktop from the Xingmang bucket', () => {
  const bytes = Buffer.alloc(10 * 1024 * 1024, 0x43)
  const digest = createHash('sha256').update(bytes).digest('hex')
  const indexUrl = desktopBucketIndexUrl('codex-windows-x64')

  function packageUrl(version: string): string {
    return `${desktopPackageBucketOrigin}/chatgpt/windows-x64/${version}/ChatGPT-x64.msix`
  }
  function bucketMetadata(version: string, overrides: Partial<{ name: string; architecture: string; publisher: string; hasSignature: boolean }> = {}) {
    return { name: 'OpenAI.Codex', version, architecture: 'x64', publisher: 'CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B', hasSignature: true, ...overrides }
  }
  function bucketFetch(options: { version?: string; indexStatus?: number; body?: Buffer; checkedAt?: string | null } = {}) {
    const version = options.version ?? '26.1003.4512.0'
    const requested: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      requested.push(url)
      expect(init).toMatchObject({ redirect: 'manual', credentials: 'omit' })
      if (url === indexUrl) {
        const key = `chatgpt/windows-x64/${version}/ChatGPT-x64.msix`
        return new Response(JSON.stringify({
          schemaVersion: 1,
          product: 'chatgpt',
          windows: { schemaVersion: 1, buildVersion: version, packageIdentity: 'OpenAI.Codex', storeProductId: '9PLM9XGG6VKS' },
          platforms: {
            'windows-x64': {
              platform: 'windows', architecture: 'x64', format: 'msix', packageVersion: version,
              artifact: {
                key, url: `${desktopPackageBucketOrigin}/${key}`, bytes: bytes.byteLength, sha256: digest,
                contentType: 'application/vnd.ms-appx', verification: 'windows-authenticode', cosEtag: '"etag"',
              },
              // The sync refreshes it every 6 hours (#1061 item 7); null leaves it out like an index written before that.
              ...(options.checkedAt === null ? {} : { checkedAt: options.checkedAt ?? new Date().toISOString() }),
            },
          },
        }), { status: options.indexStatus ?? 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url === packageUrl(version)) {
        const body = options.body ?? bytes
        return new Response(body, { headers: { 'Content-Type': 'application/vnd.ms-appx', 'Content-Length': String(body.byteLength) } })
      }
      throw new Error(`unexpected request ${url}`)
    })
    return { requested, fetchMock, version }
  }
  function bucketDestination(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-bucket-msix-'))
    temporaryDirectories.push(directory)
    return path.join(directory, 'ChatGPT-x64.msix')
  }

  it('downloads the listed package from the bucket and checks it is the signed OpenAI build', async () => {
    const destination = bucketDestination()
    const { requested, fetchMock, version } = bucketFetch()
    const events: string[] = []
    const inspected: string[] = []
    const result = await downloadCodexDesktopBucketPackage({
      architecture: 'x64',
      destination,
      installedVersion: '26.930.1.0',
      fetchImplementation: fetchMock,
      onVersion: (value) => events.push(`version ${value}`),
      onProgress: (value, progress) => {
        if (progress.percent === 100) events.push(`downloaded ${value}`)
      },
      onValidating: () => events.push('validating'),
      inspectPackage: async (packagePath) => {
        inspected.push(packagePath)
        return bucketMetadata(version)
      },
    })
    expect(requested).toEqual([indexUrl, packageUrl(version)])
    expect(result).toEqual({
      status: 'downloaded',
      version,
      download: { size: bytes.byteLength, sha256Base64: createHash('sha256').update(bytes).digest('base64') },
    })
    expect(events).toEqual([`version ${version}`, `downloaded ${version}`, 'validating'])
    expect(inspected).toEqual([destination])
    expect(fs.readFileSync(destination).equals(bytes)).toBe(true)
  })

  it('skips the download when the bucket build is not newer than the installed one', async () => {
    for (const installedVersion of ['26.1003.4512.0', '26.1004.0.0']) {
      const { requested, fetchMock } = bucketFetch()
      await expect(downloadCodexDesktopBucketPackage({
        architecture: 'x64', destination: bucketDestination(), installedVersion, fetchImplementation: fetchMock,
      })).resolves.toEqual({ status: 'not-newer', version: '26.1003.4512.0' })
      expect(requested).toEqual([indexUrl])
    }
  })

  it('gives up on this route without downloading when the index cannot be read', async () => {
    const { requested, fetchMock } = bucketFetch({ indexStatus: 404 })
    const failure = await downloadCodexDesktopBucketPackage({
      architecture: 'x64', destination: bucketDestination(), installedVersion: null, fetchImplementation: fetchMock,
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(DesktopBucketUnavailableError)
    expect((failure as Error).message).toBe('存储桶清单返回 HTTP 404')
    expect(requested).toEqual([indexUrl])
  })

  it('leaves the install to the store and the official package when the index was not checked for over a day', async () => {
    // A stopped sync would otherwise install an in-between build and still show an update afterwards (#1061 item 7).
    const checkedAt = new Date(Date.now() - 25 * 60 * 60_000).toISOString()
    for (const installedVersion of [null, '26.1002.0.0']) {
      const { requested, fetchMock } = bucketFetch({ checkedAt })
      const failure = await downloadCodexDesktopBucketPackage({
        architecture: 'x64', destination: bucketDestination(), installedVersion, fetchImplementation: fetchMock,
      }).catch((error: unknown) => error)
      expect(failure).toBeInstanceOf(DesktopBucketUnavailableError)
      expect(shouldRetryCodexDesktopBucketWhenStale(failure)).toBe(true)
      expect((failure as Error).message).toBe(`存储桶清单超过 24 小时没和官方核对过（上次是 ${checkedAt}），桶里的可能不是最新版`)
      expect(requested).toEqual([indexUrl])
    }
  })

  it('downloads a build from an index past its day once the store and the official package are behind it', async () => {
    // Same OpenAI package and the same checks; it may only trail OpenAI, which beats the third-party mirror.
    const checkedAt = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString()
    const { requested, fetchMock, version } = bucketFetch({ checkedAt })
    const destination = bucketDestination()
    const result = await downloadCodexDesktopBucketPackage({
      architecture: 'x64', destination, installedVersion: '26.1002.0.0', allowStale: true, fetchImplementation: fetchMock,
      inspectPackage: async () => bucketMetadata(version),
    })
    expect(result).toMatchObject({ status: 'downloaded', version })
    expect(requested).toEqual([indexUrl, packageUrl(version)])
    expect(fs.readFileSync(destination).equals(bytes)).toBe(true)
  })

  it('still leaves a build from an old index alone when it is not newer than the installed one', async () => {
    const checkedAt = new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString()
    for (const installedVersion of ['26.1003.4512.0', '26.1004.0.0']) {
      const { requested, fetchMock } = bucketFetch({ checkedAt })
      await expect(downloadCodexDesktopBucketPackage({
        architecture: 'x64', destination: bucketDestination(), installedVersion, allowStale: true, fetchImplementation: fetchMock,
      })).resolves.toEqual({ status: 'not-newer', version: '26.1003.4512.0' })
      expect(requested).toEqual([indexUrl])
    }
  })

  it('comes back to the bucket later only when its index was old, not when the bucket was broken', () => {
    expect(shouldRetryCodexDesktopBucketWhenStale(new DesktopBucketIndexStaleError('2026-11-04T14:30:12.285Z'))).toBe(true)
    for (const failure of [
      new DesktopBucketUnavailableError('存储桶清单返回 HTTP 404'),
      new DesktopBucketUnavailableError('读取存储桶清单超时'),
      new DesktopBucketUnavailableError('存储桶的安装包 SHA-256 和清单不一致'),
      new Error('安装包版本 26.1003.4513.0 与存储桶清单版本 26.1003.4512.0 不一致'),
      new Error('Add-AppxPackage 部署失败：0x80073CFF'),
      'spawn failed',
    ]) {
      expect(shouldRetryCodexDesktopBucketWhenStale(failure)).toBe(false)
    }
  })

  it('still downloads from an index written before the sync learned checkedAt', async () => {
    const { requested, fetchMock, version } = bucketFetch({ checkedAt: null })
    const result = await downloadCodexDesktopBucketPackage({
      architecture: 'x64', destination: bucketDestination(), installedVersion: null, fetchImplementation: fetchMock,
      inspectPackage: async () => bucketMetadata(version),
    })
    expect(result).toMatchObject({ status: 'downloaded', version })
    expect(requested).toEqual([indexUrl, packageUrl(version)])
  })

  it('deletes the download when its bytes are not the ones the index lists', async () => {
    const destination = bucketDestination()
    const inspectPackage = vi.fn(async () => bucketMetadata('26.1003.4512.0'))
    const { fetchMock } = bucketFetch({ body: Buffer.alloc(bytes.byteLength, 0x00) })
    await expect(downloadCodexDesktopBucketPackage({
      architecture: 'x64', destination, installedVersion: null, fetchImplementation: fetchMock, inspectPackage,
    })).rejects.toThrow('SHA-256 和清单不一致')
    expect(fs.existsSync(destination)).toBe(false)
    expect(inspectPackage).not.toHaveBeenCalled()
  })

  it('deletes the download when the package is not the official build or not the listed version', async () => {
    for (const [metadata, reason] of [
      [bucketMetadata('26.1003.4512.0', { publisher: 'CN=Someone Else' }), '发布者身份不匹配'],
      [bucketMetadata('26.1003.4512.0', { hasSignature: false }), '缺少 Appx 签名'],
      [bucketMetadata('26.1003.4512.0', { architecture: 'arm64' }), '架构 arm64 与本机 x64 不匹配'],
      [bucketMetadata('26.1003.4513.0'), '与存储桶清单版本 26.1003.4512.0 不一致'],
    ] as const) {
      const destination = bucketDestination()
      const { fetchMock } = bucketFetch()
      await expect(downloadCodexDesktopBucketPackage({
        architecture: 'x64', destination, installedVersion: null, fetchImplementation: fetchMock, inspectPackage: async () => metadata,
      })).rejects.toThrow(reason)
      expect(fs.existsSync(destination)).toBe(false)
    }
  })

  it('reports a cancellation as a cancellation and asks nothing more', async () => {
    const controller = new AbortController()
    controller.abort(new InstallCancelledError())
    const { requested, fetchMock } = bucketFetch()
    const error = await downloadCodexDesktopBucketPackage({
      architecture: 'x64', destination: bucketDestination(), installedVersion: null, fetchImplementation: fetchMock, signal: controller.signal,
    }).catch((cause: unknown) => cause)
    expect(isInstallCancelledError(error)).toBe(true)
    expect(requested).toEqual([])
  })

  it('measures the OpenAI package, not the bucket, before leaving a slow bucket download', async () => {
    const { fetchMock, version } = bucketFetch()
    const officialUrl = buildCodexDesktopOfficialPackageSource('x64').url
    const official: string[] = []
    const fetchImplementation = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input) !== officialUrl) return fetchMock(input, init)
      official.push(String(input))
      return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.byteLength) } })
    })
    await downloadCodexDesktopBucketPackage({
      architecture: 'x64', destination: bucketDestination(), installedVersion: null, fetchImplementation,
      inspectPackage: async () => bucketMetadata(version),
    })
    const handed = vi.mocked(downloadDesktopBucketPackage).mock.calls.at(-1)?.[2]
    await expect(handed?.probeAlternative?.(new AbortController().signal)).resolves.toMatchObject({ totalBytes: bytes.byteLength })
    expect(official).toEqual([officialUrl])
  })

  it('measures nothing and keeps going when it came back to an old index after the official package, the last route', async () => {
    // No route is left after this one: a slow bucket download must finish rather than give up.
    const { fetchMock, version } = bucketFetch({ checkedAt: new Date(Date.now() - 3 * 24 * 60 * 60_000).toISOString() })
    const measured: string[] = []
    const fetchImplementation = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith(desktopPackageBucketOrigin)) return fetchMock(input, init)
      measured.push(String(input))
      return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes.byteLength) } })
    })
    await downloadCodexDesktopBucketPackage({
      architecture: 'x64', destination: bucketDestination(), installedVersion: null, allowStale: true, fetchImplementation,
      inspectPackage: async () => bucketMetadata(version),
    })
    const handed = vi.mocked(downloadDesktopBucketPackage).mock.calls.at(-1)?.[2]
    // A probe that measures nothing reads as "the other route is not faster", so the bucket download goes on.
    expect(handed?.probeAlternative).toBeTypeOf('function')
    await expect(handed?.probeAlternative?.(new AbortController().signal)).resolves.toBeNull()
    expect(measured).toEqual([])
  })

  it('goes on to the Store and the other routes when Windows refuses the verified bucket package', () => {
    // The Store does not sideload, so a machine that blocks sideloading may still get Codex from it.
    expect(shouldContinueAfterCodexDesktopBucketInstall(new Error('Add-AppxPackage 部署失败：0x80073CFF'))).toBe(true)
    expect(shouldContinueAfterCodexDesktopBucketInstall(new Error('安装命令完成后仍未检测到 Codex 桌面端'))).toBe(true)
    expect(shouldContinueAfterCodexDesktopBucketInstall('spawn failed')).toBe(true)
  })

  it('stops after a bucket package from an old index that Windows refused, the Store being already behind it', () => {
    // No route is left after it, and the Store was already tried.
    expect(shouldContinueAfterCodexDesktopBucketInstall(new Error('Add-AppxPackage 部署失败：0x80073CFF'), true)).toBe(false)
    expect(shouldContinueAfterCodexDesktopBucketInstall(new Error('安装命令完成后仍未检测到 Codex 桌面端'), true)).toBe(false)
  })

  it('stops after the bucket package when another route cannot help either', () => {
    expect(shouldContinueAfterCodexDesktopBucketInstall(new InstallCancelledError())).toBe(false)
    expect(shouldContinueAfterCodexDesktopBucketInstall(new Error('已取消管理员授权，Codex 桌面端安装未开始。'))).toBe(false)
    expect(shouldContinueAfterCodexDesktopBucketInstall(new Error('Codex 桌面端安装失败：磁盘空间不足'))).toBe(false)
  })

  it('stops after the bucket package when the Windows Firewall service is off, instead of downloading it again', () => {
    // From the 2026-11-06 customer log, wrapped at the console width the way PowerShell printed it.
    const firewallOff = new Error([
      'Add-AppxPackage 安装失败：Add-AppxPackage : 部署失败，原因是 HRESULT: 0x80073CF6, 无法注册包。\r\n',
      'AppxManifest.xml(38,6): 错误 0x800706D9: 无法注册 OpenAI.Codex_26.1103.3517.0_x64__2p2nqsd0c76g0 程序包，因为在注册 windows.firewallRu\r\n',
      'les 扩展时遇到以下错误: 终结点映射器中没有更多的终结点可用。\r\n',
    ].join(''))
    const englishFirewallOff = new Error(
      'Add-AppxPackage 安装失败：Deployment failed with HRESULT: 0x80073CF6, Package could not be registered. error 0x800706D9: While processing the request, the system failed to register the windows.firewallRules extension due to the following error: There are no more endpoints available from the endpoint mapper.',
    )
    // The Store and the official package register the same firewall rules.
    expect(shouldContinueAfterCodexDesktopBucketInstall(firewallOff)).toBe(false)
    expect(shouldContinueAfterCodexDesktopBucketInstall(englishFirewallOff)).toBe(false)
    // Only the firewall code stops it: the same registration failure without it still goes on.
    expect(shouldContinueAfterCodexDesktopBucketInstall(new Error('Add-AppxPackage 安装失败：部署失败，原因是 HRESULT: 0x80073CF6, 无法注册包。'))).toBe(true)
    // Handed over as is, it is the firewall card right away, with no Store or official route in it.
    const failure = toCodexDesktopInstallFailure(firewallOff, { storeFailure: null, storeExitCode: null, updating: true })
    expect(failure).toBeInstanceOf(CodexDesktopInstallFailure)
    expect(failure.message).toBe(`Codex 桌面端未能安装：${codexDesktopInstallFailureReasons.firewallOff}`)
    expect(failure).toMatchObject({ reason: 'firewallOff', detail: firewallOff.message })
  })
})

describe('measuring the Codex Desktop official route', () => {
  it('reads the OpenAI package for this processor without following it anywhere else', async () => {
    const requested: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requested.push(String(input))
      expect(init).toMatchObject({ redirect: 'manual' })
      return new Response(null, { status: 302, headers: { location: 'https://evil.example/ChatGPT-arm64.msix' } })
    })
    await expect(measureCodexDesktopOfficialSpeed('arm64', fetchMock, new AbortController().signal)).resolves.toBeNull()
    expect(requested).toEqual([buildCodexDesktopOfficialPackageSource('arm64').url])
  })

  it('cannot measure a page that is not the package', async () => {
    const fetchMock = vi.fn(async () => new Response('<html>blocked</html>', { headers: { 'Content-Type': 'text/html' } }))
    await expect(measureCodexDesktopOfficialSpeed('x64', fetchMock, new AbortController().signal)).resolves.toBeNull()
  })
})

describe('Codex Desktop PowerShell scripts import their modules', () => {
  // Under trustedCommandEnvironment() one cmdlet left to autoloading costs the
  // whole module analysis, about 22 s against an 8 s limit for most of these
  // (#714, #716). So every cmdlet must belong to a module imported by name
  // before it runs. Core cmdlets are always loaded and need no import.
  const cmdletModules: Record<string, string | null> = {
    'Where-Object': null,
    'ForEach-Object': null,
    'Import-Module': null,
    'Select-Object': 'Microsoft.PowerShell.Utility',
    'ConvertTo-Json': 'Microsoft.PowerShell.Utility',
    'Add-Type': 'Microsoft.PowerShell.Utility',
    'Get-ItemProperty': 'Microsoft.PowerShell.Management',
    'Get-CimInstance': 'CimCmdlets',
    'Invoke-CimMethod': 'CimCmdlets',
    'Get-StartApps': 'StartLayout',
    'Get-AppxPackage': 'Appx',
    'Remove-AppxPackage': 'Appx',
    'Reset-AppxPackage': 'Appx',
  }
  const packageFullName = 'OpenAI.Codex_26.715.0.0_x64__2p2nqsd0c76g0'
  const scripts: Array<[string, string, readonly string[]]> = [
    ['merged scan probe', buildCodexDesktopCombinedProbeScript(), codexDesktopCombinedProbeModules],
    ['start menu probe', buildCodexDesktopStartAppProbeScript(), codexDesktopStartAppProbeModules],
    ['scan process probe', buildCodexDesktopProcessProbeScript('roots'), codexDesktopProcessProbeModules],
    ['close process probe', buildCodexDesktopProcessProbeScript('all', new Set([101, 102])), codexDesktopProcessProbeModules],
    ['session process probe', buildCodexDesktopSessionProcessProbeScript(), codexDesktopProcessProbeModules],
    ['package probe', buildCodexDesktopPackageProbeScript(), codexDesktopPackageProbeModules],
    ['package file inspection', buildCodexDesktopPackageInspectionScript('C:\\Temp\\codex.msix'), codexDesktopPackageInspectionModules],
    ['uninstall', buildCodexDesktopUninstallScript(packageFullName), codexDesktopAppxCommandModules],
    ['reset', buildCodexDesktopResetScript(packageFullName), codexDesktopAppxCommandModules],
  ]

  function importStatement(modules: readonly string[]): string {
    return buildPowerShellModuleImportStatement(modules)
  }

  /** Cmdlets that would still be autoloaded: unknown, unimported, or used before the import. */
  function unimportedCmdlets(script: string, modules: readonly string[]): string[] {
    const importAt = script.indexOf(importStatement(modules))
    const used = [...new Set(script.match(/\b[A-Z][A-Za-z]+-[A-Z][A-Za-z]+\b/g) ?? [])]
    return used.filter((cmdlet) => {
      if (!(cmdlet in cmdletModules)) return true
      const module = cmdletModules[cmdlet]
      if (!module) return false
      return importAt < 0 || !modules.includes(module) || script.indexOf(cmdlet) < importAt
    })
  }

  it.each(scripts)('imports the module of every cmdlet the %s calls before the first one runs', (_name, script, modules) => {
    expect(unimportedCmdlets(script, modules)).toEqual([])
    expect(script.indexOf(importStatement(modules))).toBeGreaterThan(0)
  })

  it.each(scripts)('notices when the %s loses any one of its imports', (_name, script, modules) => {
    // Utility is imported whatever the list says, so it cannot be lost.
    for (const module of modules.filter((name) => name !== 'Microsoft.PowerShell.Utility')) {
      const remaining = modules.filter((name) => name !== module)
      const weakened = script.replace(importStatement(modules), importStatement(remaining))
      expect(weakened).not.toBe(script)
      expect(unimportedCmdlets(weakened, remaining), `${module} dropped`).not.toEqual([])
    }
  })

  it('imports nothing a script does not call', () => {
    for (const [name, script, modules] of scripts) {
      const needed = new Set(Object.entries(cmdletModules)
        .filter(([cmdlet, module]) => module && script.includes(cmdlet))
        .map(([, module]) => module))
      expect([...modules].sort(), name).toEqual([...needed].sort())
    }
  })
})
