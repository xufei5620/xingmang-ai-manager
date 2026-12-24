import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DEFAULT_MAXIMUM_IMAGE_BYTES } from './ai-asset-store'
import { stashedImageFileName } from './ai-unsaved-image-stash'
import {
  MAXIMUM_FINISHED_VIDEO_TASKS, MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS, MAXIMUM_VIDEO_TASKS, normalizeAiVideoTaskPrompt,
} from './ai-video-task-store'
import { readDirectoryEntries } from './bounded-directory'
import { readBoundedFile } from './bounded-file'
import { isRecord } from './input-guards'
import { accountRealms, realmForExplicitSite, requireRealmUserId } from './realm-account'
import { resolveRealmDataRoots } from './realm-data-roots'
import { findReparseComponent } from './safe-local-data'
import type { VaultContext, VaultEntry } from './vault-context'

const titles = { canvas: '画布视频任务', chat: '聊天与剪辑视频任务', image: '暂存图片' }
type Source = keyof typeof titles
const limits = { tasks: MAXIMUM_VIDEO_TASKS, finished: MAXIMUM_FINISHED_VIDEO_TASKS, unconfirmed: MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS }
const maximumTableBytes = 2 * 1024 * 1024
const maximumStashBytes = 512 * 1024 * 1024
const maximumStashEntries = 4096
const imageName = /^[a-f0-9]{64}\.(png|jpg|webp)$/

// These identifiers are display handles only. They never resolve to task IDs,
// filenames or recovery operations, even when the old record is well formed.
function entry(context: VaultContext, source: Source, key: string, preview?: string, missing = false): VaultEntry {
  const { realmId, userId } = context.identity
  const id = createHash('sha256').update(JSON.stringify(['task', realmId, userId, source, key])).digest('hex').slice(0, 32)
  return {
    kind: 'task', id, title: titles[source], state: preview ? 'ready' : missing ? 'missing' : 'damaged',
    preview: preview ?? (missing ? '原文件已找不到' : '原记录无法读取，待核对'),
  }
}

function matchesOwner(context: VaultContext, value: Record<string, unknown>): boolean {
  const { realmId, userId, accountOrigin } = context.identity
  return (value.userId === undefined || value.userId === Number(userId))
    && (value.owner === undefined || value.owner === realmId + ':' + userId)
    && (value.realmId === undefined || value.realmId === realmId)
    && (value.siteId === undefined || realmForExplicitSite(value.siteId) === realmId)
    && (value.accountOrigin === undefined || value.accountOrigin === accountOrigin)
    && !Object.keys(value).some((name) => /^(?:apiKey|accessToken|refreshToken|authorization|cookie)$/i.test(name))
}

function validField(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum
    && !/[\x00-\x1f\x7f]|:\/\/|^(?:[a-z]:)?[\\/]|\b(?:apiKey|accessToken|refreshToken)\b/i.test(value)
}

function pendingTask(context: VaultContext, row: Record<string, unknown>): boolean {
  if ((row.version !== 1 && row.version !== 2) || row.userId !== Number(context.identity.userId)
    || !validField(row.group, 128) || !validField(row.model, 128)
    || (row.projectId !== undefined && (typeof row.projectId !== 'string' || !/^[a-f0-9-]{36}$/.test(row.projectId)))) return false
  const correlation = [row.runId, row.nodeId, row.attemptId, row.graphRevision]
  if (correlation.some((value) => value !== undefined)
    && (!correlation.every((value) => validField(value, 256))
      || typeof row.graphRevision !== 'string' || !/^[a-f0-9]{64}$/.test(row.graphRevision))) return false
  return row.version === 1 || row.prompt === undefined || normalizeAiVideoTaskPrompt(row.prompt) === row.prompt
}

// A finished row says only what the old table recorded. Do not open the
// referenced project, try to locate a clip, or infer a remote billing state.
function videoPreview(context: VaultContext, kind: keyof typeof limits, row: unknown): string | undefined {
  if (!isRecord(row) || !matchesOwner(context, row) || !validField(row.requestId, 160)) return
  if (kind !== 'unconfirmed' && (!validField(row.taskId, 256) || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(row.taskId))) return
  if (kind === 'tasks' && !pendingTask(context, row)) return
  if (kind === 'finished' && (typeof row.assetId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(row.assetId))) return
  const time = kind === 'tasks' ? row.createdAt : kind === 'finished' ? row.finishedAt : row.submittedAt
  if (typeof time !== 'string' || !Number.isFinite(Date.parse(time))) return
  const status = kind === 'tasks' ? '原任务待核对' : kind === 'finished' ? '原记录显示已完成' : '提交结果未确认'
  return status + ' · ' + new Date(time).toISOString().slice(0, 10)
}

function videoEntries(context: VaultContext, source: Source, bytes: Buffer): VaultEntry[] {
  const data: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  if (!isRecord(data) || (data.version !== 1 && data.version !== 2)
    || data.userId !== Number(context.identity.userId) || !matchesOwner(context, data)) return [entry(context, source, 'table')]
  const entries: VaultEntry[] = []
  for (const kind of ['tasks', 'finished', 'unconfirmed'] as const) {
    const rows = data[kind]
    if (kind !== 'tasks' && rows === undefined) continue
    if (!Array.isArray(rows) || rows.length > limits[kind]) {
      entries.push(entry(context, source, kind))
      continue
    }
    for (const [index, row] of rows.entries()) {
      let preview: string | undefined
      try {
        preview = videoPreview(context, kind, row)
      } catch {
        // An invalid site or prompt invalidates this row only.
      }
      entries.push(entry(context, source, kind + ':' + index, preview))
    }
  }
  return entries
}

function assertPlainPath(file: string): void {
  if (findReparseComponent(file)) throw new Error('原任务目录或文件无效')
}

async function readFile(context: VaultContext, file: string, maximum: number): Promise<Buffer> {
  context.assertCurrent()
  assertPlainPath(file)
  const bytes = await readBoundedFile(file, maximum, '历史任务', {
    originalPath: true, assertCurrent: () => context.assertCurrent(),
  })
  context.assertCurrent()
  assertPlainPath(file)
  return bytes
}

async function imageEntries(context: VaultContext, directory: string): Promise<VaultEntry[]> {
  const files = await readDirectoryEntries(directory, maximumStashEntries, '暂存图片')
  context.assertCurrent()
  const entries: VaultEntry[] = []
  let remaining = maximumStashBytes
  for (const file of files.sort((left, right) => left.name.localeCompare(right.name))) {
    const match = imageName.exec(file.name)
    if (!match) continue
    context.assertCurrent()
    try {
      const target = path.join(directory, file.name)
      assertPlainPath(target)
      const stats = fs.lstatSync(target)
      if (!stats.isFile() || stats.nlink !== 1 || stats.size < 1 || stats.size > Math.min(remaining, DEFAULT_MAXIMUM_IMAGE_BYTES)) {
        throw new Error('暂存图片无效')
      }
      // Charge the budget even for corrupt files and failed digest checks.
      remaining -= stats.size
      const bytes = await readFile(context, target, stats.size)
      context.assertCurrent()
      if (bytes.length !== stats.size || stashedImageFileName(bytes) !== file.name) throw new Error('暂存图片内容不匹配')
      entries.push(entry(context, 'image', file.name, '待补存 · ' + match[1].toUpperCase()))
    } catch (error) {
      context.assertCurrent()
      entries.push(entry(context, 'image', file.name, undefined, isRecord(error) && error.code === 'ENOENT'))
    }
  }
  return entries
}

async function inspectSource(context: VaultContext, source: Source, directory: string): Promise<VaultEntry[]> {
  context.assertCurrent()
  try {
    assertPlainPath(directory)
    const before = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false })
    if (!before) return []
    if (!before.isDirectory() || before.isSymbolicLink()) throw new Error('原任务目录无效')
    let entries: VaultEntry[]
    if (source === 'image') {
      entries = await imageEntries(context, directory)
    } else {
      const bytes = await readFile(context, path.join(directory, 'video-tasks.json'), maximumTableBytes)
      context.assertCurrent()
      entries = videoEntries(context, source, bytes)
    }
    context.assertCurrent()
    assertPlainPath(directory)
    const after = fs.lstatSync(directory, { bigint: true })
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino) throw new Error('原任务目录已更改')
    return entries
  } catch (error) {
    context.assertCurrent()
    return [entry(context, source, 'table', undefined, isRecord(error) && error.code === 'ENOENT')]
  }
}

export async function inspectVaultTasks(context: VaultContext): Promise<readonly VaultEntry[]> {
  context.assertCurrent()
  const { identity, userData } = context
  const realm = realmForExplicitSite(identity.siteId)
  const owner = 'user-' + requireRealmUserId(identity.userId)
  if (identity.realmId !== realm || identity.accountOrigin !== accountRealms[realm].origin
    || !Number.isSafeInteger(identity.sessionRevision) || identity.sessionRevision < 0
    || !path.isAbsolute(userData) || /^[\\/]{2}/.test(userData) || userData.includes('\0')
    || userData.split(/[\\/]/).includes('..') || /[\\/]realms[\\/]api-account$/i.test(path.resolve(userData))
    || (process.platform === 'win32' && (!/^[A-Za-z]:[\\/]/.test(userData) || userData.slice(2).includes(':')))) {
    throw new Error('历史任务归属无效')
  }
  const roots = resolveRealmDataRoots(userData, realm)
  const entries: VaultEntry[] = []
  for (const [source, base] of [
    ['canvas', roots.canvasVideoTasksDirectory],
    ['chat', roots.chatVideoTasksDirectory],
    ['image', path.join(roots.rootDirectory, 'ai-unsaved-images')],
  ] as const) {
    const records = await inspectSource(context, source, path.join(base, owner))
    context.assertCurrent()
    entries.push(...records)
  }
  return entries
}
