import { isUtf8 } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { assertRecoveryPath, ensureRecoveryDirectory } from '../recovery-files'
import {
  localPathPresentSync, readSafeFileBytes, renameWithTransientRetrySync, SafeDataReadLimitError, writeAtomicSafeBinaryFile, writeAtomicSafeUtf8File,
} from '../safe-local-data'
import { CanvasFailure } from './canvas-failure'

export type KeptReading<T> =
  | { readonly state: 'ready'; readonly value: T }
  | { readonly state: 'newer-version' }
  | { readonly state: 'damaged' }

export type KeptFile<T> = KeptReading<T> & { readonly fromBackup?: true; readonly newerBackupText?: string } | { readonly state: 'missing' }

export interface KeptJsonFormat<T> {
  readonly label: string
  readonly maximumBytes: number
  read(text: string): KeptReading<T>
  /** 只在旧文件未通过校验时尝试修复已知的显示字段。写入新内容始终走严格校验。 */
  recoverMetadata?(text: string): T | null
  /** 仅用于正文损坏但结构、编号仍完整的生成记录。其他文件不能把替代字符当成原文。 */
  canRecoverText?(value: T): boolean
  /** 正文因错误解码而超长时，原始字节可用于核对损坏位置。 */
  recoverOverflow?(bytes: Buffer): KeptReading<T>
  /** 轮换备份会抹掉两份记录之间的分歧。持锁核对后才能替换任意一份。 */
  assertConsistent?(current: T, previous: T): void
}

function backupPath(file: string): string {
  return file + '.bak'
}

type Source<T> = string | { state: 'missing' } | { state: 'newer-version' } | {
  state: 'damaged'
  recoverable?: { value: T; bytes: Buffer }
}

/**
 * 汉字缺了首字节时，解码器会为剩下的每个字节各补一个字符，写满的描述就超长了。
 * 只合并解码时补的字符。原文中真的有替代字符时，以它的完整字节为界分开解码。
 */
function decodeBrokenText(bytes: Buffer): string {
  const literal = Buffer.from('\ufffd')
  let text = ''
  let start = 0
  for (;;) {
    const at = bytes.indexOf(literal, start)
    text += bytes.toString('utf8', start, at < 0 ? bytes.length : at).replace(/\ufffd{2,}/g, '\ufffd')
    if (at < 0) return text
    text += '\ufffd'
    start = at + literal.length
  }
}

/** 搬家与日常读写用同一份原始字节判断，不能先解码再把超长的描述当成整份记录损坏。 */
export function decodeKeptSource<T>(bytes: Buffer, format: KeptJsonFormat<T>): Source<T> {
  const text = bytes.toString('utf8')
  if (isUtf8(bytes)) return text
  // 正文缺字节时仍可能认出新版。读和写都要优先保护新版，不能退回旧备份覆盖它。
  let decoded = format.read(text)
  if (decoded.state === 'damaged' && format.canRecoverText && text.includes('\ufffd\ufffd')) {
    decoded = format.read(decodeBrokenText(bytes))
    if (decoded.state === 'damaged' && format.recoverOverflow) decoded = format.recoverOverflow(bytes)
  }
  if (decoded.state !== 'ready') return decoded
  return format.canRecoverText?.(decoded.value)
    ? { state: 'damaged', recoverable: { value: decoded.value, bytes } }
    : { state: 'damaged' }
}

async function readSource<T>(file: string, format: KeptJsonFormat<T>): Promise<Source<T>> {
  try {
    const bytes = await readSafeFileBytes(file, format.label, format.maximumBytes)
    return bytes === null ? { state: 'missing' } : decodeKeptSource(bytes, format)
  } catch (error) {
    if (error instanceof SafeDataReadLimitError) return { state: 'damaged' }
    throw error
  }
}

function readable<T>(source: KeptReading<T> | Exclude<Source<T>, string>): KeptFile<T> {
  if ('recoverable' in source && source.recoverable) {
    return { state: 'ready', value: source.recoverable.value }
  }
  return source
}

function inspectSource<T>(source: Source<T>, format: KeptJsonFormat<T>): KeptReading<T> | Exclude<Source<T>, string> {
  if (typeof source !== 'string') return source
  const reading = format.read(source)
  if (reading.state !== 'damaged' || !format.recoverMetadata) return reading
  const value = format.recoverMetadata(source)
  return value === null ? reading : { state: 'damaged', recoverable: { value, bytes: Buffer.from(source) } }
}

async function readOne<T>(file: string, format: KeptJsonFormat<T>): Promise<KeptFile<T>> {
  const source = await readSource(file, format)
  return readable(inspectSource(source, format))
}

/**
 * 最新那份坏了就读上一份；两份都读不出来才说坏了。读硬盘本身出错（没权限、盘拔了）照样抛错，
 * 不能当成「坏了」或者「没有」：当成没有，下一步就会拿空的盖上去。
 */
export async function readKeptJson<T>(file: string, format: KeptJsonFormat<T>): Promise<KeptFile<T>> {
  const latest = await readOne(file, format)
  if (latest.state === 'ready' || latest.state === 'newer-version') return latest
  const source = await readSource(backupPath(file), format)
  const previous = readable(inspectSource(source, format))
  if (previous.state === 'newer-version' && typeof source === 'string') {
    return { ...previous, fromBackup: true, newerBackupText: source }
  }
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

function asidePath(file: string, reason: 'damaged' | 'newer-version'): string {
  const parsed = path.parse(file)
  const suffix = reason === 'newer-version' ? 'newer' : 'damaged'
  return path.join(parsed.dir, `${parsed.name}.${suffix}-${randomUUID()}${parsed.ext}`)
}

/** 新版备份不是坏文件，留给能读它的版本时要分得清。 */
function setAside(file: string, label: string, before: fs.BigIntStats | undefined, assertCurrent: () => void, reason: 'damaged' | 'newer-version'): void {
  const target = asidePath(file, reason)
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
  backupVersion: 'previous' | 'current' | { readonly checkedBackup: string } = 'previous',
): Promise<void> {
  const text = JSON.stringify(value)
  if (Buffer.byteLength(text) > format.maximumBytes) throw new Error(`${format.label}超过了能存的大小`)
  // 序列化会丢掉 undefined 等内容。用下次打开时的规则查完实际要写的文本，再碰原件和备份。
  if (format.read(text).state !== 'ready') throw new CanvasFailure('WRITE_FAILED', `${format.label}内容有误，这次没有存上。`)
  assertCurrent()
  ensureRecoveryDirectory(path.dirname(file))
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })
  const present = await readSource(file, format)
  if (present === text && backupVersion === 'previous') return
  const reading = inspectSource(present, format)
  if (reading.state === 'newer-version') throw new Error(`${format.label}是更新的版本存的`)

  // 先查完两份再动手。备份改名不成时，主文件还在原处。
  const backup = backupPath(file)
  const backupBefore = fs.lstatSync(backup, { bigint: true, throwIfNoEntry: false })
  const prior = await readSource(backup, format)
  const previous = typeof prior === 'string' ? format.read(prior) : prior
  // 查账不能占着文件夹锁。拿到锁以后只能恢复核对过的原件，不能覆盖期间修好的正本。
  const restoring = typeof backupVersion === 'object'
  if (restoring && (prior !== backupVersion.checkedBackup || previous.state !== 'newer-version' || readable(reading).state === 'ready')) {
    throw new CanvasFailure('DAMAGED', `${format.label}已经变化，请重新核对。`)
  }
  if (format.assertConsistent) {
    const current = readable(reading)
    const earlier = readable(previous)
    if (current.state === 'ready' && earlier.state === 'ready') format.assertConsistent(current.value, earlier.value)
  }
  function preserveBackup(reason: 'damaged' | 'newer-version') {
    try {
      setAside(backup, format.label, backupBefore, assertCurrent, reason)
    } catch (error) {
      assertCurrent()
      throw new CanvasFailure('WRITE_FAILED', `${format.label}没有存上，${backupRenameProblem(error)}`)
    }
  }
  if (!restoring && (previous.state === 'damaged' || previous.state === 'newer-version')) preserveBackup(previous.state)

  function replace(target: string, content: string, ready: boolean, snapshot: fs.BigIntStats | undefined) {
    return writeAtomicSafeUtf8File(target, content, format.label, {
      beforeReplace() {
        assertCurrent()
        if (restoring && target === file) assertSameSource(backup, format.label, backupBefore)
        if (ready) assertSameSource(target, format.label, snapshot)
        else if (localPathPresentSync(target)) throw new Error(`${format.label}没有存上`)
      },
    })
  }

  if (backupVersion === 'previous' && reading.state === 'ready' && typeof present === 'string') {
    await replace(backup, present, previous.state === 'ready', backupBefore)
  }
  if (reading.state === 'damaged' && 'recoverable' in reading && reading.recoverable) {
    // 不能先移走唯一记着点击或素材编号的文件。先另存原字节，原位替换失败时仍能凭它查回结果。
    const target = asidePath(file, 'damaged')
    await writeAtomicSafeBinaryFile(target, reading.recoverable.bytes, format.label, {
      beforeReplace() {
        assertCurrent()
        assertRecoveryPath(file)
        assertSameSource(file, format.label, before)
        if (localPathPresentSync(target)) throw new Error(`${format.label}没有存上`)
      },
    })
    await replace(file, text, true, before)
  } else {
    if (reading.state === 'damaged') setAside(file, format.label, before, assertCurrent, 'damaged')
    await replace(file, text, reading.state === 'ready', before)
  }
  // 备用文件是唯一的证据。正本落盘后才能移走，否则断电重开会误以为从来没有发过。
  if (restoring) preserveBackup('newer-version')
  // 两份都记下这次的编号以后，调用方才能发出付费请求。
  if (backupVersion !== 'previous') await replace(backup, text, previous.state === 'ready', backupBefore)
}
