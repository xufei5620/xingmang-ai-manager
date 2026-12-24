import os from 'node:os'
import path from 'node:path'
import { app, safeStorage } from 'electron'
import { resolveBundledAntigravityChinesePackPath } from '../../../../electron/antigravity-desktop-chinese'
import { ConfigBackupStore } from '../../../../electron/backups'
import { readBoundedUtf8FileSync } from '../../../../electron/bounded-file'
import { resolveClaudeStatusLineScriptPath } from '../../../../electron/claude-status-line'
import { resolveCliHookScriptPath } from '../../../../electron/cli-hooks'
import { CodexExtensionService, isCodexCliInstalled } from '../../../../electron/codex-extensions'
import { resolveBundledCodexModelCatalogPath, resolveBundledDeepSeekCodexModelCatalogPath } from '../../../../electron/codex-model-catalog'
import { CodexSessionsService } from '../../../../electron/codex-sessions'
import { configReadCacheMaxAgeMs } from '../../../../electron/config-read-cache'
import { DesktopBucketUnavailableError, setDesktopBucketObjectAccess, setDesktopBucketObjectSigner } from '../../../../electron/desktop-package-bucket'
import { parseChromiumProxyResult, subprocessDownloadProxyEnvironment } from '../../../../electron/download-proxy'
import { measureInstallLeftovers, sweepInstallLeftovers } from '../../../../electron/install-leftovers'
import type { IpcRegistrationOptions } from '../../../../electron/ipc'
import { ipcEventChannels } from '../../../../electron/ipc-contract'
import { syncLinuxTerminalCommands } from '../../../../electron/linux-shell-profile'
import { ensureMacosShellProfile } from '../../../../electron/macos-shell-profile'
import { ManagedCliKeyStore } from '../../../../electron/managed-cli-key-store'
import { createManagedKeyReplacementStore } from '../../../../electron/managed-key-replacement-store'
import { resolveProjectInstructionsTemplatePath } from '../../../../electron/project-instructions'
import { ProviderExtensionService } from '../../../../electron/provider-extensions'
import { ProviderSessionsService } from '../../../../electron/provider-sessions'
import { resolveRealmDataRoots } from '../../../../electron/realm-data-roots'
import { createRealmServiceDispatch } from '../../../../electron/realm-service-dispatch'
import { activeRelocatedFolderPolicy, configureRelocatedFolderAccess, setRelocatedFolderPolicy } from '../../../../electron/relocated-folders'
import { ensureSafeDataDirectory } from '../../../../electron/safe-local-data'
import { requireSiteRuntimeDefinition } from '../../../../electron/site-runtime'
import { createSystemService } from '../../../../electron/system-service'
import { ensureDirectoryOnWindowsUserPath, removeDirectoryFromWindowsUserPath } from '../../../../electron/windows-cli-shell-access'
import { resolveWindowsCliExecutionModeDetailed } from '../../../../electron/windows-elevation'
import { createOrcaInstallAccess, orcaToolScope, type OrcaToolIdentity } from './access'
import { createPanelToolService, waitForToolOperations } from './events'
import type { OrcaToolsOptions } from './index'
import { developmentInventory } from './local-inventory'
import { createOrcaToolRoots } from './roots'
import { createOrcaToolRoutes } from './routes'
import { createOrcaToolStatus } from './status'

// The upstream bucket verifier and relocated-folder policy are process-scoped.
let active = false
const closedBucketAccess = async () => false
const closedBucketSigner = {
  async signedUrlFor(): Promise<never> { throw new DesktopBucketUnavailableError('星芒工具服务已关闭。') },
}

function managerVersion(appRoot: string): string {
  const value: unknown = JSON.parse(readBoundedUtf8FileSync(path.join(appRoot, 'package.json'), 256 * 1024, '星芒工具版本'))
  if (!value || typeof value !== 'object' || !('name' in value) || value.name !== 'xingmang-ai-manager'
    || !('version' in value) || typeof value.version !== 'string' || !/^\d+\.\d+\.\d+(-[\w.-]+)?$/.test(value.version)) {
    throw new Error('无法确认星芒工具版本。')
  }
  return value.version
}

export async function createToolsRuntime(options: OrcaToolsOptions) {
  if (!options.enabled || !app.isReady()) throw new Error('星芒工具服务尚未就绪。')
  if (active) throw new Error('星芒工具服务已在运行。')
  const { dataDir, appRoot, runtimeLog, realmAccounts, accountService, credentialPersistence, settingsStore, routes } = options
  const version = managerVersion(appRoot)
  const released: Array<() => void> = []
  let drain: (() => Promise<void>) | undefined
  let restorePolicy: (() => void) | undefined
  let closed = false
  active = true
  function unlock() {
    restorePolicy?.()
    active = false
  }
  function dispose() {
    if (closed) return
    closed = true
    for (const release of released.splice(0).reverse()) {
      try { release() } catch (error) { runtimeLog.exception('system', 'orca.tools.close-failed', error) }
    }
    if (!drain) unlock()
    else void drain().then(unlock, (error: unknown) => runtimeLog.exception('system', 'orca.tools.drain-failed', error))
  }

  try {
    const packaged = app.isPackaged
    const rooted = createOrcaToolRoots({
      packaged, dataDir, home: os.homedir(), env: process.env,
      terminalAccess: process.platform === 'win32' ? {
        ensureWindowsUserPath: (directory) => ensureDirectoryOnWindowsUserPath(directory),
        removeWindowsUserPath: (directory) => removeDirectoryFromWindowsUserPath(directory),
      } : process.platform === 'darwin' ? {
        ensureMacosShellProfile: (reason) => ensureMacosShellProfile({ reason }),
      } : {
        syncLinuxTerminalCommands: (reason) => syncLinuxTerminalCommands({ reason }),
      },
    })
    const { providerRoots } = rooted.system
    const execution = await resolveWindowsCliExecutionModeDetailed({ isPackaged: packaged })
    const windowsExecutionMode = execution.probeFailure ? 'trusted-only' : execution.mode
    const previous = activeRelocatedFolderPolicy()
    const current = configureRelocatedFolderAccess(packaged ? windowsExecutionMode : 'trusted-only')
    restorePolicy = () => { if (activeRelocatedFolderPolicy() === current) setRelocatedFolderPolicy(previous) }
    if (!packaged) ensureSafeDataDirectory(providerRoots.userHome, '开发版工具目录')
    const windowsProcessElevated = execution.highIntegrity === true
    const readSite = () => {
      const site = realmAccounts.getSiteId()
      if (closed || site !== accountService.getActiveSiteId?.()) throw new Error('工具账号站点已变化，请重试。')
      return site
    }
    function identity(): OrcaToolIdentity | null {
      if (closed) return null
      // Route callbacks can run while a saved session is being replaced.
      try { realmAccounts.assertReady() } catch { return null }
      const session = accountService.getSessionState()
      if (!session.authenticated || !session.account) return null
      const revision = accountService.getSessionRevision?.()
      if (revision === undefined) throw new Error('无法确认当前登录状态。')
      const value = { siteId: readSite(), userId: session.account.userId, revision }
      orcaToolScope(value)
      return value
    }
    function assertCurrent(start: OrcaToolIdentity) {
      if (orcaToolScope(start) !== orcaToolScope(identity())) throw new Error('账号刚刚切换，请重试。')
    }
    const keyStores = new Map<string, ManagedCliKeyStore>()
    const managedCliKeys = createRealmServiceDispatch(() => {
      const site = readSite()
      let store = keyStores.get(site)
      if (!store) {
        const roots = resolveRealmDataRoots(dataDir, requireSiteRuntimeDefinition(site).realmId)
        store = new ManagedCliKeyStore(roots.managedCliKeysFile, safeStorage, site, credentialPersistence)
        keyStores.set(site, store)
      }
      return store
    })
    released.push(() => keyStores.clear())
    const access = createOrcaInstallAccess({
      identity,
      readBalance: () => accountService.getBalance(),
      readSubscription: () => accountService.getSubscriptionSelf(),
      supportsSubscriptions: () => accountService.capabilities.supportsSubscriptions,
      sessionSettled: () => options.accountSessionReady,
      sessionPending: () => realmAccounts.restoringAccount() !== null || realmAccounts.stalledAccount() !== null,
      authorize: (call, rejected) => realmAccounts.withServiceAuthorization(call, rejected),
      fetch: routes.sessionFetch,
    })
    // Clearing these upstream hooks to null permits public downloads. Leave closed hooks denying access.
    setDesktopBucketObjectAccess(access.allowsBucketObjects)
    setDesktopBucketObjectSigner(access.signer)
    released.push(() => {
      access.dispose()
      setDesktopBucketObjectAccess(closedBucketAccess)
      setDesktopBucketObjectSigner(closedBucketSigner)
    })
    const status = createOrcaToolStatus({
      dataDir, version, runtimeLog, fetch: routes.sessionFetch,
      macRunsArm64: process.platform === 'darwin' && (process.arch === 'arm64' || app.runningUnderARM64Translation),
    })
    released.push(status.dispose)
    function notify(channel: string, payload?: unknown) {
      if (closed || !options.onToolEvent) return
      try {
        options.onToolEvent(channel, payload)
      } catch (error) {
        // A panel can close after the renderer's liveness check. This must not abort a native install.
        runtimeLog.exception('system', 'orca.tools.progress-failed', error)
      }
    }
    const onToolRouteFollowed = () => notify(ipcEventChannels.onRelayRouteChanged)
    const toolRoutes = createOrcaToolRoutes(options, onToolRouteFollowed)
    released.push(toolRoutes.dispose)
    const assets = { packaged, resourcesPath: process.resourcesPath }
    const proxyFor = async (url: string) => subprocessDownloadProxyEnvironment(parseChromiumProxyResult(await routes.resolveProxy(url)))
    const original = createSystemService(settingsStore, {
      ...rooted.system,
      preserveToolPermissions: true,
      protectExistingAntigravityConfig: true,
      managerDataDirectory: dataDir,
      appVersion: version,
      runtimeLog,
      windowsExecutionMode,
      windowsProcessElevated,
      systemSnapshotCacheFile: path.join(dataDir, 'system-snapshot.json'),
      externalClientSnapshotCacheFile: path.join(dataDir, 'external-client-snapshot.json'),
      configReadCacheMs: configReadCacheMaxAgeMs,
      getRelaySiteId: readSite,
      relayEndpointRouting: toolRoutes.routing,
      relayToolRouting: { applicationLines: routes.relayRouting.lines, status: toolRoutes.status },
      getToolRouteRewriteMode: status.rewriteMode,
      relayRouteLastChange: routes.relayRouteController.lastChange,
      onToolRouteFollowed,
      onAntigravityFollowed: () => notify(ipcEventChannels.onAntigravitySettingsFollowed),
      onExternalClientsChanged: () => notify(ipcEventChannels.onExternalClientsChanged),
      getExternalClientAccountId: () => {
        const owner = identity()
        return owner && JSON.stringify([owner.siteId, owner.userId])
      },
      readCurrentManagedCliKeys: async () => {
        const owner = identity()
        if (!owner) return []
        const keys = await managedCliKeys.read(owner.userId)
        assertCurrent(owner)
        return keys
      },
      readOtherManagedCliKeyAccounts: async () => {
        const owner = identity()
        if (!owner) return []
        const others = await managedCliKeys.readOtherAccounts(owner.userId)
        assertCurrent(owner)
        return others.map(({ userId, keys }) => ({ owner: JSON.stringify([owner.siteId, userId]), keys }))
      },
      cliModelHints: status.ipc.cliModelHints,
      remoteFeatureOff: status.ipc.remoteFeatures.isOff,
      sweepInstallLeftovers,
      measureInstallLeftovers,
      projectInstructionsTemplatePath: resolveProjectInstructionsTemplatePath(appRoot, assets),
      claudeStatusLineScriptPath: resolveClaudeStatusLineScriptPath(appRoot, assets) ?? undefined,
      cliHookScriptPath: resolveCliHookScriptPath(appRoot, assets) ?? undefined,
      bundledCodexModelCatalogPath: resolveBundledCodexModelCatalogPath(appRoot),
      bundledDeepSeekCodexModelCatalogPath: resolveBundledDeepSeekCodexModelCatalogPath(appRoot),
      antigravityChinesePackPath: resolveBundledAntigravityChinesePackPath(appRoot),
      antigravityExternalGatewayBackupPath: path.join(dataDir, 'antigravity-external-gateway.json'),
      relayFetch: toolRoutes.observed,
      relayRoutedFetch: routes.routedRelayFetch,
      deepSeekFetch: routes.sessionFetch,
      networkLocationFetch: routes.sessionFetch,
      reloadNetworkProxyConfig: routes.reloadProxyConfig,
      downloadFetch: routes.sessionFetch,
      registryFetch: routes.sessionFetch,
      resolveSubprocessProxyEnvironment: () => proxyFor('https://registry.npmjs.org/'),
    })
    drain = () => waitForToolOperations(options.accountWork, original)
    released.push(() => original.disposeToolRoutes?.(), () => original.antigravity?.dispose())
    const systemService = createPanelToolService(original, {
      accountWork: options.accountWork,
      userHome: providerRoots.userHome,
      localInventory: packaged ? undefined : developmentInventory(dataDir, providerRoots.userHome),
      onToolEvent: options.onToolEvent ? notify : undefined,
    }, access.assertCanInstall, () => closed)
    const backupStore = new ConfigBackupStore({ ...rooted.backups, userDataDirectory: dataDir })
    const sessionsService = new CodexSessionsService({ ...rooted.sessions, managerDataDirectory: path.join(dataDir, 'sessions') })
    const providerSessionsService = new ProviderSessionsService({
      codexService: sessionsService, probeCacheFile: path.join(dataDir, 'sessions', 'probe-cache.json'),
    })
    const codexCliInstalled = () => isCodexCliInstalled(rooted.codexExtensions.env)
    const repositoryRoot = settingsStore.read().workspace
    const skillTrashDirectory = path.join(dataDir, 'trash', 'skills')
    const extensionService = new CodexExtensionService({
      ...rooted.codexExtensions, repositoryRoot, windowsExecutionMode, trashDirectory: skillTrashDirectory,
      cliInstalled: codexCliInstalled, serializeConfigWrite: original.serializeToolConfigWrite,
      queueCliCommand: (run, signal) => original.enqueueExtensionCommand('codex', run, { signal }),
    })
    const providerExtensionService = new ProviderExtensionService({
      ...rooted.providerExtensions, repositoryRoot, windowsExecutionMode, codexCliInstalled, skillTrashDirectory,
      queueCliCommand: (provider, run) => original.enqueueExtensionCommand(provider, run),
      setCodexMcpServerEnabled: (name, enabled) => extensionService.setMcpServerEnabled(name, enabled),
      resolveSubprocessProxyEnvironment: () => proxyFor('https://github.com/'),
      downloadFetch: routes.sessionFetch,
    })
    const ipc = {
      ...status.ipc, systemService, backupStore, providerRoots, windowsProcessElevated, managedCliKeys,
      installAccountCheck: { assertCanInstall: access.assertCanInstall },
      keyReplacements: createManagedKeyReplacementStore({ filePath: path.join(dataDir, 'managed-key-replacements.json') }),
      sessionsService, providerSessionsService, extensionService, providerExtensionService,
      documentsDirectory: () => packaged ? app.getPath('documents') : path.join(providerRoots.userHome, 'Documents'),
      downloadsDirectory: () => packaged ? app.getPath('downloads') : path.join(providerRoots.userHome, 'Downloads'),
      homeDirectory: () => providerRoots.userHome,
      onRouteRecheckRequested: toolRoutes.recheck,
      onSystemSnapshot: options.onSystemSnapshot,
    } satisfies Partial<IpcRegistrationOptions>
    status.start()
    toolRoutes.start(systemService)
    return { ...ipc, dispose }
  } catch (error) {
    dispose()
    throw error
  }
}
