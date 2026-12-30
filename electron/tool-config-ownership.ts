import path from 'node:path'
import { createHash } from 'node:crypto'
import type { ProviderId } from './catalog'
import type { NativeConfigInspection } from './config-files'
import { trackToolConfigWrite } from './config-read-cache'
import { relayRouteSiteIds, relaySiteEndpointIdForBaseUrl, type RelayRouteSiteId } from './relay-sites'
import { assertSafeDataFile, ensureSafeDataDirectory, readSafeUtf8FileSync, removeSafeDataFile, writeAtomicSafeUtf8File } from './safe-local-data'

/**
 * `changed` 只收窄 `unknown` 的一角：这份配置确实是本程序替当前账号写下的，
 * 之后指纹又对不上了（用户手改、CLI 自己的登录流程改写、另一个管理工具覆盖）。
 * 分出来是为了能在首页说一句「配置被改过」并给出修复入口；判不准的一律照旧
 * 落回 `unknown`，因为那一侧的每条路径都受「来源未确认就不自动改写」保护。
 */
/** 开机补模板缺省项的结果：真的改了文件的那几个工具。 */
export interface ToolTemplateFillResult {
  filled: ProviderId[]
  /**
   * 工具可能正开着、这次没动的（Codex 的型号名单没按账号核对，也记在 codex 头上）。
   * 缺省 = 什么都不欠；渲染层据此隔一阵再来要一次（第二十六批 E）。
   */
  pending?: ProviderId[]
}

export type ToolConfigOwnership = 'account' | 'manual' | 'unknown' | 'missing' | 'changed'
interface OwnershipLocation {
  files: readonly { path: string }[]
}

export interface OwnershipRecord {
  version: 1 | 2
  provider: ProviderId
  source: 'account' | 'manual' | 'unknown'
  identity: string
  owner?: string
  /** 旧版「就用现在这份」确认过的改动。原账号配置的指纹照留，这一份只挡自动写入。 */
  legacyManualIdentity?: string
  /** 只由 tool-route-recovery.ts 校验。旧版本和普通读者仍把未决换线当成手动配置。 */
  pendingRoute?: unknown
  /**
   * 写下这份配置时用的是第几版模板（config-files.ts 的 relayTemplateRevision）。缺省 =
   * 这个字段出现之前写的记录，按第 0 版算，开机会补一次缺省项。
   */
  templateRevision?: number
}

function normalizedPath(value: string): string {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** A digest binds consent to the actual paths, endpoint, and credential without storing the key. */
export function toolConfigIdentity(config: NativeConfigInspection): string {
  return createHash('sha256').update(JSON.stringify({
    paths: config.files.map((file) => normalizedPath(file.path)),
    baseUrl: config.actualBaseUrl, key: config.apiKey,
    authType: config.authType ?? null, codexAuthMode: config.codexAuthMode ?? null,
  })).digest('hex')
}

// 自动迁移只允许在已知的账号记录上补信息，不能把未决换线或不认识的字段写回去。
function canUpdateAccountRecord(record: OwnershipRecord | null, owner: string): record is OwnershipRecord {
  if (record?.version !== 2 || record.source !== 'account' || !owner || record.owner !== owner
    || record.pendingRoute !== undefined || typeof record.identity !== 'string' || !/^[0-9a-f]{64}$/.test(record.identity)) return false
  const revision = record.templateRevision
  const manual = record.legacyManualIdentity
  return (revision === undefined || (Number.isSafeInteger(revision) && revision >= 0))
    && (manual === undefined || (typeof manual === 'string' && /^[0-9a-f]{64}$/.test(manual) && manual !== record.identity))
    && Object.keys(record).every((key) => ['version', 'provider', 'source', 'identity', 'owner', 'templateRevision', 'legacyManualIdentity'].includes(key))
}

// 只认 main.ts 的 externalClientOwner 实际写下的格式。非规范拼写不能靠字符串不相等就算另一个人。
function ownerSite(owner: string): RelayRouteSiteId | undefined {
  const value: unknown = JSON.parse(owner)
  if (!Array.isArray(value) || value.length !== 2 || !Number.isSafeInteger(value[1]) || value[1] <= 0
    || JSON.stringify(value) !== owner) return undefined
  return relayRouteSiteIds.find(site => site === value[0])
}

export class ToolConfigOwnershipStore {
  constructor(private readonly directory: string) {}

  private file(provider: ProviderId, config: OwnershipLocation): string {
    const location = createHash('sha256').update(config.files.map((file) => normalizedPath(file.path)).join('\0')).digest('hex')
    return path.join(this.directory, `${provider}-${location}.json`)
  }

  private record(provider: ProviderId, config: OwnershipLocation): OwnershipRecord | null {
    const raw = readSafeUtf8FileSync(this.file(provider, config), '工具配置来源', 4096)
    if (raw === null) return null
    const value = JSON.parse(raw) as OwnershipRecord
    if ((value.version !== 1 && value.version !== 2) || value.provider !== provider) {
      if (value.pendingRoute !== undefined) throw new Error('换线时记录的配置来源无法确认')
      return null
    }
    return value
  }

  /** 换线和崩溃恢复都只替换自己刚读过的那条记录，用户随后保存的来源优先。 */
  routeOwnership(provider: ProviderId, paths: readonly string[]) {
    const location = { files: paths.map((path) => ({ path })) }
    const read = () => this.record(provider, location)
    const assertUnchanged = (expected: OwnershipRecord) => {
      if (JSON.stringify(read()) !== JSON.stringify(expected)) throw new Error('工具配置来源已变化')
    }
    return {
      read,
      assertUnchanged,
      replace: (expected: OwnershipRecord, value: OwnershipRecord, check: () => void) =>
        this.persist(this.file(provider, location), value, () => {
          check()
          assertUnchanged(expected)
        }),
    }
  }

  read(provider: ProviderId, config: NativeConfigInspection, owner: string | null = null): ToolConfigOwnership {
    return this.inspect(provider, config, owner).ownership
  }

  /** 同一份记录只读一次。另一账号的配置仍是 unknown，站点只给主进程核对实际连接。 */
  inspect(provider: ProviderId, config: NativeConfigInspection, owner: string | null): {
    ownership: ToolConfigOwnership
    otherAccountSite?: RelayRouteSiteId
  } {
    // Grok 自己的安装包写下的那份（只有安装方式那一两行、没登录过 Grok 账号）里没有任何客户的设置，跟没有文件
    // 一样（总单 17）。别的没密钥的配置照旧看不出来历，挡着自动写入。
    if (!config.hasApiKey && config.exists && !(provider === 'grok' && config.grokInstallerOnly)) return { ownership: 'unknown' }
    try {
      const value = this.record(provider, config)
      // 换线时还在的文件后来不在了，不能按新安装自动写入。
      if (!config.hasApiKey) return { ownership: value?.pendingRoute === undefined ? 'missing' : 'unknown' }
      if (value === null) return { ownership: 'unknown' }
      // Legacy account records prove a write happened, but do not identify who consented.
      const ours = value.source === 'account' && value.version === 2 && value.pendingRoute === undefined && Boolean(owner) && value.owner === owner
      const identity = toolConfigIdentity(config)
      if (value.identity !== identity) {
        if (ours && value.legacyManualIdentity === identity) return { ownership: 'manual' }
        return { ownership: ours ? 'changed' : 'unknown' }
      }
      if (value.source === 'manual') return { ownership: 'manual' }
      if (ours) return { ownership: 'account' }
      if (owner && typeof value.owner === 'string' && value.owner !== owner && canUpdateAccountRecord(value, value.owner)) {
        const site = ownerSite(value.owner)
        if (site && relaySiteEndpointIdForBaseUrl(site, provider, config.actualBaseUrl)
          && relaySiteEndpointIdForBaseUrl(ownerSite(owner), provider, config.baseUrl)) {
          return { ownership: 'unknown', otherAccountSite: site }
        }
      }
      return { ownership: 'unknown' }
    } catch { return { ownership: 'unknown' } }
  }

  /**
   * 原样记下这份配置眼下的来源记录（没有记录也算一种），返回把它放回去的办法。保存前要先把来源
   * 记成「手动」以防写到一半崩掉；没写成、配置也一点没动时，就该一点痕迹都不留。读不出来时
   * 返回 null：那样的记录本来就读成「未知」，不放回也照样挡着自动写入。
   */
  remember(provider: ProviderId, config: NativeConfigInspection): (() => Promise<void>) | null {
    const file = this.file(provider, config)
    let raw: string | null
    try {
      raw = readSafeUtf8FileSync(file, '工具配置来源', 4096)
    } catch {
      return null
    }
    return () => trackToolConfigWrite(async () => {
      if (raw === null) return removeSafeDataFile(file, '工具配置来源')
      ensureSafeDataDirectory(this.directory, '工具配置来源目录')
      await writeAtomicSafeUtf8File(file, raw, '工具配置来源')
    })
  }

  /**
   * 记录上写的来源，指纹对不对得上都照读：客户自己填过、之后又被改了的那份读成「看不出来」，
   * 这里还认得出它是手动的。没有记录或读不懂 = null。
   */
  recordedSource(provider: ProviderId, config: NativeConfigInspection): OwnershipRecord['source'] | null {
    try {
      return this.record(provider, config)?.source ?? null
    } catch { return null }
  }

  /** 这份配置记录下来的模板版本；没有记录或读不懂 = null，老记录没有这个字段 = 0。 */
  templateRevision(provider: ProviderId, config: NativeConfigInspection): number | null {
    try {
      const value = this.record(provider, config)
      if (value === null) return null
      return Number.isSafeInteger(value.templateRevision) ? value.templateRevision ?? 0 : 0
    } catch { return null }
  }

  // 补模板没有取得新的托管授权。只能给原账号的原配置更新版本，保留客户选过的手填版本。
  async updateTemplateRevision(provider: ProviderId, config: NativeConfigInspection, owner: string, templateRevision: number): Promise<void> {
    const record = this.routeOwnership(provider, config.files.map((entry) => entry.path))
    const previous = record.read()
    if (!canUpdateAccountRecord(previous, owner) || !config.hasApiKey || previous.identity !== toolConfigIdentity(config)
      || !Number.isSafeInteger(templateRevision) || templateRevision < 0) throw new Error('工具配置来源已变化')
    if ((previous.templateRevision ?? 0) >= templateRevision) return
    await this.persist(this.file(provider, config), { ...previous, templateRevision }, () => record.assertUnchanged(previous))
  }

  // 没有来源记录时只补手填。旧版还允许在账号配置改过后点「就用现在这份」：
  // 只给该版本补一条保护，不能把原账号归属洗掉，也不把同一个标记套到后来的改动上。
  async rememberLegacyManualIfMissing(
    provider: ProviderId,
    config: NativeConfigInspection,
    owner: string,
    readIfCurrent: () => NativeConfigInspection | null,
  ): Promise<void> {
    const file = this.file(provider, config)
    const identity = toolConfigIdentity(config)
    const assertCurrent = () => {
      const latest = readIfCurrent()
      if (!latest || toolConfigIdentity(latest) !== identity) throw new Error('工具配置来源已变化')
    }
    if (assertSafeDataFile(file, '工具配置来源')) {
      const record = this.routeOwnership(provider, config.files.map((entry) => entry.path))
      const previous = record.read()
      if (!canUpdateAccountRecord(previous, owner) || previous.legacyManualIdentity !== undefined || previous.identity === identity) return
      await record.replace(previous, { ...previous, legacyManualIdentity: identity }, assertCurrent)
      return
    }
    await this.persist(file, { version: 2, provider, source: 'manual', identity }, () => {
      assertCurrent()
      if (assertSafeDataFile(file, '工具配置来源')) throw new Error('工具配置来源已变化')
    })
  }

  async write(
    provider: ProviderId,
    config: NativeConfigInspection,
    source: 'account' | 'manual' | 'unknown',
    owner: string | null = null,
    templateRevision?: number,
  ): Promise<void> {
    if (source === 'account' && !owner) throw new Error('请先登录账号再保存账号配置来源')
    const value: OwnershipRecord = {
      version: 2, provider, source, identity: toolConfigIdentity(config),
      ...(source === 'account' && owner ? { owner } : {}),
      ...(templateRevision === undefined ? {} : { templateRevision }),
    }
    await this.persist(this.file(provider, config), value)
  }

  private async persist(file: string, value: OwnershipRecord, beforeReplace?: () => void): Promise<void> {
    ensureSafeDataDirectory(this.directory, '工具配置来源目录')
    // config:get 几秒内接着用的那份里有来源，写之前、写完都让它作废（config-read-cache.ts）。
    await trackToolConfigWrite(() => writeAtomicSafeUtf8File(file, JSON.stringify(value) + '\n', '工具配置来源', { beforeReplace }))
  }
}
