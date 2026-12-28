// 付过钱的图存不进作品库时先暂存在这里，腾出空间后再补存进去（深查 S-1 第 4 条）。
//
// 以前存不进去就只剩一句「图片已生成但本地保存失败」，已经扣过费的那张图跟着丢了。现在字节先写进
// 软件自己的数据文件夹（和作品库通常不在同一个文件夹，「文档」被拦、画布项目文件夹被拔掉时这里多半
// 还写得进）；这里也写不进（同一块盘满了），就先留在内存里。之后三个时候补存：重新登录或重开软件、
// 软件开着时隔一阵自己再试一次。目标文件已写入的先按原编号找回，其余照旧按内容补存。
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_MAXIMUM_IMAGE_BYTES, inspectAiImage, type AiImageKeptPlace, type AiStoredAsset, type UnsavedImageBytes } from './ai-asset-store'
import { readBoundedFile } from './bounded-file'
import { assertNoReparseComponents, ensureSafeDataDirectory, removeSafeDataFile, removeSafeDataFileSync, writeAtomicSafeBinaryFile } from './safe-local-data'
import { classifyStorageFailure } from './startup-failure'

const FILE_LABEL = '暂存的 AI 图片'
const STASHED_FILE_PATTERN = /^(?:([A-Za-z0-9_-]{43})\.)?[a-f0-9]{64}\.(png|jpg|webp)$/
const USER_DIRECTORY_PATTERN = /^user-([1-9]\d{0,15})$/
// 一张图最大 64 MB（AiAssetStore 的上限）。暂存只是兜底，盘上、内存里各自有个总量上限，所有账号合起来算，
// 超了就不再收：宁可这一张照旧丢掉，也不能把本来就快满的盘或者内存再撑爆。
const DEFAULT_MAXIMUM_DISK_BYTES = 512 * 1024 * 1024
const DEFAULT_MAXIMUM_MEMORY_BYTES = 128 * 1024 * 1024
// 软件开着时自己再试的间隔：越往后越疏，到 30 分钟封顶，都存好了就停。
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000]

export type AiUnsavedImagePlace = AiImageKeptPlace

export type AiUnsavedImageEvent =
  | { kind: 'kept'; userId: number; place: AiUnsavedImagePlace; bytes: number; diskError?: unknown }
  | { kind: 'dropped'; userId: number; bytes: number; diskError?: unknown }
  | { kind: 'restored'; userId: number; place: AiUnsavedImagePlace; assetId: string }
  | { kind: 'restore-failed'; userId: number; place: AiUnsavedImagePlace; error: unknown }

/** 补存去的地方：账号的作品库。原件已落盘的那一笔要先按生成编号核对。 */
export interface AiUnsavedImageTarget {
  storeLocalFile(userId: number, filePath: string): Promise<AiStoredAsset>
  storeLocalBytes(userId: number, bytes: Buffer): Promise<AiStoredAsset>
  restorePublishedImage?(userId: number, bytes: Buffer, assetId: string, check?: () => void): Promise<AiStoredAsset>
}

type RecoveryDisposition = 'classic' | 'complete' | 'review'

interface ImageRecovery {
  currentUserId(): number | null
  capture(userId: number): () => void
  inspect(userId: number): Promise<RecoveryDisposition>
  flush(userId: number): Promise<RecoveryDisposition>
}

interface StashSession {
  userId: number
  recovery: ImageRecovery
  check: () => void
}

export interface AiUnsavedImageStashOptions {
  /** 软件自己的数据文件夹里的一个子文件夹，按账号再分一层 user-<id>。 */
  root: string
  target: AiUnsavedImageTarget
  /** 接管后，旧暂存目录只能由跨版本收件箱处理。 */
  recovery?: ImageRecovery
  log?: (event: AiUnsavedImageEvent) => void
  maximumDiskBytes?: number
  maximumMemoryBytes?: number
  retryDelaysMs?: readonly number[]
  /** 过 delayMs 再跑一次补存；测试里换成假的，由测试决定什么时候跑。 */
  scheduleRetry?: (run: () => Promise<void>, delayMs: number) => void
}

interface MemoryEntry {
  key: string
  bytes: Buffer
}

export interface AiUnsavedImageLogEntry {
  level: 'info' | 'warn'
  event: string
  message: string
  detail: Record<string, unknown>
}

/** 运行日志里那一行：客服看得出图暂存在哪、补存好了没有、为什么没补存上。没有路径，没有图本身。 */
export function unsavedImageLogEntry(event: AiUnsavedImageEvent): AiUnsavedImageLogEntry {
  switch (event.kind) {
    case 'kept':
      return {
        level: 'warn',
        event: 'asset.unsaved.kept',
        message: event.place === 'disk'
          ? '付过费的图存不进作品库，已先暂存，腾出空间后自动补存'
          : '付过费的图存不进作品库，暂存文件夹也写不进，先留在内存里，软件开着时会再补存',
        detail: { userId: event.userId, place: event.place, bytes: event.bytes, ...(event.diskError ? { diskError: event.diskError } : {}) },
      }
    case 'dropped':
      return {
        level: 'warn',
        event: 'asset.unsaved.dropped',
        message: '付过费的图存不进作品库，暂存也放不下了，这张没能留住',
        detail: { userId: event.userId, bytes: event.bytes, ...(event.diskError ? { diskError: event.diskError } : {}) },
      }
    case 'restored':
      return {
        level: 'info',
        event: 'asset.unsaved.restored',
        message: '暂存的图已补存进作品库',
        detail: { userId: event.userId, place: event.place, assetId: event.assetId },
      }
    case 'restore-failed':
      return {
        level: 'warn',
        event: 'asset.unsaved.restore-failed',
        message: '暂存的图这次还没能补存进作品库，稍后再试',
        detail: { userId: event.userId, place: event.place, error: event.error },
      }
  }
}

function scheduleWithTimer(run: () => Promise<void>, delayMs: number): void {
  const timer = setTimeout(() => { void run() }, delayMs)
  // 只是兜底的补存，不该拖住软件退出。
  timer.unref?.()
}

function assertUserId(userId: number): void {
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('暂存图片的账号标识格式错误')
}

/** 按内容起名：同一张图暂存两次只占一份，补存时也认得出是同一张。 */
export function stashedImageFileName(bytes: Buffer): string {
  const { extension } = inspectAiImage(bytes)
  return `${createHash('sha256').update(bytes).digest('hex')}.${extension}`
}

function stashName(userId: number, bytes: Buffer, assetId?: string): string {
  if (assetId === undefined) return stashedImageFileName(bytes)
  if (!/^[A-Za-z0-9_-]{43}$/.test(assetId)) throw new Error('暂存图片的作品编号无效')
  const { extension } = inspectAiImage(bytes)
  const digest = createHash('sha256').update(String(userId) + '\0' + assetId + '\0').update(bytes).digest('hex')
  return assetId + '.' + digest + '.' + extension
}

async function listStashedFiles(directory: string, session?: StashSession): Promise<Array<{ name: string; size: number }>> {
  if (session) {
    session.check()
    assertNoReparseComponents(directory, FILE_LABEL)
  }
  let entries: fs.Dirent[]
  try {
    entries = await fs.promises.readdir(directory, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  session?.check()
  const files: Array<{ name: string; size: number }> = []
  for (const entry of entries) {
    if (!entry.isFile() || !STASHED_FILE_PATTERN.test(entry.name)) continue
    const stats = await fs.promises.lstat(path.join(directory, entry.name)).catch(() => null)
    session?.check()
    if (session && !stats) throw new Error('暂存图片大小无法确认')
    if (stats?.isFile()) files.push({ name: entry.name, size: stats.size })
  }
  return files.sort((left, right) => left.name.localeCompare(right.name))
}

/** 盘满了接着试下一张也是白试；别的原因（某一张坏了）只跳过这一张。 */
function stopsTheRound(error: unknown): boolean {
  return classifyStorageFailure(error) === 'disk-full'
}

async function assertClassic(session: StashSession): Promise<void> {
  session.check()
  const mode = await session.recovery.inspect(session.userId)
  session.check()
  if (mode !== 'classic') throw new Error('暂存图片已转交找回服务，请稍后核对')
}

async function readStashedImage(filePath: string, userId: number, session?: StashSession): Promise<Buffer> {
  session?.check()
  const bytes = await readBoundedFile(filePath, DEFAULT_MAXIMUM_IMAGE_BYTES, FILE_LABEL)
  session?.check()
  const name = path.basename(filePath)
  if (stashName(userId, bytes, STASHED_FILE_PATTERN.exec(name)?.[1]) !== name) throw new Error('暂存图片内容与文件名不符')
  return bytes
}

export class AiUnsavedImageStash {
  private readonly root: string
  private readonly newImageRoot: string
  private readonly recovery?: ImageRecovery
  private readonly knownDiskBytes = new Map<string, number>()
  private retrySession?: StashSession
  private readonly target: AiUnsavedImageTarget
  private readonly log: (event: AiUnsavedImageEvent) => void
  private readonly maximumDiskBytes: number
  private readonly maximumMemoryBytes: number
  private readonly retryDelaysMs: readonly number[]
  private readonly schedule: (run: () => Promise<void>, delayMs: number) => void
  private readonly memory = new Map<number, MemoryEntry[]>()
  private queue: Promise<unknown> = Promise.resolve()
  private retryPending = false
  private retryAttempt = 0

  constructor(options: AiUnsavedImageStashOptions) {
    this.root = path.resolve(options.root)
    this.newImageRoot = `${this.root}-after-takeover`
    this.recovery = options.recovery
    this.target = options.target
    this.log = options.log ?? (() => undefined)
    this.maximumDiskBytes = options.maximumDiskBytes ?? DEFAULT_MAXIMUM_DISK_BYTES
    this.maximumMemoryBytes = options.maximumMemoryBytes ?? DEFAULT_MAXIMUM_MEMORY_BYTES
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
    this.schedule = options.scheduleRetry ?? scheduleWithTimer
    if (this.retryDelaysMs.length === 0 || this.retryDelaysMs.some((delay) => !Number.isSafeInteger(delay) || delay < 1)) {
      throw new Error('暂存图片的重试间隔配置无效')
    }
  }

  /**
   * Keeps the bytes of a paid image that could not be stored. Never throws: it
   * runs while the store is already failing, and its own failure must not
   * replace the error the person reads. Returns where the bytes ended up, or
   * null when they could not be kept anywhere.
   */
  keep(userId: number, bytes: UnsavedImageBytes): Promise<AiUnsavedImagePlace | null> {
    const session = this.capture(userId)
    return this.enqueue(async () => {
      assertUserId(userId)
      const fileName = stashName(userId, bytes, bytes.publishedAssetId)
      let diskError: unknown
      try {
        await this.keepOnDisk(userId, fileName, bytes, session)
        this.log({ kind: 'kept', userId, place: 'disk', bytes: bytes.length })
        this.scheduleRetry(session)
        return 'disk'
      } catch (error) {
        diskError = error
      }
      if (this.keepInMemory(userId, fileName, bytes)) {
        this.log({ kind: 'kept', userId, place: 'memory', bytes: bytes.length, diskError })
        this.scheduleRetry(session)
        return 'memory'
      }
      this.log({ kind: 'dropped', userId, bytes: bytes.length, diskError })
      return null
    }).catch(() => null)
  }

  /**
   * 把这个账号暂存着的图补存进作品库。不抛错，返回这次补存好了几张。还有没补存上的（登录时盘还满着、暂存文件夹一时读不了），
   * 软件开着时隔一阵接着试，不用等下次重开。
   */
  flush(userId: number): Promise<number> {
    const session = this.capture(userId)
    if (session) return this.flushSession(session, 0)
    return this.enqueue(async () => {
      const { restored } = await this.flushUser(userId)
      const pending = await this.pendingUserIds()
      if (pending.unreadable || pending.users.includes(userId)) this.scheduleRetry()
      return restored
    }).catch(() => 0)
  }

  // Bind before enqueueing. A queued callback or timer must not acquire a
  // fresh lease after A signs out and signs back in as A.
  private capture(userId: number): StashSession | undefined {
    const recovery = this.recovery
    if (!recovery) return
    try {
      assertUserId(userId)
      if (recovery.currentUserId() === userId) return { userId, recovery, check: recovery.capture(userId) }
    } catch {
      // A paid result can still be held in memory for its owner until login.
    }
    return { userId, recovery, check: () => { throw new Error('暂存图片的账号已切换') } }
  }

  private flushSession(session: StashSession, attempt: number): Promise<number> {
    return this.enqueue(async () => {
      session.check()
      const { userId, recovery } = session
      try {
        const mode = await recovery.flush(userId)
        session.check()
        const result = await this.flushUser(userId, session, mode === 'classic')
        session.check()
        if (result.pending || mode === 'review') this.scheduleRetry(session, attempt)
        else this.retrySession = undefined
        return result.restored
      } catch {
        session.check()
        this.log({ kind: 'restore-failed', userId, place: 'disk', error: new Error('暂存图片找回状态待核对') })
        this.scheduleRetry(session, attempt)
        return 0
      }
    }).catch(() => 0)
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  private userDirectory(userId: number, root = this.root): string {
    return path.join(root, `user-${userId}`)
  }

  // Guarded runs may only measure the signed-in owner's permitted directories.
  // Keep counting known allocations without rediscovering other users' files.
  private async measureDirectory(directory: string, session?: StashSession) {
    const files = await listStashedFiles(directory, session)
    if (session) {
      session.check()
      this.knownDiskBytes.set(directory, files.reduce((sum, file) => sum + file.size, 0))
    }
    return files
  }

  private async keepOnDisk(userId: number, fileName: string, bytes: UnsavedImageBytes, session?: StashSession): Promise<void> {
    session?.check()
    const classic = !session || await session.recovery.inspect(userId) === 'classic'
    session?.check()
    // The cross-version inbox only understands the original digest-only names.
    // New receipts must remain reachable even if takeover occurs before retry.
    const root = session && (!classic || bytes.publishedAssetId) ? this.newImageRoot : this.root
    const directory = this.userDirectory(userId, root)
    ensureSafeDataDirectory(root, FILE_LABEL)
    ensureSafeDataDirectory(directory, FILE_LABEL)
    const files = await this.measureDirectory(directory, session)
    session?.check()
    if (files.some((file) => file.name === fileName)) {
      if (session || bytes.publishedAssetId) await readStashedImage(path.join(directory, fileName), userId, session)
      return
    }
    if (session && classic) {
      const other = root === this.root ? this.newImageRoot : this.root
      await this.measureDirectory(this.userDirectory(userId, other), session)
    }
    const used = session ? [...this.knownDiskBytes.values()].reduce((sum, size) => sum + size, 0) : await this.diskBytesInUse()
    if (used + bytes.length > this.maximumDiskBytes) throw new Error('暂存的 AI 图片已经太多了')
    if (session && classic) await assertClassic(session)
    session?.check()
    await writeAtomicSafeBinaryFile(path.join(directory, fileName), bytes, FILE_LABEL, {
      beforeReplace: session && classic ? () => assertClassic(session) : session?.check,
    })
    if (session) this.knownDiskBytes.set(directory, (this.knownDiskBytes.get(directory) ?? 0) + bytes.length)
  }

  /**
   * 盘上所有账号暂存着的字节数合计。上限管的是整个暂存文件夹，不是每个账号各一份：几个账号共用一台电脑、
   * 各自存满也不能叠成几倍（11-18 复核 A06，总单 #63），跟内存那份上限一样。哪个账号的文件夹读不了就说不清
   * 用了多少，这一张不往盘上放（照样先留在内存里）：宁可少暂存，也不把快满的盘再撑爆。
   */
  private async diskBytesInUse(): Promise<number> {
    let total = 0
    for (const entry of await fs.promises.readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !USER_DIRECTORY_PATTERN.test(entry.name)) continue
      for (const file of await listStashedFiles(path.join(this.root, entry.name))) total += file.size
    }
    return total
  }

  private keepInMemory(userId: number, key: string, bytes: Buffer): boolean {
    const entries = this.memory.get(userId) ?? []
    if (entries.some((entry) => entry.key === key)) return true
    let used = 0
    for (const list of this.memory.values()) for (const entry of list) used += entry.bytes.length
    if (used + bytes.length > this.maximumMemoryBytes) return false
    entries.push({ key, bytes })
    this.memory.set(userId, entries)
    return true
  }

  private restoreBytes(userId: number, key: string, bytes: Buffer, session?: StashSession): Promise<AiStoredAsset> {
    const assetId = STASHED_FILE_PATTERN.exec(key)?.[1]
    if (!assetId) return this.target.storeLocalBytes(userId, bytes)
    if (!this.target.restorePublishedImage) throw new Error('暂存图片需核对原作品，请稍后重试')
    return this.target.restorePublishedImage(userId, bytes, assetId, session?.check)
  }

  private async flushUser(userId: number, session?: StashSession, classic = true): Promise<{ restored: number; pending: boolean }> {
    assertUserId(userId)
    let restored = 0
    let pending = false
    const entries = this.memory.get(userId) ?? []
    for (const entry of [...entries]) {
      session?.check()
      try {
        const asset = await this.restoreBytes(userId, entry.key, entry.bytes, session)
        session?.check()
        entries.splice(entries.indexOf(entry), 1)
        restored += 1
        this.log({ kind: 'restored', userId, place: 'memory', assetId: asset.assetId })
      } catch (error) {
        session?.check()
        pending = true
        this.log({ kind: 'restore-failed', userId, place: 'memory', error })
        if (stopsTheRound(error)) return { restored, pending }
        // 一张存不进又不是盘满：留着它，接着试后面的，免得一张坏的把后面的都堵住。
      }
    }
    if (entries.length === 0) this.memory.delete(userId)
    // 新作品与待找回的旧图分开。即使找回服务还在核对，已知由本版新建的图也能正常补存。
    const roots = session ? [this.newImageRoot] : []
    if (classic) roots.push(this.root)
    for (const root of roots) {
      const directory = this.userDirectory(userId, root)
      const legacy = session && root === this.root ? session : undefined
      let files: Array<{ name: string; size: number }>
      try {
        if (legacy) await assertClassic(legacy)
        files = await this.measureDirectory(directory, session)
      } catch (error) {
        session?.check()
        pending = true
        this.log({ kind: 'restore-failed', userId, place: 'disk', error })
        continue
      }
      for (const file of files) {
        const filePath = path.join(directory, file.name)
        try {
          if (legacy) await assertClassic(legacy)
          session?.check()
          // The classic store enforces I8 itself. The separate directory also
          // binds the imported bytes to the digest and format in the file name.
          const bytes = (session && !legacy) || STASHED_FILE_PATTERN.exec(file.name)?.[1]
            ? await readStashedImage(filePath, userId, session) : undefined
          session?.check()
          const asset = bytes
            ? await this.restoreBytes(userId, file.name, bytes, session)
            : await this.target.storeLocalFile(userId, filePath)
          if (legacy) await assertClassic(legacy)
          session?.check()
          if (session) {
            // Don't yield between the last session check and removing a copy.
            removeSafeDataFileSync(filePath, FILE_LABEL)
            this.knownDiskBytes.set(directory, (this.knownDiskBytes.get(directory) ?? 0) - file.size)
          } else {
            await removeSafeDataFile(filePath, FILE_LABEL).catch(() => undefined)
          }
          restored += 1
          this.log({ kind: 'restored', userId, place: 'disk', assetId: asset.assetId })
        } catch (error) {
          session?.check()
          pending = true
          this.log({ kind: 'restore-failed', userId, place: 'disk', error })
          if (stopsTheRound(error)) return { restored, pending }
        }
      }
    }
    return { restored, pending }
  }

  /**
   * 还有图等着补存的账号。暂存文件夹一时读不了（杀毒软件、同步盘正占着，一时没权限）说不清里面有没有，
   * 不能当它空了：读不了的那个账号照样算还有，整个暂存文件夹读不了就记 unreadable，隔一阵接着试
   * （11-18 复核 A05，总单 #62）。只有文件夹不在才是真没有。
   */
  private async pendingUserIds(): Promise<{ users: number[]; unreadable: boolean }> {
    const users = new Set<number>(this.memory.keys())
    let unreadable = false
    let entries: fs.Dirent[] = []
    try {
      entries = await fs.promises.readdir(this.root, { withFileTypes: true })
    } catch (error) {
      // 文件夹还没建过（从没暂存过）：只看内存里的。
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') unreadable = true
    }
    for (const entry of entries) {
      const match = entry.isDirectory() ? USER_DIRECTORY_PATTERN.exec(entry.name) : null
      if (!match) continue
      const files = await listStashedFiles(path.join(this.root, entry.name)).catch(() => null)
      if (files === null || files.length > 0) users.add(Number(match[1]))
    }
    return { users: [...users], unreadable }
  }

  private scheduleRetry(session?: StashSession, attempt = 0): void {
    if (session) {
      try {
        session.check()
      } catch {
        return
      }
      if (this.retrySession) {
        try {
          this.retrySession.check()
          return
        } catch {
          // An old timer must neither run for the new session nor block its retries.
        }
      }
      this.retrySession = session
      this.schedule(async () => {
        if (this.retrySession !== session) return
        this.retrySession = undefined
        await this.flushSession(session, attempt + 1)
      }, this.retryDelaysMs[Math.min(attempt, this.retryDelaysMs.length - 1)])
      return
    }
    if (this.retryPending) return
    this.retryPending = true
    const delay = this.retryDelaysMs[Math.min(this.retryAttempt, this.retryDelaysMs.length - 1)]
    this.schedule(async () => {
      this.retryPending = false
      await this.retry()
    }, delay)
  }

  private async retry(): Promise<void> {
    const remaining = await this.enqueue(async () => {
      for (const userId of (await this.pendingUserIds()).users) await this.flushUser(userId)
      const pending = await this.pendingUserIds()
      return pending.users.length + (pending.unreadable ? 1 : 0)
    }).catch(() => 1)
    if (remaining === 0) {
      this.retryAttempt = 0
      return
    }
    this.retryAttempt += 1
    this.scheduleRetry()
  }
}
