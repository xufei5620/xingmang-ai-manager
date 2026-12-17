import fs from 'node:fs'
import path from 'node:path'
import { sameLocalPathIdentity } from './path-identity'
import { resolveRelocatedPath } from './relocated-folders'
import { assertNoReparseComponents, writeAtomicSafeBinaryFile } from './safe-local-data'

export interface OwnedPlainFileMessages {
  notSingleLink: string
  reparse: string
  wrapError?: (message: string) => Error
}

export interface SaveOwnedAssetCopyMessages {
  invalidPath: string
  writeFailed: string
}

/**
 * Shared I8 path verification for image, video and audio asset stores:
 * rejects reparse/symlink ancestor components, enforces a regular single-link
 * leaf, and confirms `realpath` stays at the relocated target identity.
 */
export async function assertOwnedPlainFilePath(
  filePath: string,
  label: string,
  messages: OwnedPlainFileMessages,
  onMissing?: (error: unknown) => unknown,
): Promise<fs.Stats> {
  const wrap = messages.wrapError ?? ((message: string) => new Error(message))
  let stats: fs.Stats
  try {
    assertNoReparseComponents(path.dirname(filePath), label)
    stats = await fs.promises.lstat(filePath)
  } catch (error) {
    throw onMissing ? onMissing(error) : error
  }
  if (!stats.isFile() || stats.isSymbolicLink() || stats.nlink !== 1) {
    throw wrap(messages.notSingleLink)
  }
  let resolved: string
  try {
    resolved = await fs.promises.realpath(filePath)
  } catch (error) {
    throw onMissing ? onMissing(error) : error
  }
  if (!sameLocalPathIdentity(resolved, resolveRelocatedPath(filePath))) {
    throw wrap(messages.reparse)
  }
  return stats
}

/**
 * Shared I8 atomic save-as helper for AI asset stores.
 */
export async function saveOwnedAssetBytesToPath(
  target: string,
  bytes: Buffer,
  label: string,
  mode: number,
  messages: SaveOwnedAssetCopyMessages,
): Promise<void> {
  if (!path.isAbsolute(target) || target.includes('\0')) {
    throw new Error(messages.invalidPath)
  }
  try {
    await writeAtomicSafeBinaryFile(target, bytes, label, { mode })
  } catch (error: unknown) {
    throw new Error(messages.writeFailed, { cause: error })
  }
}
