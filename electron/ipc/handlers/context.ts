// 主窗口业务通道各域处理器共用的那一份上下文：注册函数、系统服务和账号服务，以及账号、密钥、备份上
// 几个域都要用的小工具（#1070 第 7 步从 ipc.ts 原样搬来）。
import { clipboard, type IpcMainInvokeEvent } from 'electron'
import os from 'node:os'
import { apiKeyDigest, type ConfigBackupAccountContext } from '../../backups'
import { cliCatalog, providerIds, resolveManagedCliKeyProfiles, type ProviderId } from '../../catalog'
import {
  inheritedKeySettings,
  findAccountKeyById,
  inheritedKeyExpiredMessage,
  isUsedUpKeyLimit,
  managedKeyQuotaExhaustedMessage,
} from '../../account-key-quota'
import { createMemoryManagedKeyReplacementStore, type ManagedKeyReplacementStore } from '../../managed-key-replacement-store'
import { configureManagedClis, type ManagedCliConfigurationOutcome, type ManagedCliKeyStoreLike } from '../../account-cli-provisioner'
import { InstallAccountGateError } from '../../install-account-gate'
import { requestDiagnosticsOf } from '../../request-diagnostics'
import { redactHomeDirectory } from '../../startup-log'
import type { SystemService } from '../../system-service'
import { createNewApiClient } from '../../new-api-client'
import type { RelayBackendClient } from '../../relay-backend'
import type { IpcInvokeChannel } from '../../ipc-channel-policy'
import { createExternalShellLauncher, type ExternalShellLauncher } from '../../system-shell'
import type { AccountStartupGate } from '../../account-startup-gate'
import { createSensitiveClipboard, type SensitiveClipboard } from '../../sensitive-clipboard'
import { parseAccountRevokeKeyId } from '../parsers/account-keys'
import type { IpcRegistrationOptions } from '../../ipc'
import type { DetectionFailureLogLine } from './detection-failures'
import type { CodexRemoteService } from '../../codex-remote-service'

const MAX_REMEMBERED_EXPORTS = 16

export type TrustedIpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown

export type ManagedCliProvisioningService = Parameters<typeof configureManagedClis>[0]

/**
 * 各域处理器拿到的全部东西。只有 options 和这里列的几样，域文件之间不互相 import：一个域要用的
 * 东西如果别的域也要用，就放到这里来。
 */
export interface IpcHandlerContext {
  options: IpcRegistrationOptions
  /**
   * ipc.ts 里那一份包装：校验发送方页面、按 ipc-channel-policy.ts 那张表记日志和等账号（I4）。
   * 通道名只能是契约里的，拼错是编译错；每条通道注册一次，ipc.test.ts 拿实际注册的和契约对账。
   */
  registerTrustedHandler(channel: IpcInvokeChannel, handler: TrustedIpcHandler): void
  startupGate: AccountStartupGate | undefined
  /** 开机恢复账号那一下结束（成功失败都算）；options.accountSessionReady 没给就是已经结束。 */
  accountSessionReady: Promise<void>
  service: SystemService
  /** options.accountService 没给时是这里现建的那一个，各域共用同一个。 */
  accountService: RelayBackendClient
  externalShell: ExternalShellLauncher
  sensitiveClipboard: SensitiveClipboard
  /** 最近几次导出写出来的文件；「打开所在位置」只认这里面的。 */
  exportedFiles: readonly string[]
  rememberExportedFile(filePath: string): void
  logDetectionFailures(lines: DetectionFailureLogLine[]): void
  invalidateAccountKeyCaches(userId: number, keyId: number, edited?: { name: string; group: string }): Promise<void>
  assertKeyCurrent(userId: number, keyId: number): void
  keyReplacements: ManagedKeyReplacementStore
  replacementSlot(userId: number, provider: ProviderId): string
  logManagedCliFailures(outcome: ManagedCliConfigurationOutcome): void
  /** 自动签发：读不到撤销时记下的额度设置就停下。 */
  automaticProvisioning: ManagedCliProvisioningService
  /** 用户亲手点的「重新写入密钥」：读坏的额度记录可以清掉再签。 */
  explicitProvisioning: ManagedCliProvisioningService
  confirmedExpiryProvisioning: ManagedCliProvisioningService
  currentBackupAccountId(): string | null
  readBackupAccountContext(): Promise<ConfigBackupAccountContext | null>
  backupBeforeReset(provider: ProviderId): Promise<void>
  captureAccountRoute(expectedUserId?: number): { current(): boolean; assertCurrent(): void }
  revealAccountKeySecret(id: unknown, expectedUserId?: number): Promise<string>
  /** 手机遥控的底座；main.ts 还没建好（或测试没给）时抛一句能上屏的话。飞书、微信两边的处理器共用。 */
  codexRemote(): CodexRemoteService
  /**
   * 装工具之前看一眼当前账号（install-account-gate.ts，yoyo 2026-12-13「不让装」）：没登录、余额为 $0 时抛那两句之一，
   * 记一行是装哪个被拦下的。余额一时读不到照样放行。命令行工具、Codex 桌面端、外部客户端、Antigravity 的安装共用。
   */
  assertInstallAccount(target: string): Promise<void>
}

/**
 * 每次 registerIpcHandlers 建一份。下面这些原来都是 registerIpcHandlers 的局部变量，函数体原样搬来，
 * 建的先后也照旧。
 */
export function createIpcHandlerContext(
  base: Pick<IpcHandlerContext, 'options' | 'registerTrustedHandler' | 'startupGate' | 'accountSessionReady'>,
): IpcHandlerContext {
  const { options } = base
  const externalShell = options.externalShell ?? createExternalShellLauncher()
  // 密钥和新密码 60 秒后自动从剪贴板清掉（第十三批 8）。
  const sensitiveClipboard = options.sensitiveClipboard ?? createSensitiveClipboard({ clipboard })
  // 最近几次导出写出来的文件：「打开所在位置」只认这里面的路径。
  const exportedFiles: string[] = []
  const rememberExportedFile = (filePath: string) => {
    const existing = exportedFiles.indexOf(filePath)
    if (existing >= 0) exportedFiles.splice(existing, 1)
    exportedFiles.push(filePath)
    if (exportedFiles.length > MAX_REMEMBERED_EXPORTS) exportedFiles.shift()
  }
  const service = options.systemService
  const accountService = options.accountService ?? createNewApiClient()
  // A request can outlive the cache entry it read. Scope the revocation to
  // the issuing site, user and record, never to an entire provider or session.
  const revoked = new Set<string>()
  const keySlot = (userId: number, id: number) => JSON.stringify([
    accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId() ?? 'solov', userId, id,
  ])
  function assertKeyCurrent(userId: number, keyId: number): void {
    if (revoked.has(keySlot(userId, keyId))) throw new Error('密钥已撤销，请重新选择密钥')
  }
  const invalidateAccountKeyCaches: IpcHandlerContext['invalidateAccountKeyCaches'] = async (userId, keyId, edited) => {
    if (!edited) revoked.add(keySlot(userId, keyId))
    const { current } = captureAccountRoute()

    const invalidations = [
      ...(options.managedCliKeys ? [{
        cache: 'managed-cli',
        run: async () => {
          const store = options.managedCliKeys!
          const cached = (await store.read(userId).catch(() => [])).find((entry) => entry.id === keyId)
          if (!current()) return
          if (cached) {
            service.invalidateKeyModels?.(cached.key)
            // Changing a cap or date does not change the tool's identity.
            if (edited && cached.name === edited.name && cached.group === edited.group) return
          }
          await store.remove(userId, keyId)
        },
      }] : []),
      ...(options.chatKeyStore ? [{
        cache: 'ai-chat',
        run: () => options.chatKeyStore!.removeByKeyId(userId, keyId),
      }] : []),
    ]
    const results = await Promise.allSettled(invalidations.map(async (entry) => entry.run()))
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') return
      options.runtimeLog.exception(
        'account',
        'key-cache-invalidation-failed',
        result.reason,
        { userId, keyId, cache: invalidations[index].cache },
      )
    })
  }
  // 撤销一把工具正在用、又设了限制的 Key 时把限制落盘，换上的新 Key 照抄（见
  // inheritedKeySettings）；换新成功再删。读不到这份记录就停下，不签不限额的。
  const keyReplacements = options.keyReplacements ?? createMemoryManagedKeyReplacementStore()
  const replacementSlot = (userId: number, provider: ProviderId): string => (
    `${accountService.getActiveSiteId?.() ?? 'solov'}:${userId}:${provider}`
  )
  // 写 Key（account:configure-managed-clis，以及切到当前账号）时没配上的工具是当结果交回界面的，写 Key
  // 的通道成功时又不记日志，所以以前一个字都不进日志：客户说「Key 配不上」，客服只看得到首页那句兜底话
  // （0.2.18 真机 19 号第 6 条）。这里每个没配上的工具记一条：哪家、原话、走的线路、服务器回的状态码和
  // 请求编号。原话是给客户看的那句，签 Key、查模型两处都已去掉 Key 和令牌；写配置失败的原话可能带配置
  // 文件的绝对路径，进日志前把主目录换掉（I13）。
  const logManagedCliFailures = (outcome: ManagedCliConfigurationOutcome): void => {
    const home = options.providerRoots?.userHome ?? os.homedir()
    for (const entry of outcome.failed) {
      const request = requestDiagnosticsOf(entry)
      options.runtimeLog.log('warn', 'account', 'managed-cli.key-failed',
        `${cliCatalog[entry.provider].name} 的 Key 没配上：${redactHomeDirectory(entry.message, home)}`, {
          provider: entry.provider,
          ...(entry.serviceUnavailable ? { serviceUnavailable: true } : {}),
          ...(request ? { request } : {}),
        })
    }
  }
  // 只有在同一个账号会话里刚刚看过「更换后不设到期时间」提示的工具，
  // 才接受第二次点名更换。登录、后台同步、换站、重启都不是确认。
  const expiryPrompts = new Map<string, { current: () => boolean; expiry: string | null; until: number }>()
  // explicit：用户亲手点的「重新写入密钥」「再换一次」。只有这一种能越过读坏的记录。
  const provisioningAccountService = (explicit: boolean, confirmExpired = false): Parameters<typeof configureManagedClis>[0] => ({
    getSessionState: accountService.getSessionState.bind(accountService),
    assertKeyCurrent,
    getSessionRevision: accountService.getSessionRevision?.bind(accountService),
    getActiveSiteId: accountService.getActiveSiteId?.bind(accountService),
    listUsableGroups: accountService.listUsableGroups.bind(accountService),
    getSubscriptionSelf: accountService.getSubscriptionSelf.bind(accountService),
    listKeys: accountService.listKeys.bind(accountService),
    ...(options.accountGroupHints ? { getAccountGroupHints: options.accountGroupHints } : {}),
    ...(options.peekAccountGroupHints ? { peekAccountGroupHints: options.peekAccountGroupHints } : {}),
    ...(options.cliModelHints ? { getCliModelHints: options.cliModelHints } : {}),
    // 分组没了换组签了新密钥、新的已写进工具以后，删掉星芒签的旧那把（account-cli-provisioner.ts 的
    // retireReplacedKey，#1074）。删不掉照样往外抛，那边只当没删成。
    revokeKey: async (id: number) => {
      const userId = accountService.getSessionState().account?.userId
      try {
        await accountService.revokeKey(id)
      } catch (error) {
        options.runtimeLog.exception('account', 'managed-cli.old-key-revoke-failed', error, { keyId: id })
        throw error
      }
      options.runtimeLog.log('info', 'account', 'managed-cli.old-key-revoked', '分组没了，换上新密钥后删掉了星芒签的旧那把', { keyId: id })
      if (userId) await invalidateAccountKeyCaches(userId, id)
    },
    provisionCliKey: async (input = {}) => {
      const userId = accountService.getSessionState().account?.userId
      const siteId = accountService.getActiveSiteId?.()
      const profiles = resolveManagedCliKeyProfiles(siteId)
      const provider = providerIds.find((entry) => profiles[entry].keyName === input.name)
      if (!userId || !provider) return accountService.provisionCliKey(input)
      const { assertCurrent, current } = captureAccountRoute(userId)
      const slot = replacementSlot(userId, provider)
      let pending: Awaited<ReturnType<ManagedKeyReplacementStore['get']>>
      try {
        pending = await keyReplacements.get(slot)
      } catch {
        assertCurrent()
        // 分不清原来有没有上限：自动签发一律停下说清楚；用户看过密钥页、亲手再点一次，
        // 才清掉坏记录照常签，免得以后每次都卡在这里。
        if (!explicit) {
          throw new Error('未能读取该工具原有的额度设置，本次未自动签发新密钥。请前往「个人中心 › 密钥管理」确认其额度，再点击「重新写入密钥」完成更换。')
        }
        await keyReplacements.reset().catch(() => undefined)
        pending = null
      }
      assertCurrent()
      if (!pending) return accountService.provisionCliKey(input)
      const minimum = siteId === 'solov-api' ? 0.01 : 1
      if (pending.replacementId !== undefined) {
        // 额度用尽时后端不能签 0（表示无限制）。最小定额只用来让客户在
        // 密钥管理里能调高。重登后不能把它当成一把可用的新密钥。
        const key = await findAccountKeyById((query) => { assertCurrent(); return accountService.listKeys(query) }, pending.replacementId)
        assertCurrent()
        if (!key || key.group !== input.group || key.status !== 1
          || (!key.unlimitedQuota && !(key.remainQuota > minimum))
          || (key.expiredAt && !(Date.parse(key.expiredAt) > Date.now()))) throw new Error(managedKeyQuotaExhaustedMessage)
        assertKeyCurrent(userId, key.id)
        const secret = await accountService.revealKey(key.id)
        assertCurrent()
        assertKeyCurrent(userId, key.id)
        await keyReplacements.remove(slot)
        return { id: key.id, name: key.name, key: secret }
      }
      let settings: ReturnType<typeof inheritedKeySettings>
      try {
        settings = inheritedKeySettings(pending, minimum)
      } catch (error) {
        if (!explicit || !(error instanceof Error) || error.message !== inheritedKeyExpiredMessage) throw error
        const prompt = expiryPrompts.get(slot)
        if (!confirmExpired || !prompt?.current() || prompt.expiry !== pending.expiredAt || prompt.until < Date.now()) {
          expiryPrompts.set(slot, { current, expiry: pending.expiredAt, until: Date.now() + 5 * 60_000 })
          throw error
        }
        expiryPrompts.delete(slot)
        settings = inheritedKeySettings({ ...pending, expiredAt: null }, minimum)
          ?? { unlimitedQuota: true, remainQuota: 0, expiredTime: -1 }
      }
      if (!settings) {
        await keyReplacements.remove(slot).catch(() => undefined)
        assertCurrent()
        return accountService.provisionCliKey(input)
      }
      const replacement = await accountService.provisionCliKey({ ...input, ...settings, fresh: true })
      assertCurrent()
      assertKeyCurrent(userId, replacement.id)
      if (isUsedUpKeyLimit(pending)) {
        await keyReplacements.set(slot, { ...pending, replacementId: replacement.id })
        throw new Error(managedKeyQuotaExhaustedMessage)
      }
      await keyReplacements.remove(slot).catch(() => undefined)
      return replacement
    },
  })
  const automaticProvisioning = provisioningAccountService(false)
  const explicitProvisioning = provisioningAccountService(true)
  const confirmedExpiryProvisioning = provisioningAccountService(true, true)
  // 原话里常带着配置文件的绝对路径（I13）：进日志前把主目录换掉，同 config.ts 里切换来源那条日志。
  const logDetectionFailures = (lines: DetectionFailureLogLine[]) => {
    const home = options.providerRoots?.userHome ?? os.homedir()
    for (const line of lines) {
      const reason = line.reason ? redactHomeDirectory(line.reason, home) : '没有给出原因'
      options.runtimeLog.log('warn', 'system', line.event, `${line.name} 检测失败：${reason}`, line.detail)
    }
  }
  /**
   * 备份列表要标出每份备份里的 Key 是不是当前账号的。只读已有的 Key 缓存，从不
   * 签发、不联网；读不到（没登录 / 缓存打不开 / 读的期间换了账号）一律返回 null，
   * 列表退回「不标归属」的旧行为，而不是把所有备份都标成别人的。
   */
  function currentBackupAccountId(): string | null {
    const session = accountService.getSessionState()
    if (options.previewOnboarding || !session.authenticated || !session.account) return null
    const siteId = accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId() ?? 'solov'
    return JSON.stringify([siteId, session.account.userId, accountService.getSessionRevision?.() ?? null])
  }
  async function readBackupAccountContext(): Promise<ConfigBackupAccountContext | null> {
    const session = accountService.getSessionState()
    const account = session.account
    const identity = currentBackupAccountId()
    if (!identity || !account || !options.managedCliKeys) return null
    let keys: Awaited<ReturnType<ManagedCliKeyStoreLike['read']>>
    try { keys = await options.managedCliKeys.read(account.userId) } catch { return null }
    if (currentBackupAccountId() !== identity) return null
    const siteId = accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId() ?? 'solov'
    return {
      // 会话版本不进备份清单：重新登录同一个账号，旧备份仍认得是这个账号的。
      accountId: JSON.stringify([siteId, account.userId]),
      accountName: account.username,
      keyDigests: new Set(keys.map((entry) => apiKeyDigest(entry.key))),
    }
  }
  /**
   * 「重置为初始状态」答应过先备份。配置旁的 *.bak.<时间> 每个文件只留 5 份，每次在新
   * 文件夹打开工具写一次信任就挤掉一份，备份页也看不到它（全面检测 Q18）。所以重置前
   * 在备份页那套存储里留一份；留不下就不重置，免得用户以为还找得回来。四个重置入口都
   * 走这里：config:save、选的账号 Key、自动准备的 Key、官方账号（以前只有第一个留）；
   * 首页「配置文件坏了」的「立即修复」走后两个。
   */
  async function backupBeforeReset(provider: ProviderId): Promise<void> {
    try {
      options.backupStore.create(provider, 'pre-save', undefined, await readBackupAccountContext())
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`未能先备份当前配置，本次未重置：${reason}`)
    }
  }
  // 客户端只守住单次联网。读本地记录、翻页、查模型、排队写入之间也可能换站或重新登录。
  // 缓存按调用当下的站点分派，旧回执不能拿相同的用户编号去清新站的缓存。
  function captureAccountRoute(expectedUserId?: number) {
    const site = () => accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId() ?? 'solov'
    const siteId = site()
    const revision = accountService.getSessionRevision?.()
    function current() {
      if (site() !== siteId || accountService.getSessionRevision?.() !== revision) return false
      if (expectedUserId === undefined) return true
      const session = accountService.getSessionState()
      return session.authenticated && session.account?.userId === expectedUserId
    }
    function assertCurrent() {
      if (!current()) throw new Error('账号会话已变更，请重试')
    }
    return { current, assertCurrent }
  }
  const revealAccountKeySecret = async (id: unknown, expectedUserId?: number): Promise<string> => {
    const keyId = parseAccountRevokeKeyId(id)
    const startingSession = accountService.getSessionState()
    const userId = expectedUserId
      ?? (startingSession.authenticated ? startingSession.account?.userId : undefined)
    const { assertCurrent } = captureAccountRoute(userId)
    const assertStartingSessionIsCurrent = () => {
      assertCurrent()
      if (userId) assertKeyCurrent(userId, keyId)
    }
    assertStartingSessionIsCurrent()
    if (userId && options.managedCliKeys) {
      // Intentionally do not catch: a corrupt or unavailable encrypted cache
      // must not be mistaken for a cache miss and silently bypassed via HTTP.
      const cachedKeys = await options.managedCliKeys.read(userId)
      assertStartingSessionIsCurrent()
      const cached = cachedKeys.find((entry) => entry.id === keyId)
      if (cached) return cached.key
    }
    assertStartingSessionIsCurrent()
    const secret = await accountService.revealKey(keyId)
    assertStartingSessionIsCurrent()
    return secret
  }
  const codexRemote = (): CodexRemoteService => {
    if (!options.codexRemote) throw new Error('遥控暂未准备好，请稍后再试。')
    return options.codexRemote
  }
  const assertInstallAccount = async (target: string): Promise<void> => {
    const check = options.installAccountCheck
    if (!check) return
    try {
      await check.assertCanInstall()
    } catch (error) {
      if (error instanceof InstallAccountGateError) {
        options.runtimeLog.log('info', 'maintenance', 'install.account-gate.refused', error.gate === 'login' ? '没有登录，这次没装' : '当前账号余额为 $0，这次没装', { target, gate: error.gate })
      }
      throw error
    }
  }
  return {
    ...base,
    codexRemote,
    assertInstallAccount,
    externalShell,
    sensitiveClipboard,
    exportedFiles,
    rememberExportedFile,
    service,
    accountService,
    assertKeyCurrent,
    invalidateAccountKeyCaches,
    keyReplacements,
    replacementSlot,
    logManagedCliFailures,
    automaticProvisioning,
    explicitProvisioning,
    confirmedExpiryProvisioning,
    logDetectionFailures,
    currentBackupAccountId,
    readBackupAccountContext,
    backupBeforeReset,
    captureAccountRoute,
    revealAccountKeySecret,
  }
}
