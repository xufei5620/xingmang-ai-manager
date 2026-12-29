// 主窗口业务通道的处理器：工具配置的读写、切换账号来源、修提醒设置、补模板缺省项、查型号。
// 换线路定点改写要的账号信息也在这里交给 system-service，撤销时一并收回。
// #1070 第 7 步从 ipc.ts 原样搬来：按域一个文件，ipc.ts 只管组装，各域共用的东西在 context.ts。
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { validateStandingInstructions } from '../../standing-instructions'
import { apiKeyDigest, type ConfigRestoreGuard } from '../../backups'
import { isActiveProviderId, type ProviderId } from '../../catalog'
import { configureManagedClis, type ManagedCliKeyStoreLike } from '../../account-cli-provisioner'
import { configRepairIssue } from '../../account-tool-setup-plan'
import { AccountSourceConfigChangedError, AccountSourceServiceUnavailableError, GrokWriteUnconfirmedError, accountSourcePreferredModel, switchAccountSource } from '../../account-source-switch'
import { emptyRunningToolsReport } from '../../running-tools'
import { redactHomeDirectory } from '../../startup-log'
import { isActiveExternalToolId, parseExternalClientConfigRequest } from '../../external-client-contract'
import { assertOpenableConfigDirectory } from '../../config-directory'
import { codexDeepSeekConfigSnapshotName, inspectProviderConfig, type AccountSwitchWrite, type FilePlan } from '../../config-files'
import { assertSafeConfigPath, providerConfigPaths, requireRawConfigBytes, resolveConfigWriteBlocker } from '../../config-files-context'
import { defaultProviderConfigRoots, providerConfigRoot, type ProviderConfigRoots } from '../../codex-home'
import { resolveRelocatedPath } from '../../relocated-folders'
import type { CliModelHints } from '../../cli-model-defaults'
import type { ToolModelCheck, ToolTemplateFillResult } from '../../ipc-contract'
import { isMaskedApiKey, maskedApiKeyMessage, normalizePastedApiKey, pastedApiKeyFormatMessage } from '../../pasted-api-key'
import { parseConfigSaveRequest, parseRunningToolsProviders } from '../parsers/tools'
import { deepSeekKeyMessages } from '../../deepseek-platform'
import { parseLegacyManualSourceMarkers } from '../../tool-route-source-marker'
import type { IpcHandlerContext } from './context'

// The backup predates two model lookups. Compare the actual bytes, including preferences
// outside the provider summary. After commit use the write plan, never a later disk read
// that might already contain another editor's work. Digests stay in this invocation.
function observeAccountSwitch(provider: ProviderId, roots: ProviderConfigRoots, started: () => void, checkDeepSeek = false) {
  const sourceRoot = providerConfigRoot(provider, roots)
  const paths = providerConfigPaths(provider, roots)
  function version(file: string) {
    assertSafeConfigPath(file, sourceRoot, 'file')
    const content = requireRawConfigBytes(file, '工具配置')
    return content === null ? null : createHash('sha256').update(content).digest('hex')
  }
  const versions = new Map(paths.map(file => [resolveRelocatedPath(file), version(file)]))
  // A renderer snapshot can be stale. Read the live source after capturing the
  // files so an edit during detection or consent invalidates the whole switch.
  const includeDeepSeekSnapshot = checkDeepSeek && provider === 'codex' && inspectProviderConfig(provider, roots).codexDeepSeek === true
  if (includeDeepSeekSnapshot) {
    const snapshot = path.join(sourceRoot, codexDeepSeekConfigSnapshotName)
    paths.push(snapshot)
    versions.set(resolveRelocatedPath(snapshot), version(snapshot))
  }
  function writtenVersion(plan: FilePlan) {
    return 'remove' in plan ? null : createHash('sha256').update(plan.content).digest('hex')
  }
  function assertOriginalFile(file: string) {
    if (versions.get(resolveRelocatedPath(file)) !== version(file)) {
      throw new Error('工具配置在切换期间发生变化，已保留现有配置，请重新检测')
    }
  }
  const write: AccountSwitchWrite = {
    assertOriginal() { paths.forEach(assertOriginalFile) },
    beforeReplace(file) {
      if (paths.includes(file)) assertOriginalFile(file)
    },
    onReplaced: started,
    beforeRollback(plan) {
      // The batch has not committed yet. The outer backup still expects the
      // originals, so check the individual replacement against its own plan.
      if (version(plan.path) !== writtenVersion(plan)) throw new AccountSourceConfigChangedError()
    },
    onCommitted(plans) {
      for (const plan of plans) {
        if (!paths.includes(plan.path)) continue
        versions.set(resolveRelocatedPath(plan.path), writtenVersion(plan))
      }
    },
  }
  function restoreGuard(preSaveFingerprint: string): ConfigRestoreGuard {
    return {
      provider, sourceRoot, preSaveFingerprint, includeDeepSeekSnapshot,
      assertCurrent() {
        if (paths.some(file => !versions.has(resolveRelocatedPath(file)))) throw new AccountSourceConfigChangedError()
      },
      assertFileVersion(target) {
        const file = paths.find(candidate => resolveRelocatedPath(candidate) === target)
        if (!file || version(file) !== versions.get(target)) throw new AccountSourceConfigChangedError()
      },
    }
  }
  return { write, restoreGuard, sourceRoot, includeDeepSeekSnapshot }
}

export function registerConfigHandlers(
  ctx: IpcHandlerContext,
  caller: 'main' | 'agents' = 'main',
  confirmDeepSeekSwitch?: () => Promise<boolean>,
): () => void {
  const {
    options, registerTrustedHandler, startupGate, service, accountService, externalShell,
    logManagedCliFailures, automaticProvisioning, currentBackupAccountId, readBackupAccountContext,
    backupBeforeReset, assertAccountSessionUser, revealAccountKeySecret,
  } = ctx
  registerTrustedHandler('config:get', (_event, input: unknown) => {
    const manualMarkers = parseLegacyManualSourceMarkers(input)
    // 账号还在恢复：此时读到的会话是未登录，来源判定没有账号可比，一律只会是
    // unknown。标出来让界面知道这是「待定」而不是「来源不明」，恢复完再补读。
    // 恢复联不上、登录留着等重试的那段时间同理。
    if (startupGate?.pending() || options.realmAccounts?.stalledAccount()) {
      return { ...service.getConfig(options.previewOnboarding), ownershipPending: true }
    }
    const session = accountService.getSessionState()
    const userId = session.account?.userId
    const { managedCliKeys } = options
    if (options.previewOnboarding || !session.authenticated || !userId || (!managedCliKeys && !manualMarkers.length)) {
      return service.getConfig(options.previewOnboarding)
    }
    const activeSite = () => accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId() ?? 'solov'
    const siteId = activeSite()
    const revision = accountService.getSessionRevision?.()
    const assertCurrent = () => {
      const current = accountService.getSessionState()
      if (!current.authenticated || current.account?.userId !== userId || activeSite() !== siteId
        || accountService.getSessionRevision?.() !== revision) throw new Error('账号会话已变更，请重新检测工具配置')
    }
    return (async () => {
      // 旧版手填选择与账号密钥缓存无关。先补齐来源，写不成仍按原记录读，未知的一律保留。
      if (manualMarkers.length) {
        await service.migrateLegacyManualSourceMarkers?.(manualMarkers).catch(() => undefined)
        assertCurrent()
      }
      if (!managedCliKeys) return service.getConfig(options.previewOnboarding)
      // Read only the current realm's existing cache. A display scan must not
      // create keys, call a model, or establish automatic overwrite consent.
      let keys: Awaited<ReturnType<ManagedCliKeyStoreLike['read']>> = []
      try { keys = await managedCliKeys.read(userId) } catch { /* Unknown ownership stays protected. */ }
      assertCurrent()
      // 开机后第一次读到本账号的配置时，先把指向旧位置的提醒设置改好再报（修不好首页照旧给「立即修复」）。
      // 修复前后都复核，避免旧账号的缓存读取触发新账号的操作。
      await service.autoRepairStaleCliHooks?.().catch(() => [])
      assertCurrent()
      return service.getConfig(options.previewOnboarding, keys)
    })()
  })
  registerTrustedHandler('config:reveal-api-key', (_event, provider: unknown) => {
    if (!isActiveProviderId(provider)) throw new Error('未知的 CLI 类型')
    return service.revealApiKey(provider, options.previewOnboarding)
  })
  registerTrustedHandler('config:save', (_event, payload: unknown) => {
    const revision = accountService.getSessionRevision?.()
    const check = () => {
      if (revision !== undefined && accountService.getSessionRevision?.() !== revision) throw new Error('账号已变化，请重新配置')
    }
    // 只有主进程内部的智能体服务能申请修复，渲染端的 config:save 契约仍只收 merge 和 reset。
    const repair = caller === 'agents' && typeof payload === 'object' && payload !== null
      && !Array.isArray(payload) && !('source' in payload) && 'mode' in payload && payload.mode === 'repair'
    const request = parseConfigSaveRequest(repair ? { ...payload, mode: 'merge' } : payload)
    if ('source' in request) {
      // 密钥怎么收拾、空着时沿用哪一把、先问 DeepSeek 再写，都在 saveCodexDeepSeek 里（config-save-service.ts）。
      const saveDeepSeek = service.saveCodexDeepSeek
      if (!saveDeepSeek) throw new Error('当前版本不支持 DeepSeek 开放平台')
      const save = () => options.realmAccounts ? saveDeepSeek(request, options.previewOnboarding, check)
        : saveDeepSeek(request, options.previewOnboarding)
      if (request.mode !== 'reset') return save()
      return backupBeforeReset('codex').then(save)
    }
    const input = request
    // 客户粘贴的密钥夹着空格、零宽字符时先去掉再检测、保存（J7）。只有空白的照旧是「沿用已保存的那把」，
    // 只有零宽字符的不能因此悄悄变成沿用。打码的那串同页面一样直说，页面查过了这里再挡一道（旧界面也走这条）。
    const apiKey = normalizePastedApiKey(input.apiKey)
    if (!apiKey && input.apiKey.trim()) throw new Error(pastedApiKeyFormatMessage)
    if (isMaskedApiKey(apiKey)) throw new Error(maskedApiKeyMessage)
    const parsed: typeof input = { ...input, apiKey, mode: repair ? 'repair' : input.mode }
    const save = () => options.realmAccounts ? service.saveConfig(parsed, options.previewOnboarding, check)
      : service.saveConfig(parsed, options.previewOnboarding)
    if (repair) {
      return backupBeforeReset(parsed.provider).then(() => {
        check()
        const current = service.getConfig(options.previewOnboarding).providers[parsed.provider]
        if (!configRepairIssue(current)) throw new Error('配置已经变化，请重新检测后再试。')
        return save()
      })
    }
    if (parsed.mode !== 'reset') return save()
    return backupBeforeReset(parsed.provider).then(save)
  })
  registerTrustedHandler('config:check-deepseek-key', (_event, apiKey: unknown) => {
    // 只收一串字：明文只在这一次请求里用，不落盘、不回传（I3）。格式、空串的处理同保存（deepSeekKeyFromInput）。
    if (typeof apiKey !== 'string' || apiKey.length > 4_096) throw new Error(deepSeekKeyMessages.format)
    const check = service.checkCodexDeepSeekKey
    if (!check) throw new Error('当前版本不支持 DeepSeek 开放平台')
    return check(apiKey)
  })
  registerTrustedHandler('config:open-directory', async (_event, provider: unknown) => {
    if (!isActiveProviderId(provider)) throw new Error('未知的 CLI 类型')
    const directory = providerConfigRoot(provider, options.providerRoots ?? defaultProviderConfigRoots())
    assertOpenableConfigDirectory(directory)
    await externalShell.openPath(directory)
    return true
  })
  // 这是 1.0 主进程内部给写入队列的额外限制，经典界面不接收这个参数。
  function guardedSwitch(value: unknown): boolean {
    if (value === undefined) return false
    if (caller !== 'agents' || value !== true) throw new Error('账号切换参数无效')
    return true
  }
  registerTrustedHandler('config:configure-external-tool', async (_event, tool: unknown, input: unknown, guard: unknown) => {
    if (!isActiveExternalToolId(tool)) {
      throw new Error('未知的外部客户端类型')
    }
    const parsed = parseExternalClientConfigRequest(input)
    const onlyIfAnotherAccount = guardedSwitch(guard)
    if (onlyIfAnotherAccount && (parsed.automatic || parsed.credential.kind === 'manual')) throw new Error('请选择当前账号的密钥')
    const revision = accountService.getSessionRevision?.()
    const assertCurrent = () => {
      if (revision !== undefined && accountService.getSessionRevision?.() !== revision) throw new Error('账号已变化，请重新配置')
    }
    let apiKey: string
    if (parsed.credential.kind === 'account') {
      const userId = accountService.getSessionState().account?.userId
      if (!userId) throw new Error('请先登录账号')
      apiKey = await revealAccountKeySecret(parsed.credential.keyId, userId)
      assertAccountSessionUser(userId)
    } else if (parsed.credential.kind === 'configured') {
      const provider = parsed.credential.provider
      // 列模型和写入之间，借用的命令行工具也可能刚被客户改过。
      const userId = onlyIfAnotherAccount ? accountService.getSessionState().account?.userId : undefined
      const keys = userId ? await options.managedCliKeys?.read(userId) : undefined
      if (onlyIfAnotherAccount) assertCurrent()
      const config = (keys ? service.getConfig(options.previewOnboarding, keys) : service.getConfig(options.previewOnboarding)).providers[provider]
      if (onlyIfAnotherAccount && (!userId || (config.configurationOwnership !== 'account' && !config.configurationAccountMatched))) {
        throw new Error('工具配置已变化，请重新确认当前账号。')
      }
      if (!config.hasApiKey || !config.matchesRelay) throw new Error('该工具没有当前账号的可用密钥，请重新选择密钥来源')
      apiKey = service.revealApiKey(provider, options.previewOnboarding)
    } else {
      // 同 config:save：客户粘贴的密钥夹着的空格、零宽字符先去掉（J7）。
      apiKey = normalizePastedApiKey(parsed.credential.apiKey)
      if (!apiKey) throw new Error('访问密钥格式无效')
      if (isMaskedApiKey(apiKey)) throw new Error(maskedApiKeyMessage)
    }
    assertCurrent()
    if (onlyIfAnotherAccount) {
      return service.configureExternalTool(tool, { apiKey, model: parsed.model, protocol: parsed.protocol }, assertCurrent, parsed.credential.kind, { onlyIfAnotherAccount: true })
    }
    // 记下这把是从哪来的：Claude Code 换 Key 时，客户自己填的那把不跟着换（#1113）。
    // automatic 是装好或登录以后星芒自动连的那一次（D7）：主进程写之前再核一遍「从没配置过、没开着」。
    return parsed.automatic
      ? service.configureExternalTool(tool, { apiKey, model: parsed.model, protocol: parsed.protocol }, assertCurrent, parsed.credential.kind, { automatic: true })
      : service.configureExternalTool(tool, { apiKey, model: parsed.model, protocol: parsed.protocol }, assertCurrent, parsed.credential.kind)
  })
  registerTrustedHandler('config:switch-to-official-account', (_event, provider: unknown, mode: unknown) => {
    if (!isActiveProviderId(provider)) throw new Error('未知的 CLI 类型')
    if (mode !== undefined && mode !== 'merge' && mode !== 'reset' && mode !== 'repair') throw new Error('未知的配置写入模式')
    return switchToOfficialAccountOnce(provider, mode)
  })
  async function switchToOfficialAccountOnce(provider: ProviderId, mode: 'merge' | 'reset' | 'repair' | undefined) {
    if (mode === 'reset' || mode === 'repair') await backupBeforeReset(provider)
    const result = await (mode === undefined ? service.switchToOfficialAccount(provider) : service.switchToOfficialAccount(provider, mode))
    return withCommandConfirmationQuestion(provider, result)
  }
  /**
   * 切回官方以后 Claude Code 还是「不逐条确认就执行」、这台电脑上又没问过：结果里带上，界面接着问客户一次
   * （Fable 复查第一轮 3）。只在切成了以后看，切失败（回滚）的不问。
   */
  function withCommandConfirmationQuestion<T extends object>(provider: ProviderId, result: T): T & { askCommandConfirmation?: boolean } {
    return provider === 'claude' && service.claudeCommandConfirmationQuestionPending?.() === true
      ? { ...result, askCommandConfirmation: true }
      : result
  }
  registerTrustedHandler('config:answer-claude-command-confirmation', async (_event, choice: unknown) => {
    if (choice !== 'ask' && choice !== 'keep') throw new Error('回答格式错误')
    if (!service.answerClaudeCommandConfirmation) throw new Error('当前版本暂不支持修改此项')
    // 跟设置里两个 Claude Code 开关同一份备份：真要改 settings.json 才做，「设置 › 备份迁移」里能找回改之前的样子。
    return service.answerClaudeCommandConfirmation(choice, await claudeToggleBackup())
  })
  // 同一个工具的一键切换一次只跑一个（全面检测 Q35）。切换要备份、写入、自检，
  // 失败还要回滚；两次叠在一起时，后一次的备份会拍到前一次写了一半的配置，两边
  // 的回滚也会互相覆盖。同方向的重复点击共用正在跑的那一次，反方向的直接拒绝。
  const accountSourceSwitches = new Map<ProviderId, { target: 'account' | 'official'; guarded: boolean; promise: Promise<unknown> }>()
  registerTrustedHandler('config:switch-account-source', async (_event, provider: unknown, target: unknown, guard: unknown) => {
    if (!isActiveProviderId(provider)) throw new Error('未知的 CLI 类型')
    if (target !== 'account' && target !== 'official') throw new Error('未知的账号来源')
    const guarded = guardedSwitch(guard)
    if (guarded && target !== 'account') throw new Error('账号切换参数无效')
    const running = accountSourceSwitches.get(provider)
    if (running) {
      if (running.target === target && running.guarded === guarded) return running.promise
      throw new Error('该工具正在切换账号，请待切换完成后重试')
    }
    const promise = switchAccountSourceOnce(provider, target, guarded)
    accountSourceSwitches.set(provider, { target, guarded, promise })
    try {
      return await promise
    } finally {
      if (accountSourceSwitches.get(provider)?.promise === promise) accountSourceSwitches.delete(provider)
    }
  })
  registerTrustedHandler('config:repair-cli-hooks', async (_event, provider: unknown) => {
    if (!isActiveProviderId(provider)) throw new Error('未知的 CLI 类型')
    if (!service.repairCliHooks) throw new Error('当前版本暂不支持修复提醒设置')
    // 和保存配置同一份备份：「设置 › 备份迁移」里能找回改之前的样子。
    options.backupStore.create(provider, 'pre-save', undefined, await readBackupAccountContext())
    return service.repairCliHooks(provider)
  })
  // 设置里两个 Claude Code 开关：真要改 Claude Code 的配置才备份，跟保存配置同一份，「设置 › 备份迁移」里能找回
  // 改之前的样子。备份不成就不改，开关也不记。
  async function claudeToggleBackup(): Promise<() => void> {
    const context = await readBackupAccountContext()
    return () => {
      try {
        options.backupStore.create('claude', 'pre-save', undefined, context)
      } catch {
        throw new Error('未能先备份 Claude Code 的配置，本次未修改')
      }
    }
  }
  registerTrustedHandler('config:set-claude-write-boundary', async (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') throw new Error('开关格式错误')
    if (!service.setClaudeWriteBoundary) throw new Error('当前版本暂不支持修改此开关')
    return service.setClaudeWriteBoundary(enabled, await claudeToggleBackup())
  })
  registerTrustedHandler('config:set-claude-commit-attribution', async (_event, hidden: unknown) => {
    if (typeof hidden !== 'boolean') throw new Error('开关格式错误')
    if (!service.setClaudeCommitAttribution) throw new Error('当前版本暂不支持修改此开关')
    return service.setClaudeCommitAttribution(hidden, await claudeToggleBackup())
  })
  registerTrustedHandler('config:save-standing-instructions', async (_event, text: unknown) => {
    const instructions = validateStandingInstructions(text)
    if (!service.saveStandingInstructions) throw new Error('当前版本暂不支持保存长期嘱咐')
    return service.saveStandingInstructions(instructions)
  })
  async function switchAccountSourceOnce(provider: ProviderId, target: 'account' | 'official', guarded: boolean) {
    if (target === 'account' && !accountService.getSessionState().account?.userId) throw new Error('请先登录账号，再改用当前账号')
    // 与备份页同一套账号上下文：备份里记下哪些 Key 是当前账号签发的，回滚后
    // 恢复出来的配置照样按来源登记，首页不会因此冒出「配置被改过」。
    const identity = currentBackupAccountId()
    const context = await readBackupAccountContext()
    let saveStarted = false
    let switchWrite: AccountSwitchWrite | undefined
    let restorePreviousOwnership: (() => Promise<void>) | undefined
    let restoreGuard: ConfigRestoreGuard | undefined
    const started = () => { saveStarted = true }
    let observed: ReturnType<typeof observeAccountSwitch> | undefined
    if (caller === 'agents' && provider === 'codex' && target === 'account' && !options.previewOnboarding) {
      if (!options.providerRoots) throw new Error('未能核对 Codex 配置，请重新检测。')
      observed = observeAccountSwitch(provider, options.providerRoots, started, true)
      if (observed.includeDeepSeekSnapshot) {
        // Only the host-only agents handler can return a cancellation. Consent
        // comes from the native dialog, never from an IPC argument.
        if (!confirmDeepSeekSwitch || !await confirmDeepSeekSwitch()) return null
        if (!identity || currentBackupAccountId() !== identity) throw new Error('账号已更换，请重新选择账号来源。')
      }
    }
    const result = await switchAccountSource({
      writeStarted: () => saveStarted,
      configWriteBlocker: (id) => {
        // 只查主进程给这次启动选定的配置位置，不另猜用户主目录。预检不代替写入时的路径复核。
        const roots = options.providerRoots
        if (!roots || options.previewOnboarding) return null
        const root = providerConfigRoot(id, roots)
        const targets = providerConfigPaths(id, roots)
        // 管理员的目录可能连里面的文件名都不让看，先核对目录本身，再检查单个文件。
        for (const file of targets) assertSafeConfigPath(file, root, 'parent')
        const blocker = resolveConfigWriteBlocker(targets, root, 'write')
        if (blocker !== 'adminOwned') {
          for (const file of targets) assertSafeConfigPath(file, root, 'file')
          return blocker
        }
        // Mac、Linux 上只要能在目录里建文件并替换原件，文件归管理员也能成功。只在确实没权限时提前拦。
        try {
          fs.accessSync(root, fs.constants.W_OK | fs.constants.X_OK)
          for (const file of targets) {
            assertSafeConfigPath(file, root, 'file')
            if (fs.existsSync(file)) fs.accessSync(file, fs.constants.R_OK)
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code
          if (code === 'EACCES' || code === 'EPERM') return blocker
          throw error
        }
        return null
      },
      wasOfficial: (id) => (service.readStoredConfig().officialProviders ?? []).includes(id),
      createBackup: (id) => {
        // 从这里起由 observeAccountSwitch 逐文件核对。先确认等备份资料这段时间里没有换人或改成手填。
        if (guarded && (identity !== currentBackupAccountId() || !service.getConfig(options.previewOnboarding).providers[id].usesAnotherAccount)) {
          throw new Error('工具的账号来源已变化，请重新检测后再试。')
        }
        observed?.write.assertOriginal()
        const files = observed ?? (options.providerRoots && !options.previewOnboarding
          ? observeAccountSwitch(id, options.providerRoots, started) : undefined)
        const backup = files?.includeDeepSeekSnapshot
          ? options.backupStore.create(id, 'pre-save', undefined, context, true)
          : options.backupStore.create(id, 'pre-save', undefined, context)
        if (files) {
          files.write.assertOriginal()
          switchWrite = files.write
          if (guarded) switchWrite.rememberOtherAccount = restore => { restorePreviousOwnership = restore }
          const fingerprint = options.backupStore.preSaveFingerprint?.(backup.id, id, files.sourceRoot, files.includeDeepSeekSnapshot)
          if (fingerprint) restoreGuard = files.restoreGuard(fingerprint)
        }
        return backup
      },
      restoreBackup: async (id) => {
        let stillCurrent = false
        const restore = () => {
          const restored = restoreGuard
            ? options.backupStore.restore(id, context, restoreGuard)
            : options.backupStore.restore(id, context)
          stillCurrent = context !== null && currentBackupAccountId() === identity
          return restored
        }
        const isAccountKey = (apiKey: string) => (
          stillCurrent && currentBackupAccountId() === identity && context !== null && context.keyDigests.has(apiKeyDigest(apiKey))
        )
        // 同 backups:restore：配置已经恢复，登记来源失败只记日志，不算回滚失败。
        const onAdoptError = (restoredProvider: ProviderId, error: unknown) => {
          options.runtimeLog.log('warn', 'config', 'account-source.adopt-failed', '切换回滚已恢复配置，但没能登记这份配置的来源', {
            provider: restoredProvider,
            reason: error instanceof Error ? error.message : String(error),
          })
        }
        await service.restoreConfigBackup({ restore, isAccountKey, onAdoptError, ...(restorePreviousOwnership ? { restorePreviousOwnership } : {}) })
      },
      writeAccountConfig: async (id) => {
        // 工具自己读不了的配置，只更新要照着原文件改，只会报「写错了」；来源没确认时配置窗口里
        // 又只有这一颗按钮，点不到「重置为初始状态」（第三十批跟进项）。这时改走「立即修复」那一种：读不了的
        // 那份重建，Codex 只坏了 auth.json 时 config.toml 里客户自己的设置照留（X-1）。这次切换开头已经在
        //「备份」页留过一份，切不成照样从它恢复。
        const current = service.getConfig(options.previewOnboarding).providers[id]
        if (current?.configReadFailed) throw new Error('未能读取工具配置，请重新检测。')
        const mode = configRepairIssue(current) ? 'repair' : 'merge'
        // 客户原来选的型号带上，账号还列着就留着；以前这里什么都不带，切回过官方再切回来就回到默认（N5）。
        const model = accountSourcePreferredModel(current, () => service.relayModelBeforeOfficial?.(id))
        // 用户亲手点的切换：intent 'explicit' 才穿得过「来源未确认不自动改写」那道闸。
        // 切换来源没有确认丢弃读坏的额度记录；签发仍走保留限制、读坏就停止的入口。
        // 保存内部还要等型号和工具检测。能跟踪写入时以首次替换为界，旧调用仍按进入保存处理。
        let unconfirmed: GrokWriteUnconfirmedError | undefined
        const outcome = await configureManagedClis(
          automaticProvisioning, {
            fetchAvailableModels: (...args) => service.fetchAvailableModels(...args),
            noteRouteFollowRestart: service.noteRouteFollowRestart?.bind(service),
            saveConfig: async (...args) => {
              const [payload, preview, check, ownership] = args
              try {
                if (switchWrite && ownership) return await service.saveConfig(payload, preview, check, { ...ownership, switchWrite })
                saveStarted = true
                return await service.saveConfig(...args)
              } catch (error) {
                // configureManagedClis only carries the message back. Preserve this result
                // separately so a server message cannot opt a failed write out of rollback.
                if (error instanceof GrokWriteUnconfirmedError) unconfirmed = error
                throw error
              }
            },
          }, [id], model ? { [id]: model } : {}, options.previewOnboarding, options.managedCliKeys, mode, 'explicit',
        )
        logManagedCliFailures(outcome)
        if (unconfirmed) throw unconfirmed
        if (!saveStarted && outcome.failed.some((item) => item.serviceUnavailable)) throw new AccountSourceServiceUnavailableError()
        if (outcome.failed.length) throw new Error(outcome.failed.map((item) => item.message).join('；'))
        if (!outcome.configured.includes(id)) throw new Error('工具没有返回配置写入结果')
      },
      writeOfficialConfig: async (id) => {
        const current = service.getConfig(options.previewOnboarding).providers[id]
        if (current?.configReadFailed) throw new Error('未能读取工具配置，请重新检测。')
        const mode = configRepairIssue(current) ? 'repair' : 'merge'
        if (switchWrite) {
          await service.switchToOfficialAccount(id, mode, switchWrite)
          return
        }
        saveStarted = true
        await service.switchToOfficialAccount(id, mode)
      },
      setOfficialPreference: async (id, official) => { await service.setOfficialSourcePreference?.(id, official, 'restore') },
      restoreOfficialCredentials: async (id) => { await service.restoreOfficialCredentials?.(id) },
      checkConnection: (id) => options.diagnosticsService.checkConnection(id),
      officialLoginPresent: (id) => service.inspectOfficialLogin?.(id) ?? null,
      ...(service.inspectRunningTools ? { inspectRunning: (id: ProviderId) => service.inspectRunningTools!([id]) } : {}),
      // 失败原因可能带着配置文件的绝对路径（I13）：进日志前把主目录换掉。
      log: (level, event, message, detail) => options.runtimeLog.log(level, 'config', event, message, detail
        ? JSON.parse(redactHomeDirectory(JSON.stringify(detail), options.providerRoots?.userHome ?? os.homedir())) as Record<string, unknown>
        : undefined),
    }, provider, target)
    return target === 'official' ? withCommandConfirmationQuestion(provider, result) : result
  }
  registerTrustedHandler('tools:inspect-running', async (_event, providers: unknown) => {
    const parsed = parseRunningToolsProviders(providers)
    // 旧实现没有这项检测：全部报「看不出来」，界面退回「如果还开着」的说法。
    if (!service.inspectRunningTools) {
      return { ...emptyRunningToolsReport, unknown: parsed, codexDesktopRunning: parsed.includes('codex') ? null : false }
    }
    return service.inspectRunningTools(parsed)
  })
  registerTrustedHandler('tools:check-models', async (_event, provider: unknown): Promise<ToolModelCheck> => {
    if (!isActiveProviderId(provider)) throw new Error('未知的 CLI 类型')
    if (!service.checkToolModels) return { status: 'skipped' }
    return service.checkToolModels(provider)
  })
  // 读不到就当没有：配置窗口照旧按程序自带的那份挑，不为它报错。
  registerTrustedHandler('tools:cli-model-hints', async (): Promise<CliModelHints | null> => {
    if (!options.cliModelHints) return null
    try { return await options.cliModelHints() } catch { return null }
  })
  registerTrustedHandler('config:fill-template-defaults', async (_event, retry: unknown): Promise<ToolTemplateFillResult> => {
    if (retry !== undefined && typeof retry !== 'boolean') throw new Error('补设置参数格式错误')
    if (!service.fillToolTemplateDefaults) return { filled: [] }
    // 恢复后由主进程安排跟线。补模板和重试都不再触发另一轮换线。
    const context = await readBackupAccountContext()
    return service.fillToolTemplateDefaults((provider) => { options.backupStore.create(provider, 'pre-save', undefined, context) }, retry === true)
  })
  // 换线路定点改写要的两件账号上的事：迁移前原件的备份带上账号信息，生图技能认当前账号签发过的 Key。
  service.bindToolRouteAccount?.({
    backup: async (provider) => {
      options.backupStore.create(provider, 'pre-save', undefined, await readBackupAccountContext())
    },
    skillAccount: () => {
      const state = accountService.getSessionState()
      const keyStore = options.managedCliKeys
      if (options.previewOnboarding || !state.authenticated || !state.account || !keyStore) return null
      const userId = state.account.userId
      const activeSite = () => accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId() ?? 'solov'
      const siteId = activeSite()
      const revision = accountService.getSessionRevision?.()
      return {
        siteId, userId, keyStore, assertKeyNotRevoked: ctx.assertKeyNotRevoked,
        current: () => {
          const session = accountService.getSessionState()
          return session.authenticated && session.account?.userId === userId && siteId === activeSite()
            && accountService.getSessionRevision?.() === revision && !options.realmAccounts?.stalledAccount()
        },
      }
    },
    // 同 config:get 的 configurationAccountMatched：只读当前账号已有的缓存，不签新 Key。
    accountKeyMatches: async (provider, apiKey) => {
      const session = accountService.getSessionState()
      if (!session.authenticated || !session.account || !options.managedCliKeys || !apiKey) return false
      try {
        return (await options.managedCliKeys.read(session.account.userId)).some((entry) => entry.provider === provider && entry.key === apiKey)
      } catch {
        return false
      }
    },
  })
  registerTrustedHandler('models:list', (_event, apiKey: unknown) => {
    if (typeof apiKey !== 'string' || apiKey.length > 4_096) {
      throw new Error(pastedApiKeyFormatMessage)
    }
    // 只有自己填的密钥走这条：夹着的空格、零宽字符先去掉再问（J7）；打码的那串不拿去问，问了也只回 401。
    const pasted = normalizePastedApiKey(apiKey)
    if (isMaskedApiKey(pasted)) throw new Error(maskedApiKeyMessage)
    return service.fetchAvailableModels(pasted)
  })
  registerTrustedHandler('models:list-configured', (_event, provider: unknown) => {
    if (!isActiveProviderId(provider)) throw new Error('未知的 CLI 类型')
    if (options.realmAccounts && !service.getConfig(options.previewOnboarding).providers[provider].matchesRelay) {
      throw new Error('已保存的密钥属于其他账号，请使用当前账号重新配置')
    }
    const apiKey = service.revealApiKey(provider, options.previewOnboarding)
    if (!apiKey) throw new Error('未读取到已保存的密钥')
    return service.fetchAvailableModels(apiKey)
  })
  return () => {
    service.bindToolRouteAccount?.(null)
  }
}
