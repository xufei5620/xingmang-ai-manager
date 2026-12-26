import fs from 'node:fs'
import path from 'node:path'
import { readBoundedFile } from '../../bounded-file'
import { sameLocalPathIdentity } from '../../path-identity'
import { resolveRelocatedPath } from '../../relocated-folders'
import { assertNoReparseComponents } from '../../safe-local-data'
import { retryTransientRead } from '../../session-read-retry'
import { NATIVE_CHAT_CUSTOMER_MESSAGES, NativeChatAdapterError } from '../types'

const HISTORY_FILE_LABEL = '对话记录'
const LINES_PER_SLICE = 500
const LINE_FEED = 0x0a
const CHANGED_READ_RETRY_DELAYS_MS = [100, 400]

/** reason 只进主进程日志，不给客户看，也不许带路径和对话内容。 */
export function historyReadFailed(reason: string): NativeChatAdapterError {
  return new NativeChatAdapterError('CONVERSATION_READ_FAILED', reason, {
    customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_READ_FAILED,
    retryable: true,
    actionHint: 'retry',
  })
}

/** 单独一句：太长的对话再读多少次都一样，不能叫客户重试。 */
export function historyTooLarge(reason: string): NativeChatAdapterError {
  return new NativeChatAdapterError('CONVERSATION_READ_FAILED', reason, {
    customerMessage: '这段对话过长，暂时打不开。',
    retryable: false,
    actionHint: 'none',
  })
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw historyReadFailed('aborted')
}

/** Windows 上工具有时把真实位置写成 `\\?\D:\…`，不去掉前缀就跟平常的写法对不上。只认盘符，网络位置原样留着。 */
export function stripVerbatimPrefix(value: string): string {
  return value.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '')
}

export function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/**
 * 客户把工具的目录搬到别的盘以后，工具报回来的是搬过去的真实位置，手上的还是原来那个，
 * 所以两边都换成实际位置再比。换不换由 resolveRelocatedPath 定：不该跟的链接原样留在路径里，
 * 后面的 assertNoReparseComponents 照旧拒绝。
 */
export function isInsideRecordRoot(root: string, target: string): boolean {
  return isPathInside(resolveRelocatedPath(root), resolveRelocatedPath(target))
}

function comparableFolder(value: string): string {
  // 主目录搬过盘时，两边可能一个写原来的位置、一个写搬过去的位置；文件夹删了也换得出来。
  const resolved = resolveRelocatedPath(stripVerbatimPrefix(value))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * 项目文件夹可能已经删了、改了名，或者在没插上的盘里，旧对话照样要能打开：先按写法比，不要求它还在；
 * 写法不一样再看是不是同一个位置，那就只有文件夹还在时才认得出。
 */
export function sameProjectFolder(recorded: unknown, requested: string): boolean {
  if (typeof recorded !== 'string' || !path.isAbsolute(recorded)) return false
  if (comparableFolder(recorded) === comparableFolder(requested) || sameLocalPathIdentity(recorded, requested)) return true
  // 工具记的是换过链接之后的真实位置（macOS 的 /tmp、搬过家的主目录），这边存的可能还是原来那个。
  try {
    return sameLocalPathIdentity(fs.realpathSync.native(recorded), fs.realpathSync.native(requested))
  } catch {
    return false
  }
}

/** 工具可能正好在往里写，读到一半变了就等一下再读，两次都不行才算读不到。 */
async function readSettledFile(filePath: string, maximumBytes: number): Promise<Buffer> {
  for (const delay of CHANGED_READ_RETRY_DELAYS_MS) {
    try {
      return await retryTransientRead(() => readBoundedFile(filePath, maximumBytes, HISTORY_FILE_LABEL))
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('发生变化')) throw error
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  return await retryTransientRead(() => readBoundedFile(filePath, maximumBytes, HISTORY_FILE_LABEL))
}

export async function readHistoryFile(root: string, filePath: string, maximumBytes: number): Promise<Buffer> {
  if (!isInsideRecordRoot(root, filePath)) throw historyReadFailed('record outside of its root')
  try {
    // 从工具的目录往下逐级查：中间任何一级被换成链接，都可能把别处的文件当成对话读出来。
    assertNoReparseComponents(path.dirname(filePath), HISTORY_FILE_LABEL)
    if (fs.lstatSync(resolveRelocatedPath(filePath)).size > maximumBytes) throw historyTooLarge('record too large')
    return await readSettledFile(filePath, maximumBytes)
  } catch (error) {
    if (error instanceof NativeChatAdapterError) throw error
    const code = (error as NodeJS.ErrnoException).code
    throw historyReadFailed(typeof code === 'string' ? `record unreadable: ${code}` : 'record rejected')
  }
}

export function assertHistoryFile(root: string, filePath: string, maximumBytes: number): void {
  if (!isInsideRecordRoot(root, filePath)) throw historyReadFailed('record outside of its root')
  let stats: fs.Stats
  try {
    assertNoReparseComponents(filePath, HISTORY_FILE_LABEL)
    stats = fs.lstatSync(resolveRelocatedPath(filePath))
  } catch {
    throw historyReadFailed('record rejected')
  }
  if (!stats.isFile() || stats.nlink !== 1) throw historyReadFailed('record rejected')
  if (stats.size > maximumBytes) throw historyTooLarge('record too large')
}

/** 目录下一层里的文件夹名；链接不算，读不到按没有处理。 */
export async function listChildDirectories(directory: string, maximumEntries: number): Promise<string[]> {
  try {
    assertNoReparseComponents(directory, HISTORY_FILE_LABEL)
    const entries = await retryTransientRead(() => fs.promises.readdir(resolveRelocatedPath(directory), { withFileTypes: true }))
    if (entries.length > maximumEntries) throw historyReadFailed('too many record folders')
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
  } catch {
    throw historyReadFailed('record folder unreadable')
  }
}

export interface JsonLinesResult {
  readonly rows: number
  readonly skipped: number
}

/**
 * 逐行解析。坏行、超长的行跳过并计数；长对话有几十兆，隔一批让一次主线程，不然界面会卡住。
 */
export async function forEachJsonLine(
  bytes: Buffer,
  options: { readonly maximumLineBytes: number; readonly signal?: AbortSignal },
  visit: (row: unknown) => void,
): Promise<JsonLinesResult> {
  let rows = 0
  let skipped = 0
  let start = 0
  let sinceYield = 0
  while (start < bytes.length) {
    const found = bytes.indexOf(LINE_FEED, start)
    const end = found < 0 ? bytes.length : found
    if (end - start > options.maximumLineBytes) {
      skipped += 1
    } else {
      const line = bytes.toString('utf8', start, end).trim()
      if (line) {
        try {
          visit(JSON.parse(line))
          rows += 1
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          skipped += 1
        }
      }
    }
    start = end + 1
    sinceYield += 1
    if (sinceYield >= LINES_PER_SLICE) {
      sinceYield = 0
      await new Promise((resolve) => setImmediate(resolve))
      throwIfAborted(options.signal)
    }
  }
  return { rows, skipped }
}
