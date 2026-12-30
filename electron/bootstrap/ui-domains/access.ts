import { clipboard } from 'electron'
import { accountKeyAmount, accountKeyEnableExpiredMessage, accountKeyEnableUsedUpMessage, accountKeyQuota, resolveHistoricalKeyTotal } from '../../account-key-quota'
import { AccountKeyRevokeRefusedError, revokeAccountKey } from '../../account-key-revoke'
import { accountKeyNameMaxBytes, accountKeyNameTooLongMessage, cliCatalog, utf8Length, type ProviderId } from '../../catalog'
import { managedKeyDigest, type StoredManagedSkillKey } from '../../managed-cli-key-store'
import { createMemoryManagedKeyReplacementStore } from '../../managed-key-replacement-store'
import { isChatKeyName, type NewApiAccountKey } from '../../new-api-client'
import { KeyQuotaReadError, type RelayBackendClient } from '../../relay-backend'
import { createSensitiveClipboard } from '../../sensitive-clipboard'
import type {
  AccessDomainService,
  UiAccessChangedEvent,
  UiAccessEntry,
  UiAccessErrorCode,
  UiAccessModelScope,
} from '../../ui-bridge/core/access-contract'
import type { UiResult } from '../../ui-bridge/core/common'
import { inspectXingmangAiSkillKeyIds } from '../../xingmang-ai-skill'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

const pageSize = 100
const maximumPages = 5
const tailLength = 4
const secondsPerDay = 24 * 60 * 60

class AccessError extends Error {
  constructor(readonly code: UiAccessErrorCode, message: string, readonly retryable = false) {
    super(message)
  }
}

/** 服务端回的是掩码，取星号后面那一小段；没有星号的不当成末几位，防止把整段带出去。 */
export function readMaskedTail(masked: string): string {
  return /[*•.…]([A-Za-z0-9_-]+)$/.exec(masked)?.[1].slice(-tailLength) ?? ''
}

const scopeLabels: ReadonlyArray<readonly [RegExp, string]> = [
  [/^default$/i, '默认模型'],
  [/^auto$/i, '自动选择'],
  [/claude/i, 'Claude 模型'],
  [/gpt|codex/i, 'GPT 模型'],
  [/grok/i, 'Grok 模型'],
  [/gemini/i, 'Gemini 模型'],
]

/** 账号自己那个分组，站点写的说明就是这几个字，看不出是什么。 */
const ownGroupDescription = /^(?:user group|用户分组)$/i

/** 除了这一家的名字什么都没多说的说明。 */
const bareDescription = /^(?:default(?: group)?|auto|claude|gpt|codex|grok|gemini)$/i
/** 专做图片、视频这些的，不能写成那一家的全部模型。 */
const specialPurpose = /image|video|audio|speech|embed/i

function describeKnownScope(name: string): string | undefined {
  const matches = scopeLabels.filter(([pattern]) => pattern.test(name))
  return matches.length === 1 && !specialPurpose.test(name) ? matches[0][1] : undefined
}

/** 站点那边有中文说明就用它的，没有才按认得的名字写；说明里还写了别的、名字说不准是哪一家的，照原样。两个写出来一样时带上原名，不然分不清选的是哪个。 */
export function describeModelScopes(groups: ReadonlyArray<{ name: string; description: string }>): UiAccessModelScope[] {
  const labels = groups.map(({ name, description }) => {
    const own = ownGroupDescription.test(description.trim())
    const written = own ? '' : description.trim()
    const chinese = [written, name].find((text) => /\p{Script=Han}/u.test(text))
    const bare = !written || written === name || bareDescription.test(written)
    return chinese ?? (bare ? describeKnownScope(name) : undefined) ?? (own ? '默认模型' : written || name)
  })
  return groups.map(({ name }, index) => {
    const label = labels[index]
    const repeated = label !== name && labels.filter((other) => other === label).length > 1
    return { scopeId: name, label: repeated ? `${label}（${name}）` : label }
  })
}

function accessStatus(entry: NewApiAccountKey, now: number): UiAccessEntry['status'] {
  // 停用的也可能到期或超额。补足额度、延长有效期后若状态仍未恢复，保留手动启用的入口。
  if (entry.expiredAt && Date.parse(entry.expiredAt) <= now) return 'expired'
  if (!entry.unlimitedQuota && entry.remainQuota <= 0) return 'exhausted'
  return entry.status === 1 ? 'enabled' : 'disabled'
}

export function toAccessEntry(entry: NewApiAccountKey, quotaPerUnit: number | null, now = Date.now()): UiAccessEntry {
  return {
    entryId: String(entry.id),
    name: entry.name,
    tail: readMaskedTail(entry.maskedKey),
    usedAmount: quotaPerUnit === null ? null : accountKeyAmount(entry.usedQuota, quotaPerUnit),
    remainingAmount: entry.unlimitedQuota || quotaPerUnit === null ? null : accountKeyAmount(entry.remainQuota, quotaPerUnit),
    unlimited: entry.unlimitedQuota,
    status: accessStatus(entry, now),
    createdAt: entry.createdAt,
    expiresAt: entry.expiredAt,
  }
}

/** 下线的 Gemini 命令行那一把，现在是 Antigravity 在用。 */
const toolNames: Readonly<Record<ProviderId, string>> = {
  claude: cliCatalog.claude.name,
  codex: 'Codex',
  gemini: 'Antigravity',
  grok: 'Grok',
}

/** 不把缓存中的任意字符串带到界面，尤其是分组和密钥原文。 */
function chatConsumer(group: string): string {
  if (/video|视频/i.test(group)) return '画布（视频模型）'
  if (/image|图片|绘图|生图/i.test(group)) return '画布（图片模型）'
  if (/deepseek/i.test(group)) return '首页对话（DeepSeek 模型）'
  const label = describeKnownScope(group)
  return label ? `首页对话（${label}）` : 'AI 对话与画布'
}

function skillKeyUsage({ id, group, key }: StoredManagedSkillKey) {
  return { id, group, digest: managedKeyDigest(key) }
}

function refuseUnverifiedRemoval(): never {
  throw new AccessError('REFUSED', '未能确认该 API Key 是否正被本机工具使用，暂未删除。请重新打开软件后重试。')
}

export interface AccessRuntimeParts {
  readonly writeText: (text: string) => void | Promise<void>
  readonly now: () => number
}

export function createAccessRuntime(
  environment: UiDomainEnvironment,
  parts: AccessRuntimeParts = { writeText: (text) => clipboard.writeText(text), now: Date.now },
): UiDomainRuntime<AccessDomainService> | null {
  const { hostOptions, runtimeLog, systemService } = environment
  const client = hostOptions.accountService
  if (!client) return null
  const listeners = new Set<(event: UiAccessChangedEvent) => void>()
  const pendingQuotaChanges = new Set<string>()
  const pendingDisables = new Set<string>()
  const sensitiveClipboard = hostOptions.sensitiveClipboard ?? createSensitiveClipboard({ clipboard })
  const keyReplacements = hostOptions.keyReplacements ?? createMemoryManagedKeyReplacementStore()

  function requireAccount() {
    const account = environment.captureAccount()
    if (!account) throw new AccessError('UNAVAILABLE', '账号正在切换，请稍后重试', true)
    const { userId, sessionRevision, siteId } = account.lease
    return {
      userId,
      sessionRevision,
      siteId: siteId === 'api' ? 'solov-api' as const : 'solov' as const,
      isCurrent: account.isCurrent,
      assertCurrent() {
        if (!account.isCurrent()) throw new AccessError('UNAVAILABLE', '账号已切换，请重新操作', true)
      },
      announce() {
        if (!account.isCurrent()) return
        for (const listener of listeners) listener({ type: 'access-changed', sessionRevision })
      },
    }
  }
  type Account = ReturnType<typeof requireAccount>

  /** 服务端和网络的原话只进日志（日志那边统一脱敏），给客户的是这里写好的一句。 */
  async function settle<T>(operation: string, fallback: AccessError, run: () => Promise<T>): Promise<UiResult<T, UiAccessErrorCode>> {
    try {
      return { ok: true, data: await run() }
    } catch (error) {
      if (!(error instanceof AccessError)) runtimeLog.exception('account', `access-${operation}`, error)
      const { code, message, retryable } = error instanceof AccessError ? error : fallback
      return { ok: false, error: { code, customerMessage: message, retryable } }
    }
  }

  async function readEntries(backend: RelayBackendClient): Promise<{ entries: NewApiAccountKey[]; incomplete: boolean }> {
    const entries = new Map<number, NewApiAccountKey>()
    let seen = 0
    for (let page = 1; page <= maximumPages; page += 1) {
      const batch = await backend.listKeys({ page, pageSize })
      seen += batch.keys.length
      for (const entry of batch.keys) entries.set(entry.id, entry)
      if (!batch.keys.length || seen >= batch.total) return { entries: [...entries.values()], incomplete: entries.size < batch.total || entries.size < seen }
    }
    return { entries: [...entries.values()], incomplete: true }
  }

  async function localKeyUsage(account: Account, entries: NewApiAccountKey[]) {
    if (!entries.length) return { usage: () => undefined, expandedGroups: undefined }
    const { userId, siteId } = account
    const stored = systemService.readStoredConfig()
    const { chatKeyStore, previewOnboarding, xingmangAiSkill } = hostOptions
    const byId = new Map(entries.map((entry) => [entry.id, entry]))
    const { managedCliKeyStore } = environment.currentBusiness()
    if (managedCliKeyStore.getSiteId() !== siteId) return { usage: () => undefined, expandedGroups: stored.accessKeyGroups }
    // A missing local cache must not trigger a reveal or a new credential.
    // Match only records from the active realm and recheck the lease after I/O.
    const [managed, chat] = await Promise.all([
      managedCliKeyStore.readUsage(userId, byId).catch(() => undefined),
      chatKeyStore?.read?.(userId).catch(() => []),
    ])
    account.assertCurrent()
    const { tools, skills } = managed ?? { tools: [], skills: undefined }
    const consumers = new Map<number, Set<string>>()
    const automatic = new Set<number>()
    function mark(id: number, consumer: string) {
      const uses = consumers.get(id) ?? new Set<string>()
      uses.add(consumer)
      consumers.set(id, uses)
    }
    // 配置摘要已经按当前账号、站点和本机配置逐一核过。不要再取一遍工具里的明文。
    let configured: ReturnType<typeof systemService.getConfig>['providers'] | undefined
    if (!previewOnboarding && tools.some(({ provider }) => provider !== 'gemini')) {
      try {
        configured = systemService.getConfig(false, tools).providers
      } catch {
        // 配置读不出时仍列出账号里的密钥。
      }
    }
    for (const entry of tools) {
      if (!byId.has(entry.id)) continue
      automatic.add(entry.id)
      if (previewOnboarding || !entry.key) continue
      if (entry.provider === 'gemini') {
        // inspect() 还会迁移旧设置。这里仅使用工作台的只读检查。
        if (stored.antigravityOfficial) continue
        const current = await systemService.antigravity?.inspectForWorkbench({
          cachedAccountKey: { owner: JSON.stringify([siteId, userId]), key: entry.key },
        }).catch(() => undefined)
        if (current?.cli.configuration === 'xingmang' || current?.desktop.configuration === 'xingmang') mark(entry.id, toolNames.gemini)
      } else if (!stored.officialProviders?.includes(entry.provider) && configured?.[entry.provider]?.configurationAccountMatched) {
        mark(entry.id, toolNames[entry.provider])
      }
    }
    account.assertCurrent()
    const username = client?.getSessionState().account?.username ?? ''
    const seenGroups = new Set<string>()
    for (const record of chat ?? []) {
      // 和 chat-credential-coordinator 的首次匹配一致，排除早年借用过的命令行密钥。
      if (record.userId !== userId || seenGroups.has(record.group) || !isChatKeyName(record.keyName, username, record.group)) continue
      seenGroups.add(record.group)
      const entry = byId.get(record.keyId)
      if (!entry || record.group !== entry.group || record.keyName !== entry.name) continue
      automatic.add(entry.id)
      mark(entry.id, chatConsumer(entry.group))
    }
    if (skills && (skills.codex || skills.image)) {
      for (const skill of [skills.codex, skills.image]) if (skill) automatic.add(skill.id)
      if (!previewOnboarding && xingmangAiSkill) {
        const ids = await inspectXingmangAiSkillKeyIds(xingmangAiSkill.userHome, siteId, skills).catch(() => [])
        account.assertCurrent()
        for (const id of ids) mark(id, '画图技能')
      }
    }
    function usage({ id }: NewApiAccountKey): UiAccessEntry['usage'] {
      if (!automatic.has(id)) return undefined
      return { automatic: true, consumers: [...(consumers.get(id) ?? [])] }
    }
    return { usage, expandedGroups: stored.accessKeyGroups }
  }

  async function readContent(account: Account, id: number): Promise<string> {
    // 本机记着的读坏了要照实报错，不能当成没有、再去服务端取一次。
    const cached = (await hostOptions.managedCliKeys?.read(account.userId))?.find((entry) => entry.id === id)
    account.assertCurrent()
    const content = cached?.key ?? await client!.revealKey(id)
    account.assertCurrent()
    return content
  }

  async function drawingSkillUsesKey(account: Account, id: number): Promise<boolean> {
    const { previewOnboarding, xingmangAiSkill } = hostOptions
    if (previewOnboarding || !xingmangAiSkill) return false
    const { managedCliKeyStore } = environment.currentBusiness()
    if (managedCliKeyStore.getSiteId() !== account.siteId) refuseUnverifiedRemoval()
    const skills = await managedCliKeyStore.readSkillKeys(account.userId).catch(refuseUnverifiedRemoval)
    account.assertCurrent()
    if (!skills || (skills.image?.id !== id && skills.codex?.id !== id)) return false
    // 列表打开后配置可能已经换过。双密钥配置要同时核对两把，不能只传待删的那一把。
    const ids = await inspectXingmangAiSkillKeyIds(xingmangAiSkill.userHome, account.siteId, {
      image: skills.image && skillKeyUsage(skills.image),
      codex: skills.codex && skillKeyUsage(skills.codex),
    }).catch(refuseUnverifiedRemoval)
    account.assertCurrent()
    return ids.includes(id)
  }

  /** 本机工具正在用的不许删：删了那个工具马上连不上，而这里没有地方给它换一把。 */
  async function assertNotInUse(account: Account, id: number): Promise<void> {
    const cached = await hostOptions.managedCliKeys?.read(account.userId).catch(refuseUnverifiedRemoval)
    account.assertCurrent()
    const users = [...new Set((cached ?? []).filter((entry) => entry.id === id).map(({ provider }) => toolNames[provider]))]
    if (!users.length && await drawingSkillUsesKey(account, id)) users.push('画图技能')
    if (users.length > 0) throw new AccessError('REFUSED', `${users.join('、')} 正在使用该 API Key，无法删除`)
  }

  async function forgetEntry(userId: number, id: number): Promise<void> {
    const results = await Promise.allSettled([
      hostOptions.managedCliKeys?.remove(userId, id),
      hostOptions.chatKeyStore?.removeByKeyId(userId, id),
    ])
    for (const result of results) {
      if (result.status === 'rejected') runtimeLog.exception('account', 'access-cache', result.reason)
    }
  }

  return {
    service: {
      list: () => settle('list', new AccessError('UNAVAILABLE', '暂时无法读取 API Key，请稍后重试', true), async () => {
        const account = requireAccount()
        // 金额换算读不到只是少一个数，不耽误列表。
        const [{ entries, incomplete }, quotaPerUnit] = await Promise.all([
          readEntries(client),
          client.getBalance().then((balance) => balance.quotaPerUnit, () => null),
        ])
        account.assertCurrent()
        const historical = client.getActiveSiteId?.() === 'solov-api'
        const unit = historical ? 1 : quotaPerUnit
        const { usage, expandedGroups } = await localKeyUsage(account, entries)
        account.assertCurrent()
        const now = parts.now()
        return {
          sessionRevision: account.sessionRevision,
          entries: entries.map((entry) => ({ ...toAccessEntry(entry, unit, now), usage: usage(entry) })),
          incomplete,
          canEnable: client.enableKey !== undefined,
          canDisable: client.disableKey !== undefined,
          expandedGroups,
          quotaRules: { unit, historical },
        }
      }),
      listModelScopes: () => settle('scopes', new AccessError('UNAVAILABLE', '暂时无法读取可用模型，请稍后重试', true), async () => {
        const account = requireAccount()
        const groups = await client.listUsableGroups()
        account.assertCurrent()
        return describeModelScopes(groups)
      }),
      create: ({ name, scopeId, validDays }) => settle('create', new AccessError('UNCONFIRMED', '未能确认是否创建成功，请查看列表后再决定是否重试'), async () => {
        const account = requireAccount()
        if (client.getActiveSiteId?.() !== 'solov-api' && utf8Length(name) > accountKeyNameMaxBytes) throw new AccessError('NAME_INVALID', accountKeyNameTooLongMessage.replace('密钥名称', '名称'))
        const before = new Set((await readEntries(client).catch(() => {
          throw new AccessError('UNAVAILABLE', '暂时无法创建，请稍后重试', true)
        })).entries.map(({ id }) => id))
        account.assertCurrent()
        try {
          await client.createKey({
            name,
            group: scopeId,
            remainQuota: 0,
            unlimitedQuota: true,
            expiredTime: validDays === null ? -1 : Math.floor(parts.now() / 1000) + validDays * secondsPerDay,
          })
        } finally {
          account.announce()
        }
        // 创建接口不回编号。照名字找这次多出来的那一把；找不到就让界面重新读列表。
        const created = await readEntries(client).then(({ entries }) => entries.filter((entry) => entry.name === name && !before.has(entry.id)), () => [])
        account.assertCurrent()
        return { entry: created.length === 1 ? toAccessEntry(created[0], null) : null }
      }),
      changeQuota: ({ entryId, sessionRevision, remainingAmount, unlimited }) => settle('change-quota', new AccessError('UNCONFIRMED', '未能确认额度是否已改，请查看列表后再决定是否重试'), async () => {
        const account = requireAccount()
        if (sessionRevision !== account.sessionRevision) throw new AccessError('REFUSED', '账号已切换，请重新选择 API Key')
        if (!client.changeKeyQuota) throw new AccessError('UNAVAILABLE', '当前账号暂不支持在此改额度')
        const pending = `${sessionRevision}:${entryId}`
        if (pendingQuotaChanges.has(pending)) throw new AccessError('REFUSED', '正在保存这把 API Key 的额度，请稍候')
        pendingQuotaChanges.add(pending)
        try {
          // 不用刚打开列表时的换算比例。历史账号的额度本来就是美元。
          const siteId = client.getActiveSiteId?.() ?? 'solov'
          // new-api 的 maxTokenQuota 按十亿美元乘以当次的换算比例计算。
          if (siteId === 'solov' && !unlimited && remainingAmount !== null && remainingAmount > 1_000_000_000) {
            throw new AccessError('REFUSED', '剩余额度不能超过 10 亿美元')
          }
          const ratio = siteId === 'solov-api' || unlimited ? 1 : await client.getBalance().then((balance) => balance.quotaPerUnit, () => null)
          account.assertCurrent()
          if (ratio === null || !Number.isFinite(ratio) || ratio <= 0) throw new AccessError('UNAVAILABLE', '暂时无法修改额度，请稍后重试', true)
          if (siteId === 'solov-api' && !unlimited && resolveHistoricalKeyTotal(remainingAmount ?? 0, 0) === null) {
            throw new AccessError('REFUSED', '金额须小于一万亿美元，最多填写 8 位小数')
          }
          let remainQuota: number
          try {
            remainQuota = accountKeyQuota(remainingAmount ?? 0, ratio, siteId, unlimited)
          } catch {
            throw new AccessError('REFUSED', '请填写大于 0 且在可用范围内的金额')
          }
          let notify = true
          try {
            const outcome = await client.changeKeyQuota({ id: Number(entryId), remainQuota, unlimitedQuota: unlimited }, account.assertCurrent)
            account.assertCurrent()
            if (outcome === 'refused') throw new AccessError('REFUSED', '未能安全修改这把 API Key 的额度，请刷新列表后核对')
            if (outcome === 'unconfirmed') throw new AccessError('UNCONFIRMED', '未能确认额度是否已改，请查看列表后再决定是否重试')
            return { outcome }
          } catch (error) {
            if (!(error instanceof KeyQuotaReadError)) throw error
            notify = false
            account.assertCurrent()
            runtimeLog.exception('account', 'access-change-quota', error.cause)
            throw new AccessError('UNAVAILABLE', error.message, true)
          } finally {
            if (notify) account.announce()
          }
        } finally {
          pendingQuotaChanges.delete(pending)
        }
      }),
      enable: ({ entryId }) => settle('enable', new AccessError('UNCONFIRMED', '未能启用，请确认它没有到期、额度没有用完'), async () => {
        const account = requireAccount()
        if (!client.enableKey) throw new AccessError('UNAVAILABLE', '当前账号暂不支持在此启用')
        try {
          await client.enableKey(Number(entryId))
        } catch (error) {
          account.assertCurrent()
          if (error instanceof Error && error.message === accountKeyEnableExpiredMessage) {
            throw new AccessError('REFUSED', '这把 API Key 已过期，请先在账号网站延长有效期，再启用。')
          }
          if (error instanceof Error && error.message === accountKeyEnableUsedUpMessage) {
            throw new AccessError('REFUSED', '这把 API Key 的额度已用完，请先调高额度或改为不限额，再启用。')
          }
          throw error
        }
        account.assertCurrent()
        account.announce()
        return { enabled: true as const }
      }),
      disable: ({ entryId, sessionRevision }) => settle('disable', new AccessError('UNCONFIRMED', '未能确认是否停用，请刷新列表后核对'), async () => {
        const account = requireAccount()
        if (sessionRevision !== account.sessionRevision) throw new AccessError('REFUSED', '账号已切换，请重新选择 API Key')
        if (!client.disableKey) throw new AccessError('UNAVAILABLE', '当前账号暂不支持在此停用')
        const pending = `${sessionRevision}:${entryId}`
        if (pendingDisables.has(pending)) throw new AccessError('REFUSED', '正在停用，请稍候')
        pendingDisables.add(pending)
        try {
          await client.disableKey(Number(entryId), account.assertCurrent)
          account.assertCurrent()
          return { disabled: true as const }
        } finally {
          pendingDisables.delete(pending)
          account.announce()
        }
      }),
      saveGroups: (accessKeyGroups) => settle('save-groups', new AccessError('UNAVAILABLE', '未能记住分组的展开状态', true), async () => {
        requireAccount()
        await systemService.updateStoredConfig({ version: 2, accessKeyGroups })
        return { saved: true as const }
      }),
      remove: ({ entryId }) => settle('remove', new AccessError('UNCONFIRMED', '未能确认是否删除成功，请查看列表后再决定是否重试'), async () => {
        const account = requireAccount()
        const id = Number(entryId)
        await assertNotInUse(account, id)
        account.assertCurrent()
        try {
          await revokeAccountKey({
            accountService: client,
            managedCliKeys: hostOptions.managedCliKeys,
            keyReplacements,
            replacementSlot: (userId, provider) => `${client.getActiveSiteId?.() ?? 'solov'}:${userId}:${provider}`,
            previewOnboarding: hostOptions.previewOnboarding,
            assertCurrent: account.assertCurrent,
          }, account.userId, id)
        } catch (error) {
          throw error instanceof AccountKeyRevokeRefusedError ? new AccessError('REFUSED', error.message.replaceAll('撤销', '删除')) : error
        } finally {
          account.announce()
        }
        if (account.isCurrent()) await forgetEntry(account.userId, id)
        return { removed: true as const }
      }),
      copyContent: ({ entryId }) => settle('copy', new AccessError('UNAVAILABLE', '复制失败，请稍后重试', true), async () => {
        await sensitiveClipboard.write(await readContent(requireAccount(), Number(entryId)))
        return { copied: true as const }
      }),
      copyAddress: ({ kind }) => settle('copy-address', new AccessError('UNAVAILABLE', '复制失败，请稍后重试', true), async () => {
        const { providers } = systemService.getConfig(false)
        await parts.writeText(kind === 'openai' ? providers.codex.baseUrl : providers.claude.baseUrl)
        return { copied: true as const }
      }),
      test: ({ entryId }) => settle('test', new AccessError('TEST_FAILED', '连接失败，请检查网络和 API Key 状态后重试', true), async () => {
        const account = requireAccount()
        const content = await readContent(account, Number(entryId))
        const startedAt = parts.now()
        const models = await systemService.fetchAvailableModels(content, { bypassCache: true })
        account.assertCurrent()
        return { modelCount: models.length, durationMs: Math.max(0, parts.now() - startedAt) }
      }),
      subscribe(listener) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    },
    dispose() {
      listeners.clear()
      if (!hostOptions.sensitiveClipboard) sensitiveClipboard.dispose()
    },
  }
}
