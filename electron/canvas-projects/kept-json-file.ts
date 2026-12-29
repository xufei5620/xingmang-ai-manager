import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { assertRecoveryPath, ensureRecoveryDirectory } from '../recovery-files'
import { localPathPresentSync, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'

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

async function readOne<T>(file: string, format: KeptJsonFormat<T>): Promise<KeptFile<T>> {
  const text = await readSafeUtf8File(file, format.label, format.maximumBytes)
  return text === null ? { state: 'missing' } : format.read(text)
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
  return latest.state === 'missing' && previous.state === 'missing' ? latest : { state: 'damaged' }
}

/** 坏了的那份改个名字留在原处，客服还能帮着看，不会被新内容盖掉。 */
function setAside(file: string, label: string): void {
  assertRecoveryPath(file)
  const parsed = path.parse(file)
  const target = path.join(parsed.dir, `${parsed.name}.damaged-${randomUUID()}${parsed.ext}`)
  if (localPathPresentSync(target)) throw new Error(`${label}没有存上`)
  fs.renameSync(file, target)
}

/**
 * 先把盘上好的那份留成上一份，再整份换上新的（先写旁边、落盘、再改名）。写到一半断电，盘上不是旧的就是新的。
 * 调用方拿着文件夹的锁。盘上是更新版本存的，不碰。
 */
export async function writeKeptJson<T>(
  file: string, value: T, format: KeptJsonFormat<T>, assertCurrent: () => void,
  backup: 'previous' | 'current' = 'previous',
): Promise<void> {
  const text = JSON.stringify(value)
  if (Buffer.byteLength(text) > format.maximumBytes) throw new Error(`${format.label}超过了能存的大小`)
  assertCurrent()
  ensureRecoveryDirectory(path.dirname(file))
  const present = await readSafeUtf8File(file, format.label, format.maximumBytes)
  if (present === text) return
  if (present !== null) {
    const reading = format.read(present)
    if (reading.state === 'newer-version') throw new Error(`${format.label}是更新的版本存的`)
    if (reading.state === 'ready') {
      await writeAtomicSafeUtf8File(backupPath(file), present, format.label, { beforeReplace: assertCurrent })
    } else setAside(file, format.label)
  }
  await writeAtomicSafeUtf8File(file, text, format.label, { beforeReplace: assertCurrent })
  // 付费重试在下一次写盘前就会发出去。两份都记下这次的编号以后，调用方才能发。
  if (backup === 'current') await writeAtomicSafeUtf8File(backupPath(file), text, format.label, { beforeReplace: assertCurrent })
}
