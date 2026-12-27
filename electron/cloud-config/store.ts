import path from 'node:path'
import { readBoundedResponseText } from '../bounded-response'
import type { PackageSite } from '../package-site'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import {
  cloudConfigFileName, cloudConfigFormat, cloudConfigMaximumBytes, parseSignedCloudConfig, type CloudConfigEnvelope, type CloudConfigKind,
  type CloudConfigRejection,
} from './envelope'
import { catalogVersionPattern } from './model-capabilities'
import { hasExactKeys, matches } from './shape'

// 05 第 2.3 节。盘上那份从来不当成可信的：每次用之前大小、签名、内容结构都重新验一遍，被改过一个字就当没有。
// 撤回也记在盘上，连同它的时间：删掉就忘了的话，重启以后别人拿撤回之前的旧文件又能装回来。

const label = '画布云端配置'

export interface CloudConfigStoreOptions<Catalog> {
  readonly kind: CloudConfigKind
  readonly site: PackageSite
  /** `userData/cloud-configs/v1`；里面按站分开。 */
  readonly directory: string
  /** 随包带的那份原文。 */
  readonly bundled: string
  read(payload: unknown): Catalog | null
  readonly publicKeys?: readonly string[]
  log?(event: string, detail: Record<string, string>): void
}

export type CloudConfigSource = 'cloud' | 'bundled'

export interface ActiveCloudConfig<Catalog> {
  readonly source: CloudConfigSource
  readonly catalog: Catalog
}

export type CloudConfigApplied = { readonly ok: true; readonly state: 'updated' | 'withdrawn' } | { readonly ok: false; readonly reason: CloudConfigRejection }

export interface CloudConfigFetchOptions {
  readonly kind: CloudConfigKind
  /** 主进程自己按更新源拼的，不从配置和界面来。 */
  readonly url: string
  readonly fetch: typeof fetch
  readonly timeoutMs?: number
}

/** 读一次。没联网、还没发布过、超时、要跳转、太大，都回 null，接着用手里那份。 */
export async function fetchCloudConfig({ kind, url, fetch: send, timeoutMs = 10_000 }: CloudConfigFetchOptions): Promise<string | null> {
  if (new URL(url).protocol !== 'https:') return null
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    const response = await send(url, {
      method: 'GET', redirect: 'error', cache: 'no-store', credentials: 'omit', headers: { accept: 'application/json' }, signal: controller.signal,
    })
    if (!response.ok || response.redirected) {
      await response.body?.cancel().catch(() => undefined)
      return null
    }
    return await readBoundedResponseText(response, cloudConfigMaximumBytes(kind), label, { guard: { signal: controller.signal } })
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

export function createCloudConfigStore<Catalog>(options: CloudConfigStoreOptions<Catalog>) {
  const { kind, site } = options
  if (!path.isAbsolute(options.directory)) throw new Error('云端配置必须使用绝对路径')
  const directory = path.join(options.directory, site)
  const filePath = path.join(directory, cloudConfigFileName(kind))
  const keys = options.publicKeys ? { publicKeys: options.publicKeys } : {}
  let queue: Promise<unknown> = Promise.resolve()

  /** 随包那份没有签名：它在安装包里，安装包自己验过。格式不对是打包出错，用例会先红。 */
  const bundled = (() => {
    const value: unknown = JSON.parse(options.bundled)
    if (!hasExactKeys(value, ['format', 'schemaVersion', 'bundledFallback', 'catalogVersion', 'payload'])
      || value.format !== cloudConfigFormat(kind) || value.schemaVersion !== 1 || value.bundledFallback !== true
      || !matches(value.catalogVersion, catalogVersionPattern)) throw new Error('随包的画布配置格式不对')
    const catalog = options.read(value.payload)
    if (!catalog) throw new Error('随包的画布配置格式不对')
    return { catalog, issuedAt: readBundledTime(value.catalogVersion) }
  })()

  /** 盘上那份：验过签、内容也认得才算。撤回的也算，它带着时间下限。 */
  async function readStored(): Promise<{ readonly envelope: CloudConfigEnvelope; readonly catalog: Catalog | null } | null> {
    try {
      const text = await readSafeUtf8File(filePath, label, cloudConfigMaximumBytes(kind))
      if (text === null) return null
      const verdict = parseSignedCloudConfig(kind, text, keys)
      if (!verdict.ok) {
        options.log?.('cloud-config.stored-rejected', { kind, site, reason: verdict.reason })
        return null
      }
      if (verdict.envelope.payload === null) return { envelope: verdict.envelope, catalog: null }
      const catalog = options.read(verdict.envelope.payload)
      return catalog ? { envelope: verdict.envelope, catalog } : null
    } catch {
      return null
    }
  }

  async function accept(text: string): Promise<CloudConfigApplied> {
    const verdict = parseSignedCloudConfig(kind, text, keys)
    if (!verdict.ok) return { ok: false, reason: verdict.reason }
    const { issuedAt, payload } = verdict.envelope
    if (payload !== null && options.read(payload) === null) return { ok: false, reason: 'schema' }
    const stored = await readStored()
    // 手里有签过名的就跟它比，没有就跟随包那份比；跟哪一份都不许往回退。
    const floor = Math.max(stored ? Date.parse(stored.envelope.issuedAt) : 0, bundled.issuedAt)
    if (Date.parse(issuedAt) <= floor) return { ok: false, reason: 'older' }
    ensureSafeDataDirectory(directory, label)
    // 原样写下读到的那几个字节：下回要拿它重新验同一份签名。
    await writeAtomicSafeUtf8File(filePath, text, label)
    return { ok: true, state: payload === null ? 'withdrawn' : 'updated' }
  }

  return {
    async active(): Promise<ActiveCloudConfig<Catalog>> {
      const stored = await readStored()
      return stored?.catalog ? { source: 'cloud', catalog: stored.catalog } : { source: 'bundled', catalog: bundled.catalog }
    },
    bundled: (): Catalog => bundled.catalog,
    /** 收到一份：一份一份排着来，两份同时到也只会留下更新的那份。 */
    apply(text: string): Promise<CloudConfigApplied> {
      const run = queue.then(() => accept(text), () => accept(text)).then((result) => {
        if (!result.ok) options.log?.('cloud-config.rejected', { kind, site, reason: result.reason })
        return result
      })
      queue = run.catch(() => undefined)
      return run
    },
  }
}

export type CloudConfigStore<Catalog> = ReturnType<typeof createCloudConfigStore<Catalog>>

/** 随包那份的时间：按版本号里的日期算，当天零点。 */
export function readBundledTime(catalogVersion: string): number {
  const [year, month, day] = catalogVersion.split('.').map(Number)
  return Date.UTC(year, month - 1, day)
}
