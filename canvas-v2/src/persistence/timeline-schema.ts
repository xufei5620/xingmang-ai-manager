import type {
  PersistedTimelineAudioClip,
  PersistedTimelineClip,
  PersistedTimelineSubtitle,
  PersistedTimelineTransition,
  PersistedWorkflowSequence,
  TimelineAudioTrack,
  TimelineClipLinkMode,
  TimelineClipMediaKind,
  TimelineSubtitlePosition,
  TimelineSubtitleSize,
  TimelineTransitionKind,
  WorkflowSequenceAspectRatio,
} from '../model'

export const maximumWorkflowSequences = 16
export const maximumSequenceClips = 256
export const maximumSequenceSubtitles = 512
export const maximumSequenceAudioClips = 64
export const maximumTimelineSeconds = 86_400
export const minimumSequenceFps = 15
export const maximumSequenceFps = 60
export const maximumTransitionSeconds = 5
export const maximumFadeOutSeconds = 10
export const maximumTimelineGain = 2

export const maximumTimelineIdLength = 128
export const maximumTimelineSourceNodeIdLength = 256
export const maximumTimelineLabelLength = 160
export const maximumTimelineRequestIdLength = 160
export const maximumTimelineSubtitleTextLength = 2_000

const stableAssetIdPattern = /^[A-Za-z0-9_-]{43}$/
const unsafeIdentifierPattern = /^(?:[a-zA-Z]:[\\/]|\\\\|\/|[a-z][a-z0-9+.-]*:|data:)/i
const forbiddenKeyPattern = /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|cookie|secret|password)/i

const validMediaKinds = new Set<TimelineClipMediaKind>(['video', 'image'])
const validLinkModes = new Set<TimelineClipLinkMode>(['slot-preserving', 'follow-duration', 'unlinked'])
const validTransitionKinds = new Set<TimelineTransitionKind>(['cut', 'dissolve', 'fade-black'])
const validSubtitlePositions = new Set<TimelineSubtitlePosition>(['bottom', 'center', 'top'])
const validSubtitleSizes = new Set<TimelineSubtitleSize>(['sm', 'md', 'lg'])
const validAudioTracks = new Set<TimelineAudioTrack>(['a1-voice', 'a2-music'])
const validAspectRatios = new Set<WorkflowSequenceAspectRatio>(['16:9', '9:16', '1:1', '4:3', '3:4'])

const clipAllowedKeys = new Set([
  'id',
  'sourceNodeId',
  'takeId',
  'assetId',
  'mediaKind',
  'label',
  'startSeconds',
  'durationSeconds',
  'sourceDurationSeconds',
  'trimInSeconds',
  'trimOutSeconds',
  'linkMode',
  'gain',
  'muted',
  'borrowed',
  'requestId',
  'unconfirmed',
  'unrecorded',
  'transitionOut',
])

const transitionAllowedKeys = new Set(['kind', 'durationSeconds'])

const subtitleAllowedKeys = new Set([
  'id',
  'clipId',
  'text',
  'startSeconds',
  'durationSeconds',
  'position',
  'size',
])

const audioClipAllowedKeys = new Set([
  'id',
  'track',
  'assetId',
  'label',
  'startSeconds',
  'durationSeconds',
  'trimInSeconds',
  'gain',
  'muted',
  'fadeOutSeconds',
])

const sequenceAllowedKeys = new Set([
  'id',
  'name',
  'aspectRatio',
  'fps',
  'clips',
  'subtitles',
  'audioClips',
  'exportedAssetId',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyAllowedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key) || forbiddenKeyPattern.test(key)) return false
  }
  return true
}

function requiredId(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength || value.includes('\0')) return null
  if (unsafeIdentifierPattern.test(value)) return null
  return value
}

function optionalId(value: unknown, maxLength: number): string | undefined | null {
  if (value === undefined) return undefined
  return requiredId(value, maxLength)
}

function requiredText(value: unknown, minLength: number, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length < minLength || value.length > maxLength || value.includes('\0')) return null
  return value
}

function optionalAssetId(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  return typeof value === 'string' && stableAssetIdPattern.test(value) ? value : null
}

function finiteInRange(value: unknown, min: number, max: number, strictMin = false): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (strictMin ? value <= min : value < min) return null
  if (value > max) return null
  return value
}

function optionalFiniteInRange(
  value: unknown,
  min: number,
  max: number,
  strictMin = false,
): number | undefined | null {
  if (value === undefined) return undefined
  return finiteInRange(value, min, max, strictMin)
}

function optionalBoolean(value: unknown): boolean | undefined | null {
  if (value === undefined) return undefined
  return typeof value === 'boolean' ? value : null
}

function parseTransition(value: unknown): PersistedTimelineTransition | undefined | null {
  if (value === undefined) return undefined
  if (!isPlainRecord(value) || !hasOnlyAllowedKeys(value, transitionAllowedKeys)) return null
  if (typeof value.kind !== 'string' || !validTransitionKinds.has(value.kind as TimelineTransitionKind)) return null
  const durationSeconds = finiteInRange(value.durationSeconds, 0, maximumTransitionSeconds)
  if (durationSeconds === null) return null
  return {
    kind: value.kind as TimelineTransitionKind,
    durationSeconds,
  }
}

export function parsePersistedTimelineClip(value: unknown): PersistedTimelineClip | null {
  if (!isPlainRecord(value) || !hasOnlyAllowedKeys(value, clipAllowedKeys)) return null
  const id = requiredId(value.id, maximumTimelineIdLength)
  const sourceNodeId = optionalId(value.sourceNodeId, maximumTimelineSourceNodeIdLength)
  const takeId = optionalId(value.takeId, maximumTimelineIdLength)
  const assetId = optionalAssetId(value.assetId)
  const mediaKind = typeof value.mediaKind === 'string' && validMediaKinds.has(value.mediaKind as TimelineClipMediaKind)
    ? (value.mediaKind as TimelineClipMediaKind)
    : null
  const label = requiredText(value.label, 1, maximumTimelineLabelLength)
  const startSeconds = finiteInRange(value.startSeconds, 0, maximumTimelineSeconds)
  const durationSeconds = finiteInRange(value.durationSeconds, 0, maximumTimelineSeconds, true)
  const sourceDurationSeconds = optionalFiniteInRange(value.sourceDurationSeconds, 0, maximumTimelineSeconds, true)
  const trimInSeconds = finiteInRange(value.trimInSeconds, 0, maximumTimelineSeconds)
  const trimOutSeconds = finiteInRange(value.trimOutSeconds, 0, maximumTimelineSeconds)
  const linkMode = value.linkMode === undefined
    ? undefined
    : (typeof value.linkMode === 'string' && validLinkModes.has(value.linkMode as TimelineClipLinkMode)
      ? (value.linkMode as TimelineClipLinkMode)
      : null)
  const gain = optionalFiniteInRange(value.gain, 0, maximumTimelineGain)
  const muted = optionalBoolean(value.muted)
  const borrowed = optionalBoolean(value.borrowed)
  const requestId = optionalId(value.requestId, maximumTimelineRequestIdLength)
  const unconfirmed = optionalBoolean(value.unconfirmed)
  const unrecorded = optionalBoolean(value.unrecorded)
  const transitionOut = parseTransition(value.transitionOut)

  if (
    !id || sourceNodeId === null || takeId === null || assetId === null || !mediaKind || !label
    || startSeconds === null || durationSeconds === null || sourceDurationSeconds === null
    || trimInSeconds === null || trimOutSeconds === null
    || linkMode === null || gain === null || muted === null || borrowed === null
    || requestId === null || unconfirmed === null || unrecorded === null || transitionOut === null
  ) {
    return null
  }

  return {
    id,
    ...(sourceNodeId !== undefined ? { sourceNodeId } : {}),
    ...(takeId !== undefined ? { takeId } : {}),
    ...(assetId !== undefined ? { assetId } : {}),
    mediaKind,
    label,
    startSeconds,
    durationSeconds,
    ...(sourceDurationSeconds !== undefined ? { sourceDurationSeconds } : {}),
    trimInSeconds,
    trimOutSeconds,
    ...(linkMode !== undefined ? { linkMode } : {}),
    ...(gain !== undefined ? { gain } : {}),
    ...(muted !== undefined ? { muted } : {}),
    ...(borrowed !== undefined ? { borrowed } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(unconfirmed !== undefined ? { unconfirmed } : {}),
    ...(unrecorded !== undefined ? { unrecorded } : {}),
    ...(transitionOut !== undefined ? { transitionOut } : {}),
  }
}

export function parsePersistedTimelineSubtitle(value: unknown): PersistedTimelineSubtitle | null {
  if (!isPlainRecord(value) || !hasOnlyAllowedKeys(value, subtitleAllowedKeys)) return null
  const id = requiredId(value.id, maximumTimelineIdLength)
  const clipId = optionalId(value.clipId, maximumTimelineIdLength)
  const text = requiredText(value.text, 0, maximumTimelineSubtitleTextLength)
  const startSeconds = finiteInRange(value.startSeconds, 0, maximumTimelineSeconds)
  const durationSeconds = finiteInRange(value.durationSeconds, 0, maximumTimelineSeconds, true)
  const position = value.position === undefined
    ? undefined
    : (typeof value.position === 'string' && validSubtitlePositions.has(value.position as TimelineSubtitlePosition)
      ? (value.position as TimelineSubtitlePosition)
      : null)
  const size = value.size === undefined
    ? undefined
    : (typeof value.size === 'string' && validSubtitleSizes.has(value.size as TimelineSubtitleSize)
      ? (value.size as TimelineSubtitleSize)
      : null)

  if (!id || clipId === null || text === null || startSeconds === null || durationSeconds === null || position === null || size === null) {
    return null
  }

  return {
    id,
    ...(clipId !== undefined ? { clipId } : {}),
    text,
    startSeconds,
    durationSeconds,
    ...(position !== undefined ? { position } : {}),
    ...(size !== undefined ? { size } : {}),
  }
}

export function parsePersistedTimelineAudioClip(value: unknown): PersistedTimelineAudioClip | null {
  if (!isPlainRecord(value) || !hasOnlyAllowedKeys(value, audioClipAllowedKeys)) return null
  const id = requiredId(value.id, maximumTimelineIdLength)
  const track = typeof value.track === 'string' && validAudioTracks.has(value.track as TimelineAudioTrack)
    ? (value.track as TimelineAudioTrack)
    : null
  const assetId = optionalAssetId(value.assetId)
  const label = requiredText(value.label, 1, maximumTimelineLabelLength)
  const startSeconds = finiteInRange(value.startSeconds, 0, maximumTimelineSeconds)
  const durationSeconds = finiteInRange(value.durationSeconds, 0, maximumTimelineSeconds, true)
  const trimInSeconds = optionalFiniteInRange(value.trimInSeconds, 0, maximumTimelineSeconds)
  const gain = finiteInRange(value.gain, 0, maximumTimelineGain)
  const muted = optionalBoolean(value.muted)
  const fadeOutSeconds = optionalFiniteInRange(value.fadeOutSeconds, 0, maximumFadeOutSeconds)

  if (
    !id || !track || assetId === null || !label || startSeconds === null || durationSeconds === null
    || trimInSeconds === null || gain === null || muted === null || fadeOutSeconds === null
  ) {
    return null
  }

  return {
    id,
    track,
    ...(assetId !== undefined ? { assetId } : {}),
    label,
    startSeconds,
    durationSeconds,
    ...(trimInSeconds !== undefined ? { trimInSeconds } : {}),
    gain,
    ...(muted !== undefined ? { muted } : {}),
    ...(fadeOutSeconds !== undefined ? { fadeOutSeconds } : {}),
  }
}

export function parsePersistedWorkflowSequence(value: unknown): PersistedWorkflowSequence | null {
  if (!isPlainRecord(value) || !hasOnlyAllowedKeys(value, sequenceAllowedKeys)) return null
  const id = requiredId(value.id, maximumTimelineIdLength)
  const name = requiredText(value.name, 1, maximumTimelineLabelLength)
  const aspectRatio = typeof value.aspectRatio === 'string' && validAspectRatios.has(value.aspectRatio as WorkflowSequenceAspectRatio)
    ? (value.aspectRatio as WorkflowSequenceAspectRatio)
    : null
  const fps = finiteInRange(value.fps, minimumSequenceFps, maximumSequenceFps)
  const exportedAssetId = optionalAssetId(value.exportedAssetId)

  if (!id || !name || !aspectRatio || fps === null || exportedAssetId === null || !Array.isArray(value.clips)) {
    return null
  }
  if (value.clips.length > maximumSequenceClips) return null

  const clips: PersistedTimelineClip[] = []
  const clipIds = new Set<string>()
  for (const rawClip of value.clips) {
    const clip = parsePersistedTimelineClip(rawClip)
    if (!clip || clipIds.has(clip.id)) return null
    clipIds.add(clip.id)
    clips.push(clip)
  }

  let subtitles: PersistedTimelineSubtitle[] | undefined
  if (value.subtitles !== undefined) {
    if (!Array.isArray(value.subtitles) || value.subtitles.length > maximumSequenceSubtitles) return null
    subtitles = []
    const subtitleIds = new Set<string>()
    for (const rawSubtitle of value.subtitles) {
      const subtitle = parsePersistedTimelineSubtitle(rawSubtitle)
      if (!subtitle || subtitleIds.has(subtitle.id)) return null
      subtitleIds.add(subtitle.id)
      subtitles.push(subtitle)
    }
  }

  let audioClips: PersistedTimelineAudioClip[] | undefined
  if (value.audioClips !== undefined) {
    if (!Array.isArray(value.audioClips) || value.audioClips.length > maximumSequenceAudioClips) return null
    audioClips = []
    const audioIds = new Set<string>()
    for (const rawAudio of value.audioClips) {
      const audio = parsePersistedTimelineAudioClip(rawAudio)
      if (!audio || audioIds.has(audio.id)) return null
      audioIds.add(audio.id)
      audioClips.push(audio)
    }
  }

  return {
    id,
    name,
    aspectRatio,
    fps,
    clips,
    ...(subtitles !== undefined ? { subtitles } : {}),
    ...(audioClips !== undefined ? { audioClips } : {}),
    ...(exportedAssetId !== undefined ? { exportedAssetId } : {}),
  }
}

export interface ParsedWorkflowSequencesResult {
  sequences?: PersistedWorkflowSequence[]
  activeSequenceId?: string
}

/**
 * Strictly validates optional top-level `sequences` and `activeSequenceId` fields.
 * Returns null if any present field fails schema validation; returns empty object
 * when both fields are omitted so legacy v2 workflows round-trip untouched.
 */
export function parsePersistedWorkflowSequences(
  rawSequences: unknown,
  rawActiveSequenceId: unknown,
): ParsedWorkflowSequencesResult | null {
  if (rawSequences === undefined && rawActiveSequenceId === undefined) return {}
  if (rawSequences === undefined) {
    // activeSequenceId without sequences is invalid.
    return null
  }
  if (!Array.isArray(rawSequences) || rawSequences.length > maximumWorkflowSequences) return null

  const sequences: PersistedWorkflowSequence[] = []
  const sequenceIds = new Set<string>()
  for (const rawSequence of rawSequences) {
    const sequence = parsePersistedWorkflowSequence(rawSequence)
    if (!sequence || sequenceIds.has(sequence.id)) return null
    sequenceIds.add(sequence.id)
    sequences.push(sequence)
  }

  const activeSequenceId = optionalId(rawActiveSequenceId, maximumTimelineIdLength)
  if (activeSequenceId === null) return null
  if (activeSequenceId !== undefined && !sequenceIds.has(activeSequenceId)) return null

  return {
    sequences,
    ...(activeSequenceId !== undefined ? { activeSequenceId } : {}),
  }
}

export function serializePersistedWorkflowSequences(
  sequences: readonly PersistedWorkflowSequence[] | undefined,
  activeSequenceId: string | undefined,
): ParsedWorkflowSequencesResult {
  if (sequences === undefined && activeSequenceId === undefined) return {}
  const parsed = parsePersistedWorkflowSequences(sequences, activeSequenceId)
  if (!parsed) throw new Error('时间轴序列数据格式无效或超过安全上限，保存未完成')
  return parsed
}

export type {
  PersistedTimelineAudioClip,
  PersistedTimelineClip,
  PersistedTimelineSubtitle,
  PersistedTimelineTransition,
  PersistedWorkflowSequence,
}
