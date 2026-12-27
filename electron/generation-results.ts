import { noteKnownWork } from './media-root-known-works'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { inspectAiImage } from './ai-asset-store'
import { inspectMp4Video } from './ai-video-asset-store'
import { readDirectoryEntries } from './bounded-directory'
import { copyBoundedFileExclusive } from './bounded-file'
import { requireEvidence, type RecoverySession } from './recovery-account'
import {
  assertRecoveryPath, createRecoveryPart, ensureRecoveryDirectory, hashRecoveryFile, publishRecoveryFile, readRecoveryFile,
  recoveryDirectoryExists, resumeGenerationPublication, streamRecoveryVideoPart, writeRecoveryJson,
} from './recovery-files'
import { isRecoveryUuid, parseStrictJson } from './recovery-inbox-v1'
import { objectIndex, type RecoveryRoot } from './recovery-media-root'
import { localPathPresentSync } from './safe-local-data'
import { assetRelativePath, stashRelativePath, type GenerationAsset, type GenerationKey } from './generation-records'

const LABEL = '生成的作品'
const MAXIMUM_ASSET_BYTES = 512 * 1024 * 1024
const MAXIMUM_IMAGE_BYTES = 128 * 1024 * 1024

/** Finished bytes, or a video that is written to disk while it downloads. */
export type GenerationContent = Buffer | { stream(write: (chunk: Buffer) => Promise<void>): Promise<Buffer> }

function inspect(prefix: Buffer): string {
  return prefix.length >= 16 && prefix.toString('latin1', 4, 8) === 'ftyp'
    ? inspectMp4Video(prefix).extension : inspectAiImage(prefix).extension
}

/** Tries the real folders with a real write before anything is sent. Leaves nothing behind. */
export function probeGenerationOutput(session: RecoverySession, root: RecoveryRoot, key: GenerationKey): string {
  const stash = path.dirname(path.join(root.directory, stashRelativePath(key, randomUUID(), 'png')))
  for (const directory of [stash, path.join(root.directory, 'assets', 'v1', key.projectId)]) {
    session.assertCurrent()
    ensureRecoveryDirectory(directory)
    const file = path.join(directory, randomUUID() + '.part')
    fs.writeFileSync(file, 'ok', { flag: 'wx', mode: 0o600 })
    assertRecoveryPath(file)
    fs.unlinkSync(file)
  }
  return stash
}

/** Puts one result next to its request before anything else is attempted with it. */
export async function stashGenerationResult(
  root: RecoveryRoot, key: GenerationKey, content: GenerationContent, assertCurrent: () => void,
): Promise<GenerationAsset> {
  const objectId = randomUUID()
  const directory = path.dirname(path.join(root.directory, stashRelativePath(key, objectId, 'png')))
  ensureRecoveryDirectory(directory)
  const part = path.join(directory, objectId + '.part')
  try {
    let facts: { bytes: number; sha256: string; extension: string }
    if (Buffer.isBuffer(content)) {
      const extension = inspect(content)
      await createRecoveryPart(part, content, assertCurrent)
      facts = { bytes: content.length, sha256: createHash('sha256').update(content).digest('hex'), extension }
    } else {
      const video = await streamRecoveryVideoPart(part, content.stream, assertCurrent)
      facts = { bytes: video.bytes, sha256: video.sha256, extension: inspectMp4Video(video.prefix).extension }
    }
    const relativePath = stashRelativePath(key, objectId, facts.extension)
    const file = path.join(root.directory, relativePath)
    await publishRecoveryFile(part, file, assertCurrent)
    const saved = await hashRecoveryFile(file, MAXIMUM_ASSET_BYTES)
    requireEvidence(saved && saved.bytes === facts.bytes && saved.sha256 === facts.sha256)
    return { objectId, rootId: root.rootId, relativePath, bytes: facts.bytes, sha256: facts.sha256 }
  } catch (error) {
    // The name holds an id made a moment ago, so a partial file is ours. It is
    // removed to give the space back to a disk that may just have filled up.
    try {
      assertRecoveryPath(part)
      if (localPathPresentSync(part)) fs.unlinkSync(part)
    } catch { /* An unexpected file is left alone. */ }
    throw error
  }
}

/**
 * What an interrupted app had already put next to a request without recording
 * it. A finished name only appears after the whole file was written, so a
 * leftover ".part" never counts. The same picture kept twice counts once.
 */
export async function findStashedResults(
  session: RecoverySession, root: RecoveryRoot, key: GenerationKey, known: readonly GenerationAsset[],
): Promise<GenerationAsset[]> {
  const directory = path.dirname(path.join(root.directory, stashRelativePath(key, randomUUID(), 'png')))
  if (!recoveryDirectoryExists(directory)) return []
  const names = (await readDirectoryEntries(directory, 1_024, LABEL)).filter((entry) => entry.isFile()).map((entry) => entry.name)
  const found: GenerationAsset[] = []
  for (const name of names.sort()) {
    const [objectId, extension, more] = name.split('.')
    if (more !== undefined || !isRecoveryUuid(objectId) || known.some((asset) => asset.objectId === objectId)) continue
    try {
      const relativePath = stashRelativePath(key, objectId, extension)
      if (!['png', 'jpg', 'webp', 'mp4'].includes(extension)) continue
      const candidate = path.join(root.directory, relativePath)
      await resumeGenerationPublication(candidate, session.assertCurrent, {
        kind: 'stash', inspect: content => requireEvidence(inspect(content) === extension),
      })
      const file = await hashRecoveryFile(candidate, MAXIMUM_ASSET_BYTES)
      if (!file) continue
      // A picture needs more than its first bytes to be recognised.
      const head = extension === 'mp4' ? file.prefix : await readRecoveryFile(candidate, MAXIMUM_IMAGE_BYTES)
      if (!head || inspect(head) !== extension) continue
      if ([...known, ...found].some((asset) => asset.sha256 === file.sha256)) continue
      found.push({ objectId, rootId: root.rootId, relativePath, bytes: file.bytes, sha256: file.sha256 })
    } catch {
      // Left where it is. The request stays open for the customer to check.
      session.assertCurrent()
    }
  }
  session.assertCurrent()
  return found.slice(0, 64 - known.length)
}

/** Caller holds the root lock. Safe to repeat after an interruption at any point. */
export async function publishGenerationResult(
  session: Pick<RecoverySession, 'owner' | 'userData' | 'assertCurrent'>, root: RecoveryRoot, key: GenerationKey, asset: GenerationAsset,
): Promise<GenerationAsset> {
  const { assertCurrent, owner } = session
  const extension = path.posix.extname(asset.relativePath).slice(1)
  const relativePath = assetRelativePath(key.projectId, asset.objectId, extension)
  if (asset.relativePath === relativePath) return asset
  const file = path.join(root.directory, relativePath)
  const matches = async (candidate: string) => {
    const found = await hashRecoveryFile(candidate, MAXIMUM_ASSET_BYTES)
    assertCurrent()
    return found && found.bytes === asset.bytes && found.sha256 === asset.sha256
  }
  if (localPathPresentSync(file)) {
    await resumeGenerationPublication(file, assertCurrent, { kind: 'asset', expected: asset })
    requireEvidence(await matches(file))
  } else {
    const stashed = path.join(root.directory, asset.relativePath)
    requireEvidence(await matches(stashed))
    ensureRecoveryDirectory(path.dirname(file))
    const part = path.join(path.dirname(file), randomUUID() + '.part')
    await copyBoundedFileExclusive(stashed, part, asset.bytes, LABEL)
    requireEvidence(await matches(part))
    await publishRecoveryFile(part, file, assertCurrent)
    requireEvidence(await matches(file))
  }
  const row = path.join(objectIndex(root.directory), asset.objectId.slice(0, 2), asset.objectId + '.json')
  const entry = {
    version: 1, ...owner, rootId: root.rootId, generation: root.generation, objectId: asset.objectId, revision: 1,
    relativePath, bytes: asset.bytes, sha256: asset.sha256, deleted: false, source: null,
  }
  ensureRecoveryDirectory(path.dirname(row))
  await resumeGenerationPublication(row, assertCurrent, { kind: 'row', expected: entry })
  const saved = await readRecoveryFile(row, 64 * 1024)
  assertCurrent()
  if (saved === null) {
    await writeRecoveryJson(row, null, entry, assertCurrent)
    await noteKnownWork(session, root, asset.objectId)
  } else {
    // After a move the same row carries the new generation and its first folder.
    const known = parseStrictJson(saved, 64 * 1024)
    requireEvidence(typeof known === 'object' && known && 'source' in known
      && isDeepStrictEqual({ ...known, source: null }, entry))
  }
  return { ...asset, rootId: root.rootId, relativePath }
}

/** Only after the published file and its row were both read back. */
export function discardGenerationStash(session: Pick<RecoverySession, 'assertCurrent'>, root: RecoveryRoot, key: GenerationKey, asset: GenerationAsset): void {
  const extension = path.posix.extname(asset.relativePath).slice(1)
  const file = path.join(root.directory, stashRelativePath(key, asset.objectId, extension))
  session.assertCurrent()
  assertRecoveryPath(file)
  if (localPathPresentSync(file)) fs.unlinkSync(file)
}
