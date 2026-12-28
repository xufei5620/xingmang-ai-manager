import { isUtf8 } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { assertRecoveryPath, ensureRecoveryDirectory } from '../recovery-files'
import { localPathPresentSync, readSafeFileBytes, renameWithTransientRetrySync, SafeDataReadLimitError, writeAtomicSafeUtf8File } from '../safe-local-data'
import { CanvasFailure } from './canvas-failure'

export type KeptReading<T> =
  | { readonly state: 'ready'; readonly value: T }
  | { readonly state: 'newer-version' }
  | { readonly state: 'damaged' }

export type KeptFile<T> = KeptReading<T> & { readonly fromBackup?: true } | { readonly state: 'missing' }

export interface KeptJsonFormat<T> {
  readonly label: string
  readonly maximumBytes: number
  read(text: string): KeptReading<T>
}

function backupPath(file: string): string {
  return file + '.bak'
}

/** 解码会把坏字节换成合法的替代字符，正文里的损坏仍可能通过 JSON 校验。权限、路径和读盘异常仍然阻止写入。 */
async function readSource<T>(file: string, format: KeptJsonFormat<T>): Promise<string | { state: 'missing' } | { state: 'damaged' }> {
  try {
    const bytes = await readSafeFileBytes(file, format.label, format.maximumBytes)
    if (bytes === null) return { state: 'missing' }
    return isUtf8(bytes) ? bytes.toString('utf8') : { state: 'damaged' }
  } catch (error) {
    if (error instanceof SafeDataReadLimitError) return { state: 'damaged' }
    throw error
  }
}

async function readOne<T>(file: string, format: KeptJsonFormat<T>): Promise<KeptFile<T>> {
  const source = await readSource(file, format)
  return typeof source === 'string' ? format.read(source) : source
}

/**
 * 最新那份坏了就读上一份；两份都读不出来才说坏了。读硬盘本身出错（没权限、盘拔了）照样抛错，
 * 不能当成「坏了」或者「没有」：当成没有，下一步就会拿空的盖上去。
 */
export async function readKeptJson<T>(file: string, format: KeptJsonFormat<T>): Promise<KeptFile<T>> {
  const latest = await readOne(file, format)
  if (latest.state === 'ready' || latest.state === 'newer-version') return latest
  const previous = await readOne(backupPath(file), format)
  if (previous.state === 'ready' || previous.state === 'newer-version') return { ...previous, fromBackup: true }
  return latest.state === 'missing' && previous.state === 'missing' ? latest : { state: 'damaged' }
}

/** 占用解除前，原件或备份可能已被修复或换走。每次改名、替换前都要核对读过的那一份。 */
function assertSameSource(file: string, label: string, before: fs.BigIntStats | undefined): void {
  const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  if (!before || !current || !current.isFile() || current.nlink !== 1n || current.dev !== before.dev || current.ino !== before.ino
    || current.size !== before.size || current.mtimeNs !== before.mtimeNs || current.ctimeNs !== before.ctimeNs) {
    throw new Error(`${label}没有存上`)
  }
}

/** 新版备份不是坏文件，留给能读它的版本时要分得清。 */
function setAside(file: string, label: string, before: fs.BigIntStats | undefined, assertCurrent: () => void, reason: 'damaged' | 'newer-version'): void {
  const parsed = path.parse(file)
  const suffix = reason === 'newer-version' ? 'newer' : 'damaged'
  const target = path.join(parsed.dir, `${parsed.name}.${suffix}-${randomUUID()}${parsed.ext}`)
  renameWithTransientRetrySync(file, target, () => {
    assertCurrent()
    assertRecoveryPath(file)
    assertSameSource(file, label, before)
    if (localPathPresentSync(target)) throw new Error(`${label}没有存上`)
  })
}

function backupRenameProblem(error: unknown): string {
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  if (code === 'EBUSY' || code === 'EAGAIN') return '备份正被占用，请关闭使用它的程序后重试。'
  if (code === 'EACCES' || code === 'EPERM') return '备份无法改名，请检查文件夹的写入权限或文件是否被占用。'
  if (code === 'EROFS') return '备份所在的文件夹只读，请改为可写后重试。'
  if (code === 'ENOSPC' || code === 'EDQUOT') return '没有足够空间给备份改名，请腾出空间后重试。'
  return '未能给备份改名，请检查素材文件夹后重试。'
}

/**
 * 先把盘上好的那份留成上一份，再整份换上新的（先写旁边、落盘、再改名）。写到一半断电，盘上不是旧的就是新的。
 * 调用方拿着文件夹的锁。新版主文件不碰；读不懂的备份先原样另存，不能让它挡住后续每一次保存。
 */
export async function writeKeptJson<T>(
  file: string, value: T, format: KeptJsonFormat<T>, assertCurrent: () => void,
): Promise<void> {
  const text = JSON.stringify(value)
  if (Buffer.byteLength(text) > format.maximumBytes) throw new Error(`${format.label}超过了能存的大小`)
  assertCurrent()
  ensureRecoveryDirectory(path.dirname(file))
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  const present = await readSource(file, format)
  if (present === text) return
  const reading = typeof present === 'string' ? format.read(present) : present
  if (reading.state === 'newer-version') throw new Error(`${format.label}是更新的版本存的`)

  // 先查完两份再动手。备份改名不成时，主文件还在原处。
  const backup = backupPath(file)
  const backupBefore = fs.lstatSync(backup, { bigint: true, throwIfNoEntry: false })
  const previous = await readOne(backup, format)
  if (previous.state === 'damaged' || previous.state === 'newer-version') {
    try {
      setAside(backup, format.label, backupBefore, assertCurrent, previous.state)
    } catch (error) {
      assertCurrent()
      throw new CanvasFailure('WRITE_FAILED', `${format.label}没有存上，${backupRenameProblem(error)}`)
    }
  }

  function replace(target: string, content: string, ready: boolean, snapshot: fs.BigIntStats | undefined) {
    return writeAtomicSafeUtf8File(target, content, format.label, {
      beforeReplace() {
        assertCurrent()
        if (ready) assertSameSource(target, format.label, snapshot)
        else if (localPathPresentSync(target)) throw new Error(`${format.label}没有存上`)
      },
    })
  }

  if (reading.state === 'ready' && typeof present === 'string') {
    await replace(backup, present, previous.state === 'ready', backupBefore)
  }
  if (reading.state === 'damaged') setAside(file, format.label, before, assertCurrent, 'damaged')
  await replace(file, text, reading.state === 'ready', before)
}
