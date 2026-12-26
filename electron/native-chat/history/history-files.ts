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

/** reason 只进主进程日志，不给客户看，也不许带路径和对话内容。 */
export function historyReadFailed(reason: string): NativeChatAdapterError {
  return new NativeChatAdapterError('CONVERSATION_READ_FAILED', reason, {
    customerMessage: NATIVE_CHAT_CUSTOMER_MESSAGES.CONVERSATION_READ_FAILED,
    retryable: true,
    actionHint: 'retry',
  })
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw historyReadFailed('aborted')
}

export function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** 项目文件夹可能已经被客户删掉了，只比位置，不要求它还在。 */
export function sameProjectFolder(recorded: unknown, requested: string): boolean {
  if (typeof recorded !== 'string' || !path.isAbsolute(recorded)) return false
  if (sameLocalPathIdentity(recorded, requested)) return true
  // 工具记的是换过链接之后的真实位置（macOS 的 /tmp、搬过家的主目录），这边存的可能还是原来那个。
  try {
    return sameLocalPathIdentity(fs.realpathSync.native(recorded), fs.realpathSync.native(requested))
  } catch {
    return false
  }
}

export async function readHistoryFile(root: string, filePath: string, maximumBytes: number): Promise<Buffer> {
  if (!isPathInside(root, filePath)) throw historyReadFailed('record outside of its root')
  try {
    // 从工具的目录往下逐级查：中间任何一级被换成链接，都可能把别处的文件当成对话读出来。
    assertNoReparseComponents(path.dirname(filePath), HISTORY_FILE_LABEL)
    return await retryTransientRead(() => readBoundedFile(filePath, maximumBytes, HISTORY_FILE_LABEL))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    throw historyReadFailed(typeof code === 'string' ? `record unreadable: ${code}` : 'record rejected')
  }
}

export function assertHistoryFile(root: string, filePath: string, maximumBytes: number): void {
  if (!isPathInside(root, filePath)) throw historyReadFailed('record outside of its root')
  try {
    assertNoReparseComponents(filePath, HISTORY_FILE_LABEL)
    const stats = fs.lstatSync(resolveRelocatedPath(filePath))
    if (stats.isFile() && stats.nlink === 1 && stats.size <= maximumBytes) return
  } catch {
    // 统一在下面报读不到。
  }
  throw historyReadFailed('record rejected')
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
