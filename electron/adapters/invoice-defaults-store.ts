import path from 'node:path'
import { isRecord } from '../input-guards'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { InvoiceType } from './invoice-records'

const label = '开票默认设置'
const maximumBytes = 4 * 1024

export interface InvoiceDefaults {
  profileId: string | null
  email: string | null
  type: InvoiceType
}
export interface InvoiceDefaultsOwner {
  readonly siteId: 'xm' | 'api'
  readonly userId: number
}
export interface InvoiceDefaultsStore {
  read(owner: InvoiceDefaultsOwner): Promise<InvoiceDefaults>
  /** 改哪几项写哪几项，别的照旧。返回改完的整份。 */
  update(owner: InvoiceDefaultsOwner, change: Partial<InvoiceDefaults>): Promise<InvoiceDefaults>
}

const emptyDefaults: InvoiceDefaults = { profileId: null, email: null, type: 'ordinary' }

function parseDefaults(value: unknown): InvoiceDefaults {
  if (!isRecord(value) || value.version !== 1) return emptyDefaults
  const text = (item: unknown, limit: number) => typeof item === 'string' && item.length > 0 && item.length <= limit ? item : null
  return { profileId: text(value.profileId, 200), email: text(value.email, 254), type: value.type === 'special' ? 'special' : 'ordinary' }
}

/** 默认抬头、邮箱、类型开票服务不记，只存在这台电脑上，每个账号一个文件。 */
export function createInvoiceDefaultsStore(rootDirectory: string): InvoiceDefaultsStore {
  const root = path.resolve(rootDirectory)
  let tail: Promise<unknown> = Promise.resolve()

  function fileFor({ siteId, userId }: InvoiceDefaultsOwner): string {
    if ((siteId !== 'xm' && siteId !== 'api') || !Number.isSafeInteger(userId) || userId <= 0) throw new Error('开票账号标识格式错误')
    return path.join(root, `${siteId}-${userId}.json`)
  }
  function queued<T>(work: () => Promise<T>): Promise<T> {
    const result = tail.then(work)
    tail = result.then(() => undefined, () => undefined)
    return result
  }
  async function load(owner: InvoiceDefaultsOwner): Promise<InvoiceDefaults> {
    const content = await readSafeUtf8File(fileFor(owner), label, maximumBytes)
    // 坏掉的当作没设过：客户在开票页重新选一次就好。
    try { return parseDefaults(JSON.parse(content ?? 'null')) } catch { return emptyDefaults }
  }

  return {
    read: (owner) => queued(() => load(owner)),
    update: (owner, change) => queued(async () => {
      const next = { ...await load(owner), ...change }
      ensureSafeDataDirectory(root, label)
      await writeAtomicSafeUtf8File(fileFor(owner), `${JSON.stringify({ version: 1, ...next })}\n`, label)
      return next
    }),
  }
}
