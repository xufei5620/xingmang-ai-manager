/**
 * 开关的站点由安装包指定。与经典版的 service-switches.json 分开保存，
 * 覆盖安装另一套包、退回经典版再升级，都不能抹掉已经验过的时间。
 */
import path from 'node:path'
import { isRecord } from './input-guards'
import type { PackageSite } from './package-site'
import { ensureSafeDataDirectory, readSafeUtf8FileSync, writeAtomicSafeUtf8File } from './safe-local-data'
import { buildServiceSwitchesPayload, parseSignedServiceSwitches, type ServiceStatus, type SignedServiceSwitches } from './service-status'

const storeLabel = '远程开关记录'
const maxStoreBytes = 32 * 1024

interface ServiceSwitchesOptions {
  site: PackageSite
  publicKeys?: readonly string[]
  now?: () => Date
}

export interface ServiceSwitchesStore {
  read(): SignedServiceSwitches | null
  write(switches: SignedServiceSwitches): Promise<void>
}

export function parseStoredServiceSwitches(content: string, options: ServiceSwitchesOptions): SignedServiceSwitches | null {
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch {
    return null
  }
  if (!isRecord(value) || value.version !== 2 || value.site !== options.site) return null
  return parseSignedServiceSwitches(value, 'stored', { packageSite: options.site, publicKeys: options.publicKeys })
}

export function createServiceSwitchesStore(options: ServiceSwitchesOptions & {
  filePath: string
  onConflict?: () => void
}): ServiceSwitchesStore {
  if (!path.isAbsolute(options.filePath)) throw new Error('远程开关记录必须使用绝对路径。')
  let queue: Promise<void> = Promise.resolve()
  let stored: SignedServiceSwitches | null | undefined

  // A failed read leaves the revision unknown. Retry it in the write queue
  // and let the write fail if the previous revision is still unavailable.
  function load(): SignedServiceSwitches | null {
    if (stored === undefined) {
      const content = readSafeUtf8FileSync(options.filePath, storeLabel, maxStoreBytes)
      stored = content === null ? null : parseStoredServiceSwitches(content, options)
    }
    return stored
  }

  function read(): SignedServiceSwitches | null {
    try {
      return structuredClone(load())
    } catch {
      return null
    }
  }

  function write(switches: SignedServiceSwitches): Promise<void> {
    const next = parseSignedServiceSwitches(switches, options.now?.() ?? new Date(), {
      packageSite: options.site,
      publicKeys: options.publicKeys,
    })
    if (!next) return queue
    // Compare inside the queue, not when scheduling. A failed write never
    // advances the clock, and a caller can safely retry the same snapshot.
    const result = queue.then(async () => {
      const current = load()
      if (current && next.switchesUpdatedAt <= current.switchesUpdatedAt) {
        if (next.switchesUpdatedAt === current.switchesUpdatedAt
          && buildServiceSwitchesPayload(next, options.site) !== buildServiceSwitchesPayload(current, options.site)) {
          options.onConflict?.()
        }
        return
      }
      const content = `${JSON.stringify({ version: 2, site: options.site, ...next })}\n`
      ensureSafeDataDirectory(path.dirname(options.filePath), storeLabel)
      await writeAtomicSafeUtf8File(options.filePath, content, storeLabel)
      stored = next
    })
    queue = result.catch(() => undefined)
    return result
  }

  return { read, write }
}

/** 更新、充值、定时刷新共用落盘成功的那份。开关没存成也不影响同一份文件里的发布保护。 */
export async function applyStoredServiceSwitches(
  status: ServiceStatus | null,
  store: ServiceSwitchesStore,
  onWriteFailure: (error: unknown) => void,
): Promise<ServiceStatus | null> {
  if (!status) return null
  const { switchesUpdatedAt, serviceSwitchesSignature, featuresOff, paymentMethodsOff, knownIssues, ...rest } = status
  if (switchesUpdatedAt && serviceSwitchesSignature && featuresOff && paymentMethodsOff && knownIssues) {
    await store.write({ switchesUpdatedAt, serviceSwitchesSignature, featuresOff, paymentMethodsOff, knownIssues }).catch(onWriteFailure)
  }
  return { ...rest, ...store.read() }
}
