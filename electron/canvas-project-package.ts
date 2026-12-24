import { createHash, randomUUID } from 'node:crypto'
import { inspectAiImage, type AiStoredAsset } from './ai-asset-store'
import { isRecord } from './input-guards'

export const canvasProjectPackageVersion = 1 as const
export const maximumCanvasProjectBytes = 96 * 1024 * 1024
export const maximumCanvasProjectAssets = 64
const maximumWorkflowBytes = 20 * 1024 * 1024
const maximumAssetBytes = 64 * 1024 * 1024
const assetIdPattern = /^[A-Za-z0-9_-]{43}$/
const forbiddenKey = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|secret|password)/i
const unsafeLocation = /^(?:[a-zA-Z]:[\\/]|\\\\|\/|https?:|data:|file:)/i

export interface PersistedTimelineClip {
  id: string
  sourceNodeId?: string
  takeId?: string
  assetId?: string
  mediaKind: 'video' | 'image'
  label: string
  startSeconds: number
  durationSeconds: number
  sourceDurationSeconds?: number
  trimInSeconds: number
  trimOutSeconds: number
  linkMode?: 'slot-preserving' | 'follow-duration' | 'unlinked'
  gain?: number
  muted?: boolean
  borrowed?: boolean
  requestId?: string
  unconfirmed?: boolean
  unrecorded?: boolean
  transitionOut?: { kind: 'cut' | 'dissolve' | 'fade-black'; durationSeconds: number }
}

export interface PersistedTimelineSubtitle {
  id: string
  clipId?: string
  text: string
  startSeconds: number
  durationSeconds: number
  position?: 'bottom' | 'center' | 'top'
  size?: 'sm' | 'md' | 'lg'
}

export interface PersistedTimelineAudioClip {
  id: string
  track: 'a1-voice' | 'a2-music'
  assetId?: string
  label: string
  startSeconds: number
  durationSeconds: number
  trimInSeconds?: number
  gain: number
  muted?: boolean
  fadeOutSeconds?: number
}

export interface PersistedWorkflowSequence {
  id: string
  name: string
  aspectRatio: '16:9' | '9:16' | '1:1' | '4:3' | '3:4'
  fps: number
  clips: PersistedTimelineClip[]
  subtitles?: PersistedTimelineSubtitle[]
  audioClips?: PersistedTimelineAudioClip[]
  exportedAssetId?: string
}

export interface CanvasProjectAssetSource {
  asset: AiStoredAsset
  bytes: Buffer
}

export interface CanvasProjectPackageAsset {
  assetId: string
  mimeType: AiStoredAsset['mimeType']
  bytesBase64: string
  sha256: string
}

export interface ParsedCanvasProjectPackage {
  workflow: Record<string, unknown>
  assets: Array<{ assetId: string; mimeType: AiStoredAsset['mimeType']; bytes: Buffer }>
  warnings: string[]
}

function utf8Size(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

function safeString(value: unknown, maximum: number, allowEmpty = false): value is string {
  return typeof value === 'string'
    && (allowEmpty || value.length > 0)
    && value.length <= maximum
    && !value.includes('\0')
}

function assertAllowedKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedKeys = new Set(allowed)
  if (Object.keys(value).some((key) => !allowedKeys.has(key) || forbiddenKey.test(key))) {
    throw new Error(`${label}包含未知或敏感字段`)
  }
}

// An image-edit mask keeps up to 4 096 brush points in one array (xingmang-canvas
// image-edit-mask.ts). The workflow's 20 MB ceiling still bounds the total.
const maximumSettingsArrayLength = 4_096
const maximumNoteTextLength = 100_000
const maximumSettingStringLength = 10_000

function validateSettings(value: unknown, depth = 0): boolean {
  if (depth > 8) return false
  if (typeof value === 'string') return value.length <= maximumSettingStringLength && !unsafeLocation.test(value)
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'boolean' || value === null) return true
  if (Array.isArray(value)) return value.length <= maximumSettingsArrayLength && value.every((entry) => validateSettings(entry, depth + 1))
  if (!isRecord(value) || Object.keys(value).length > 256) return false
  return Object.entries(value).every(([key, child]) => (
    key.length > 0 && key.length <= 128 && !forbiddenKey.test(key) && validateSettings(child, depth + 1)
  ))
}

/**
 * A note's root `settings.text` is the prose the user typed on the sticky
 * note. Nothing reads it as a path or a link (the canvas renders it as text,
 * and opening a link still goes through the exact-href allowlist, I12), so a
 * note that starts with a URL, "/imagine" or a drive letter is ordinary
 * content, exactly as the canvas kernel's own serializer treats it.
 *
 * Two more root settings only name something: any node's own name (`title`,
 * which also names a group) and the drama bible's style line (`stylePrompt`).
 * yoyo typed his consent on 2026-11-22 (#1368 item 4) for these to be kept as
 * typed even when they start with a link or a path; nothing in the main
 * process reads them, and the kernel lifts the same rule for exactly these
 * keys (xingmang-canvas `isLabelSetting`). Only the location rule is lifted:
 * the length cap and the key rules still apply. Every other settings string
 * keeps it, including nested ones, `text` off a note and `stylePrompt` off the
 * drama bible.
 */
function validateRootSetting(kind: string, key: string, value: unknown): boolean {
  if (kind === 'note' && key === 'text') {
    return typeof value === 'string' && value.length <= maximumNoteTextLength && !value.includes('\0')
  }
  const label = key === 'title' || (kind === 'drama-bible' && key === 'stylePrompt')
  if (label && typeof value === 'string') return value.length <= maximumSettingStringLength
  return validateSettings(value, 1)
}

function validateNodeSettings(kind: string, value: unknown): boolean {
  if (!isRecord(value)) return validateSettings(value)
  if (Object.keys(value).length > 256) return false
  return Object.entries(value).every(([key, child]) => (
    key.length > 0 && key.length <= 128 && !forbiddenKey.test(key) && validateRootSetting(kind, key, child)
  ))
}

function validatePromptReferences(value: unknown): void {
  if (!Array.isArray(value) || value.length > 64) throw new Error('画布项目提示词引用格式错误')
  for (const entry of value) {
    if (!isRecord(entry)) throw new Error('画布项目提示词引用格式错误')
    assertAllowedKeys(entry, ['start', 'end', 'presetId', 'version', 'name', 'prompt'], '画布项目提示词引用')
    const { start, end, version } = entry
    if (
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !Number.isSafeInteger(version)
      || (start as number) < 0 || (end as number) < (start as number) || (end as number) > 100_000
      || (version as number) < 1 || (version as number) > 10_000
      || !safeString(entry.presetId, 256) || !safeString(entry.name, 160) || !safeString(entry.prompt, 100_000)
    ) {
      throw new Error('画布项目提示词引用格式错误')
    }
  }
}

function readAssetReference(value: unknown, assetIds: Set<string>): void {
  if (value === undefined) return
  if (!isRecord(value)) throw new Error('画布项目资产引用格式错误')
  // Must stay in step with PersistedAssetRefV2 in
  // canvas-v2/src/persistence/workflow-schema.ts. `durationSeconds` was added
  // to the serializer so video chips can keep clip length; rejecting it here
  // failed every autosave whose node had already measured a video.
  assertAllowedKeys(value, ['kind', 'assetId', 'localUrl', 'mimeType', 'width', 'height', 'durationSeconds', 'taskId'], '画布项目资产引用')
  if (value.kind !== 'image' && value.kind !== 'video' && value.kind !== 'audio') throw new Error('画布项目资产类型错误')
  if (value.assetId !== undefined) {
    if (typeof value.assetId !== 'string' || !assetIdPattern.test(value.assetId)) throw new Error('画布项目资产标识错误')
    const expectedUrl = `xingmang-asset://${value.kind}/${value.assetId}`
    if (value.localUrl !== undefined && value.localUrl !== expectedUrl) throw new Error('画布项目本地资产地址错误')
    // 当前项目包只内嵌图片；视频和音频保留账号隔离的本地资产引用。
    if (value.kind === 'image') assetIds.add(value.assetId)
  } else if (value.localUrl !== undefined) {
    throw new Error('画布项目本地资产地址缺少标识')
  }
  if (value.taskId !== undefined && !safeString(value.taskId, 512)) throw new Error('画布项目任务标识错误')
  if (value.mimeType !== undefined && !safeString(value.mimeType, 128)) throw new Error('画布项目资产类型错误')
  for (const dimension of [value.width, value.height]) {
    if (dimension !== undefined && (!Number.isSafeInteger(dimension) || (dimension as number) <= 0)) throw new Error('画布项目资产尺寸错误')
  }
  if (value.durationSeconds !== undefined) {
    if (typeof value.durationSeconds !== 'number' || !Number.isFinite(value.durationSeconds) || value.durationSeconds <= 0 || value.durationSeconds > 86_400) {
      throw new Error('画布项目资产时长错误')
    }
  }
}

function validateWorkflowNode(value: unknown, assetIds: Set<string>, nodeIds: Set<string>): void {
  if (!isRecord(value)) throw new Error('画布项目节点格式错误')
  assertAllowedKeys(value, ['id', 'kind', 'definitionVersion', 'disabled', 'parentId', 'width', 'height', 'locked', 'position', 'data'], '画布项目节点')
  if (!safeString(value.id, 256) || nodeIds.has(value.id)) throw new Error('画布项目节点标识错误')
  nodeIds.add(value.id)
  if (!safeString(value.kind, 128) || !Number.isSafeInteger(value.definitionVersion) || (value.definitionVersion as number) < 1) throw new Error('画布项目节点定义错误')
  if (value.disabled !== undefined && typeof value.disabled !== 'boolean') throw new Error('画布项目节点禁用状态错误')
  if (value.locked !== undefined && typeof value.locked !== 'boolean') throw new Error('画布项目节点锁定状态错误')
  if (value.parentId !== undefined && !safeString(value.parentId, 256)) throw new Error('画布项目父节点标识错误')
  for (const dimension of [value.width, value.height]) {
    if (dimension !== undefined && (typeof dimension !== 'number' || !Number.isFinite(dimension) || dimension <= 0 || dimension > 100_000)) {
      throw new Error('画布项目节点尺寸错误')
    }
  }
  if (!isRecord(value.position) || Object.keys(value.position).some((key) => key !== 'x' && key !== 'y')) throw new Error('画布项目节点位置错误')
  if (![value.position.x, value.position.y].every((entry) => typeof entry === 'number' && Number.isFinite(entry) && Math.abs(entry) <= 10_000_000)) throw new Error('画布项目节点位置错误')
  if (!isRecord(value.data)) throw new Error('画布项目节点数据错误')
  // Must stay in step with PersistedWorkflowNodeV2['data'] in
  // canvas-v2/src/persistence/workflow-schema.ts. `group` and `imageResolution`
  // were added to the serializer without being added here, so every project
  // whose node carried either field failed to save. `latestAttemptDurationMs`
  // is accepted on old files only; the renderer no longer writes or restores it.
  // The xingmang-canvas kernel adds the last six keys (dirty … textWebSearch).
  // #1392 meant to accept them one release before the kernel shipped, so a
  // rollback could still open what the kernel saved; both went out in 0.2.23
  // instead, and 0.2.22 rejects a project carrying any of them (docs/RELEASING.md §8).
  assertAllowedKeys(value.data, [
    'prompt', 'model', 'group', 'quality', 'size', 'imageResolution', 'seconds', 'result', 'settings', 'candidateAssetIds', 'latestAttemptDurationMs',
    'dirty', 'imageCandidateCount', 'videoCandidateCount', 'outputText', 'promptReferences', 'textWebSearch',
  ], '画布项目节点数据')
  if (!safeString(value.data.prompt, 100_000, true) || !safeString(value.data.model, 512, true)) throw new Error('画布项目节点文本错误')
  for (const flag of [value.data.dirty, value.data.textWebSearch]) {
    if (flag !== undefined && typeof flag !== 'boolean') throw new Error('画布项目节点开关错误')
  }
  for (const count of [value.data.imageCandidateCount, value.data.videoCandidateCount]) {
    if (count !== undefined && (!Number.isSafeInteger(count) || (count as number) < 1 || (count as number) > 4)) throw new Error('画布项目节点生成数量错误')
  }
  if (value.data.outputText !== undefined && !safeString(value.data.outputText, 32_000, true)) throw new Error('画布项目节点输出文字错误')
  if (value.data.promptReferences !== undefined) validatePromptReferences(value.data.promptReferences)
  for (const entry of [value.data.group, value.data.quality, value.data.size, value.data.seconds]) {
    if (entry !== undefined && !safeString(entry, 128)) throw new Error('画布项目节点选项错误')
  }
  if (value.data.imageResolution !== undefined && !['1K', '2K', '4K'].includes(value.data.imageResolution as string)) {
    throw new Error('画布项目节点清晰度错误')
  }
  if (value.data.latestAttemptDurationMs !== undefined) {
    if (
      typeof value.data.latestAttemptDurationMs !== 'number'
      || !Number.isFinite(value.data.latestAttemptDurationMs)
      || value.data.latestAttemptDurationMs <= 0
      || value.data.latestAttemptDurationMs > 86_400_000
    ) {
      throw new Error('画布项目节点耗时错误')
    }
  }
  readAssetReference(value.data.result, assetIds)
  if (value.data.settings !== undefined && !validateNodeSettings(value.kind as string, value.data.settings)) throw new Error('画布项目节点设置不安全')
  if (value.data.candidateAssetIds !== undefined) {
    if (!Array.isArray(value.data.candidateAssetIds) || value.data.candidateAssetIds.length > 16) throw new Error('画布项目候选资产错误')
    for (const assetId of value.data.candidateAssetIds) {
      if (typeof assetId !== 'string' || !assetIdPattern.test(assetId)) throw new Error('画布项目候选资产错误')
      if (isRecord(value.data.result) && value.data.result.kind === 'image') assetIds.add(assetId)
    }
  }
}

const maximumSequences = 16
const maximumSequenceClips = 256
const maximumSequenceSubtitles = 512
const maximumSequenceAudioClips = 64
const maximumTimelineSeconds = 86_400
const allowedSequenceAspectRatios = new Set(['16:9', '9:16', '1:1', '4:3', '3:4'])
const allowedTimelineLinkModes = new Set(['slot-preserving', 'follow-duration', 'unlinked'])
const allowedTransitionKinds = new Set(['cut', 'dissolve', 'fade-black'])
const allowedSubtitlePositions = new Set(['bottom', 'center', 'top'])
const allowedSubtitleSizes = new Set(['sm', 'md', 'lg'])

function safeIdentifier(value: unknown, maximum: number): value is string {
  return safeString(value, maximum) && !unsafeLocation.test(value)
}

function finiteInRange(value: unknown, minimum: number, maximum: number, strictlyGreater = false): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  return strictlyGreater ? value > minimum && value <= maximum : value >= minimum && value <= maximum
}

function validateTimelineClip(value: unknown, clipIds: Set<string>, assetIds: Set<string>): void {
  if (!isRecord(value)) throw new Error('画布项目时间轴片段格式错误')
  assertAllowedKeys(value, [
    'id', 'sourceNodeId', 'takeId', 'assetId', 'mediaKind', 'label',
    'startSeconds', 'durationSeconds', 'sourceDurationSeconds', 'trimInSeconds', 'trimOutSeconds',
    'linkMode', 'gain', 'muted', 'borrowed', 'requestId', 'unconfirmed', 'unrecorded', 'transitionOut',
  ], '画布项目时间轴片段')
  if (!safeIdentifier(value.id, 128) || clipIds.has(value.id)) throw new Error('画布项目时间轴片段标识错误')
  clipIds.add(value.id)
  if (value.sourceNodeId !== undefined && !safeIdentifier(value.sourceNodeId, 256)) throw new Error('画布项目时间轴片段来源节点标识错误')
  if (value.takeId !== undefined && !safeIdentifier(value.takeId, 128)) throw new Error('画布项目时间轴片段版本标识错误')
  if (value.mediaKind !== 'video' && value.mediaKind !== 'image') throw new Error('画布项目时间轴片段媒体类型错误')
  if (value.assetId !== undefined) {
    if (typeof value.assetId !== 'string' || !assetIdPattern.test(value.assetId)) throw new Error('画布项目时间轴片段资产标识错误')
    if (value.mediaKind === 'image') assetIds.add(value.assetId)
  }
  if (!safeIdentifier(value.label, 160)) throw new Error('画布项目时间轴片段名称错误')
  if (!finiteInRange(value.startSeconds, 0, maximumTimelineSeconds)) throw new Error('画布项目时间轴片段起点时间错误')
  if (!finiteInRange(value.durationSeconds, 0, maximumTimelineSeconds, true)) throw new Error('画布项目时间轴片段时长错误')
  if (value.sourceDurationSeconds !== undefined && !finiteInRange(value.sourceDurationSeconds, 0, maximumTimelineSeconds, true)) {
    throw new Error('画布项目时间轴片段原始时长错误')
  }
  if (!finiteInRange(value.trimInSeconds, 0, maximumTimelineSeconds) || !finiteInRange(value.trimOutSeconds, 0, maximumTimelineSeconds)) {
    throw new Error('画布项目时间轴片段裁剪时间错误')
  }
  if (value.linkMode !== undefined && (typeof value.linkMode !== 'string' || !allowedTimelineLinkModes.has(value.linkMode))) {
    throw new Error('画布项目时间轴片段联动模式错误')
  }
  if (value.gain !== undefined && !finiteInRange(value.gain, 0, 2)) throw new Error('画布项目时间轴片段音量错误')
  for (const flag of [value.muted, value.borrowed, value.unconfirmed, value.unrecorded]) {
    if (flag !== undefined && typeof flag !== 'boolean') throw new Error('画布项目时间轴片段标记错误')
  }
  if (value.requestId !== undefined && !safeIdentifier(value.requestId, 160)) throw new Error('画布项目时间轴片段请求标识错误')
  if (value.transitionOut !== undefined) {
    if (!isRecord(value.transitionOut)) throw new Error('画布项目时间轴转场格式错误')
    assertAllowedKeys(value.transitionOut, ['kind', 'durationSeconds'], '画布项目时间轴转场')
    if (typeof value.transitionOut.kind !== 'string' || !allowedTransitionKinds.has(value.transitionOut.kind)) {
      throw new Error('画布项目时间轴转场类型错误')
    }
    if (!finiteInRange(value.transitionOut.durationSeconds, 0, 5)) throw new Error('画布项目时间轴转场时长错误')
  }
}

function validateTimelineSubtitle(value: unknown, subtitleIds: Set<string>): void {
  if (!isRecord(value)) throw new Error('画布项目时间轴字幕格式错误')
  assertAllowedKeys(value, ['id', 'clipId', 'text', 'startSeconds', 'durationSeconds', 'position', 'size'], '画布项目时间轴字幕')
  if (!safeIdentifier(value.id, 128) || subtitleIds.has(value.id)) throw new Error('画布项目时间轴字幕标识错误')
  subtitleIds.add(value.id)
  if (value.clipId !== undefined && !safeIdentifier(value.clipId, 128)) throw new Error('画布项目时间轴字幕关联片段标识错误')
  if (!safeString(value.text, 2_000, true)) throw new Error('画布项目时间轴字幕文本错误')
  if (!finiteInRange(value.startSeconds, 0, maximumTimelineSeconds)) throw new Error('画布项目时间轴字幕起点时间错误')
  if (!finiteInRange(value.durationSeconds, 0, maximumTimelineSeconds, true)) throw new Error('画布项目时间轴字幕时长错误')
  if (value.position !== undefined && (typeof value.position !== 'string' || !allowedSubtitlePositions.has(value.position))) {
    throw new Error('画布项目时间轴字幕位置错误')
  }
  if (value.size !== undefined && (typeof value.size !== 'string' || !allowedSubtitleSizes.has(value.size))) {
    throw new Error('画布项目时间轴字幕字号错误')
  }
}

function validateTimelineAudioClip(value: unknown, audioIds: Set<string>): void {
  if (!isRecord(value)) throw new Error('画布项目时间轴音频格式错误')
  assertAllowedKeys(value, ['id', 'track', 'assetId', 'label', 'startSeconds', 'durationSeconds', 'trimInSeconds', 'gain', 'muted', 'fadeOutSeconds'], '画布项目时间轴音频')
  if (!safeIdentifier(value.id, 128) || audioIds.has(value.id)) throw new Error('画布项目时间轴音频标识错误')
  audioIds.add(value.id)
  if (value.track !== 'a1-voice' && value.track !== 'a2-music') throw new Error('画布项目时间轴音轨类型错误')
  if (value.assetId !== undefined && (typeof value.assetId !== 'string' || !assetIdPattern.test(value.assetId))) {
    throw new Error('画布项目时间轴音频资产标识错误')
  }
  if (!safeIdentifier(value.label, 160)) throw new Error('画布项目时间轴音频名称错误')
  if (!finiteInRange(value.startSeconds, 0, maximumTimelineSeconds)) throw new Error('画布项目时间轴音频起点时间错误')
  if (!finiteInRange(value.durationSeconds, 0, maximumTimelineSeconds, true)) throw new Error('画布项目时间轴音频时长错误')
  if (value.trimInSeconds !== undefined && !finiteInRange(value.trimInSeconds, 0, maximumTimelineSeconds)) {
    throw new Error('画布项目时间轴音频裁剪时间错误')
  }
  if (!finiteInRange(value.gain, 0, 2)) throw new Error('画布项目时间轴音频音量错误')
  if (value.muted !== undefined && typeof value.muted !== 'boolean') throw new Error('画布项目时间轴音频静音标记错误')
  if (value.fadeOutSeconds !== undefined && !finiteInRange(value.fadeOutSeconds, 0, 10)) throw new Error('画布项目时间轴音频淡出时长错误')
}

function validateWorkflowSequences(raw: Record<string, unknown>, assetIds: Set<string>): void {
  const sequenceIds = new Set<string>()
  if (raw.sequences !== undefined) {
    if (!Array.isArray(raw.sequences) || raw.sequences.length > maximumSequences) throw new Error('画布项目时间轴序列数量超出安全上限')
    for (const sequence of raw.sequences) {
      if (!isRecord(sequence)) throw new Error('画布项目时间轴序列格式错误')
      assertAllowedKeys(sequence, ['id', 'name', 'aspectRatio', 'fps', 'clips', 'subtitles', 'audioClips', 'exportedAssetId'], '画布项目时间轴序列')
      if (!safeIdentifier(sequence.id, 128) || sequenceIds.has(sequence.id)) throw new Error('画布项目时间轴序列标识错误')
      sequenceIds.add(sequence.id)
      if (!safeIdentifier(sequence.name, 160)) throw new Error('画布项目时间轴序列名称错误')
      if (typeof sequence.aspectRatio !== 'string' || !allowedSequenceAspectRatios.has(sequence.aspectRatio)) {
        throw new Error('画布项目时间轴画面比例错误')
      }
      if (!finiteInRange(sequence.fps, 15, 60)) throw new Error('画布项目时间轴帧率错误')
      if (!Array.isArray(sequence.clips) || sequence.clips.length > maximumSequenceClips) throw new Error('画布项目时间轴片段数量超出安全上限')
      const clipIds = new Set<string>()
      for (const clip of sequence.clips) validateTimelineClip(clip, clipIds, assetIds)
      if (sequence.subtitles !== undefined) {
        if (!Array.isArray(sequence.subtitles) || sequence.subtitles.length > maximumSequenceSubtitles) {
          throw new Error('画布项目时间轴字幕数量超出安全上限')
        }
        const subtitleIds = new Set<string>()
        for (const subtitle of sequence.subtitles) validateTimelineSubtitle(subtitle, subtitleIds)
      }
      if (sequence.audioClips !== undefined) {
        if (!Array.isArray(sequence.audioClips) || sequence.audioClips.length > maximumSequenceAudioClips) {
          throw new Error('画布项目时间轴音频数量超出安全上限')
        }
        const audioIds = new Set<string>()
        for (const audioClip of sequence.audioClips) validateTimelineAudioClip(audioClip, audioIds)
      }
      if (sequence.exportedAssetId !== undefined && (typeof sequence.exportedAssetId !== 'string' || !assetIdPattern.test(sequence.exportedAssetId))) {
        throw new Error('画布项目时间轴成片资产标识错误')
      }
    }
  }
  if (raw.activeSequenceId !== undefined) {
    if (!safeIdentifier(raw.activeSequenceId, 128) || !sequenceIds.has(raw.activeSequenceId)) {
      throw new Error('画布项目当前激活序列标识错误')
    }
  }
}

export function parseCanvasProjectWorkflow(content: string): { workflow: Record<string, unknown>; assetIds: string[] } {
  if (typeof content !== 'string' || content.length === 0 || utf8Size(content) > maximumWorkflowBytes) throw new Error('画布项目工作流超出安全上限')
  let raw: unknown
  try {
    raw = JSON.parse(content)
  } catch {
    throw new Error('画布项目工作流不是有效 JSON')
  }
  if (!isRecord(raw)) throw new Error('画布项目工作流格式错误')
  assertAllowedKeys(raw, ['schemaVersion', 'name', 'viewport', 'mediaGroups', 'nodes', 'edges', 'sequences', 'activeSequenceId'], '画布项目工作流')
  if (raw.schemaVersion !== 2 || !safeString(raw.name, 256) || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) throw new Error('画布项目工作流格式错误')
  if (raw.nodes.length > 5_000 || raw.edges.length > 20_000) throw new Error('画布项目图规模超出安全上限')
  if (raw.viewport !== undefined) {
    if (!isRecord(raw.viewport) || Object.keys(raw.viewport).some((key) => key !== 'x' && key !== 'y' && key !== 'zoom')) {
      throw new Error('画布项目视口格式错误')
    }
    const { x, y, zoom } = raw.viewport
    if (typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > 10_000_000
      || typeof y !== 'number' || !Number.isFinite(y) || Math.abs(y) > 10_000_000
      || typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom < 0.01 || zoom > 8) {
      throw new Error('画布项目视口格式错误')
    }
  }
  if (raw.mediaGroups !== undefined) {
    if (!isRecord(raw.mediaGroups)) throw new Error('画布项目生成分组格式错误')
    assertAllowedKeys(raw.mediaGroups, ['image', 'video', 'text', 'imageModel', 'videoModel', 'textModel'], '画布项目生成分组')
    for (const group of [raw.mediaGroups.image, raw.mediaGroups.video, raw.mediaGroups.text]) {
      if (group !== undefined && !safeString(group, 128)) throw new Error('画布项目生成分组格式错误')
    }
    for (const model of [raw.mediaGroups.imageModel, raw.mediaGroups.videoModel, raw.mediaGroups.textModel]) {
      if (model !== undefined && !safeString(model, 512)) throw new Error('画布项目默认模型格式错误')
    }
  }
  const assetIds = new Set<string>()
  const nodeIds = new Set<string>()
  raw.nodes.forEach((node) => validateWorkflowNode(node, assetIds, nodeIds))
  const edgeIds = new Set<string>()
  for (const edge of raw.edges) {
    if (!isRecord(edge)) throw new Error('画布项目连线格式错误')
    assertAllowedKeys(edge, ['id', 'source', 'sourceHandle', 'target', 'targetHandle'], '画布项目连线')
    if (!safeString(edge.id, 256) || edgeIds.has(edge.id)) throw new Error('画布项目连线标识错误')
    edgeIds.add(edge.id)
    if (![edge.source, edge.sourceHandle, edge.target, edge.targetHandle].every((entry) => safeString(entry, 256))) throw new Error('画布项目连线字段错误')
    if (!nodeIds.has(edge.source as string) || !nodeIds.has(edge.target as string)) throw new Error('画布项目连线引用不存在的节点')
  }
  validateWorkflowSequences(raw, assetIds)
  return { workflow: raw, assetIds: [...assetIds] }
}

const assetReadConcurrency = 4

/**
 * Reads the exported assets under the package limits. The count is checked
 * before any body is read and the running byte total after each one, so an
 * oversized project is refused before every image sits in main-process memory
 * at once (#543). Base64 inflates each body by 4/3 in the final package.
 */
export async function readCanvasProjectAssetSources(
  assetIds: readonly string[],
  read: (assetId: string) => Promise<CanvasProjectAssetSource>,
): Promise<CanvasProjectAssetSource[]> {
  if (assetIds.length > maximumCanvasProjectAssets) throw new Error('画布项目资产数量超出安全上限')
  const sources: CanvasProjectAssetSource[] = new Array(assetIds.length)
  let encodedBytes = 0
  let next = 0
  let failed = false
  async function worker(): Promise<void> {
    while (!failed && next < assetIds.length) {
      const index = next
      next += 1
      const source = await read(assetIds[index])
      encodedBytes += Math.ceil(source.bytes.length / 3) * 4
      if (encodedBytes > maximumCanvasProjectBytes) throw new Error('画布项目超出 96 MB 安全上限')
      sources[index] = source
    }
  }
  const workers = Array.from({ length: Math.min(assetReadConcurrency, assetIds.length) }, () => worker().catch((error: unknown) => {
    failed = true
    throw error
  }))
  await Promise.all(workers)
  return sources
}

export function buildCanvasProjectPackage(workflowContent: string, sources: readonly CanvasProjectAssetSource[], createdAt = new Date().toISOString()): string {
  const parsed = parseCanvasProjectWorkflow(workflowContent)
  if (!Number.isFinite(Date.parse(createdAt))) throw new Error('画布项目时间格式错误')
  if (sources.length > maximumCanvasProjectAssets) throw new Error('画布项目资产数量超出安全上限')
  const sourceById = new Map(sources.map((source) => [source.asset.assetId, source]))
  const assets: CanvasProjectPackageAsset[] = []
  for (const assetId of parsed.assetIds) {
    const source = sourceById.get(assetId)
    if (!source) continue
    if (source.bytes.length > maximumAssetBytes) throw new Error('画布项目单个资产超出安全上限')
    const inspection = inspectAiImage(source.bytes, source.asset.mimeType)
    assets.push({
      assetId,
      mimeType: inspection.mimeType,
      bytesBase64: source.bytes.toString('base64'),
      sha256: createHash('sha256').update(source.bytes).digest('hex'),
    })
  }
  const content = JSON.stringify({
    format: 'xingmang-canvas-project', packageVersion: canvasProjectPackageVersion,
    createdAt, workflow: parsed.workflow, assets,
    provenance: [{ name: '星芒原创画布模板', license: 'Proprietary' }],
  })
  if (utf8Size(content) > maximumCanvasProjectBytes) throw new Error('画布项目超出 96 MB 安全上限')
  return content
}

export function parseCanvasProjectPackage(content: string, options?: { verifyUnreferenced: true }): ParsedCanvasProjectPackage {
  if (typeof content !== 'string' || content.length === 0 || utf8Size(content) > maximumCanvasProjectBytes) throw new Error('画布项目超出 96 MB 安全上限')
  let raw: unknown
  try {
    raw = JSON.parse(content)
  } catch {
    throw new Error('画布项目文件不是有效 JSON')
  }
  if (!isRecord(raw)) throw new Error('画布项目文件格式错误')
  assertAllowedKeys(raw, ['format', 'packageVersion', 'createdAt', 'workflow', 'assets', 'provenance'], '画布项目文件')
  if (raw.format !== 'xingmang-canvas-project' || raw.packageVersion !== canvasProjectPackageVersion || !safeString(raw.createdAt, 64) || !Number.isFinite(Date.parse(raw.createdAt))) throw new Error('画布项目版本不受支持')
  if (!Array.isArray(raw.assets) || raw.assets.length > maximumCanvasProjectAssets || !Array.isArray(raw.provenance)) throw new Error('画布项目资产清单错误')
  if (raw.provenance.length > 64) throw new Error('画布项目来源清单超出安全上限')
  for (const entry of raw.provenance) {
    if (!isRecord(entry)) throw new Error('画布项目来源信息格式错误')
    assertAllowedKeys(entry, ['name', 'license'], '画布项目来源信息')
    if (!safeString(entry.name, 256) || !safeString(entry.license, 128)) throw new Error('画布项目来源信息格式错误')
  }
  const workflowContent = JSON.stringify(raw.workflow)
  const parsed = parseCanvasProjectWorkflow(workflowContent)
  const referenced = new Set(parsed.assetIds)
  const assets: ParsedCanvasProjectPackage['assets'] = []
  const seen = new Set<string>()
  const warnings: string[] = []
  for (const entry of raw.assets) {
    if (!isRecord(entry)) throw new Error('画布项目资产格式错误')
    assertAllowedKeys(entry, ['assetId', 'mimeType', 'bytesBase64', 'sha256'], '画布项目资产')
    if (typeof entry.assetId !== 'string' || !assetIdPattern.test(entry.assetId) || seen.has(entry.assetId)) throw new Error('画布项目资产标识错误')
    seen.add(entry.assetId)
    if (!referenced.has(entry.assetId)) {
      warnings.push(`已忽略未被工作流引用的资产：${entry.assetId}`)
      if (!options?.verifyUnreferenced) continue
    }
    if ((entry.mimeType !== 'image/png' && entry.mimeType !== 'image/jpeg' && entry.mimeType !== 'image/webp') || typeof entry.bytesBase64 !== 'string' || typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error('画布项目资产元数据错误')
    if (entry.bytesBase64.length === 0 || entry.bytesBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(entry.bytesBase64)) throw new Error('画布项目资产编码错误')
    const bytes = Buffer.from(entry.bytesBase64, 'base64')
    if (bytes.length === 0 || bytes.length > maximumAssetBytes || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error('画布项目资产完整性校验失败')
    inspectAiImage(bytes, entry.mimeType)
    if (referenced.has(entry.assetId)) assets.push({ assetId: entry.assetId, mimeType: entry.mimeType, bytes })
  }
  for (const assetId of referenced) {
    if (!seen.has(assetId)) warnings.push(`项目不含资产 ${assetId}，将尝试匹配本地资产`)
  }
  return { workflow: parsed.workflow, assets, warnings }
}

function remapValue(value: unknown, mappings: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map((entry) => remapValue(entry, mappings))
  if (!isRecord(value)) return value
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if ((key === 'assetId' || key === 'adoptedAssetId' || key === 'exportedAssetId') && typeof entry === 'string') {
      result[key] = mappings.get(entry) ?? entry
    } else if (key === 'candidateAssetIds' && Array.isArray(entry)) {
      result[key] = entry.map((assetId) => typeof assetId === 'string' ? mappings.get(assetId) ?? assetId : assetId)
    } else if (key === 'localUrl' && typeof entry === 'string') {
      const match = entry.match(/^xingmang-asset:\/\/(image|video|audio)\/([A-Za-z0-9_-]{43})$/)
      result[key] = match && mappings.has(match[2]) ? `xingmang-asset://${match[1]}/${mappings.get(match[2])}` : entry
    } else {
      result[key] = remapValue(entry, mappings)
    }
  }
  return result
}

export function remapCanvasProjectWorkflow(workflow: Record<string, unknown>, mappings: ReadonlyMap<string, string>): string {
  return JSON.stringify(remapValue(workflow, mappings))
}

export function createCanvasProjectPreviewId(): string {
  return randomUUID()
}
