import os from 'node:os'
import path from 'node:path'
import { app, clipboard, ClipboardItem, dialog, shell, type BrowserWindow } from 'electron'
import { CLIPBOARD_IMAGE_TYPE } from '../clipboard-image'
import { readReportIdentityNames } from '../diagnostic-bundle/identity'
import type { BundleRedactor } from '../diagnostic-bundle/redactor'
import type { DiagnosticFixKind, SetAsideMove } from '../diagnostic-fixes'
import type { DiagnosticsProgress, DiagnosticsReport, DiagnosticsRunOptions } from '../diagnostics'
import { isTrustedHighIntegrityExecutable, trustedCommandEnvironment } from '../command-runner'
import { resolveRevealableExportedFile } from '../exported-file'
import { readLinuxSystemName } from '../linux-os-release'
import type { RuntimeLogEntry, RuntimeLogStore } from '../runtime-log'
import { ensureSafeDataDirectory } from '../safe-local-data'
import type { ServiceStatus } from '../service-status'
import type { PackageSite } from '../package-site'
import type { ConfirmStaleProxyClear, StaleProxyClearOutcome } from '../stale-proxy-environment'
import { createExternalShellLauncher } from '../system-shell'

/**
 * 帮助、检测修复、运行日志、诊断包要从主进程拿的东西，合成一份交给 1.0 的各领域（ui-domains/types.ts 的 support）。
 * 都是这台电脑自己的，跟账号无关。
 */
export interface UiSupportHost {
  readonly appVersion: string
  /** 这一包是哪个站的，没登录时客服按它给。 */
  readonly packageSite: PackageSite
  readonly systemName: () => Promise<string>
  readonly osRelease: string
  readonly arch: string
  readonly userHome: string
  readonly codexHome: string
  /** 登录名和电脑名，只拿来从文字里去掉。 */
  readonly identityNames: readonly string[]
  readonly redactionSecrets: () => readonly string[]
  readonly runCheck: (options: DiagnosticsRunOptions, onProgress?: (progress: DiagnosticsProgress) => void) => Promise<DiagnosticsReport>
  readonly latestReport: () => DiagnosticsReport | null
  readonly forgetReport: () => void
  readonly fix: (kind: DiagnosticFixKind, onMoved?: (move: SetAsideMove) => void) => Promise<{ fixed: number; machineRemaining: boolean }>
  readonly restoreSetAside: (move: SetAsideMove) => Promise<void>
  readonly clearStaleProxy: (confirm: ConfirmStaleProxyClear) => Promise<StaleProxyClearOutcome>
  readonly readLogs: (limit: number, redactor: BundleRedactor) => Promise<readonly RuntimeLogEntry[]>
  readonly buildFeedbackReport: (describeEntry: (entry: RuntimeLogEntry) => string, knownValues: readonly string[]) => Promise<string>
  readonly openLogFolder: () => Promise<void>
  readonly readServiceStatus: () => Promise<ServiceStatus | null>
  readonly openExternal: (url: string) => Promise<void>
  readonly downloadsDirectory: () => string
  readonly revealFile: (filePath: string) => Promise<void>
  readonly confirm: (message: string, detail: string, action: string) => Promise<boolean>
  readonly captureWindow: () => Promise<Buffer | null>
  /** Linux 才有：桌面协议、托盘能不能用。 */
  readonly linuxDesktop: () => Promise<{ session: string | null; trayAvailable: boolean | null } | null>
  /** 写进剪贴板以后再读一遍，图片真在里面才回 true。 */
  readonly copy: (text: string, image?: Buffer) => Promise<boolean>
}

export interface UiSupportHostOptions {
  readonly diagnostics: {
    readonly diagnosticsService: {
      run: UiSupportHost['runCheck']
      fix: UiSupportHost['fix']
    }
    readonly latestReport: UiSupportHost['latestReport']
    readonly forgetReport: UiSupportHost['forgetReport']
    readonly redactionSecrets: UiSupportHost['redactionSecrets']
  }
  readonly packageSite: PackageSite
  readonly codexContext: { readonly userHome: string; readonly codexHome: string }
  readonly runtimeLog: RuntimeLogStore
  readonly readServiceStatus: UiSupportHost['readServiceStatus']
  readonly mainWindow: () => BrowserWindow | null
}

const feedbackReportLimit = 200_000

async function describeSystem(): Promise<string> {
  if (process.platform === 'win32') return Number(os.release().split('.')[2] ?? 0) >= 22_000 ? 'Windows 11' : 'Windows 10'
  if (process.platform === 'darwin') return `macOS ${process.getSystemVersion()}`
  return await readLinuxSystemName() ?? 'Linux'
}

export function createUiSupportHost(options: UiSupportHostOptions): UiSupportHost {
  const { diagnostics, runtimeLog, codexContext } = options
  const launcher = createExternalShellLauncher()
  return {
    appVersion: app.getVersion(),
    packageSite: options.packageSite,
    systemName: describeSystem,
    osRelease: os.release(),
    arch: process.arch,
    userHome: codexContext.userHome,
    codexHome: codexContext.codexHome,
    identityNames: readReportIdentityNames(),
    redactionSecrets: diagnostics.redactionSecrets,
    runCheck: (runOptions, onProgress) => diagnostics.diagnosticsService.run(runOptions, onProgress),
    latestReport: diagnostics.latestReport,
    forgetReport: diagnostics.forgetReport,
    fix: (kind, onMoved) => diagnostics.diagnosticsService.fix(kind, onMoved),
    async restoreSetAside(move) {
      const { restoreSetAsideFile } = await import('../diagnostic-fixes')
      restoreSetAsideFile(move)
    },
    async clearStaleProxy(confirm) {
      const { clearStaleUserProxyVariables } = await import('../stale-proxy-environment')
      return clearStaleUserProxyVariables({ confirm })
    },
    readLogs: async (limit, redactor) => (await runtimeLog.snapshot(limit, { excludeDebug: true, redactor })).entries,
    buildFeedbackReport: async (describeEntry, knownValues) => (await runtimeLog.captureFeedbackReport(200, feedbackReportLimit, describeEntry, knownValues)).text,
    async openLogFolder() {
      ensureSafeDataDirectory(runtimeLog.directory, '运行日志目录')
      await launcher.openPath(runtimeLog.directory)
    },
    readServiceStatus: options.readServiceStatus,
    openExternal: (url) => launcher.openExternal(url),
    downloadsDirectory: () => app.getPath('downloads'),
    async revealFile(filePath) {
      shell.showItemInFolder(await resolveRevealableExportedFile(filePath))
    },
    async confirm(message, detail, action) {
      const settings = { type: 'warning' as const, message, detail, buttons: ['取消', action], defaultId: 0, cancelId: 0, noLink: true }
      const window = options.mainWindow()
      const { response } = window && !window.isDestroyed() ? await dialog.showMessageBox(window, settings) : await dialog.showMessageBox(settings)
      return response === 1
    },
    async captureWindow() {
      const window = options.mainWindow()
      if (!window || window.isDestroyed()) return null
      const image = await window.webContents.capturePage()
      return image.isEmpty() ? null : image.toPNG()
    },
    async linuxDesktop() {
      if (process.platform !== 'linux') return null
      const { probeLinuxTrayHost } = await import('../linux-tray-host')
      const session = process.env.XDG_SESSION_TYPE
      return {
        session: session === 'wayland' || session === 'x11' ? session : null,
        trayAvailable: await probeLinuxTrayHost({
          env: trustedCommandEnvironment(process.env),
          isTrustedExecutable: (executable) => isTrustedHighIntegrityExecutable(executable, process.env),
        }),
      }
    },
    async copy(text, image) {
      if (!image) {
        await clipboard.writeText(text)
        return false
      }
      // Copy out of the shared pool: the Blob must carry only this image's bytes.
      await clipboard.write([new ClipboardItem({
        'text/plain': new Blob([text], { type: 'text/plain' }),
        [CLIPBOARD_IMAGE_TYPE]: new Blob([new Uint8Array(image)], { type: CLIPBOARD_IMAGE_TYPE }),
      })])
      return clipboard.has(CLIPBOARD_IMAGE_TYPE)
    },
  }
}
