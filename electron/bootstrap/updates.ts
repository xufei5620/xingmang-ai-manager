// 主程序自己的更新（#1070 第 5 步从 main.ts 的启动回调原样搬出）：用哪份更新目录（包里那份，还是 Windows
// 正式版走线路2时的直连那份）、更新服务本身、更新目录上的服务状态文件。上次下好的版本打开时装、退出时装
// 牵着窗口和退出流程，留在 main.ts。
import path from 'node:path'
import { app, autoUpdater as nativeAutoUpdater, shell } from 'electron'
import { autoUpdater, CancellationToken } from 'electron-updater'
import { accelerationOnlineNodesPath, createAccelerationNodesUpdater, resolveAccelerationNodesUrl } from '../acceleration-online-nodes'
import { previousAutoInstallFailureMessage, resolvePreviousAutoInstallFailure, type PendingUpdateRecord } from '../auto-update-install'
import { createCliModelHintsStore } from '../cli-model-hints-store'
import { runWithTrustedWindowsProcessEnvironment, trustedCommandEnvironment } from '../command-runner'
import { readDiskSpace, tightestDiskSpace, updateDownloadProbeTargets } from '../disk-space'
import { rememberManualUpgrade, type InstalledRelease } from '../installed-release'
import type { PackageSite } from '../package-site'
import { platformCapabilitiesFor } from '../platform-capabilities'
import { openWithSystemInstaller, readLinuxPackageType, resolveLinuxInstallMethod, resolveRootControlledExecutable, resolveSystemPackageOpener, systemInstallerEnvironment } from '../linux-deb-update'
import { launchLinuxTerminal } from '../linux-terminal'
import { cleanupFinishedLinuxHandoff, createLinuxUpdateHandoffRecordStore, handOffLinuxUpdatePackage, linuxAptCandidates, linuxMimeQueryCandidates, linuxSudoCandidates, previousLinuxHandoffFailureMessage, queryDebDefaultHandler, resolveLinuxUpdateStagingDirectory, resolvePreviousLinuxHandoff } from '../linux-update-handoff'
import { inspectMacUpdateChannel } from '../macos-update-channel'
import type { ReleaseGuardStore } from '../release-guard-store'
import type { RelayEndpointId } from '../relay-sites'
import type { RuntimeLogStore } from '../runtime-log'
import { createServiceStatusMonitor, locateServiceStatusUrl, readServiceStatus, resolveHiddenPaymentMethodsFor, resolveReleasePlatforms } from '../service-status'
import { applyStoredServiceSwitches, createServiceSwitchesStore } from '../service-switches-store'
import type { SystemService } from '../system-service'
import { classifyDirectFeedDownloadFailure, classifyDirectFeedFailure, locateDirectUpdateFeed, macReleaseFeed, packagedUpdateFeed, updateFeedLineFor, usesMacReleaseFeed } from '../update-feed-route'
import { verifyUpdatePackageDigest } from '../update-package-digest'
import { shouldVerifyUpdateSignature, verifyUpdateEntrySignature } from '../update-package-signature'
import { createUpdateRequestGuard } from '../update-request-guard'
import { buildServiceStatusVersionLogDetail, buildUpdateDownloadMeasureLog } from '../update-state-log'
import { installStrictUpdateCodeSignatureVerifier } from '../update-signature'
import { createSharedDirectRetry, createUpdaterService, updateHandoffBlockedCode, updateHandoffBlockedMessage, updatePreviousInstallFailedMessage, type UpdaterRuntime } from '../updater'
import { resolveWindowsPowerShellExecutable } from '../windows-elevation'
import { resolveWindowsMachinePaths } from '../windows-machine-paths'
import { createWindowsUpdateHandoff, createWindowsUpdateHandoffRecordStore, readWindowsUpdateHandoffStatusFile, readWindowsUpdateHandoffStatusFileSync, resolvePreviousWindowsHandoffFailure, resolveWindowsUpdateHandoffStatusPath, runHiddenWindowsProcess, windowsUpdateHandoffParentWaitMs, windowsUpdateHandoffScriptRelativePath, type WindowsUpdateHandoffRecordStore } from '../windows-update-handoff'
import type { NetworkRoutes } from './network-routes'

export interface UpdateFeedOptions {
  applicationPackage: { xingmangLocalBuild?: unknown; xingmangTestingBuild?: unknown }
  routes: Pick<NetworkRoutes, 'relayRouteController' | 'readRouteStatus' | 'latestRouteStatus'>
  runtimeLog: RuntimeLogStore
}

export interface UpdaterWiringOptions {
  managerDataDirectory: string
  runtimeLog: RuntimeLogStore
  systemService: Pick<SystemService, 'readStoredConfig'>
  chromiumSessionFetch: (target: Electron.Session) => typeof fetch
  installedRelease: InstalledRelease
  rollbackFromVersion: string | null
  rollbackRecordUnreadable: boolean
  unsignedChannel: boolean
  pendingUpdateAtLaunch: PendingUpdateRecord
  releaseGuardStore: ReleaseGuardStore
  releaseGuardAtLaunch: ReturnType<ReleaseGuardStore['read']>
  /** 退出交接在主窗口建好以后才接上，用到时再取。 */
  updateQuitHandoff: () => { prepare(): Promise<void> | undefined; abort(): void } | null
  /** 换线路时工具配置怎么改跟着服务状态文件走（R6），记在 main.ts 交给系统服务的那个开关上。 */
  setToolRouteRewriteMode: (mode: 'targeted' | 'merge') => void
  /** 这一包是哪个站的：更新包的分站签名只认这一站的（update-package-signature.ts）。 */
  packageSite: PackageSite
}

// Windows 正式版的更新安装交接（S01）：脚本在安装目录的 resources 里（只有管理员能改），PowerShell 和
// Windows 目录由固定解析器给出（I14），发起交接的那个 PowerShell 带着收紧过的环境起（I2）。
function createWindowsInstallHandoff(
  records: WindowsUpdateHandoffRecordStore,
  runtimeLog: RuntimeLogStore,
): NonNullable<UpdaterRuntime['windowsInstallHandoff']> {
  const handoff = createWindowsUpdateHandoff({
    parentPid: process.pid,
    resolvePaths: () => {
      const machinePaths = resolveWindowsMachinePaths()
      return {
        powershell: resolveWindowsPowerShellExecutable({ machinePaths }),
        script: path.win32.join(process.resourcesPath, windowsUpdateHandoffScriptRelativePath),
        windowsDirectory: machinePaths.systemRoot,
      }
    },
    launch: (file, args) => runHiddenWindowsProcess(file, args, trustedCommandEnvironment()),
    readStatus: readWindowsUpdateHandoffStatusFile,
    rememberAttempt: (attempt) => records.write(attempt).catch((cause: unknown) => {
      runtimeLog.exception('updater', 'install.handoff.record-failed', cause)
      throw cause
    }),
  })
  return async (updatePackage, signal) => {
    runtimeLog.log('info', 'updater', 'install.handoff.start', `把 ${updatePackage.version} 交给安装程序，等授权和核对`)
    const outcome = await handoff.start(updatePackage, signal)
    if (signal.aborted) return outcome
    if (outcome.kind === 'failed') {
      runtimeLog.log('warn', 'updater', 'install.handoff.failed', `${updatePackage.version} 没有交给安装程序`, { reason: outcome.reason })
    } else if (outcome.kind === 'blocked') {
      runtimeLog.log('warn', 'updater', 'install.handoff.blocked', `这台电脑的 PowerShell 不让安装脚本运行，${updatePackage.version} 要去下载页手动装`, { reason: outcome.reason })
    } else {
      runtimeLog.log(outcome.kind === 'verified' ? 'info' : 'warn', 'updater', `install.handoff.${outcome.kind}`, `${updatePackage.version} 交接结果：${outcome.kind}`)
    }
    return outcome
  }
}

export function createUpdateFeed(options: UpdateFeedOptions) {
  const { applicationPackage, routes: { relayRouteController, readRouteStatus, latestRouteStatus }, runtimeLog } = options
  if (process.platform === 'win32') {
    installStrictUpdateCodeSignatureVerifier(autoUpdater as typeof autoUpdater & {
      verifyUpdateCodeSignature: (publisherNames: string[], filePath: string) => Promise<string | null>
    }, {
      warn: (message) => runtimeLog.log('warn', 'updater', 'signature.publisher.cn-only', message),
    })
  }
  const localBuild = app.isPackaged && applicationPackage.xingmangLocalBuild === true
  const updateConfigPath = app.isPackaged
    ? path.join(process.resourcesPath, 'app-update.yml')
    : path.join(app.getAppPath(), 'dev-app-update.yml')
  // 只有标准 Windows 正式版有直连那份更新目录（直连白名单里只有 Windows 的安装包）。星芒账号走
  // 直连时更新也走直连；「自动」会在运行中换线路，所以每次检查前按这会儿的线路选（feedRoute）。
  const directUpdateFeed = locateDirectUpdateFeed(updateConfigPath, {
    activeSolovEndpointId: 'direct',
    platform: process.platform,
    isPackaged: app.isPackaged,
    localBuild,
  })
  let updateFeedLine: RelayEndpointId = 'primary'
  // setFeedURL only changes transport. Keep configOnDisk intact: electron-updater
  // still reads publisherName and updaterCacheDirName there when verifying/installing.
  function useUpdateFeedLine(line: RelayEndpointId): void {
    if (!directUpdateFeed || line === updateFeedLine) return
    autoUpdater.setFeedURL((line === 'direct' ? directUpdateFeed : packagedUpdateFeed()).feed)
    updateFeedLine = line
  }
  // 应用线路在洛杉矶、可状态文件说那个域名这会儿指向香港：更新改用包里那份（C15，updateFeedLineFor）。
  // 状态文件只在这里顺手刷新（10 分钟缓存），读到的下一次检查才用上；读不到照旧。
  function currentUpdateFeedLine(): RelayEndpointId {
    const line = relayRouteController.route('solov').line
    if (directUpdateFeed && line === 'direct') void readRouteStatus({ fresh: false }).catch(() => null)
    return updateFeedLineFor(line, latestRouteStatus()?.status ?? null)
  }
  useUpdateFeedLine(currentUpdateFeedLine())
  // 更新服务建在版本记录、待装记录读好之后（下载完成那一刻就要用它们），比上面晚，由 main.ts 在原来的位置建。
  function createUpdater(wiring: UpdaterWiringOptions) {
    const {
      managerDataDirectory, systemService, chromiumSessionFetch, installedRelease, rollbackFromVersion, rollbackRecordUnreadable, unsignedChannel, pendingUpdateAtLaunch,
      releaseGuardStore, releaseGuardAtLaunch, updateQuitHandoff, setToolRouteRewriteMode, packageSite,
    } = wiring
    let previousAutoInstallFailureReported = false
    const macRelease = usesMacReleaseFeed({
      platform: process.platform, isPackaged: app.isPackaged, localBuild,
      packageSite, version: app.getVersion(), testingBuild: applicationPackage.xingmangTestingBuild === true,
    })
    const windowsHandoffRecords = process.platform === 'win32' && app.isPackaged
      ? createWindowsUpdateHandoffRecordStore({ filePath: path.join(managerDataDirectory, 'update-handoff.json') })
      : null
    // Linux 只有 .deb 装的能自动更新，装这一步交给系统安装程序（linux-deb-update.ts）。
    const updateInstallMethod = process.platform === 'linux'
      ? resolveLinuxInstallMethod({
        isPackaged: app.isPackaged,
        packageType: app.isPackaged ? readLinuxPackageType(process.resourcesPath) : null,
      })
      : undefined
    // 交出去的那一版记在这里：下次打开版本没变就说清楚，装上了就把复制到「星芒更新」里的那一份删掉（S1）。
    const linuxHandoffRecords = updateInstallMethod === 'system-installer' && app.isPackaged
      ? createLinuxUpdateHandoffRecordStore({ filePath: path.join(managerDataDirectory, 'linux-update-handoff.json') })
      : null
    // 「下载」（按 XDG 的下载目录，中文系统叫「下载」）在前，家目录兜底。
    function linuxUpdateStagingDirectory(): string | null {
      const bases: string[] = []
      for (const name of ['downloads', 'home'] as const) {
        try {
          bases.push(app.getPath(name))
        } catch {
          // A folder Electron cannot name is one candidate fewer.
        }
      }
      return resolveLinuxUpdateStagingDirectory(bases)
    }
    if (linuxHandoffRecords) {
      void cleanupFinishedLinuxHandoff({ store: linuxHandoffRecords, currentVersion: app.getVersion(), stagingDirectory: linuxUpdateStagingDirectory })
        .then((cleaned) => {
          if (cleaned) runtimeLog.log('info', 'updater', 'install.handoff.cleaned', '上次交出去的版本已经装上，清掉了交接记录和「星芒更新」里留下的安装包')
        })
        .catch((cause: unknown) => runtimeLog.exception('updater', 'install.handoff.cleanup-failed', cause))
    }
    // electron-updater 的请求在 Electron 里没有能用的超时，增量下载停住了也不认取消令牌，中途断网
    // 还会抛没人接的异常：包住它建请求的那一处，看门狗才看得到数据还来不来、停住时掐得断
    // （见 update-request-guard.ts）。httpExecutor 没写进 electron-updater 对外的类型，只能这样取；
    // 取不到就只剩取消令牌。
    const updateRequests = createUpdateRequestGuard(Reflect.get(autoUpdater, 'httpExecutor'))
    // Bypassing the proxy is a per-request escape hatch for the update check, the download and the service
    // status file alike (PX-1), so the updater session goes back to the default resolution as soon as the
    // last retry is over. 'system' is the mode a freshly created session already has.
    const updateSessionDirectRetry = createSharedDirectRetry((mode) => autoUpdater.netSession.setProxy({ mode }))
    const updaterService = createUpdaterService(autoUpdater, {
      installMethod: updateInstallMethod,
      openSystemInstaller: updateInstallMethod === 'system-installer'
        ? async (updatePackage) => {
          const env = systemInstallerEnvironment(process.env)
          const opener = resolveSystemPackageOpener()
          const sudo = resolveRootControlledExecutable(linuxSudoCandidates)
          const apt = resolveRootControlledExecutable(linuxAptCandidates)
          try {
            const route = await handOffLinuxUpdatePackage(updatePackage, {
              currentVersion: app.getVersion(),
              env,
              stagingDirectory: linuxUpdateStagingDirectory(),
              verifyDigest: verifyUpdatePackageDigest,
              installerAvailable: opener !== null,
              openWithInstaller: (packagePath) => openWithSystemInstaller({ packagePath, opener, env }),
              queryDefaultHandler: () => queryDebDefaultHandler({ xdgMime: resolveRootControlledExecutable(linuxMimeQueryCandidates), env }),
              terminalCommands: sudo && apt ? { sudo, apt } : null,
              launchTerminal: (plan) => launchLinuxTerminal(plan),
              // 安装窗口、命令窗口都没起来时替客户把安装包所在的文件夹打开。
              revealInFolder: (packagePath) => {
                shell.showItemInFolder(packagePath)
                return true
              },
              records: linuxHandoffRecords,
              log: (level, event, message, details) => runtimeLog.log(level, 'updater', event, message, details),
            })
            runtimeLog.log('info', 'updater', 'install.system-installer.opened', route === 'installer' ? '已把新版本安装包交给系统安装程序' : '已打开命令窗口安装新版本', { route })
          } catch (error) {
            runtimeLog.exception('updater', 'install.system-installer.failed', error)
            throw error
          }
        }
        : undefined,
      quitAfterSystemInstaller: () => { app.quit() },
      windowsInstallHandoff: windowsHandoffRecords ? createWindowsInstallHandoff(windowsHandoffRecords, runtimeLog) : undefined,
      quitForInstall: () => { app.quit() },
      windowsHandoffQuitTimeoutMs: windowsUpdateHandoffParentWaitMs + 5_000,
      installedRelease,
      rollbackFromVersion,
      rollbackRecordUnreadable,
      currentVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      localBuild,
      unsignedChannel,
      // 未签名通道（Windows）也跟着「自动更新」开关走：yoyo 2026-09-25 在项目聊天亲口
      // 同意「Windows 也自动更新」。撤回名单、分批放量、SHA-512 复核照旧生效。
      unsignedAutoUpdate: true,
      readAutoUpdate: () => systemService.readStoredConfig().autoUpdate !== false,
      // 每次运行只认一次：用户点「重新安装」后又重新下载同一版时，不该再被判成上次失败。
      previousAutoInstallFailure: (version, rollback) => {
        if (previousAutoInstallFailureReported) return null
        // 上次交给安装程序的就是这一版、安装程序自己报了失败（S01）。授权窗口被关这类上次当场已经说过。
        // PowerShell 没让脚本运行的（退出时自动装碰上的，那时星芒已经退了）这次直接说去下载页。
        const previousHandoff = windowsHandoffRecords ? resolvePreviousWindowsHandoffFailure(
          windowsHandoffRecords.read(),
          version,
          app.getVersion(),
          (nonce) => readWindowsUpdateHandoffStatusFileSync(resolveWindowsUpdateHandoffStatusPath(resolveWindowsMachinePaths().systemRoot, nonce)),
        ) : null
        if (previousHandoff === 'blocked') {
          previousAutoInstallFailureReported = true
          runtimeLog.log('warn', 'updater', 'install.handoff.previous-blocked', `上次 PowerShell 没让安装脚本运行，${version} 要去下载页手动装`)
          return { code: updateHandoffBlockedCode, message: updateHandoffBlockedMessage }
        }
        if (previousHandoff === 'install-failed') {
          previousAutoInstallFailureReported = true
          runtimeLog.log('warn', 'updater', 'install.handoff.previous-failed', `上次交给安装程序的 ${version} 没有装完`)
          return rollback ? previousAutoInstallFailureMessage(process.platform, version) : updatePreviousInstallFailedMessage
        }
        // Linux：上次交出去的就是这一版、本机版本却没变（S1）。上次走安装窗口的，这次点「安装新版本」改走命令窗口。
        const previousLinuxRoute = linuxHandoffRecords ? resolvePreviousLinuxHandoff(linuxHandoffRecords.read(), version, app.getVersion()) : null
        if (previousLinuxRoute) {
          previousAutoInstallFailureReported = true
          runtimeLog.log('warn', 'updater', 'install.handoff.previous-not-installed', `上次交出去的 ${version} 没有装上`, { route: previousLinuxRoute })
          return previousLinuxHandoffFailureMessage(previousLinuxRoute, version, rollback)
        }
        const failed = resolvePreviousAutoInstallFailure(version, app.getVersion(), pendingUpdateAtLaunch)
        if (!failed) return null
        previousAutoInstallFailureReported = true
        runtimeLog.log('warn', 'updater', 'install.auto.previous-failed', `上次自动安装 ${failed} 没有装上，这次不再自动装`)
        return previousAutoInstallFailureMessage(process.platform, rollback ? failed : null)
      },
      verifyPackageDigest: verifyUpdatePackageDigest,
      // 只按运行中这个 .app 的真实签名选目录。Windows 网络线路可以回退，Mac 的签名不能。
      prepareMacUpdateChannel: macRelease ? async () => {
        const channel = await inspectMacUpdateChannel(process.execPath)
        if (channel) autoUpdater.setFeedURL(macReleaseFeed(channel.kind).feed)
        return channel
      } : undefined,
      // electron-updater 按 `uname -a`（带电脑名）判断 Apple 芯片，Intel Mac 会被挑上 arm64 包（#1155）。
      // Intel 版在 Apple 芯片上经 Rosetta 跑时 process.arch 是 x64，这时照样算能跑 arm64，让它换回 M 系列芯片版。
      ...(process.platform === 'darwin' ? { macRunsArm64: process.arch === 'arm64' || app.runningUnderARM64Translation } : {}),
      // 两站的 Mac 包共用同一张证书。交给 Squirrel.Mac 验证书之前，先用清单签名认准本包这一站。
      ...(shouldVerifyUpdateSignature(process.platform, unsignedChannel)
        ? { verifyPackageSignature: (version: string, entry: Readonly<Record<string, unknown>>) => verifyUpdateEntrySignature(version, entry, packageSite) }
        : {}),
      // 盘快满的电脑上别每 3 小时下一次注定失败的安装包（第二十二批 2）。
      readFreeDiskBytes: async () => {
        const targets = updateDownloadProbeTargets(process.platform, {
          localAppData: process.env.LOCALAPPDATA,
          home: app.getPath('home'),
          temp: app.getPath('temp'),
        })
        const tightest = tightestDiskSpace(await Promise.all(targets.map((target) => readDiskSpace(target))))
        return tightest ? tightest.availableBytes : null
      },
      diskShortfallSkipped: (shortfall, version) => {
        runtimeLog.log('warn', 'updater', 'download.skipped.disk', `磁盘空间不够，先不下载 ${version ?? '新版本'}`, {
          neededBytes: shortfall.neededBytes,
          freeBytes: shortfall.freeBytes,
        })
      },
      // 下载停住时看门狗靠它取消。得是 electron-updater 自己导出的这个类：它认「已取消」
      // 靠 instanceof，别处来的令牌取消后会被当成下载出错。
      createDownloadCancellation: () => new CancellationToken(),
      observeCheck: updateRequests?.observeCheck,
      downloadReceivedAt: () => updateRequests?.lastReceivedAt() ?? null,
      abortDownloadRequests: (reason) => {
        const aborted = updateRequests?.abortAll(reason) ?? 0
        // 检查挂住和下载停住都从这里掐，reason 分得清是哪个看门狗（UpdateCheckAborted / UpdateDownloadAborted）。
        runtimeLog.log('info', 'updater', 'download.requests.aborted', `掐断了 ${aborted} 个停住的更新请求`, { aborted, reason: reason.name })
      },
      downloadStalled: (stall) => {
        const next = stall.switchingFeed ? '换线路1重下一次' : stall.retrying ? '换直连重下一次' : '报下载失败'
        runtimeLog.log('warn', 'updater', 'download.stalled', `更新下载停住了，${next}`, {
          retrying: stall.retrying,
          transferred: stall.transferred,
          total: stall.total,
          unsettled: stall.unsettled,
          fullPackage: stall.fullPackage,
          transferEnded: stall.transferEnded,
          ...(stall.switchingFeed ? { switchingFeed: true } : {}),
        })
      },
      // 每次下好记一条实际下了多少，跟整包比，看增量下载省了多少（在线热更新方案 B1）。
      downloadReceivedBytes: () => updateRequests?.receivedBytes() ?? null,
      downloadMeasured: (measure) => {
        const { message, detail } = buildUpdateDownloadMeasureLog(measure)
        runtimeLog.log('info', 'updater', 'download.measured', message, detail)
      },
      downloadRetryScheduled: (retry) => {
        const minutes = Math.round(retry.delayMs / 60_000)
        runtimeLog.log('info', 'updater', 'download.retry.scheduled', `${retry.version} 没下成，${minutes} 分钟后自己再试一次（第 ${retry.attempt} 次）`, { ...retry })
      },
      downloadedSuperseded: (from, to) => {
        runtimeLog.log('info', 'updater', 'download.superseded', `下好的 ${from ?? '旧版本'} 已经不是最新的，换下 ${to}`, { from, to })
      },
      // 监视器在更新服务之后才建（它要把结果交回更新服务），这里等真正检查时再取。
      refreshServiceStatus: () => serviceStatusMonitor ? serviceStatusMonitor.refresh() : Promise.resolve(null),
      releaseGuardAtLaunch,
      rememberReleaseGuard: (guard) => releaseGuardStore.write(guard).catch((cause: unknown) => {
        runtimeLog.exception('updater', 'release-guard.save-failed', cause)
        throw cause
      }),
      enableDevelopmentUpdates: process.env.XINGMANG_UPDATE_DEV === '1',
      macInstallHandoff: process.platform === 'darwin'
        ? {
            nativeUpdateDownloadedListenerCount: () => (
              nativeAutoUpdater.listenerCount('update-downloaded')
            ),
            retryNativeCheck: () => nativeAutoUpdater.checkForUpdates(),
          }
        : undefined,
      installEnvironmentGuard: process.platform === 'win32'
        ? (launch) => runWithTrustedWindowsProcessEnvironment(launch)
        : undefined,
      prepareInstallQuit: (manualTarget) => {
        const ready = updateQuitHandoff()?.prepare()
        if (!manualTarget) return ready
        return Promise.resolve(ready).then(() => rememberManualUpgrade(managerDataDirectory, app.getVersion(), manualTarget)
          .catch((cause: unknown) => runtimeLog.exception('updater', 'install.manual.record-failed', cause)))
      },
      installQuitAborted: () => { updateQuitHandoff()?.abort() },
      reportBackgroundError: (error) => runtimeLog.exception('updater', 'download.background.failed', error),
      retryWithoutProxy: updateSessionDirectRetry.retryWithoutProxy,
      restoreProxy: updateSessionDirectRetry.restoreProxy,
      feedRoute: directUpdateFeed
        ? {
            prepare: () => useUpdateFeedLine(currentUpdateFeedLine()),
            // 「自动」时直连那份没查通：换回包里那份当场再查一次。连不上一类的报给线路那边再查直连；
            // 白名单 404 只是那一个文件的事，下次检查照样先走直连。
            fallBack: (error) => {
              if (updateFeedLine !== 'direct' || !relayRouteController.route('solov').automatic) return false
              const failure = classifyDirectFeedFailure(error)
              if (!failure) return false
              if (failure.lineFailure) relayRouteController.reportFailure('solov', 'direct', failure.reason)
              useUpdateFeedLine('primary')
              runtimeLog.log('info', 'updater', 'feed.fallback', '更新检查在线路2上没走通，改走线路1再查一次', { reason: failure.reason })
              return true
            },
            // 安装包同理（D84）：「自动」时在直连那份上下不动、半路断了，换回包里那份再查一次、再下一次。手动选了
            // 线路2 的不换，选它的人可能就是不想走线路1。只换这一次：下次检查照样按这会儿的线路选。
            fallBackDownload: (error, stalled) => {
              if (updateFeedLine !== 'direct' || !relayRouteController.route('solov').automatic) return false
              const failure = classifyDirectFeedDownloadFailure(error, stalled)
              if (!failure) return false
              if (failure.lineFailure) relayRouteController.reportFailure('solov', 'direct', failure.reason)
              useUpdateFeedLine('primary')
              runtimeLog.log('info', 'updater', 'feed.download-fallback', '更新包在线路2上没下成，改走线路1再下一次', { reason: failure.reason })
              return true
            },
          }
        : undefined,
    })
    // 更新目录上的服务状态文件：发布者在那里标「正在维护」，没登录的人也能看到。
    // 1.0 星芒站 Mac 版的两个目录共用原来的状态文件。其余地址来自安装包自己的更新配置。读不到当没在维护，
    // 请求在后台走，不挡启动。Linux 上不是 .deb 装的那种更新关着，可维护提示照样
    // 要让他看到。
    const serviceStatusUrl = updaterService.getState().phase === 'disabled' && updateInstallMethod !== 'manual'
      ? null
      : macRelease ? packagedUpdateFeed().serviceStatusUrl
        : locateServiceStatusUrl(updateConfigPath, { allowLocalHttp: !app.isPackaged })
    // 型号表也记在本地（#1154 第 6 条）：开机那轮换下架型号时状态文件还没读成功，也按上次读成功的那份算。
    const cliModelHintsStore = createCliModelHintsStore({ filePath: path.join(managerDataDirectory, 'cli-model-hints.json') })
    const cliModelsAtLaunch = serviceStatusUrl ? cliModelHintsStore.read() : null
    // 远程关功能、已知问题提示、充值方式开关同样记在本地（D83）：重开软件时状态文件还没读到、或者一直读不到，
    // 关掉的功能不放出来，「先这样绕过去」那句照样摆着，藏掉的付款方式也不冒出来。读不到状态文件的包不用它：
    // 那里永远不会读到新的来换掉它。
    const serviceSwitchesStore = createServiceSwitchesStore({
      site: packageSite,
      filePath: path.join(managerDataDirectory, `service-switches-${packageSite}.json`),
      onConflict: () => runtimeLog.log('warn', 'updater', 'service-switches.conflict', '同一时间的远程开关内容不一致，已保留原记录'),
    })
    // 首次读到本地记录的也可能是充值页。更新器只在还没采用过开关时恢复一次。
    function restoreSavedSwitches() {
      const saved = serviceSwitchesStore.read()
      if (saved) updaterService.restoreServiceSwitches(saved)
      return saved
    }
    const serviceSwitchesAtLaunch = serviceStatusUrl ? restoreSavedSwitches() : null
    const serviceStatusMonitor = serviceStatusUrl
      ? createServiceStatusMonitor({
        // 状态文件和更新目录在一起：更新走直连那份时，状态文件也读直连上的那份。
        // 系统代理指着已经关掉的代理软件时也照检查更新那样改直连再读一次：强制更新、撤回名单、远程开关都在这份文件里。
        read: async () => {
          const status = await readServiceStatus({
            packageSite,
            url: directUpdateFeed && updateFeedLine === 'direct' ? directUpdateFeed.serviceStatusUrl : serviceStatusUrl,
            fetch: chromiumSessionFetch(autoUpdater.netSession),
            retryWithoutProxy: updateSessionDirectRetry.retryWithoutProxy,
            restoreProxy: updateSessionDirectRetry.restoreProxy,
          })
          // 开机没能读出本机记录时，离线也要再试。不要把本地开关当成读到了整份线上状态。
          if (!status && !serviceSwitchesAtLaunch) restoreSavedSwitches()
          // 刷新和订阅都能把开关交给更新器，所以要在监视器分发之前确认落盘。
          return applyStoredServiceSwitches(status, serviceSwitchesStore, (cause) => {
            runtimeLog.exception('updater', 'service-switches.save-failed', cause)
          })
        },
        onChange: (status) => {
          updaterService.setServiceStatus(status)
          const toolRouteRewriteMode = status?.toolRouteRewrite === 'merge' ? 'merge' : 'targeted'
          setToolRouteRewriteMode(toolRouteRewriteMode)
          runtimeLog.log('info', 'updater', 'service-status.changed', status?.maintenance ? '服务状态文件：正在维护' : '服务状态文件：没在维护', {
            maintenance: Boolean(status?.maintenance),
            toolRouteRewrite: toolRouteRewriteMode,
            ...buildServiceStatusVersionLogDetail(status, updaterService.getState()),
            ...(status?.accountGroups ? { accountGroups: status.accountGroups } : {}),
            ...(status?.cliModels ? { cliModels: status.cliModels } : {}),
            // 撤回名单、放量、最低版本没签名或签名不对，这几项没采用（D85）：排查「撤回了怎么没生效」先看这一项。
            ...(status?.releaseGuardRejected ? { releaseGuardRejected: status.releaseGuardRejected } : {}),
          })
          // 读成功的才记，没写型号表的那次记成没有；没读到（null）不动记下的那份。
          if (status) {
            cliModelHintsStore.write(status.cliModels ?? null).catch((cause: unknown) => {
              runtimeLog.exception('updater', 'cli-models.save-failed', cause)
            })
          }
        },
      })
      : null
    serviceStatusMonitor?.start()
    // 充值和更新器共用落盘的那一份，包含启动后才恢复可读的本地记录。
    const releasePlatforms = resolveReleasePlatforms({
      platform: process.platform,
      arch: process.arch,
      ...(process.platform === 'darwin' ? { macRunsArm64: process.arch === 'arm64' || app.runningUnderARM64Translation } : {}),
    })
    async function hiddenPaymentMethods(): Promise<string[]> {
      if (!serviceStatusMonitor) return []
      await serviceStatusMonitor.settled()
      const latest = serviceStatusMonitor.lastKnown()
      const switches = latest?.switchesUpdatedAt ? latest : serviceSwitchesAtLaunch ?? restoreSavedSwitches()
      return resolveHiddenPaymentMethodsFor(switches, app.getVersion(), releasePlatforms)
    }
    // 在线换节点（acceleration-online-nodes.ts）：节点文件跟状态文件放在一起，读法也一样，只有能加速的平台读。
    // 一律读包里那份更新目录：直连那份只放行白名单里的文件。日志里只有发布时间和线路条数，不写节点内容（I13）。
    const accelerationNodes = serviceStatusUrl && platformCapabilitiesFor(process.platform).acceleration
      ? createAccelerationNodesUpdater({
        url: resolveAccelerationNodesUrl(serviceStatusUrl),
        filePath: accelerationOnlineNodesPath(managerDataDirectory),
        fetch: chromiumSessionFetch(autoUpdater.netSession),
        onUpdated: (document) => runtimeLog.log('info', 'network', 'acceleration.nodes.updated', document.profile
          ? '已换上在线发布的加速节点，下一次连接起用'
          : '在线加速节点已撤回，下一次连接起改用安装包自带的节点', {
          issuedAt: document.issuedAt,
          ...(document.profile ? { lines: document.profile.nodes.length } : { withdrawn: true }),
        }),
        onRejected: (reason) => runtimeLog.log('warn', 'network', 'acceleration.nodes.rejected',
          '在线加速节点没有通过校验，继续用记下的那份或安装包自带的', { reason }),
        onStoreFailed: (error) => runtimeLog.exception('network', 'acceleration.nodes.save-failed', error),
      })
      : null
    if (accelerationNodes) {
      // 客服看日志时要知道这台电脑现在连的是哪一份节点。
      void accelerationNodes.stored().then((document) => runtimeLog.log('info', 'network', 'acceleration.nodes.source',
        document?.profile ? '加速用的是在线发布的节点' : '加速用的是安装包自带的节点',
        document ? { issuedAt: document.issuedAt, ...(document.profile ? {} : { withdrawn: true }) } : undefined))
      accelerationNodes.start()
    }
    runtimeLog.log('info', 'updater', 'runtime.selected', '主程序更新运行模式已确定', {
      enabled: updaterService.getState().phase !== 'disabled',
      localBuild,
      unsignedChannel,
      ...(updateInstallMethod ? { installMethod: updateInstallMethod } : {}),
      signatureVerification: unsignedChannel ? 'none' : 'strict',
      requestGuard: updateRequests !== null,
      updateFeedRoute: directUpdateFeed ? updateFeedLine : 'packaged',
      // 开机时有没有上次记下的撤回名单和分批放量：状态文件读不到时，客服靠这一项看出还拦着没有。
      storedReleaseGuard: releaseGuardAtLaunch !== null,
      // 同上，远程关功能、已知问题提示、充值方式开关有没有上次记下的那份（D83）。
      storedServiceSwitches: serviceSwitchesAtLaunch !== null,
    })
    if (unsignedChannel) {
      runtimeLog.log(
        'warn',
        'updater',
        'channel.unsigned',
        '本机为未签名更新通道，安装包签名未校验；下载后强制校验安装包 SHA-512，是否自动下载与安装跟随「自动更新」开关',
      )
    }
    return { updaterService, serviceStatusMonitor, accelerationNodes, cliModelsAtLaunch, hiddenPaymentMethods }
  }
  return { createUpdater }
}
