import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Session } from 'electron'
import { assertNoReparseComponents } from './safe-local-data'
import type { UiAccountLease } from './ui-bridge/core/common'

// 客户在网页作品里填的东西（记的账、写的清单）留在这台电脑上，一个账号的一个作品一份，谁也看不到别人的。
// 每一份就是一个 Electron 持久分区，外面包着的断网、没有 preload、拒绝权限和下载都在 work-view.ts。

/**
 * 一个作品最多留这么多，够记很多年的账、放几十张照片。Chromium 的上限在 Electron 里不起作用（实测定成 100 MB
 * 照样写进去 200 MB，IndexedDB、缓存、文件都一样），一个写坏的作品能把客户的硬盘塞满，所以自己量文件夹、超了就关掉。
 */
const storageLimits = {
  maximumBytes: 200 * 1024 * 1024,
  /** 很多很小的文件也算满：再多下去，数一遍的时间比隔的时间还长。 */
  maximumFiles: 20_000,
  /** 已经超过的还打得开，客户才拿得回里面的东西，只是这一次最多再多写这么些。 */
  extraBytes: 20 * 1024 * 1024,
  extraFiles: 2_000,
  intervalMs: 1_000,
}

export interface WorkStorageSize {
  readonly bytes: number
  readonly files: number
}

const keyPattern = /^[0-9a-f]{32}$/

/** 站点、用户、作品三样一起算，少一样都会让两个人或两个作品共用一份。只给摘要，文件夹名字里看不出是谁的。 */
export function buildWorkStorageKey(account: Pick<UiAccountLease, 'siteId' | 'userId'>, workId: string): string {
  return createHash('sha256').update(JSON.stringify([account.siteId, account.userId, workId])).digest('hex').slice(0, 32)
}

function folderName(storageKey: string): string {
  if (!keyPattern.test(storageKey)) throw new Error('作品的存储名格式错误')
  return `work-${storageKey}`
}

export function workPartition(storageKey: string): string {
  return `persist:${folderName(storageKey)}`
}

/** 浏览器按地址分存储，所以地址也得一直是同一个，换了就读不到上次填的。`.invalid` 保证它永远不是真的网站。 */
export function workHost(storageKey: string): string {
  return `${folderName(storageKey)}.invalid`
}

export function workStorageDirectory(sessionDataDirectory: string, storageKey: string): string {
  return path.join(sessionDataDirectory, 'Partitions', folderName(storageKey))
}

/** 文件夹里一共多大、多少个。有一样超过 enough 就不往下数了。链接不跟进去。 */
export async function measureWorkStorage(directory: string, enough: WorkStorageSize): Promise<WorkStorageSize> {
  let bytes = 0
  let files = 0
  const waiting = [directory]
  for (let next = waiting.pop(); next !== undefined && bytes <= enough.bytes; next = waiting.pop()) {
    // 边写边数：刚列出来就没了的很常见，不算。
    const entries = await fs.promises.readdir(next, { withFileTypes: true }).catch(() => [])
    files += entries.length
    if (files > enough.files) break
    for (const entry of entries) {
      const target = path.join(next, entry.name)
      if (entry.isDirectory()) waiting.push(target)
      else if (entry.isFile()) bytes += await fs.promises.lstat(target).then(({ size }) => size, () => 0)
    }
  }
  return { bytes, files }
}

/** 作品开着的时候一直看着它写了多少，写过头叫一声就不再看。 */
export function watchWorkStorage(directory: string, onFull: () => void, limits: Partial<typeof storageLimits> = {}): () => void {
  const { maximumBytes, maximumFiles, extraBytes, extraFiles, intervalMs } = { ...storageLimits, ...limits }
  let timer: NodeJS.Timeout | null = null
  let stopped = false
  async function check(allowed: WorkStorageSize): Promise<void> {
    const { bytes, files } = await measureWorkStorage(directory, allowed)
    if (stopped) return
    if (bytes > allowed.bytes || files > allowed.files) {
      stopped = true
      onFull()
      return
    }
    timer = setTimeout(() => { void check(allowed) }, intervalMs)
  }
  // 打开时的这一遍要数完：没数完就不知道再多写了多少，已经超的会一打开就被关掉。
  void measureWorkStorage(directory, { bytes: Number.POSITIVE_INFINITY, files: Number.POSITIVE_INFINITY }).then(({ bytes, files }) => {
    if (!stopped) void check({ bytes: Math.max(maximumBytes, bytes + extraBytes), files: Math.max(maximumFiles, files + extraFiles) })
  })
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

/** 删掉整个文件夹。这次运行里开过的作品，Windows 上文件还占着，会失败，留到下次启动、还没人用它时再删。 */
export async function deleteWorkStorage(sessionDataDirectory: string, storageKey: string): Promise<void> {
  const directory = workStorageDirectory(sessionDataDirectory, storageKey)
  assertNoReparseComponents(directory, '作品的存储')
  await fs.promises.rm(directory, { recursive: true, force: true })
}

/** 先清空、再删文件夹：文件夹占着删不掉时，里面的内容也已经没了。从来没打开过的作品没有这个文件夹。 */
export async function clearWorkStorage(sessionDataDirectory: string, storageKey: string, open: (partition: string) => Pick<Session, 'clearStorageData' | 'clearCache'>): Promise<void> {
  if (!fs.existsSync(workStorageDirectory(sessionDataDirectory, storageKey))) return
  const session = open(workPartition(storageKey))
  await session.clearStorageData()
  await session.clearCache()
  await deleteWorkStorage(sessionDataDirectory, storageKey)
}
