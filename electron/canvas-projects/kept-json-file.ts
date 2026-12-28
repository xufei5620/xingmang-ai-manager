import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { assertRecoveryPath, ensureRecoveryDirectory } from '../recovery-files'
import { localPathPresentSync, readSafeUtf8File, renameWithTransientRetrySync, SafeDataReadLimitError, writeAtomicSafeUtf8File } from '../safe-local-data'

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

/** 只有已核实大小超限的文件才按损坏处理。权限、路径和读盘异常仍然阻止写入。 */
async function readSource<T>(file: string, format: KeptJsonFormat<T>): Promise<string | { state: 'missing' } | { state: 'damaged' }> {
  try {
    const text = await readSafeUtf8File(file, format.label, format.maximumBytes)
    return text === null ? { state: 'missing' } : text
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
  if (previous.state === 'ready') return { ...previous, fromBackup: true }
  if (previous.state === 'newer-version') return previous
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

/** 坏了的那份改个名字留在原处，客服还能帮着看，不会被新内容盖掉。 */
function setAside(file: string, label: string, before: fs.BigIntStats | undefined, assertCurrent: () => void): void {
  const parsed = path.parse(file)
  const target = path.join(parsed.dir, `${parsed.name}.damaged-${randomUUID()}${parsed.ext}`)
  renameWithTransientRetrySync(file, target, () => {
    assertCurrent()
    assertRecoveryPath(file)
    assertSameSource(file, label, before)
    if (localPathPresentSync(target)) throw new Error(`${label}没有存上`)
  })
}

/**
 * 先把盘上好的那份留成上一份，再整份换上新的（先写旁边、落盘、再改名）。写到一半断电，盘上不是旧的就是新的。
 * 调用方拿着文件夹的锁。盘上是更新版本存的，不碰。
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

  // 读到可用的主文件时不会读备份。写入前两份都要确认版本，确认完才允许挪动任何一份。
  const backup = backupPath(file)
  const backupBefore = fs.lstatSync(backup, { bigint: true, throwIfNoEntry: false })
  const previous = await readOne(backup, format)
  if (previous.state === 'newer-version') throw new Error(`${format.label}是更新的版本存的`)

  function replace(target: string, content: string, state: 'ready' | 'damaged' | 'missing', snapshot: fs.BigIntStats | undefined) {
    if (state === 'damaged') setAside(target, format.label, snapshot, assertCurrent)
    return writeAtomicSafeUtf8File(target, content, format.label, {
      beforeReplace() {
        assertCurrent()
        if (state === 'ready') assertSameSource(target, format.label, snapshot)
        else if (localPathPresentSync(target)) throw new Error(`${format.label}没有存上`)
      },
    })
  }

  if (reading.state === 'ready' && typeof present === 'string') {
    await replace(backup, present, previous.state, backupBefore)
  }
  await replace(file, text, reading.state, before)
}
