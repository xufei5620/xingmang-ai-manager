import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { MAXIMUM_INDEXED_ASSETS, type AiAssetMediaType } from './ai-asset-index'
import {
  aiAssetMetadataDirectoryName, aiAssetMetadataFileName, aiAssetMetadataMaximumBytes, aiAssetMetadataShardOf,
  normalizeAiAssetDisplayName,
} from './ai-asset-metadata-store'
import { DEFAULT_MAXIMUM_IMAGE_BYTES, inspectAiImage } from './ai-asset-store'
import { DEFAULT_MAXIMUM_AUDIO_BYTES, inspectAudio } from './ai-audio-asset-store'
import { DEFAULT_MAXIMUM_VIDEO_BYTES, inspectMp4Video } from './ai-video-asset-store'
import { readDirectoryEntries } from './bounded-directory'
import { readBoundedFile, readBoundedFileDigest, readBoundedFilePrefix, readBoundedUtf8File } from './bounded-file'
import { parseCanvasProjectWorkflow } from './canvas-project-package'
import { isRecord } from './input-guards'
import { accountRealms, realmForExplicitSite, requireRealmUserId } from './realm-account'
import { resolveRealmDataRoots } from './realm-data-roots'
import { redactSecretPatterns } from './redaction-patterns'
import { findReparseComponent } from './safe-local-data'
import { isInsideOneDrive } from './starter-workspace'
import { embedsLocationOrMarkup, type VaultContext, type VaultEntry } from './vault-context'

const projectIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const assetIdPattern = /^[A-Za-z0-9_-]{43}$/
const mediaFile = /^xingmang-([A-Za-z0-9_-]{43})\.(png|jpg|webp|mp4|mp3|wav|ogg|m4a)$/
const byteLimits = { image: DEFAULT_MAXIMUM_IMAGE_BYTES, video: DEFAULT_MAXIMUM_VIDEO_BYTES, audio: DEFAULT_MAXIMUM_AUDIO_BYTES }
const maximumProjects = 500
const maximumDirectoryEntries = 4096
const maximumProjectBytes = 20 * 1024 * 1024

export interface VaultAsset {
  readonly id: string
  readonly kind: AiAssetMediaType
  readonly extension: string
  readonly bytes: Buffer
}

interface IndexedFile {
  id: string
  kind: AiAssetMediaType
  extension: string
  directory: string
  file: string
  date: string
  damaged?: boolean
  deleted?: boolean
  /** The same id in another root. Only usable once every copy is shown to hold the same bytes. */
  copies?: IndexedFile[]
  name?: string
  updatedAt?: number
}

class Missing extends Error {}

export function vaultFailureState(error: unknown): 'missing' | 'damaged' {
  return error instanceof Missing || (isRecord(error) && error.code === 'ENOENT') ? 'missing' : 'damaged'
}

export function vaultLabel(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || !value.trim()) return fallback
  const line = value.replace(/\s+/g, ' ').trim()
  if (embedsLocationOrMarkup(line)
    || /sk-|bearer\s|(?:token|secret|password|key|密码|密钥)["']?\s*[:=：]/i.test(line)) return fallback
  return redactSecretPatterns(line).slice(0, 128) || fallback
}

async function checkedRead<T>(context: VaultContext, file: string, read: () => Promise<T>): Promise<T> {
  context.assertCurrent()
  try {
    assertPlainPath(file)
    const result = await read()
    context.assertCurrent()
    assertPlainPath(file)
    return result
  } finally {
    context.assertCurrent()
  }
}

function assertPlainPath(file: string): void {
  // Project bindings are disk input. Do not give an old project the exception for
  // relocated home folders when resolving a path it supplied.
  if (findReparseComponent(file)) throw new Error('历史记录路径无效')
}

async function entries(context: VaultContext, directory: string): Promise<fs.Dirent[]> {
  try {
    return await checkedRead(context, directory, async () => {
      const before = fs.lstatSync(directory, { bigint: true })
      if (!before.isDirectory() || before.isSymbolicLink()) throw new Error('历史目录无效')
      const result = await readDirectoryEntries(directory, maximumDirectoryEntries, '历史目录')
      context.assertCurrent()
      const after = fs.lstatSync(directory, { bigint: true })
      if (!after.isDirectory() || before.ino !== after.ino || before.dev !== after.dev) throw new Error('历史目录已更改')
      return result.sort((a, b) => b.name.localeCompare(a.name))
    })
  } catch (error) {
    context.assertCurrent()
    if (vaultFailureState(error) === 'missing') return []
    throw new Error('无法读取历史目录')
  }
}

function assertLocalFolder(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value) || value.length > 32_768
    || /^[\\/]{2}/.test(value) || value.split(/[\\/]/).includes('..')
    || (process.platform === 'win32' && (!/^[A-Za-z]:[\\/]/.test(value) || value.slice(2).includes(':')))) {
    throw new Error('历史文件夹无效')
  }
}

// Even a prefix read may hydrate an online-only file. The host omits synced
// Documents roots. Also reject explicit sync paths in old project bindings.
function isSyncedFolder(directory: string): boolean {
  return isInsideOneDrive(directory, process.env)
    || /[\\/]Library[\\/](?:CloudStorage|Mobile Documents)(?:[\\/]|$)/i.test(path.resolve(directory))
}

// AiAssetMetadataStore adopts pre-shard files and moves corrupt ones aside on
// read. Only project the fields needed for listing and for the recycle-bin check.
async function applyMetadata(context: VaultContext, directory: string, files: Map<string, IndexedFile>, shard?: number): Promise<void> {
  const file = shard === undefined ? path.join(directory, aiAssetMetadataFileName)
    : path.join(directory, aiAssetMetadataDirectoryName, 'shard-' + shard.toString(16) + '.json')
  try {
    const content = await checkedRead(context, file, () => readBoundedUtf8File(file, aiAssetMetadataMaximumBytes, '历史作品信息'))
    const raw: unknown = JSON.parse(content)
    if (!isRecord(raw) || raw.userId !== Number(context.identity.userId) || !Array.isArray(raw.items)
      || (shard === undefined ? typeof raw.version !== 'number' || ![1, 2, 3, 4].includes(raw.version)
        : raw.version !== 5 || raw.shard !== shard)) throw new Error('历史作品信息不匹配')
    const seen = new Set<string>()
    for (const item of raw.items) {
      if (!isRecord(item) || typeof item.assetId !== 'string' || !assetIdPattern.test(item.assetId) || seen.has(item.assetId)
        || (shard !== undefined && aiAssetMetadataShardOf(item.assetId) !== shard)) throw new Error('历史作品信息无效')
      seen.add(item.assetId)
      const target = files.get(item.assetId)
      if (!target) continue
      const updatedAt = typeof item.updatedAt === 'string' ? Date.parse(item.updatedAt) : NaN
      if (!Number.isFinite(updatedAt) || (item.deletedAt !== undefined
        && (typeof item.deletedAt !== 'string' || !Number.isFinite(Date.parse(item.deletedAt))))) {
        target.damaged = true
        continue
      }
      // Equal timestamps cannot prove that the user restored a deleted item.
      if (target.updatedAt === undefined || updatedAt > target.updatedAt || (updatedAt === target.updatedAt && !target.deleted)) {
        target.updatedAt = updatedAt
        target.deleted = item.deletedAt !== undefined
        if (item.displayName !== undefined) target.name = normalizeAiAssetDisplayName(item.displayName)
      }
    }
  } catch (error) {
    context.assertCurrent()
    if (vaultFailureState(error) !== 'missing') {
      for (const row of files.values()) {
        if ([row, ...(row.copies ?? [])].some((copy) => copy.directory === directory) && (shard === undefined || aiAssetMetadataShardOf(row.id) === shard)) row.damaged = true
      }
    }
  }
}

async function indexDirectory(context: VaultContext, directory: string, wanted?: string): Promise<Map<string, IndexedFile>> {
  const result = new Map<string, IndexedFile>()
  // Newest date wins, as in the original date/filename index. Never use
  // localUrl, a supplied filename, or a metadata record to locate a file.
  for (const date of await entries(context, directory)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date.name) || !date.isDirectory() || date.isSymbolicLink()) continue
    const folder = path.join(directory, date.name)
    for (const entry of await entries(context, folder)) {
      const match = entry.name.match(mediaFile)
      if (!match || (wanted && match[1] !== wanted) || result.has(match[1])) continue
      const [, id, extension] = match
      const kind = extension === 'mp4' ? 'video' : ['png', 'jpg', 'webp'].includes(extension) ? 'image' : 'audio'
      result.set(id, {
        id, kind, extension, directory, date: date.name, file: path.join(folder, entry.name),
        damaged: !entry.isFile() || entry.isSymbolicLink(),
      })
      if (result.size >= MAXIMUM_INDEXED_ASSETS) break
    }
    if ((wanted && result.has(wanted)) || result.size >= MAXIMUM_INDEXED_ASSETS) break
  }
  context.assertCurrent()
  return result
}

async function indexFiles(context: VaultContext, directories: readonly string[], wanted?: string) {
  const files = new Map<string, IndexedFile>()
  const readable: string[] = []
  for (const directory of directories) {
    let rows: Map<string, IndexedFile>
    try {
      rows = await indexDirectory(context, directory, wanted)
    } catch {
      context.assertCurrent()
      continue
    }
    context.assertCurrent()
    readable.push(directory)
    for (const [id, row] of rows) {
      // The old index orders dates within a root, but a second root has
      // no precedence. Never guess which copy a saved reference meant: a
      // library copied as a whole is fine, as long as the bytes agree.
      const previous = files.get(id)
      if (previous) {
        if (row.damaged || row.extension !== previous.extension) previous.damaged = true
        ;(previous.copies ??= []).push(row)
      } else if (files.size < MAXIMUM_INDEXED_ASSETS) files.set(id, row)
    }
  }
  // A previous interrupted move may have separated a recycle-bin record
  // from its file. Apply the old metadata to the combined account index.
  if (files.size) {
    const shards = new Set([...files.keys()].map(aiAssetMetadataShardOf))
    for (const directory of readable) {
      await applyMetadata(context, directory, files)
      for (const shard of shards) await applyMetadata(context, directory, files, shard)
    }
  }
  context.assertCurrent()
  return { files, incomplete: readable.length !== directories.length }
}

function checkHeader(row: IndexedFile, bytes: Buffer, complete: boolean): void {
  // A JPEG preview has only the prefix. Export always checks both ends
  // before handing off the bytes.
  if (!complete && row.extension === 'jpg' && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return
  const format = row.kind === 'image' ? inspectAiImage(bytes) : row.kind === 'video' ? inspectMp4Video(bytes) : inspectAudio(bytes)
  if (format.extension !== row.extension) throw new Error('历史素材格式不匹配')
}

function markIncompleteIndex(results: Map<string, VaultEntry>): void {
  results.set('index', { kind: 'image', id: 'index', title: '历史作品', state: 'damaged', preview: '部分原作品目录无法读取' })
}

function mediaFolder(context: VaultContext, directories: readonly string[], wanted?: string) {
  let pending: ReturnType<typeof indexFiles> | undefined

  function index() {
    context.assertCurrent()
    return pending ??= indexFiles(context, directories, wanted)
  }

  async function locate(id: string, kind?: AiAssetMediaType) {
    const { files, incomplete } = await index()
    context.assertCurrent()
    const row = files.get(id)
    if (!row && incomplete) throw new Error('无法读取历史目录')
    if (!row || row.deleted) throw new Missing('历史素材不存在')
    if (row.damaged || (kind !== undefined && kind !== row.kind)) throw new Error('历史素材无效')
    return row
  }

  async function inspect(id: string, kind?: AiAssetMediaType): Promise<number> {
    const row = await locate(id, kind)
    const { bytes, size, complete } = await checkedRead(context, row.file, () => readBoundedFilePrefix(row.file, 64, '历史素材'))
    if (size > byteLimits[row.kind]) throw new Error('历史素材超过安全上限')
    checkHeader(row, bytes, complete)
    // Listing compares sizes and the first bytes. A whole library can exist
    // twice, so the full comparison waits until one work is opened.
    for (const { file } of row.copies ?? []) {
      const copy = await checkedRead(context, file, () => readBoundedFilePrefix(file, 64, '历史素材'))
      if (copy.size !== size || !copy.bytes.equals(bytes)) throw new Error('历史素材有两份，内容不同')
    }
    context.assertCurrent()
    return size
  }

  async function read(id: string, kind?: AiAssetMediaType, remaining = DEFAULT_MAXIMUM_VIDEO_BYTES): Promise<VaultAsset> {
    const row = await locate(id, kind)
    const bytes = await checkedRead(context, row.file, () => readBoundedFile(
      row.file, Math.min(remaining, byteLimits[row.kind]), '历史素材',
      { originalPath: true, assertCurrent: () => context.assertCurrent() },
    ))
    checkHeader(row, bytes, true)
    if (row.copies) {
      const guard = { originalPath: true as const, assertCurrent: () => context.assertCurrent() }
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      for (const { file } of row.copies) {
        const copy = await checkedRead(context, file, () => readBoundedFileDigest(file, bytes.length, '历史素材', 0, guard))
        if (copy.sha256 !== sha256) throw new Error('历史素材有两份，内容不同')
      }
    }
    context.assertCurrent()
    return { id, kind: row.kind, extension: row.extension, bytes }
  }

  async function appendTo(results: Map<string, VaultEntry>) {
    const { files, incomplete } = await index()
    context.assertCurrent()
    if (incomplete) markIncompleteIndex(results)
    for (const row of files.values()) {
      context.assertCurrent()
      if (results.size >= MAXIMUM_INDEXED_ASSETS) break
      if (row.deleted || row.kind === 'audio' || results.has(row.id)) continue
      const title = (row.kind === 'image' ? '图片' : '视频') + ' · ' + row.date
      try {
        const size = await inspect(row.id)
        context.assertCurrent()
        results.set(row.id, {
          kind: row.kind, id: row.id, state: 'ready', title: vaultLabel(row.name, title),
          recordedAt: Date.parse(row.date) || 0,
          preview: row.extension.toUpperCase() + ' · ' + Math.ceil(size / 1024) + ' KB',
        })
      } catch (error) {
        context.assertCurrent()
        results.set(row.id, { kind: row.kind, id: row.id, state: vaultFailureState(error), title, preview: '无法读取原作品' })
      }
    }
    context.assertCurrent()
  }
  return { appendTo, inspect, read }
}

/**
 * Only the host can supply the account's possible output roots. A verified
 * project with its own workspace stays confined to that workspace.
 */
export function createVaultLibrary(context: VaultContext, wanted?: string) {
  context.assertCurrent()
  const { identity } = context
  const realm = realmForExplicitSite(identity.siteId)
  const user = requireRealmUserId(identity.userId)
  if (realm !== identity.realmId || identity.accountOrigin !== accountRealms[realm].origin
    || !Number.isSafeInteger(identity.sessionRevision) || identity.sessionRevision < 0) throw new Error('账号信息不一致，请重新登录。')
  assertLocalFolder(context.userData)
  const roots = resolveRealmDataRoots(context.userData, realm)
  const owner = 'user-' + user
  const projects = path.join(roots.canvasProjectsDirectory, owner)
  const directories: string[] = []
  for (const root of [context.legacyOutputRoot, ...(context.legacyOutputRoots ?? [])]) {
    assertLocalFolder(root)
    roots.sharedAssetOutputDirectory(root)
    if (realm === 'xm-account' && /[\\/]realms[\\/]api-account$/i.test(path.resolve(root))) {
      throw new Error('历史素材目录与当前账号不匹配。')
    }
    const directory = path.join(root, owner)
    if (isSyncedFolder(directory) || directories.some((value) => path.relative(value, directory) === '')) continue
    directories.push(directory)
  }
  const global = mediaFolder(context, directories, wanted)

  async function projectIds() {
    const files = await entries(context, projects)
    context.assertCurrent()
    return files.filter((file) => file.name.endsWith('.json') && projectIdPattern.test(file.name.slice(0, -5)))
      .slice(0, maximumProjects).map((file) => file.name.slice(0, -5))
  }

  async function project(id: string) {
    if (typeof id !== 'string' || !projectIdPattern.test(id)) throw new Error('历史画布编号无效')
    const file = path.join(projects, id + '.json')
    const content = await checkedRead(context, file, () => readBoundedUtf8File(file, maximumProjectBytes, '历史画布'))
    const raw: unknown = JSON.parse(content)
    if (!isRecord(raw) || raw.id !== id || (raw.version !== 1 && raw.version !== 2 && raw.version !== 3)
      || (raw.userId !== undefined && raw.userId !== user && raw.userId !== Number(user))
      || (raw.owner !== undefined && raw.owner !== realm + ':' + user)
      || (raw.realmId !== undefined && raw.realmId !== realm)
      || (raw.siteId !== undefined && realmForExplicitSite(raw.siteId) !== realm)
      || !isRecord(raw.workflow)) throw new Error('历史画布信息不匹配')
    const { workflow } = parseCanvasProjectWorkflow(JSON.stringify(raw.workflow))
    let folder = global
    if (raw.workspaceDirectory !== undefined) {
      const directory = raw.workspaceDirectory
      assertLocalFolder(directory)
      if (isSyncedFolder(directory)) throw new Error('请先将历史画布保存到本地普通文件夹')
      const status = await checkedRead(context, directory, () => fs.promises.lstat(directory))
      if (status.isSymbolicLink() || !status.isDirectory()) throw new Error('历史画布目录无效')
      const output = roots.assetOutputDirectory(path.join(directory, 'assets'))
      folder = mediaFolder(context, [path.join(output, owner)], wanted)
    }
    context.assertCurrent()
    const date = typeof raw.updatedAt === 'string' ? raw.updatedAt : raw.createdAt
    const recordedAt = typeof date === 'string' && date.length <= 40 ? Date.parse(date) || 0 : 0
    return { workflow, folder, archived: typeof raw.archivedAt === 'string', recordedAt }
  }

  // A damaged project gets a placeholder in the project list. It must not
  // supply a media root, nor stop the next valid project from being listed.
  async function* folders() {
    yield global
    let ids: string[]
    try {
      ids = await projectIds()
    } catch {
      context.assertCurrent()
      return // The project listing already shows a placeholder for this index.
    }
    for (const id of ids) {
      try {
        const source = await project(id)
        context.assertCurrent()
        if (source.folder !== global) yield source.folder
      } catch {
        context.assertCurrent()
      }
    }
  }
  return { project, projectIds, folders }
}

export async function inspectVaultAssets(context: VaultContext): Promise<readonly VaultEntry[]> {
  const library = createVaultLibrary(context)
  const results = new Map<string, VaultEntry>()
  for await (const folder of library.folders()) {
    context.assertCurrent()
    try {
      await folder.appendTo(results)
    } catch {
      context.assertCurrent()
      markIncompleteIndex(results)
    }
    context.assertCurrent()
    if (results.size >= MAXIMUM_INDEXED_ASSETS) break
  }
  context.assertCurrent()
  return [...results.values()]
}

export async function readVaultAsset(
  context: VaultContext,
  kind: AiAssetMediaType,
  id: string,
  projectId?: string,
  remainingBytes = DEFAULT_MAXIMUM_VIDEO_BYTES,
): Promise<VaultAsset> {
  context.assertCurrent()
  if (typeof id !== 'string' || !assetIdPattern.test(id) || !['image', 'video', 'audio'].includes(kind)) {
    throw new Error('历史素材编号或类型无效')
  }
  if (!Number.isSafeInteger(remainingBytes) || remainingBytes <= 0) throw new Error('历史素材超过安全上限')
  const library = createVaultLibrary(context, id)
  try {
    if (projectId !== undefined) {
      const { folder } = await library.project(projectId)
      const result = await folder.read(id, kind, remainingBytes)
      context.assertCurrent()
      return result
    }
    for await (const folder of library.folders()) {
      context.assertCurrent()
      try {
        const result = await folder.read(id, kind, remainingBytes)
        context.assertCurrent()
        return result
      } catch (error) {
        context.assertCurrent()
        if (!(error instanceof Missing)) throw error
      }
    }
  } catch {
    // Do not pass file paths or parser errors up to the UI.
  }
  context.assertCurrent()
  throw new Error('无法读取历史素材，请检查原作品是否完整')
}
