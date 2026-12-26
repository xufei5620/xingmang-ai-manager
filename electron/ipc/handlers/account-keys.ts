// 主窗口业务通道的处理器：账号密钥的列出、新建、修改、撤销、启用、复制，签发并写进工具，写配置时可选的密钥。
// #1070 第 7 步从 ipc.ts 原样搬来：按域一个文件，ipc.ts 只管组装，各域共用的东西在 context.ts。
import { isActiveProviderId, isRetiredProviderId, type ProviderId } from '../../catalog'
import { accountKeyListTooLongMessage, findAccountKeyById, searchAccountKeys } from '../../account-key-quota'
import { ManagedKeyReplacementUnreadableError, managedKeyReplacementUnreadableRevokeMessage } from '../../managed-key-replacement-store'
import { configureManagedClis, syncManagedCliKeySummary } from '../../account-cli-provisioner'
import { resolveAccountKeyOptions } from '../../account-key-options'
import { loadAccountGroupHints, loadManagedCliGroups } from '../../managed-cli-groups'
import {
  XINGMANG_IMAGE_MCP_NO_NODE_WARNING,
  describeImageMcpWarnings,
  describeXingmangAiSkillStaleCopy,
  isXingmangAiSkillSessionChangedError,
  restoreSwitchedImageSkill,
  syncXingmangAiSkill,
  updateStaleXingmangAiSkillCopies,
  xingmangAiSkillStaleFingerprint,
} from '../../xingmang-ai-skill'
import type { XingmangAiSkillStaleCopy, XingmangAiSkillUpdateResult } from '../../xingmang-ai-skill'
import type { AccountImageSkillUpdateResult, AccountKey, AccountKeysPage } from '../../ipc-contract'
import {
  parseAccountKeyCliConfigurationInput,
  parseAccountKeyCreateInput,
  parseAccountKeysQuery,
  parseAccountKeyUpdateInput,
  parseAccountRevokeKeyId,
  parseManagedCliConfigurationInput,
} from '../parsers/account-keys'
import type { IpcHandlerContext } from './context'

/** 文件被占着时的几种原话：safe-local-data 重试用尽的那句，和系统直接报的三个错误码。 */
const imageSkillBusyPattern = /占用|\bEBUSY\b|\bEPERM\b|\bEACCES\b/

/** 没跟上这一版的那几份交给首页的标记；算不出来就当没有，原因已经在日志里。 */
export function staleImageSkillMark(bundledRoot: string, copies: readonly XingmangAiSkillStaleCopy[]): { imageSkillStale: string } | null {
  if (!copies.length) return null
  try {
    return { imageSkillStale: xingmangAiSkillStaleFingerprint(bundledRoot, copies) }
  } catch {
    return null
  }
}

/**
 * 「更新」点完交给界面的结果：还有没跟上的就算没成。原话（带着本机路径）已经进了运行日志，交给界面的只有
 * 「是不是文件被占着」这一项，界面按它挑固定的一句。
 */
export function describeImageSkillUpdate(result: XingmangAiSkillUpdateResult): AccountImageSkillUpdateResult {
  if (!result.remaining.length) return { updated: true }
  return result.warnings.some((warning) => imageSkillBusyPattern.test(warning)) ? { updated: false, busy: true } : { updated: false }
}

export function registerAccountKeyHandlers(ctx: IpcHandlerContext): () => void {
  const {
    options, registerTrustedHandler, service, accountService, sensitiveClipboard, invalidateAccountKeyCaches,
    keyReplacements, replacementSlot, logManagedCliFailures, automaticProvisioning, explicitProvisioning,
    backupBeforeReset, assertAccountSessionUser, revealAccountKeySecret,
    noteKeyRevoked, assertKeyNotRevoked,
  } = ctx
  const setup = service.accountToolSetup
  // 撤销前先认出这是不是某个工具在用、又设了上限或到期时间的 Key。读不到就先不撤：
  // 撤完再想知道新 Key 该照抄什么已经无从查起。
  const limitedManagedKey = async (userId: number, keyId: number): Promise<{ provider: ProviderId; key: AccountKey } | null> => {
    if (!options.managedCliKeys || options.previewOnboarding) return null
    // 本机记录读坏了（#475）：分不清这是不是哪个工具在用的 Key，不能当成「不是」。
    const cachedEntries = await options.managedCliKeys.read(userId).catch(() => null)
    const cached = cachedEntries?.find((entry) => entry.id === keyId)
    if (cachedEntries && !cached) return null
    let key: AccountKey | null
    try {
      key = await findAccountKeyById((query) => accountService.listKeys(query), keyId)
    } catch (error) {
      if (error instanceof Error && error.message === accountKeyListTooLongMessage) throw error
      throw new Error('未能获取该密钥的额度设置，暂未撤销。请稍后重试。')
    }
    // 记录读坏时，只有不限额、不到期的 Key 撤了也没有限制可丢，照常撤；设了限制的
    // 不知道该记到哪个工具名下，撤了换新就会变成不限额，先停下。
    if (!cached) {
      if (key && key.unlimitedQuota && !key.expiredAt) return null
      throw new Error('未能读取本机记录的工具密钥，无法确认该密钥是否正被工具使用，暂未撤销。请重新打开软件后重试。')
    }
    // 本机记着这是某个工具在用的 Key，列表里却找不到：分不清它有没有上限，按不限额
    // 撤了再换新，就等于悄悄放开了上限。停下，不撤。
    if (!key) throw new Error('账号的密钥列表中未找到该密钥，暂未撤销。请刷新密钥列表后重试。')
    if (key.unlimitedQuota && !key.expiredAt) return null
    return { provider: cached.provider, key }
  }
  async function syncManagedCliKeys() {
    ctx.switchedSkillAccount = undefined
    await options.startupQuiet?.whenOver()
    const summary = await syncManagedCliKeySummary(automaticProvisioning, options.managedCliKeys)
    if (!options.xingmangAiSkill) return summary
    try {
      const skill = await syncXingmangAiSkill({
        // 跟上面工具那一轮同一层包装：撤销后待补的额度设置照抄，读不到记录就停下，不另签一把不限额的 Codex Key。
        accountService: automaticProvisioning,
        bundledRoot: options.xingmangAiSkill.bundledRoot,
        userHome: options.xingmangAiSkill.userHome,
        // The expected endpoint comes from the active main-process route, not
        // the editable native URL or a preference awaiting an app restart.
        baseUrl: new URL(service.getConfig(false).providers.codex.baseUrl).origin,
        officialCodex: (service.readStoredConfig().officialProviders ?? []).includes('codex'),
        serializeConfigWrite: service.serializeToolConfigWrite,
        syncImageMcp: options.xingmangAiSkill.syncImageMcp,
        resolveScriptNode: options.xingmangAiSkill.resolveScriptNode,
        clientVersion: options.xingmangAiSkill.clientVersion,
        fetchAvailableModels: (apiKey) => service.fetchAvailableModels(apiKey),
        loadAccountGroupHints: () => loadAccountGroupHints(automaticProvisioning),
        // 服务端挑出来的正好是这台电脑已经知道明文的那把，就不再取一次（取明文跟登录共用按 IP 的限流）。
        keyStore: options.managedCliKeys,
      })
      for (const warning of skill.directoryWarnings ?? []) {
        options.runtimeLog.log('warn', 'account', 'xingmang-ai-skill.sync', warning)
      }
      // 客户改过、没自动换成新版的那几份（A3）：客服看日志就知道这台电脑上的画图技能为什么还是旧的。
      for (const copy of skill.staleCopies ?? []) {
        options.runtimeLog.log('warn', 'account', 'xingmang-ai-skill.stale', describeXingmangAiSkillStaleCopy(copy, options.xingmangAiSkill.userHome))
      }
      // 同一件事交给首页一句带「更新」的提示：自动的那一轮不动客户改过的文件，要换得他自己点。
      const stale = staleImageSkillMark(options.xingmangAiSkill.bundledRoot, skill.staleCopies ?? [])
      // 技能写进去了、画图工具却没登记上，以前只进日志：客户说「画一张」AI 不会，首页一个字没有。
      // 这里换成一句人话交给首页，那张提示自带「重新同步」，点了就整轮再登记一次。
      const imageMcpWarning = describeImageMcpWarnings(skill.imageMcpWarnings ?? [])
      // 缺 Node.js 的那句要不要上首页，渲染层跟着运行环境卡对 Node.js 的说法定，这里只把原因带过去。
      const imageMcpNeedsNode = (skill.imageMcpWarnings ?? []).includes(XINGMANG_IMAGE_MCP_NO_NODE_WARNING)
      if (skill.ready) {
        // 这一次才登记上的那几家：只有名字，首页说一句「已安装至…」，客户才知道要重新打开它（A4）。
        const installed = skill.imageMcpRegistered?.length ? { imageToolInstalled: skill.imageMcpRegistered } : null
        if (!imageMcpWarning) return stale || installed ? { ...summary, ...stale, ...installed } : summary
        return { ...summary, ...stale, ...installed, imageMcpWarning, ...(imageMcpNeedsNode ? { imageMcpNeedsNode } : {}) }
      }
      // 账号在站上没有能出图的分组（历史账号）：技能里写的是「暂不支持」，客户在 AI 工具里叫它画图时由脚本说。
      // 这不是没做成的事，首页不提，只进日志。
      if (skill.unsupported) {
        options.runtimeLog.log('info', 'account', 'xingmang-ai-skill.sync', '当前账号没有能出图的分组，画图技能写成暂不支持')
        return stale ? { ...summary, ...stale } : summary
      }
      const imageSkillWarning = skill.reason || '星芒AI 生图密钥未完成初始化'
      options.runtimeLog.log('warn', 'account', 'xingmang-ai-skill.sync', imageSkillWarning)
      return { ...summary, ...stale, imageSkillWarning }
    } catch (error) {
      if (isXingmangAiSkillSessionChangedError(error)) throw error
      const imageSkillWarning = error instanceof Error ? error.message : '星芒AI Skill 同步失败'
      options.runtimeLog.log('warn', 'account', 'xingmang-ai-skill.sync', imageSkillWarning)
      return { ...summary, imageSkillWarning }
    }
  }
  registerTrustedHandler('account:sync-managed-cli-keys', () => syncManagedCliKeys())
  // 首页「画图技能为旧版本」那句的「更新」（「星芒画图 skill 优化需求」A3）。不带参数：换哪几份、换成什么，都由主进程
  // 照这一版随包的文件定，界面给不了路径也给不了内容。客户改过的那份先另存成同名加 .bak 再换，存不成就不换。
  registerTrustedHandler('account:update-image-skill', async () => {
    if (!options.xingmangAiSkill || options.previewOnboarding) return { updated: false }
    const result = await updateStaleXingmangAiSkillCopies(options.xingmangAiSkill.bundledRoot, options.xingmangAiSkill.userHome)
    for (const warning of result.warnings) options.runtimeLog.log('warn', 'account', 'xingmang-ai-skill.update', warning)
    options.runtimeLog.log('info', 'account', 'xingmang-ai-skill.update', `画图技能按客户的要求更新：处理了 ${result.updated} 份，还剩 ${result.remaining.length} 份没跟上`)
    return describeImageSkillUpdate(result)
  })
  registerTrustedHandler('account:configure-managed-clis', (_event, input: unknown) => {
    const parsed = parseManagedCliConfigurationInput(input)
    const switched = parsed.intent === 'explicit' && (!parsed.mode || parsed.mode === 'merge') ? ctx.switchedSkillAccount : undefined
    const configure = () => configureManagedClis(
      parsed.intent === 'explicit' ? explicitProvisioning : automaticProvisioning,
      service,
      parsed.providers,
      parsed.preferredModels,
      options.previewOnboarding,
      options.managedCliKeys,
      parsed.mode,
      parsed.intent,
      parsed.keepKeys,
      parsed.confirmExpiredReplacement,
    ).then(async (outcome) => {
      logManagedCliFailures(outcome)
      const skill = options.xingmangAiSkill
      const keyStore = options.managedCliKeys
      if (switched && skill && keyStore && outcome.configured.includes(parsed.providers[0])) {
        const current = () => ctx.switchedSkillAccount === switched && ctx.currentBackupAccountId() === switched.identity
        if (!current()) return outcome
        try {
          const restored = await restoreSwitchedImageSkill({
            siteId: switched.siteId, userId: switched.userId, userHome: skill.userHome, clientVersion: skill.clientVersion,
            baseUrl: new URL(service.getConfig(false).providers.codex.baseUrl).origin,
            keyStore, current, assertKeyNotRevoked,
            matchesWrittenCodex: parsed.providers[0] === 'codex' ? (key) => service.revealApiKey('codex', false) === key : undefined,
          })
          if (restored && current()) ctx.switchedSkillAccount = undefined
        } catch {
          options.runtimeLog.log('warn', 'account', 'xingmang-ai-skill.restore', '切换账号后未能恢复画图技能，已保留工具的配置。')
        }
      }
      return outcome
    })
    // 「立即修复」（repair）也是先备份再动手，跟重置一样。
    if (parsed.mode !== 'reset' && parsed.mode !== 'repair') return configure()
    return (async () => {
      for (const provider of parsed.providers) await backupBeforeReset(provider)
      return configure()
    })()
  })
  // Marks the keys a tool on this machine is using right now, so the keys page
  // can warn before revoking one and put a fresh key back afterwards. "Using"
  // means the key this app issued for that tool AND the tool's config still
  // holds exactly it: a cached key the user has since replaced is not in use.
  // Only the provider id crosses IPC, never the secret (I3). A display hint:
  // any failure degrades to the unmarked list, the pre-existing behavior.
  const markKeysInUse = async (page: AccountKeysPage, userId: number | undefined): Promise<AccountKeysPage> => {
    if (!userId || !options.managedCliKeys || options.previewOnboarding) return page
    const cached = await options.managedCliKeys.read(userId).catch(() => [])
    if (accountService.getSessionState().account?.userId !== userId) return page
    const inUse = new Map<number, ProviderId>()
    for (const entry of cached) {
      // 下线工具不再算星芒管的，它那把 Key 在密钥页上不标「在用」，也就不读它的配置。
      if (isRetiredProviderId(entry.provider)) continue
      let configured = ''
      try { configured = service.revealApiKey(entry.provider, options.previewOnboarding) } catch { continue }
      if (configured && configured === entry.key) inUse.set(entry.id, entry.provider)
    }
    if (!inUse.size) return page
    return {
      ...page,
      keys: page.keys.map((key) => {
        const managedProvider = inUse.get(key.id)
        return managedProvider ? { ...key, managedProvider } : key
      }),
    }
  }
  registerTrustedHandler('account:list-keys', (_event, input: unknown) => {
    const { keyword, ...query } = parseAccountKeysQuery(input)
    const userId = accountService.getSessionState().account?.userId
    const listed = keyword
      ? searchAccountKeys((pageQuery) => accountService.listKeys(pageQuery), keyword, query.page ?? 1, query.pageSize ?? 20)
      : accountService.listKeys(query)
    return listed.then((page) => markKeysInUse(page, userId))
  })
  registerTrustedHandler('account:list-groups', () => accountService.listUsableGroups())
  registerTrustedHandler('account:revoke-key', async (_event, id: unknown) => {
    const keyId = parseAccountRevokeKeyId(id)
    const userId = accountService.getSessionState().account?.userId
    const limited = userId ? await limitedManagedKey(userId, keyId) : null
    // 撤完缓存就清了，先记下是哪个工具在用。
    const inUse = userId && setup?.active && options.managedCliKeys
      ? (await options.managedCliKeys.read(userId).catch(() => [])).find((entry) => entry.id === keyId)?.provider : undefined
    // 先落盘再撤销：撤销成功后软件随时可能被关，换新那一步要能在下次打开时照着签。
    const slot = userId && limited ? replacementSlot(userId, limited.provider) : null
    if (slot && limited) {
      const { remainQuota, unlimitedQuota, expiredAt } = limited.key
      try {
        await keyReplacements.set(slot, { remainQuota, unlimitedQuota, expiredAt })
      } catch (error) {
        // 记录读坏了，稍后再试也没用：要先让用户亲手「重新写入密钥」清掉它（见
        // provisioningAccountService 的 explicit 分支）。
        if (error instanceof ManagedKeyReplacementUnreadableError) throw new Error(managedKeyReplacementUnreadableRevokeMessage)
        throw new Error('未能保存该密钥的额度设置，暂未撤销。请稍后重试。')
      }
    }
    try {
      await accountService.revokeKey(keyId)
    } catch (error) {
      // 撤销报错不等于没撤成：服务端可能撤了、只是回话丢了（#475）。只有在列表里
      // 还看得见这把 Key 时才确定没撤，删掉记下的限制；看不见或查不了就留着，
      // 换新时照抄，宁可多限一次也不悄悄放开。
      if (slot) {
        const stillThere = await findAccountKeyById((query) => accountService.listKeys(query), keyId)
          .then((key) => key !== null, () => false)
        if (stillThere) await keyReplacements.remove(slot).catch(() => undefined)
      }
      throw error
    }
    if (userId) {
      noteKeyRevoked(userId, keyId)
      await invalidateAccountKeyCaches(userId, keyId)
      if (inUse && isActiveProviderId(inUse)) setup?.keyRevoked(inUse)
    }
  })
  // 「启用」不动这把密钥的明文、名字和分组，本机记着的工具密钥照旧对得上，所以不清缓存
  // （update-key 只在改了分组或名字时清：那以后缓存里那条就不准了）。
  registerTrustedHandler('account:enable-key', async (_event, id: unknown) => {
    const keyId = parseAccountRevokeKeyId(id)
    if (!accountService.enableKey) throw new Error('当前账号暂不支持在此启用密钥')
    await accountService.enableKey(keyId)
  })
  registerTrustedHandler('account:copy-key', async (_event, id: unknown) => {
    const key = await revealAccountKeySecret(id)
    await sensitiveClipboard.write(key)
  })
  registerTrustedHandler('account:reveal-key', (_event, id: unknown) => revealAccountKeySecret(id))
  registerTrustedHandler('account:list-key-models', async (_event, id: unknown) => {
    const userId = accountService.getSessionState().account?.userId
    if (!userId) throw new Error('请先登录账号')
    const keyId = parseAccountRevokeKeyId(id)
    const apiKey = await revealAccountKeySecret(keyId, userId)
    assertAccountSessionUser(userId)
    const models = await service.fetchAvailableModels(apiKey)
    assertAccountSessionUser(userId)
    assertKeyNotRevoked(userId, keyId)
    return models
  })
  registerTrustedHandler('account:configure-cli-with-key', async (_event, input: unknown) => {
    const parsed = parseAccountKeyCliConfigurationInput(input)
    const userId = accountService.getSessionState().account?.userId
    if (!userId) throw new Error('请先登录账号')
    const apiKey = await revealAccountKeySecret(parsed.keyId, userId)
    // 取明文、查型号、备份都要等一会儿，客户可能在这中间撤销了这把（KEY-03）：每一步之后、真写之前都再看一眼。
    const assertKeyStillUsable = () => {
      assertAccountSessionUser(userId)
      assertKeyNotRevoked(userId, parsed.keyId)
    }
    assertKeyStillUsable()
    const models = await service.fetchAvailableModels(apiKey)
    assertKeyStillUsable()
    if (!models.includes(parsed.model)) throw new Error('所选密钥当前不支持该模型，请重新检测')
    if (parsed.mode === 'reset') await backupBeforeReset(parsed.provider)
    assertKeyStillUsable()
    const result = await service.saveConfig({
      provider: parsed.provider,
      apiKey,
      model: parsed.model,
      mode: parsed.mode,
    }, options.previewOnboarding, assertKeyStillUsable, { source: 'account', automatic: false })
    assertAccountSessionUser(userId)
    return result
  })
  registerTrustedHandler('account:create-key', (_event, input: unknown) => (
    accountService.createKey(parseAccountKeyCreateInput(input, accountService.getActiveSiteId?.() === 'solov-api'))
  ))
  registerTrustedHandler('account:update-key', async (_event, input: unknown) => {
    const parsed = parseAccountKeyUpdateInput(input, accountService.getActiveSiteId?.() === 'solov-api')
    const userId = accountService.getSessionState().account?.userId
    await accountService.updateKey(parsed)
    if (userId) await invalidateAccountKeyCaches(userId, parsed.id, { name: parsed.name, group: parsed.group })
  })
  registerTrustedHandler('account:get-key-options', (_event, provider: unknown) => {
    // 入参校验必须同步抛出，所以这里不把整个 handler 改成 async。
    if (!isActiveProviderId(provider)) throw new Error('未知的 CLI 类型')
    // 分组在进入 resolveAccountKeyOptions 之前读好：那里从捕获账号快照到第一次
    // 落盘读取必须保持同步，中间插一次网络等待会把账号切换的判定窗口拉宽。
    return (async () => {
      const managedCliGroups = accountService.getSessionState().authenticated
        ? await loadManagedCliGroups(automaticProvisioning)
        : null
      return resolveAccountKeyOptions({ provider, systemService: service, accountService,
        managedCliKeys: options.managedCliKeys,
        chatKeyStore: options.chatKeyStore?.read ? { read: (userId) => options.chatKeyStore!.read!(userId) } : undefined,
        managedCliGroups,
        previewOnboarding: options.previewOnboarding })
    })()
  })

  // 自动写密钥整套在主进程做（M1-04e），用的是上面同一份签发、同一份写入。撤通道以后不再写。
  function currentSetupAccount(): { scope: string } | null {
    if (options.previewOnboarding || ctx.startupGate?.pending() || options.realmAccounts?.stalledAccount()) return null
    // 正在登录、退出、切换：这时读到的还是上一个账号。
    try { options.realmAccounts?.assertReady() } catch { return null }
    const session = accountService.getSessionState()
    if (!session.authenticated || !session.account) return null
    const siteId = accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId() ?? 'solov'
    return { scope: JSON.stringify([siteId, session.account.userId, accountService.getSessionRevision?.() ?? null]) }
  }
  function currentSetupPerson(): string | null | undefined {
    const stalled = options.realmAccounts?.stalledAccount()
    if (stalled) return JSON.stringify([stalled.siteId, stalled.userId])
    if (options.previewOnboarding || ctx.startupGate?.pending()) return undefined
    try { options.realmAccounts?.assertReady() } catch { return undefined }
    const session = accountService.getSessionState()
    if (!session.authenticated || !session.account) return null
    return JSON.stringify([accountService.getActiveSiteId?.() ?? options.realmAccounts?.getSiteId() ?? 'solov', session.account.userId])
  }
  setup?.bind({
    account: currentSetupAccount,
    person: currentSetupPerson,
    async readConfig() {
      const scope = currentSetupAccount()?.scope
      const userId = accountService.getSessionState().account?.userId
      if (!scope || !userId) return { ...service.getConfig(options.previewOnboarding), ownershipPending: true }
      const keys = options.managedCliKeys ? await options.managedCliKeys.read(userId).catch(() => []) : []
      if (currentSetupAccount()?.scope !== scope) return { ...service.getConfig(options.previewOnboarding), ownershipPending: true }
      return service.getConfig(options.previewOnboarding, keys)
    },
    syncKeys: syncManagedCliKeys,
    async configure({ provider, preferredModel, confirmExpiredReplacement }, assertCurrent) {
      const outcome = await configureManagedClis(
        confirmExpiredReplacement ? explicitProvisioning : automaticProvisioning,
        {
          fetchAvailableModels: (apiKey, request) => service.fetchAvailableModels(apiKey, request),
          noteRouteFollowRestart: async (written) => { await service.noteRouteFollowRestart?.(written) },
          // 客户确认的是「换掉到期的那把」，不是「盖掉我自己的配置」：来源照旧按自动那一档核对。
          saveConfig: (payload, preview, check, ownership) => service.saveConfig(payload, preview, () => {
            assertCurrent()
            check?.()
          }, ownership ? { ...ownership, automatic: true } : ownership),
        },
        [provider],
        preferredModel ? { [provider]: preferredModel } : {},
        options.previewOnboarding,
        options.managedCliKeys,
        'merge',
        confirmExpiredReplacement ? 'explicit' : 'automatic',
        [],
        confirmExpiredReplacement === true,
      )
      logManagedCliFailures(outcome)
      return outcome
    },
    async fillTemplates(retry) {
      if (!service.fillToolTemplateDefaults) return { filled: [] }
      const context = await ctx.readBackupAccountContext()
      return service.fillToolTemplateDefaults((provider) => { options.backupStore.create(provider, 'pre-save', undefined, context) }, retry)
    },
  })
  // 恢复成败都算结束；没恢复成的那种 account() 自己会答「还没有账号」。
  const sessionSettled = () => setup?.accountChanged()
  void ctx.accountSessionReady.then(sessionSettled, sessionSettled)
  return () => setup?.bind(null)
}
