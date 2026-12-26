import fs from 'node:fs'
import path from 'node:path'
import {
  aiAssetMetadataDirectoryName, aiAssetMetadataFileName, aiAssetMetadataMaximumBytes, aiAssetMetadataShardOf,
} from './ai-asset-metadata-store'
import type { StoredAiVideoTask } from './ai-video-task-store'
import { readDirectoryEntries } from './bounded-directory'
import { isRecord } from './input-guards'
import type { RecoveryTakeoverPolicy, VideoSource } from './recovery-account'
import { assertNoReparseComponents, localPathPresentSync, readSafeUtf8File } from './safe-local-data'

const LABEL = '历史作品'
const MAXIMUM_ENTRIES = 20_000
const clipName = /^xingmang-([A-Za-z0-9_-]{43})\.mp4$/
const dayName = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 24 * 60 * 60 * 1000

export interface StoredClipProbeOptions {
  /** The classic output roots where this task's clip would have been saved. */
  libraryRoots(userId: number, source: VideoSource, projectId: string | null): Promise<readonly string[]>
}

interface ClipOrigin {
  source: unknown
  prompt: unknown
}

async function list(directory: string): Promise<fs.Dirent[]> {
  assertNoReparseComponents(directory, LABEL)
  return localPathPresentSync(directory) ? readDirectoryEntries(directory, MAXIMUM_ENTRIES, LABEL) : []
}

async function readOrigin(account: string, assetId: string): Promise<ClipOrigin | null> {
  const files = [
    path.join(account, aiAssetMetadataDirectoryName, 'shard-' + aiAssetMetadataShardOf(assetId).toString(16) + '.json'),
    path.join(account, aiAssetMetadataFileName),
  ]
  for (const file of files) {
    const content = await readSafeUtf8File(file, LABEL, aiAssetMetadataMaximumBytes)
    if (content === null) continue
    const value: unknown = JSON.parse(content)
    if (!isRecord(value) || !Array.isArray(value.items)) continue
    const item = value.items.find((entry: unknown) => isRecord(entry) && entry.assetId === assetId)
    if (isRecord(item)) return { source: item.source, prompt: item.prompt }
  }
  return null
}

async function holdsUnlistedClip(root: string, task: StoredAiVideoTask, listed: ReadonlySet<string>): Promise<boolean> {
  const account = path.join(root, 'user-' + task.userId)
  const submitted = Date.parse(task.createdAt)
  // Day folders use local time. One day of slack covers every time zone.
  const earliest = new Date(submitted - DAY_MS).toISOString().slice(0, 10)
  for (const day of await list(account)) {
    if (!day.isDirectory() || !dayName.test(day.name) || day.name < earliest) continue
    const folder = path.join(account, day.name)
    for (const entry of await list(folder)) {
      const assetId = clipName.exec(entry.name)?.[1]
      if (!assetId || !entry.isFile() || listed.has(assetId)) continue
      const stats = fs.lstatSync(path.join(folder, entry.name), { throwIfNoEntry: false })
      if (!stats || stats.mtimeMs < submitted) continue
      const origin = await readOrigin(account, assetId)
      // The note about where a clip came from is written after the clip, so it
      // can be missing for exactly the interrupted save we are looking for.
      if (!origin || (origin.source === 'generated' && (origin.prompt ?? null) === (task.prompt ?? null))) return true
    }
  }
  return false
}

export function createStoredClipProbe(options: StoredClipProbeOptions): RecoveryTakeoverPolicy['mayAlreadyBeStored'] {
  return async (session, source, task, sources) => {
    const listed = new Set([...sources['canvas-video'].finished, ...sources['chat-video'].finished].map((row) => row.assetId))
    try {
      for (const root of await options.libraryRoots(task.userId, source, task.projectId ?? null)) {
        session.assertCurrent()
        if (await holdsUnlistedClip(root, task, listed)) return true
      }
    } catch {
      // An unreadable library proves nothing. At worst the same clip is fetched
      // twice, free of charge; holding it back would lose a clip already paid for.
      session.assertCurrent()
    }
    return false
  }
}
