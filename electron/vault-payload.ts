import { randomUUID } from 'node:crypto'
import { DEFAULT_MAXIMUM_VIDEO_BYTES } from './ai-video-asset-store'
import { maximumCanvasProjectAssets } from './canvas-project-package'
import { isRecord } from './input-guards'
import type { VaultAsset } from './vault-assets'
import type { VaultEntry } from './vault-context'

type CopyKind = Exclude<VaultEntry['kind'], 'task'>

interface VaultPayload {
  readonly content: string
  readonly files: readonly { readonly path: string; readonly bytes: Buffer }[]
}

const copyIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const assetIdPattern = /^[A-Za-z0-9_-]{43}$/
const extensions: Record<VaultAsset['kind'], readonly string[]> = {
  image: ['png', 'jpg', 'webp'],
  video: ['mp4'],
  audio: ['mp3', 'wav', 'ogg', 'm4a'],
}
const maximumContentBytes = 32 * 1024 * 1024

// Unlike the workflow parser, the old chat and studio readers allow arbitrary
// extra fields. Only carry the persistent document, never a runtime snapshot.
const historyFields = new Set([
  'version', 'conversation', 'project', 'id', 'name', 'title', 'createdAt', 'updatedAt', 'settings',
  'draft', 'draftImages', 'draftFiles', 'messages', 'lengthNoticeDismissed', 'pinned', 'renamed',
  'role', 'content', 'reasoning', 'status', 'cutOff', 'assets', 'images', 'files', 'video',
  'assetId', 'mimeType', 'width', 'height', 'revisedPrompt', 'size', 'text', 'truncated',
  'mode', 'model', 'systemPrompt', 'parameters', 'temperature', 'topP', 'maxTokens', 'frequencyPenalty',
  'presencePenalty', 'seed', 'quality', 'imageResolution', 'videoAspect', 'videoSeconds',
  'shots', 'image', 'clip', 'prompt', 'caption', 'seconds', 'trimStart', 'trimEnd', 'music',
  'durationSeconds', 'clipSound', 'exported', 'idea', 'shotCount', 'secondsPerShot', 'aspect',
  'captions', 'textModel', 'videoModel', 'imageModel', 'resolution', 'fit', 'transition',
  'fadeOut', 'captionSize', 'captionPosition',
])

// Node settings are extensible. Keep editing parameters (e.g. storyboardTask),
// but never transplant an account binding, local locator or resumable operation.
const privateField = /account|owner|userid|realm|siteid|session|workspace|projectid|conversationid|apikey|token|authorization|cookie|secret|password|credential/
const bindingField = /(?:task|job|request|operation|run|attempt|candidate|batch|project|conversation)(?:id|key|ref)s?$/
const locationField = /url|uri|path|directory|folder|filename|endpoint|address|href|location/
const ignoredFields = new Set([
  'origin', 'src', 'srcset', 'cwd', 'file', 'host', 'site', 'scope', 'user', 'uid', 'group', 'task', 'job', 'request',
  'project', 'conversation', 'unconfirmed', 'unrecorded', 'borrowed', 'takeid', 'auth', 'headers', 'email',
])
const location = /^\s*(?:[a-z]:[\\/]|[\\/]|(?:\.{1,2}|~)[\\/]|[a-z][a-z0-9+.-]*:\/\/|(?:data|blob|file|javascript):)/i
const prose = new Set([
  'title', 'content', 'text', 'draft', 'reasoning', 'prompt', 'revisedPrompt',
  'systemPrompt', 'outputText', 'stylePrompt', 'idea', 'caption',
])

function keepField(kind: CopyKind, parent: string, key: string): boolean {
  if (kind === 'image' || kind === 'video') return key === 'assetId'
  if (kind !== 'canvas') return historyFields.has(key)
  if (parent === 'mediaGroups') return ['textModel', 'videoModel', 'imageModel'].includes(key)
  const normalized = key.replace(/[^a-z0-9]/gi, '').toLowerCase()
  return !ignoredFields.has(normalized) && !privateField.test(normalized) && !bindingField.test(normalized)
    && !locationField.test(normalized) && !location.test(key)
}

function ownValue(object: object, key: string): unknown {
  const field = Object.getOwnPropertyDescriptor(object, key)
  if (!field || !('value' in field)) throw new Error('历史记录包含无效字段')
  return field.value
}

/** Only consumes already verified main-process bytes. No source string is ever resolved as a file or URL. */
export function buildVaultPayload(
  kind: CopyKind,
  copyId: string,
  source: Record<string, unknown>,
  assets: readonly VaultAsset[],
): VaultPayload {
  if (!['conversation', 'studio', 'canvas', 'image', 'video'].includes(kind)
    || typeof copyId !== 'string' || !copyIdPattern.test(copyId) || !isRecord(source)) throw new Error('历史副本信息无效')
  if (assets.length > maximumCanvasProjectAssets) throw new Error('历史素材数量超过安全上限')
  if ((kind === 'image' || kind === 'video') && (assets.length !== 1 || assets[0]?.kind !== kind)) {
    throw new Error('历史作品与素材不匹配')
  }

  const ids = new Map<string, string>()
  const allocated = new Set([copyId])
  let totalBytes = 0
  const table = Array.from(assets, (asset) => {
    if (!asset || typeof asset.id !== 'string' || !assetIdPattern.test(asset.id) || ids.has(asset.id)
      || !Object.hasOwn(extensions, asset.kind) || !extensions[asset.kind].includes(asset.extension)
      || !Buffer.isBuffer(asset.bytes) || !asset.bytes.length) throw new Error('历史素材信息无效')
    totalBytes += asset.bytes.length
    if (totalBytes > DEFAULT_MAXIMUM_VIDEO_BYTES) throw new Error('历史素材大小超过安全上限')
    const id = randomUUID()
    if (allocated.has(id)) throw new Error('历史副本编号重复，请重试')
    allocated.add(id)
    ids.set(asset.id, id)
    return { id, kind: asset.kind, path: 'assets/' + id + '.' + asset.extension, size: asset.bytes.length }
  })

  const used = new Set<string>()
  function reference(value: unknown): string {
    const id = typeof value === 'string' && ids.get(value)
    if (!id) throw new Error('历史记录引用的素材不完整')
    used.add(id)
    return id
  }

  // Bound work before serialization, including malformed cyclic or very wide
  // objects. Check the final UTF-8 size separately for JSON escaping and keys.
  let remainingValues = 1_000_000
  let remainingBytes = maximumContentBytes
  function project(value: unknown, field: string, depth: number): unknown {
    if (depth > 24 || --remainingValues < 0) throw new Error('历史记录结构超过安全上限')
    if (/asset[_-]?id$/i.test(field)) return reference(value)
    const references = /asset[_-]?ids$/i.test(field)
    if (references && !Array.isArray(value)) throw new Error('历史记录的素材列表无效')
    if (typeof value === 'string') {
      remainingBytes -= Buffer.byteLength(value)
      if (remainingBytes < 0) throw new Error('历史副本大小超过安全上限')
      return prose.has(field) || !location.test(value) ? value : undefined
    }
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
    if (Array.isArray(value)) {
      if (value.length > remainingValues) throw new Error('历史记录结构超过安全上限')
      const result: unknown[] = []
      for (let i = 0; i < value.length; i++) {
        result.push(project(ownValue(value, String(i)), references ? 'assetId' : field, depth + 1))
      }
      return result
    }
    if (!isRecord(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
      throw new Error('历史记录格式无效')
    }
    const result: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(value)) {
      if (key.length > 128 || ['__proto__', 'constructor', 'prototype', 'toJSON'].includes(key)) {
        throw new Error('历史记录包含无效字段')
      }
      if (!keepField(kind, field, key)) continue
      if (key === 'id' && (depth === 0 || field === 'project')) continue
      const child = ownValue(value, key)
      if (child === '' && (key === 'adoptedAssetId' || key === 'sourceAssetId')) continue
      result[key] = key === 'id' && field === 'conversation' ? copyId : project(child, key, depth + 1)
    }
    if (kind === 'conversation' && field === 'video' && !result.clip) return undefined
    if (kind === 'canvas' && field === 'result' && !result.assetId && Object.hasOwn(value, 'taskId')) return undefined
    // persistedTakeId can embed an old asset ID or a runtime candidate ID.
    // Derive the offline take from the copied clip, never from the old token.
    if (kind === 'canvas' && field === 'clips' && Object.hasOwn(value, 'takeId') && result.assetId
      && (result.mediaKind === 'image' || result.mediaKind === 'video')) {
      result.takeId = result.mediaKind + '-' + result.assetId
    }
    return result
  }

  const data = project(source, '', 0)
  if (used.size !== ids.size) throw new Error('历史记录包含未引用的素材')
  const content = JSON.stringify({ version: 1, kind, copyId, data, assets: table })
  if (Buffer.byteLength(content) > maximumContentBytes) throw new Error('历史副本大小超过安全上限')
  return { content, files: table.map(({ path }, index) => ({ path, bytes: assets[index].bytes })) }
}
