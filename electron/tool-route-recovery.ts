import { createHash } from 'node:crypto'
import path from 'node:path'
import { readBoundedFileSync } from './bounded-file'
import { activeProviderIds, isActiveProviderId, type ProviderId } from './catalog'
import type { ProviderConfigRoots } from './codex-home'
import { inspectProviderConfig, type NativeConfigInspection, type ProviderRouteRewrite } from './config-files'
import { MAX_NATIVE_CONFIG_BYTES, providerConfigPaths } from './config-files-context'
import { isRecord } from './input-guards'
import { relayEndpointForUrl, relayProviderBaseUrlEquals, relayProviderBaseUrlMatches, relaySiteExactEndpointIdForBaseUrl } from './relay-sites'
import { ToolConfigOwnershipStore, toolConfigIdentity, type OwnershipRecord } from './tool-config-ownership'

interface ToolRouteRecoveryOptions {
  configOwnership: ToolConfigOwnershipStore
  provider: ProviderId
  providerRoots: ProviderConfigRoots
  owner: string | null
  before: NativeConfigInspection
  target: string
  /** 只有定点换线能在写入前确定完整的结果。 */
  plan?: ProviderRouteRewrite
  revertIdentity?: string
  assertCurrent?: () => void
}

interface PendingRoute {
  owner: string
  previousIdentity: string
  targetIdentity: string | null
  original: string
  rewritten: string | null
  checksum: string
}

function digest(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

// Include every file, in providerConfigPaths order. In particular, matching
// config.toml cannot vouch for a replaced auth.json. Hash bytes, not decoded text.
function readFileHashes(paths: readonly string[]): string[] {
  return paths.map((file) => digest(readBoundedFileSync(file, MAX_NATIVE_CONFIG_BYTES, '工具配置')))
}

function configDigest(paths: readonly string[]): string {
  return digest(JSON.stringify(readFileHashes(paths)))
}

function assertConfigDigest(paths: readonly string[], expected: string): void {
  if (configDigest(paths) !== expected) throw new Error('工具配置已变化，请重新检测')
}

// Bind the record to the trusted paths even if someone copied it under a new
// name. This detects corruption, not a signature or a new source of consent.
function checksum(paths: readonly string[], record: OwnershipRecord, pending: Omit<PendingRoute, 'checksum'>): string {
  return digest(JSON.stringify([
    paths, record.provider, record.identity, record.templateRevision, record.legacyManualIdentity,
    pending.owner, pending.previousIdentity, pending.targetIdentity, pending.original, pending.rewritten,
  ]))
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function validMetadata(record: OwnershipRecord): boolean {
  const revision = record.templateRevision
  return (revision === undefined || (Number.isSafeInteger(revision) && revision >= 0))
    && (record.legacyManualIdentity === undefined || isDigest(record.legacyManualIdentity))
    && Object.keys(record).every((key) => ['version', 'provider', 'source', 'identity', 'owner', 'templateRevision', 'legacyManualIdentity', 'pendingRoute'].includes(key))
}

function isPendingRoute(value: unknown): value is PendingRoute {
  return isRecord(value) && typeof value.owner === 'string' && value.owner.trim().length > 0
    && Object.keys(value).every((key) => ['owner', 'previousIdentity', 'targetIdentity', 'original', 'rewritten', 'checksum'].includes(key))
    && isDigest(value.previousIdentity) && isDigest(value.original) && isDigest(value.checksum)
    && ((value.targetIdentity === null && value.rewritten === null)
      || (isDigest(value.targetIdentity) && isDigest(value.rewritten)))
}

function routeRecord(record: OwnershipRecord, identity: string, owner?: string): OwnershipRecord {
  return {
    version: 2, provider: record.provider, source: owner ? 'account' : 'manual', identity,
    ...(owner ? { owner } : {}),
    ...(record.templateRevision === undefined ? {} : { templateRevision: record.templateRevision }),
    ...(record.legacyManualIdentity === undefined ? {} : { legacyManualIdentity: record.legacyManualIdentity }),
  }
}

/** 只在已有配置写队列里调用。暂记和原来的来源同一个文件，旧版也会挡住自动写。 */
export async function beginToolRouteRecovery(options: ToolRouteRecoveryOptions) {
  const { configOwnership, provider, providerRoots, before, owner, target, plan, assertCurrent } = options
  const endpoint = relayEndpointForUrl(target)
  if (!owner?.trim() || !isActiveProviderId(provider) || !before.hasApiKey || !before.matchesRelay
    || !endpoint || relaySiteExactEndpointIdForBaseUrl(endpoint.siteId, provider, target) === 'other'
    || !relayProviderBaseUrlMatches(provider, before.actualBaseUrl, target)) throw new Error('无法确认工具配置的来源或线路')

  const paths = providerConfigPaths(provider, providerRoots)
  const store = configOwnership.routeOwnership(provider, paths)
  const prior = store.read()
  const identity = toolConfigIdentity(before)
  // Grok 可能只改出图地址，原来的主地址逐字保留。
  const actualBaseUrl = plan && relayProviderBaseUrlEquals(before.actualBaseUrl, target) ? before.actualBaseUrl : target
  const nextIdentity = toolConfigIdentity({ ...before, actualBaseUrl })
  const reverted = plan && options.revertIdentity === identity && prior?.identity === nextIdentity
  if (prior?.version !== 2 || prior.source !== 'account' || prior.owner !== owner || prior.pendingRoute !== undefined
    || !validMetadata(prior) || (prior.identity !== identity && !reverted)
    || prior.legacyManualIdentity === identity || prior.legacyManualIdentity === nextIdentity) {
    throw new Error('工具配置的来源已变化，已保留原配置')
  }
  const hashes = readFileHashes(paths)
  if (toolConfigIdentity(inspectProviderConfig(provider, providerRoots)) !== identity
    || (plan && (paths[0] !== plan.file || hashes[0] !== digest(plan.original)))) {
    throw new Error('工具配置已变化，已保留原配置')
  }
  const staged = routeRecord(prior, identity)
  const details = {
    owner, previousIdentity: prior.identity, targetIdentity: plan ? nextIdentity : null,
    original: digest(JSON.stringify(hashes)),
    rewritten: plan ? digest(JSON.stringify([digest(plan.content), ...hashes.slice(1)])) : null,
  }
  staged.pendingRoute = { ...details, checksum: checksum(paths, staged, details) }
  const assertOriginal = () => assertConfigDigest(paths, details.original)
  const check = () => {
    assertCurrent?.()
    assertOriginal()
  }
  await store.replace(prior, staged, check)

  return {
    assertPending() {
      check()
      store.assertUnchanged(staged)
    },
    restore() {
      return store.replace(staged, routeRecord(staged, prior.identity, owner), assertOriginal)
    },
    async commit(after: NativeConfigInspection, templateRevision?: number, assertSession?: () => void) {
      const written = toolConfigIdentity(after)
      if ((templateRevision !== undefined && templateRevision !== (prior.templateRevision ?? 0))
        || after.apiKey !== before.apiKey || !relayProviderBaseUrlEquals(after.actualBaseUrl, target)
        || (plan && written !== nextIdentity) || prior.legacyManualIdentity === written) {
        throw new Error('工具配置换线路后回读不一致，请重新检测')
      }
      // 整份合并只有在本次保存已成功、调用方已核对回读结果时才可收尾；重启后不猜。
      const expected = details.rewritten ?? configDigest(paths)
      if (!plan && toolConfigIdentity(inspectProviderConfig(provider, providerRoots)) !== written) {
        throw new Error('工具配置换线路后已变化，请重新检测')
      }
      await store.replace(staged, routeRecord(staged, written, owner), () => {
        assertSession?.()
        assertConfigDigest(paths, expected)
      })
    },
  }
}

/** 开机第一次配置迁移前调用。只看当前配置根目录推导出的固定记录，不扫目录、不按记录中的路径读文件。 */
export async function recoverPendingToolRoutes(managerDataDirectory: string, providerRoots: ProviderConfigRoots) {
  const ownership = new ToolConfigOwnershipStore(path.join(managerDataDirectory, 'tool-config-ownership'))
  const result: { restored: ProviderId[]; protected: ProviderId[] } = { restored: [], protected: [] }
  for (const provider of activeProviderIds) {
    try {
      const paths = providerConfigPaths(provider, providerRoots)
      const store = ownership.routeOwnership(provider, paths)
      const record = store.read()
      if (!record || record.pendingRoute === undefined) continue
      const pending = record.pendingRoute
      if (record.version !== 2 || record.source !== 'manual' || record.owner !== undefined || !isDigest(record.identity)
        || !validMetadata(record) || !isPendingRoute(pending) || pending.checksum !== checksum(paths, record, pending)
        || (pending.previousIdentity !== record.identity && pending.previousIdentity !== pending.targetIdentity)) {
        result.protected.push(provider)
        continue
      }
      const current = configDigest(paths)
      // 回退过的原件仍然是 changed，只能放回原先的账号指纹。
      const identity = current === pending.original ? pending.previousIdentity
        : current === pending.rewritten ? pending.targetIdentity : null
      if (!identity || identity === record.legacyManualIdentity
        || toolConfigIdentity(inspectProviderConfig(provider, providerRoots)) !== (current === pending.original ? record.identity : identity)) {
        result.protected.push(provider)
        continue
      }
      await store.replace(record, routeRecord(record, identity, pending.owner), () => assertConfigDigest(paths, current))
      result.restored.push(provider)
    } catch {
      // 一家读不出、记录损坏或替换时文件又变了，都不影响另外几家，也不记录文件内容。
      result.protected.push(provider)
    }
  }
  return result
}
