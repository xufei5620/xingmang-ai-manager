// 官方账号与当前账号之间来回切的那一段（#1070 第 3 步，从 system-service.ts 的 createSystemService 原样搬来）：
// 切回官方账号、改用当前账号时挪开或放回 Claude Code 登录留下的官方 Console Key，恢复备份以后对齐来源记号，
// 以及 Codex 跟着账号开关星芒AI技能。保存配置那一段（createSystemService 里的 saveConfig）也用这里的挪开、放回和撤回。
//
// 各簇共用的那份在 system-service-context.ts。这里只 import system-service.ts 的类型。
import path from 'node:path'
import { isRetiredProviderId, type ProviderId } from './catalog'
import {
  classifyCodexConfigProfile,
  forgetStaleGeminiUsageStatisticsRecord,
  inspectClaudeOfficialSkipsConfirmation,
  moveClaudeConsoleKeyAside,
  type NativeConfigInspection,
  type AccountSwitchWrite,
  readStoredCodexRelayModel,
  restoreClaudeConsoleKey,
  restoreClaudeOfficialCommandConfirmation,
  switchProviderToOfficialAccount,
} from './config-files'
import { errorCodeClause } from './failure-wording'
import type { ClaudeCommandConfirmationChoice, ClaudeCommandConfirmationResult } from './ipc-contract'
import { relayProviderBaseUrlMatches, type RelaySite } from './relay-sites'
import type { ConfigSavePayload } from './system-service'
import type { ServiceContext } from './system-service-context'
import type { ToolConfigOwnership } from './tool-config-ownership'
import { uiPageNames } from './ui-page-names'
import { syncCodexImagegenForAccount } from './codex-builtin-imagegen'
import { adoptRestoredXingmangAiSkillOff, syncXingmangAiSkillCodexAvailability } from './xingmang-ai-skill'

/** 恢复一份工具配置备份要做的几步，见 restoreConfigBackup。 */
export interface RestoreConfigBackupInput<T extends { provider: ProviderId }> {
  /** 真正把备份写回磁盘的那一步（ConfigBackupStore.restore）。 */
  restore: () => T | Promise<T>
  isAccountKey: (apiKey: string) => boolean
  /** 换号失败才有。原来的归属能和恢复的配置核上，不能当成用户手动导入。 */
  restorePreviousOwnership?: () => Promise<void>
  /** 客户在「备份迁移」里亲手点的恢复（不是切换失败的回滚）。 */
  fromBackupsPage?: boolean
  /** 恢复完按恢复出来的那份对齐「选了官方账号」的记号和 Claude 的官方 Key（#1080）；切换失败的回滚自己放回，不用。 */
  alignAccountSource?: boolean
  /** 配置已经恢复，登记来源、对齐记号失败不能让客户以为恢复失败：给了就交给它（记日志），没给照常抛出。 */
  onAdoptError?: (provider: ProviderId, error: unknown) => void
  onAlignError?: (provider: ProviderId, error: unknown) => void
}

/**
 * 恢复备份是用户点名的动作：恢复出来的配置不该在下一次扫描时被当成「被人改过」，
 * 也不该被自动写 Key 的流程悄悄覆盖。所以恢复后按恢复出来的那份重新登记来源：
 * Key 正是当前账号由本软件签发的那把，记成账号来源（和本软件自己写的一样）；
 * 其余一律记成手动来源（和「就用现在这份」同一个意思，以后不提示、不自动改写）。
 * 返回 null = 不用登记：没有 Key 时来源本来就读成未配置 / 未知，已经对得上的记录
 * 也不必重写。
 */
export function planRestoredConfigOwnership(input: {
  current: ToolConfigOwnership
  hasApiKey: boolean
  matchesRelay: boolean
  owner: string | null
  isAccountKey: boolean
}): 'account' | 'manual' | null {
  if (!input.hasApiKey) return null
  if (input.current === 'account' || input.current === 'manual') return null
  return input.owner && input.matchesRelay && input.isAccountKey ? 'account' : 'manual'
}

/**
 * 备份页恢复出来的这份配置是哪一边的（#1080），「选了官方账号」的记号和 Claude 的官方 Key
 * 照它对齐。只认两种看得准的，口径跟首页 sourceFor 对得上，只是更保守：
 * - 'account'：地址是当前账号所在的站，带着 Key。
 * - 'official'：官方登录的样子。Codex 是 ChatGPT 登录、没有接到别的连接上；其余工具什么 Key 和
 *   地址都没写。Grok 的 config.toml 装好就有，还要真有一份 Grok 登录才算。
 * 别家中转、半截的（ChatGPT 令牌配着中转地址）、工具自己都读不了的，返回 null，一样都不动。
 */
export function restoredAccountSide(
  provider: ProviderId,
  restored: Pick<NativeConfigInspection, 'exists' | 'hasApiKey' | 'matchesRelay' | 'actualBaseUrl'
    | 'codexAuthMode' | 'configBroken' | 'codexAuthBroken' | 'grokLoginMode'>,
): 'account' | 'official' | null {
  if (isRetiredProviderId(provider)) return null
  if (restored.configBroken === true || restored.codexAuthBroken === true) return null
  if (provider === 'codex' && restored.codexAuthMode === 'chatgpt') return restored.actualBaseUrl ? null : 'official'
  if (restored.hasApiKey && restored.matchesRelay) return 'account'
  if (!restored.exists || restored.hasApiKey || restored.actualBaseUrl) return null
  if (provider === 'grok' && !restored.grokLoginMode) return null
  return 'official'
}

/**
 * 切回官方账号前，配置接着的是不是当前账号这个站（哪条线路都算），是的话交出那时的型号记下来（0.2.24 深查
 * 「反复切换」N5）。别家中转、已经是官方的（重置官方配置）返回 null：那不是客户在当前账号上选的型号。
 */
export function relayModelBeforeOfficialSwitch(
  provider: ProviderId,
  current: Pick<NativeConfigInspection, 'actualBaseUrl' | 'model'>,
  site: Pick<RelaySite, 'providerBaseUrls'>,
): string | null {
  const model = current.model.trim()
  if (!model || !current.actualBaseUrl) return null
  return relayProviderBaseUrlMatches(provider, current.actualBaseUrl, site.providerBaseUrls[provider]) ? model : null
}

export function createOfficialCredentialService(context: ServiceContext) {
  const {
    store, serviceOptions, providerRoots, runtimeLog, configOwnership, serializeConfigWrite, providerRelaySite,
    inspectNativeProviderConfig, credentialFailureReason, notifyRemoteCodexConfigChanged,
  } = context

  function officialKeyRestoreFailedMessage(error: unknown): string {
    return `Claude Code 原有的官方密钥未能放回原处。请关闭 Claude Code 后再次${uiPageNames().switchToOfficial}；如仍失败，请联系客服${errorCodeClause(error)}。`
  }

  // serializeConfigWrite 不可重入，排在队里再排一次就自己等自己：restoreConfigBackup 已经排上了，里面几步传 alreadyLocked。
  function runConfigWrite<T>(alreadyLocked: boolean | undefined, operation: () => Promise<T>): Promise<T> {
    return alreadyLocked ? operation() : serializeConfigWrite(operation)
  }

  /** 配置写入失败后撤回刚才对官方 Key 的挪动；撤不回来要让用户知道，不能只报配置那一半。 */
  function withCredentialUndo(error: unknown, undo: () => unknown, leftover: string): unknown {
    try {
      undo()
      return error
    } catch {
      // undo 自己已经记了带原因的日志，这里只告诉用户现在是什么状态。
      const message = error instanceof Error ? error.message : String(error)
      return new Error(`${message}（${leftover}）`)
    }
  }

  /**
   * Console 登录留下的 primaryApiKey 会以 x-api-key 跟着每个请求出去，中转拿它
   * 覆盖掉当前账号的 Key（config-files.ts 顶部那段）。挪不开就抛错，由调用方放弃
   * 这次写入：配置写成当前账号而 Key 还在，打开工具就是 401。返回是否真的挪了一把。
   */
  function moveOfficialCredentialsAside(): boolean {
    try {
      const moved = moveClaudeConsoleKeyAside(providerRoots)
      if (moved) runtimeLog?.log('info', 'config', 'official-credentials.moved', 'Claude Code 的官方 Console Key 已挪到一边，切回官方账号时放回', { provider: 'claude' })
      return moved
    } catch (error) {
      const reason = credentialFailureReason(error)
      runtimeLog?.log('warn', 'config', 'official-credentials.move-failed', 'Claude Code 的官方 Console Key 没能挪开，本次配置没有写入', { provider: 'claude', reason })
      // 原话已经记进上面那条日志，上屏只说结果和下一步（#1100 第1条）。
      throw new Error(`Claude Code 原登录留下的官方密钥未能移开，配置未改动。请关闭 Claude Code 后重试；如仍失败，请联系客服${errorCodeClause(error)}。`, { cause: error })
    }
  }

  /** 放回挪开的官方 Key；失败抛错，回滚方据此知道恢复不完整。返回是否改动了文件。 */
  function restoreOfficialCredentialsNow(): boolean {
    try {
      return restoreClaudeConsoleKey(providerRoots)
    } catch (error) {
      const reason = credentialFailureReason(error)
      runtimeLog?.log('warn', 'config', 'official-credentials.restore-failed', 'Claude Code 的官方 Console Key 没能放回原处', { provider: 'claude', reason })
      throw new Error(officialKeyRestoreFailedMessage(error), { cause: error })
    }
  }

  async function restoreOfficialCredentials(provider: ProviderId): Promise<void> {
    if (provider !== 'claude') return
    await serializeConfigWrite(async () => { restoreOfficialCredentialsNow() })
  }

  async function setOfficialSourcePreference(provider: ProviderId, official: boolean, mode: 'sync' | 'restore' = 'sync'): Promise<void> {
    await serializeConfigWrite(async () => {
      await store.setOfficialProvider(provider, official)
      // 回退已经还原了原件。再同步一次会重写刚恢复的配置，甚至重建原来不存在的文件。
      if (provider === 'codex' && mode === 'sync') await applyXingmangAiSkillForCodexAccount(official)
      await notifyRemoteCodexConfigChanged(provider)
    })
  }

  async function adoptRestoredConfig(
    provider: ProviderId,
    isAccountKey: (apiKey: string) => boolean,
    options: { fromBackupsPage?: boolean, alreadyLocked?: boolean } = {},
  ): Promise<void> {
    await runConfigWrite(options.alreadyLocked, async () => {
      // 恢复出来的 settings.json 不一定还带着星芒写的统计开关（#834 F03），对不上就作废那笔记录。
      // 放在登记来源前面：那一步失败时这里也要做完。
      if (provider === 'gemini') {
        try {
          forgetStaleGeminiUsageStatisticsRecord(providerRoots)
        } catch (error) {
          runtimeLog?.log('warn', 'config', 'gemini.statistics-record.forget-failed', 'Gemini CLI 恢复备份后没能作废星芒写过的统计开关记录', {
            reason: credentialFailureReason(error),
          })
        }
      }
      // 星芒AI技能的记录也不跟着备份恢复：备份页恢复出来的星芒配置里技能关着，是客户自己关的
      // （#834 F07），改用当前账号时不能打开。同样放在登记来源前面。
      if (provider === 'codex' && options.fromBackupsPage) {
        try {
          const current = inspectNativeProviderConfig('codex')
          const siteBaseUrl = providerRelaySite('codex', current).providerBaseUrls.codex
          await adoptRestoredXingmangAiSkillOff({
            userHome: providerRoots.userHome,
            officialCodex: (store.read().officialProviders ?? []).includes('codex'),
            configPath: path.join(providerRoots.codexHome, 'config.toml'),
            isXingmangConfig: (config) => classifyCodexConfigProfile(config, siteBaseUrl) === 'relay',
          })
        } catch (error) {
          runtimeLog?.log('warn', 'config', 'codex.skill-record.adopt-failed', 'Codex 恢复备份后没能记下星芒AI技能是客户自己关的', {
            reason: credentialFailureReason(error),
          })
        }
      }
      const owner = serviceOptions.getExternalClientAccountId?.() ?? null
      const restored = inspectNativeProviderConfig(provider)
      const source = planRestoredConfigOwnership({
        current: configOwnership.read(provider, restored, owner),
        hasApiKey: restored.hasApiKey,
        matchesRelay: restored.matchesRelay,
        owner,
        isAccountKey: restored.hasApiKey && isAccountKey(restored.apiKey),
      })
      if (source) await configOwnership.write(provider, restored, source, owner)
      await notifyRemoteCodexConfigChanged(provider)
    })
  }

  async function alignRestoredAccountSource(
    provider: ProviderId,
    options: { alreadyLocked?: boolean } = {},
  ): Promise<void> {
    await runConfigWrite(options.alreadyLocked, async () => {
      const side = restoredAccountSide(provider, inspectNativeProviderConfig(provider))
      if (!side) return
      const official = side === 'official'
      // 和 saveConfig / switchToOfficialAccount 一样：接中转的挪开官方 Console Key（不挪它会顶掉中转的 Key，
      // 一用就是无效令牌），官方的放回来。配置已经是恢复出来的那份了，挪不动也照样往下对齐记号。
      let credentialFailure: unknown = null
      if (provider === 'claude') {
        try {
          const changed = official ? restoreClaudeConsoleKey(providerRoots) : moveClaudeConsoleKeyAside(providerRoots)
          if (changed) {
            runtimeLog?.log('info', 'config', official ? 'official-credentials.restored' : 'official-credentials.moved',
              official ? '恢复的是官方账号的配置，Claude Code 的官方 Console Key 已放回' : '恢复的是当前账号的配置，Claude Code 的官方 Console Key 已挪到一边，切回官方账号时放回',
              { provider })
          }
        } catch (error) {
          credentialFailure = error
          runtimeLog?.log('warn', 'config', official ? 'official-credentials.restore-failed' : 'official-credentials.move-failed',
            official ? '恢复备份后 Claude Code 的官方 Console Key 没能放回原处' : '恢复备份后 Claude Code 的官方 Console Key 没能挪开',
            { provider, reason: credentialFailureReason(error) })
        }
      }
      if ((store.read().officialProviders ?? []).includes(provider) !== official) {
        await store.setOfficialProvider(provider, official)
        if (provider === 'codex') await applyXingmangAiSkillForCodexAccount(official)
      }
      if (credentialFailure) {
        // 「无效令牌」留着：account-cli-provisioner.ts 的 isCredentialFailure 认它。
        throw new Error(official
          ? officialKeyRestoreFailedMessage(credentialFailure)
          : `Claude Code 原登录留下的官方密钥未能移开，现在打开将提示无效令牌。请关闭 Claude Code 后再次点击「改用当前账号」；如仍失败，请联系客服${errorCodeClause(credentialFailure)}。`,
        { cause: credentialFailure })
      }
    })
  }

  async function switchToOfficialAccount(provider: ProviderId, mode: ConfigSavePayload['mode'] = 'merge', switchWrite?: AccountSwitchWrite) {
    return serializeConfigWrite(async () => {
      // 排队时原件可能已修好。先核对，再动官方凭据或重建配置。
      switchWrite?.assertOriginal()
      const current = inspectNativeProviderConfig(provider)
      const activeSite = providerRelaySite(provider, current, true)
      const relayModel = relayModelBeforeOfficialSwitch(provider, current, activeSite)
      // 与 saveConfig 对称：先放回官方 Key，放不回就不切；切换失败再把 Key 挪开。
      const restoredConsoleKey = provider === 'claude' && restoreOfficialCredentialsNow()
      let result: ReturnType<typeof switchProviderToOfficialAccount>
      try {
        result = switchProviderToOfficialAccount(provider, providerRoots, switchWrite, activeSite.providerBaseUrls, mode)
      } catch (error) {
        if (restoredConsoleKey) throw withCredentialUndo(error, moveOfficialCredentialsAside, '原登录留下的官方密钥已放回，可能与当前账号的密钥冲突，请再次切换')
        throw error
      }
      await store.setOfficialProvider(provider, true)
      if (relayModel) await rememberRelayModel(provider, relayModel)
      if (provider === 'codex') await applyXingmangAiSkillForCodexAccount(true, switchWrite)
      await notifyRemoteCodexConfigChanged(provider)
      return result
    })
  }

  /**
   * 切回官方账号以后要不要问客户「要不要让官方 Claude Code 先问再执行？」（Fable 复查第一轮 3）：Claude Code 还是
   * 「不逐条确认就执行」，而且这台电脑上还没问过。只问一次，点哪个都算问过。读不出来当不用问。
   */
  function claudeCommandConfirmationQuestionPending(): boolean {
    if (store.read().claudeCommandConfirmationAnswered === true) return false
    return inspectClaudeOfficialSkipsConfirmation(providerRoots)
  }

  /**
   * 客户在那一问里的回答。ask = 「改回先问我」：真要改 settings.json 才先 backup，再只撤那两项；配置这会儿又接着别的地址
   * 就抛错不改，也不记问过。keep = 「保持现在这样」，什么都不改。改完（或 keep）记下问过了，以后切回官方不再问；记不下
   * 只是以后可能再问一次，不把已经改好的说成失败。
   */
  async function answerClaudeCommandConfirmation(choice: ClaudeCommandConfirmationChoice, backup?: () => void): Promise<ClaudeCommandConfirmationResult> {
    return serializeConfigWrite(async () => {
      const changed = choice === 'ask' && restoreClaudeOfficialCommandConfirmation(providerRoots, backup).outcome === 'written'
      runtimeLog?.log('info', 'config', 'claude.command-confirmation-answered', choice === 'ask'
        ? '客户选了让官方 Claude Code 先问再执行'
        : '客户选了官方 Claude Code 保持不逐条确认就执行', { choice, changed })
      try {
        await store.update({ version: 2, claudeCommandConfirmationAnswered: true })
      } catch (error) {
        runtimeLog?.log('warn', 'config', 'claude.command-confirmation-unsaved', '没能记下已经问过「先问再执行」，下次切回官方账号可能再问一次', {
          reason: credentialFailureReason(error),
        })
      }
      return { choice, changed }
    })
  }

  // 配置已经切过去了：记不下只是以后切回来要重挑型号，不能为它把这次切换说成失败（失败会整份回滚）。
  async function rememberRelayModel(provider: ProviderId, model: string): Promise<void> {
    try {
      await store.update({ version: 2, relayModelsBeforeOfficial: { [provider]: model } })
    } catch (error) {
      runtimeLog?.log('warn', 'config', 'official-switch.relay-model-unsaved', '已切回官方账号，但没记下原来选的型号，下次改用当前账号时会重新挑', {
        provider, reason: credentialFailureReason(error),
      })
    }
  }

  /**
   * 恢复一份工具配置备份（「备份迁移」里点的恢复、切换账号失败的回滚）：写回磁盘、登记来源、对齐官方记号三步
   * 在保存配置那一队里一次做完。以前写回磁盘那一步不排队、后两步各排各的，后台线路跟随、开机补设置、画图工具登记
   * 能插在恢复中间或几步之间改同一份配置：恢复出来的又被改掉，或者来源按改过的那份登记。
   */
  async function restoreConfigBackup<T extends { provider: ProviderId }>(
    input: RestoreConfigBackupInput<T>,
  ): Promise<T> {
    return serializeConfigWrite(async () => {
      // 自动回滚时不能把切换中途的值记成基线。手动还原要等前一个排队的写入完成再看。
      const recordChange = input.fromBackupsPage ? context.captureMacCodexSettings() : undefined
      const result = await input.restore()
      if (result.provider === 'codex') recordChange?.()
      if (input.restorePreviousOwnership) {
        await input.restorePreviousOwnership()
        await notifyRemoteCodexConfigChanged(result.provider)
        return result
      }
      try {
        await adoptRestoredConfig(
          result.provider,
          input.isAccountKey,
          { fromBackupsPage: input.fromBackupsPage, alreadyLocked: true },
        )
      } catch (error) {
        if (!input.onAdoptError) throw error
        input.onAdoptError(result.provider, error)
      }
      if (input.alignAccountSource) {
        try {
          await alignRestoredAccountSource(result.provider, { alreadyLocked: true })
        } catch (error) {
          if (!input.onAlignError) throw error
          input.onAlignError(result.provider, error)
        }
      }
      return result
    })
  }

  /**
   * 「改用当前账号」时配置里已经没有当前账号那份了（切回过官方），拿哪个当原来的型号：切回官方前记下的；
   * 没记过的 Codex 再看星芒存的那份当前账号配置。都没有是 null，照旧挑默认。
   */
  function relayModelBeforeOfficial(provider: ProviderId): string | null {
    const remembered = store.read().relayModelsBeforeOfficial?.[provider]
    if (remembered) return remembered
    if (provider !== 'codex') return null
    try {
      return readStoredCodexRelayModel(providerRoots)
    } catch {
      return null
    }
  }

  async function applyXingmangAiSkillForCodexAccount(official: boolean, switchWrite?: AccountSwitchWrite): Promise<void> {
    try {
      await syncXingmangAiSkillCodexAvailability({
        userHome: providerRoots.userHome,
        officialCodex: official,
        configPath: path.join(providerRoots.codexHome, 'config.toml'),
        switchWrite,
      })
    } catch {
      // Account switch already committed. Skill toggle is best-effort so a
      // locked or unreadable config.toml cannot roll back the user's choice.
    }
    try {
      // 切到当前账号时关掉 Codex 自带的 imagegen；切到官方账号时切换那一步已经把它打开了。
      await syncCodexImagegenForAccount({ codexHome: providerRoots.codexHome, officialCodex: official, switchWrite })
    } catch {
      // Same as above: best-effort after a committed switch.
    }
  }

  return {
    restoreOfficialCredentialsNow, moveOfficialCredentialsAside, withCredentialUndo, applyXingmangAiSkillForCodexAccount, switchToOfficialAccount, relayModelBeforeOfficial,
    adoptRestoredConfig, setOfficialSourcePreference, alignRestoredAccountSource, restoreConfigBackup, restoreOfficialCredentials, claudeCommandConfirmationQuestionPending, answerClaudeCommandConfirmation,
  }
}
