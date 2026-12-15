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
  WorkflowSequenceAspectRatio,
} from '../model'
import {
  maximumFadeOutSeconds,
  maximumSequenceAudioClips,
  maximumSequenceClips,
  maximumSequenceFps,
  maximumSequenceSubtitles,
  maximumTimelineGain,
  maximumTimelineIdLength,
  maximumTimelineSeconds,
  maximumTransitionSeconds,
  maximumWorkflowSequences,
  minimumSequenceFps,
  parsePersistedTimelineClip,
  parsePersistedWorkflowSequences,
} from '../persistence/timeline-schema'

export const maximumTimelineHistoryDepth = 40
export const minimumTimelineClipDurationSeconds = 0.2
export const defaultSequenceFps = 24
export const defaultSequenceAspectRatio: WorkflowSequenceAspectRatio = '16:9'

export interface TimelineClipShortfallGap {
  hasGap: boolean
  playableDurationSeconds: number
  gapSeconds: number
}

export interface TimelineDocumentState {
  sequences: PersistedWorkflowSequence[]
  activeSequenceId: string | undefined
}

export interface TimelineStoreSnapshot extends TimelineDocumentState {
  activeSequence: PersistedWorkflowSequence | null
  totalDurationSeconds: number
  canUndo: boolean
  canRedo: boolean
  historyDepth: number
}

export interface CreateSequenceInput {
  id?: string
  name: string
  aspectRatio?: WorkflowSequenceAspectRatio
  fps?: number
}

export interface AddClipFromNodeInput {
  id?: string
  sourceNodeId?: string
  takeId?: string
  assetId?: string
  mediaKind: TimelineClipMediaKind
  label: string
  durationSeconds: number
  sourceDurationSeconds?: number
  trimInSeconds?: number
  trimOutSeconds?: number
  linkMode?: TimelineClipLinkMode
  gain?: number
  muted?: boolean
  borrowed?: boolean
  requestId?: string
  unconfirmed?: boolean
  unrecorded?: boolean
  insertAtIndex?: number
}

export interface SwitchClipTakeInput {
  takeId: string
  mediaKind?: TimelineClipMediaKind
  assetId?: string
  durationSeconds: number
  label?: string
}

export type ClipEdit = Pick<PersistedTimelineClip, 'label' | 'startSeconds' | 'durationSeconds' | 'trimInSeconds' | 'trimOutSeconds'>

export interface TrimClipInput {
  trimInSeconds?: number
  trimOutSeconds?: number
  durationSeconds?: number
}

export interface CreateSubtitleInput {
  id?: string
  clipId?: string
  text: string
  startSeconds: number
  durationSeconds: number
  position?: TimelineSubtitlePosition
  size?: TimelineSubtitleSize
}

export interface UpdateSubtitleInput {
  text?: string
  startSeconds?: number
  durationSeconds?: number
  position?: TimelineSubtitlePosition
  size?: TimelineSubtitleSize
}

export interface CreateAudioClipInput {
  id?: string
  track: TimelineAudioTrack
  assetId?: string
  label: string
  startSeconds?: number
  durationSeconds: number
  trimInSeconds?: number
  gain?: number
  muted?: boolean
  fadeOutSeconds?: number
}

export interface UpdateAudioClipInput {
  label?: string
  startSeconds?: number
  durationSeconds?: number
  trimInSeconds?: number
  gain?: number
  muted?: boolean
  fadeOutSeconds?: number
}

export interface TimelineSnapResult {
  timeSeconds: number
  snapped: boolean
  snappedTargetSeconds: number | null
}

export interface TimelineStore {
  getSnapshot(): TimelineStoreSnapshot
  subscribe(listener: () => void): () => void
  loadPersisted(sequences?: readonly PersistedWorkflowSequence[], activeSequenceId?: string): void
  appendSequence(sequence: PersistedWorkflowSequence, commitGraph?: (next: TimelineDocumentState) => object | void): void
  linkedInsertion(direction: 'undo' | 'redo'): object | undefined
  toPersisted(): { sequences?: PersistedWorkflowSequence[]; activeSequenceId?: string }
  createSequence(input: CreateSequenceInput): PersistedWorkflowSequence
  setActiveSequence(sequenceId: string): boolean
  renameSequence(sequenceId: string, name: string): boolean
  updateSequenceFormat(sequenceId: string, patch: { aspectRatio?: WorkflowSequenceAspectRatio; fps?: number }): boolean
  duplicateSequence(sequenceId: string, name?: string): PersistedWorkflowSequence | null
  deleteSequence(sequenceId: string): boolean
  setSequenceExportedAsset(sequenceId: string, assetId: string | undefined): boolean
  addClipFromNode(input: AddClipFromNodeInput): PersistedTimelineClip
  findClipsBySourceNodeId(sourceNodeId: string): PersistedTimelineClip[]
  getLinkedNodeId(clipId: string): string | undefined
  switchClipTake(clipId: string, nextTake: SwitchClipTakeInput): PersistedTimelineClip | null
  closeClipShortfallGap(clipId: string, strategy?: 'snap-pull' | 'trim-only'): PersistedTimelineClip | null
  editClip(clipId: string, patch: Partial<ClipEdit>): boolean
  trimClip(clipId: string, patch: TrimClipInput): PersistedTimelineClip | null
  splitClipAt(clipId: string, timelineSeconds: number): [PersistedTimelineClip, PersistedTimelineClip] | null
  reorderClips(fromIndex: number, toIndex: number): boolean
  removeClip(clipId: string, ripple?: boolean): boolean
  updateClipAudio(clipId: string, patch: { gain?: number; muted?: boolean }): PersistedTimelineClip | null
  setClipLinkMode(clipId: string, linkMode: TimelineClipLinkMode): PersistedTimelineClip | null
  setClipTransitionOut(clipId: string, transitionOut: PersistedTimelineTransition | undefined): PersistedTimelineClip | null
  addSubtitle(input: CreateSubtitleInput): PersistedTimelineSubtitle
  updateSubtitle(subtitleId: string, patch: UpdateSubtitleInput): PersistedTimelineSubtitle | null
  removeSubtitle(subtitleId: string): boolean
  addAudioClip(input: CreateAudioClipInput): PersistedTimelineAudioClip
  updateAudioClip(audioClipId: string, patch: UpdateAudioClipInput): PersistedTimelineAudioClip | null
  removeAudioClip(audioClipId: string): boolean
  beginTransaction(): void
  commitTransaction(): void
  cancelTransaction(): void
  undo(): boolean
  redo(): boolean
}

function roundSeconds(value: number): number {
  return Math.round(value * 1_000) / 1_000
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function clipDuration(seconds: number): number {
  return clamp(roundSeconds(seconds), minimumTimelineClipDurationSeconds, maximumTimelineSeconds)
}

/**
 * An edit that leaves every field as it was (a blurred field nobody changed, a name
 * whose only change was trimmed away) must not add an undo step or drop the export.
 */
function sameFields<T extends object>(a: T, b: T): boolean {
  const keys = Object.keys(a) as (keyof T)[]
  return keys.length === Object.keys(b).length && keys.every((key) => Object.is(a[key], b[key]))
}

/** Verify the whole selection before a store event can invalidate an export or redo stack. */
export function checkTimelineAppend(clips: readonly PersistedTimelineClip[], durations: readonly number[]): number {
  if (clips.length + durations.length > maximumSequenceClips) {
    throw new Error(`单条序列最多支持 ${maximumSequenceClips} 个视频片段`)
  }
  const start = roundSeconds(clips.reduce((end, item) => Math.max(end, item.startSeconds + item.durationSeconds), 0))
  const end = durations.reduce((time, duration) => roundSeconds(time + clipDuration(duration)), start)
  if (!Number.isFinite(end) || end > maximumTimelineSeconds) throw new Error('添加镜头后将超出时间轴长度上限')
  return start
}

function cloneSequence(sequence: PersistedWorkflowSequence): PersistedWorkflowSequence {
  return {
    ...sequence,
    clips: sequence.clips.map((clip) => ({
      ...clip,
      ...(clip.transitionOut ? { transitionOut: { ...clip.transitionOut } } : {}),
    })),
    ...(sequence.subtitles ? { subtitles: sequence.subtitles.map((subtitle) => ({ ...subtitle })) } : {}),
    ...(sequence.audioClips ? { audioClips: sequence.audioClips.map((audio) => ({ ...audio })) } : {}),
  }
}

function cloneDocument(state: TimelineDocumentState): TimelineDocumentState {
  return {
    sequences: state.sequences.map(cloneSequence),
    activeSequenceId: state.activeSequenceId,
  }
}

export function computeClipShortfallGap(clip: PersistedTimelineClip): TimelineClipShortfallGap {
  if (clip.sourceDurationSeconds === undefined || !Number.isFinite(clip.sourceDurationSeconds)) {
    return { hasGap: false, playableDurationSeconds: clip.durationSeconds, gapSeconds: 0 }
  }
  const playable = Math.max(0, roundSeconds(clip.sourceDurationSeconds - clip.trimInSeconds))
  const gap = roundSeconds(clip.durationSeconds - playable)
  if (gap <= 0.01) {
    return { hasGap: false, playableDurationSeconds: clip.durationSeconds, gapSeconds: 0 }
  }
  return {
    hasGap: true,
    playableDurationSeconds: Math.min(clip.durationSeconds, playable),
    gapSeconds: gap,
  }
}

export function computeSequenceDuration(sequence: PersistedWorkflowSequence | null): number {
  if (!sequence) return 0
  let maxEnd = 0
  for (const clip of sequence.clips) {
    maxEnd = Math.max(maxEnd, clip.startSeconds + clip.durationSeconds)
  }
  for (const subtitle of sequence.subtitles ?? []) {
    maxEnd = Math.max(maxEnd, subtitle.startSeconds + subtitle.durationSeconds)
  }
  for (const audio of sequence.audioClips ?? []) {
    maxEnd = Math.max(maxEnd, audio.startSeconds + audio.durationSeconds)
  }
  return roundSeconds(maxEnd)
}

export function snapTimelineTime(
  rawSeconds: number,
  targets: readonly number[],
  thresholdSeconds = 0.18,
): TimelineSnapResult {
  const safeRaw = Math.max(0, roundSeconds(rawSeconds))
  let bestTarget: number | null = null
  let bestDistance = thresholdSeconds
  for (const candidate of targets) {
    if (!Number.isFinite(candidate) || candidate < 0) continue
    const distance = Math.abs(safeRaw - candidate)
    if (distance <= bestDistance) {
      bestDistance = distance
      bestTarget = roundSeconds(candidate)
    }
  }
  if (bestTarget === null) {
    return { timeSeconds: safeRaw, snapped: false, snappedTargetSeconds: null }
  }
  return { timeSeconds: bestTarget, snapped: true, snappedTargetSeconds: bestTarget }
}

function reflowClipStarts(
  clips: PersistedTimelineClip[],
  subtitles?: PersistedTimelineSubtitle[],
): { clips: PersistedTimelineClip[]; subtitles?: PersistedTimelineSubtitle[] } {
  const oldStarts = new Map<string, number>()
  const nextClips: PersistedTimelineClip[] = []
  let cursor = 0
  for (const clip of clips) {
    oldStarts.set(clip.id, clip.startSeconds)
    const nextStart = roundSeconds(cursor)
    nextClips.push({ ...clip, startSeconds: nextStart })
    cursor = nextStart + clip.durationSeconds
  }
  if (!subtitles) return { clips: nextClips }
  const nextStarts = new Map(nextClips.map((clip) => [clip.id, clip.startSeconds]))
  const nextSubtitles = subtitles.map((subtitle) => {
    if (!subtitle.clipId) return subtitle
    const previousStart = oldStarts.get(subtitle.clipId)
    const updatedStart = nextStarts.get(subtitle.clipId)
    if (previousStart === undefined || updatedStart === undefined) return subtitle
    const delta = updatedStart - previousStart
    if (Math.abs(delta) < 0.0005) return subtitle
    return {
      ...subtitle,
      startSeconds: Math.max(0, roundSeconds(subtitle.startSeconds + delta)),
    }
  })
  return { clips: nextClips, subtitles: nextSubtitles }
}

function uniqueId(prefix: string, existing: ReadonlySet<string>, preferred?: string): string {
  if (preferred && !existing.has(preferred)) return preferred
  for (let index = 1; index < 10_000; index += 1) {
    const candidate = `${prefix}-${index}`
    if (!existing.has(candidate)) return candidate
  }
  return `${prefix}-${Date.now()}`
}

function buildSnapshot(
  present: TimelineDocumentState,
  past: TimelineDocumentState[],
  future: TimelineDocumentState[],
): TimelineStoreSnapshot {
  const activeSequence = present.sequences.find((item) => item.id === present.activeSequenceId)
    ?? present.sequences[0]
    ?? null
  return {
    sequences: present.sequences,
    activeSequenceId: activeSequence?.id,
    activeSequence,
    totalDurationSeconds: computeSequenceDuration(activeSequence),
    canUndo: past.length > 0,
    canRedo: future.length > 0,
    historyDepth: past.length,
  }
}

export function createTimelineStore(
  initialSequences?: readonly PersistedWorkflowSequence[],
  initialActiveSequenceId?: string,
): TimelineStore {
  function readDocument(sequences?: readonly PersistedWorkflowSequence[], activeSequenceId?: string): TimelineDocumentState {
    const parsed = parsePersistedWorkflowSequences(sequences, activeSequenceId)
    if (!parsed) throw new Error('时间轴序列数据无效，未替换当前剪辑')
    return { sequences: parsed.sequences ?? [], activeSequenceId: parsed.activeSequenceId }
  }
  let present = readDocument(initialSequences, initialActiveSequenceId)
  const insertions = new WeakMap<TimelineDocumentState, object>()
  function counterpart(entry: TimelineDocumentState): TimelineDocumentState {
    const copy = cloneDocument(present)
    const token = insertions.get(entry)
    if (token) insertions.set(copy, token)
    return copy
  }
  let past: TimelineDocumentState[] = []
  let future: TimelineDocumentState[] = []
  let transactionStart: TimelineDocumentState | null = null
  let transactionDirty = false
  let cachedSnapshot = buildSnapshot(present, past, future)
  const listeners = new Set<() => void>()

  function emit(): void {
    cachedSnapshot = buildSnapshot(present, past, future)
    for (const listener of listeners) listener()
  }

  function applyChange(next: TimelineDocumentState, recordHistory = true, token?: object): void {
    if (recordHistory) {
      if (transactionStart) {
        transactionDirty = true
      } else {
        const previous = cloneDocument(present)
        if (token) insertions.set(previous, token)
        past = [...past.slice(-(maximumTimelineHistoryDepth - 1)), previous]
        future = []
      }
    }
    present = next
    emit()
  }

  function ensureActiveSequence(): { state: TimelineDocumentState; sequence: PersistedWorkflowSequence } {
    if (present.sequences.length > 0) {
      const existing = present.sequences.find((item) => item.id === present.activeSequenceId) ?? present.sequences[0]
      return { state: cloneDocument(present), sequence: cloneSequence(existing) }
    }
    const created: PersistedWorkflowSequence = {
      id: 'seq-main',
      name: '主成片 (16:9)',
      aspectRatio: defaultSequenceAspectRatio,
      fps: defaultSequenceFps,
      clips: [],
      subtitles: [],
      audioClips: [],
    }
    return {
      state: { sequences: [created], activeSequenceId: created.id },
      sequence: created,
    }
  }

  function replaceActiveSequence(
    updater: (sequence: PersistedWorkflowSequence) => PersistedWorkflowSequence | null,
    createIfMissing = false,
  ): boolean {
    if (!createIfMissing && present.sequences.length === 0) return false
    const { state, sequence } = ensureActiveSequence()
    const updated = updater(sequence)
    if (!updated) return false
    delete updated.exportedAssetId
    const nextSequences = state.sequences.map((item) => (item.id === updated.id ? updated : item))
    applyChange({ sequences: nextSequences, activeSequenceId: updated.id })
    return true
  }

  return {
    getSnapshot() {
      return cachedSnapshot
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    loadPersisted(sequences, activeSequenceId) {
      present = readDocument(sequences, activeSequenceId)
      past = []
      future = []
      transactionStart = null
      transactionDirty = false
      emit()
    },
    toPersisted() {
      if (present.sequences.length === 0) return {}
      return {
        sequences: present.sequences.map(cloneSequence),
        ...(present.activeSequenceId ? { activeSequenceId: present.activeSequenceId } : {}),
      }
    },
    linkedInsertion(direction) {
      const entry = direction === 'undo' ? past.at(-1) : future[0]
      return entry && insertions.get(entry)
    },
    appendSequence(sequence, commitGraph) {
      if (transactionStart) throw new Error('请先完成当前时间轴编辑')
      if (present.sequences.length >= maximumWorkflowSequences) throw new Error(`最多只能创建 ${maximumWorkflowSequences} 个剪辑序列，未添加分镜`)
      // Validate the whole proposal before the synchronous graph command. A rejected
      // command must leave both history stacks and all persistence listeners alone.
      const next = readDocument([...present.sequences, sequence], sequence.id)
      const token = commitGraph?.(next)
      applyChange(next, true, token || undefined)
    },
    createSequence(input) {
      if (present.sequences.length >= maximumWorkflowSequences) {
        throw new Error(`最多只能创建 ${maximumWorkflowSequences} 个剪辑序列`)
      }
      const id = uniqueId('seq', new Set(present.sequences.map((item) => item.id)), input.id)
      const name = input.name.trim() || `序列 ${present.sequences.length + 1}`
      const created: PersistedWorkflowSequence = {
        id,
        name: name.slice(0, 160),
        aspectRatio: input.aspectRatio ?? defaultSequenceAspectRatio,
        fps: clamp(Math.round(input.fps ?? defaultSequenceFps), minimumSequenceFps, maximumSequenceFps),
        clips: [],
        subtitles: [],
        audioClips: [],
      }
      applyChange({
        sequences: [...present.sequences.map(cloneSequence), created],
        activeSequenceId: created.id,
      })
      return cloneSequence(created)
    },
    setActiveSequence(sequenceId) {
      if (!present.sequences.some((item) => item.id === sequenceId)) return false
      if (cachedSnapshot.activeSequenceId === sequenceId) return true
      applyChange({ sequences: present.sequences.map(cloneSequence), activeSequenceId: sequenceId }, false)
      return true
    },
    renameSequence(sequenceId, name) {
      const trimmed = name.trim().slice(0, 160)
      const current = present.sequences.find((item) => item.id === sequenceId)
      if (!trimmed || !current) return false
      // The same name (or only spaces around it) is not an edit: no undo step, keep the export.
      if (current.name === trimmed) return true
      applyChange({
        sequences: present.sequences.map((item) => (item.id === sequenceId ? { ...cloneSequence(item), name: trimmed } : cloneSequence(item))),
        activeSequenceId: present.activeSequenceId,
      })
      return true
    },
    updateSequenceFormat(sequenceId, patch) {
      if (!present.sequences.some((item) => item.id === sequenceId)) return false
      applyChange({
        sequences: present.sequences.map((item) => {
          if (item.id !== sequenceId) return cloneSequence(item)
          const next = cloneSequence(item)
          if (patch.aspectRatio) next.aspectRatio = patch.aspectRatio
          if (patch.fps !== undefined) next.fps = clamp(Math.round(patch.fps), minimumSequenceFps, maximumSequenceFps)
          if (next.aspectRatio !== item.aspectRatio || next.fps !== item.fps) delete next.exportedAssetId
          return next
        }),
        activeSequenceId: present.activeSequenceId,
      })
      return true
    },
    duplicateSequence(sequenceId, name) {
      const source = present.sequences.find((item) => item.id === sequenceId)
      if (!source || present.sequences.length >= maximumWorkflowSequences) return null
      const id = uniqueId('seq', new Set(present.sequences.map((item) => item.id)))
      const copy: PersistedWorkflowSequence = {
        ...cloneSequence(source),
        id,
        name: (name?.trim() || `${source.name} 副本`).slice(0, 160),
        exportedAssetId: undefined,
      }
      delete copy.exportedAssetId
      applyChange({
        sequences: [...present.sequences.map(cloneSequence), copy],
        activeSequenceId: copy.id,
      })
      return cloneSequence(copy)
    },
    deleteSequence(sequenceId) {
      if (!present.sequences.some((item) => item.id === sequenceId)) return false
      const remaining = present.sequences.filter((item) => item.id !== sequenceId).map(cloneSequence)
      const nextActive = present.activeSequenceId === sequenceId ? remaining[0]?.id : present.activeSequenceId
      applyChange({ sequences: remaining, activeSequenceId: nextActive })
      return true
    },
    setSequenceExportedAsset(sequenceId, assetId) {
      if (!present.sequences.some((item) => item.id === sequenceId)) return false
      applyChange({
        sequences: present.sequences.map((item) => {
          if (item.id !== sequenceId) return cloneSequence(item)
          const next = cloneSequence(item)
          if (assetId) next.exportedAssetId = assetId
          else delete next.exportedAssetId
          return next
        }),
        activeSequenceId: present.activeSequenceId,
      }, false) // Saving an export receipt must not consume an edit or split linked undo.
      return true
    },
    addClipFromNode(input) {
      let added: PersistedTimelineClip | null = null
      replaceActiveSequence((sequence) => {
        if (sequence.clips.length >= maximumSequenceClips) {
          throw new Error(`单条序列最多支持 ${maximumSequenceClips} 个视频片段`)
        }
        const id = uniqueId('clip', new Set(sequence.clips.map((item) => item.id)), input.id)
        const duration = clipDuration(input.durationSeconds)
        const sourceDuration = input.sourceDurationSeconds !== undefined
          ? clamp(roundSeconds(input.sourceDurationSeconds), minimumTimelineClipDurationSeconds, maximumTimelineSeconds)
          : duration
        const trimIn = clamp(roundSeconds(input.trimInSeconds ?? 0), 0, Math.max(0, sourceDuration - minimumTimelineClipDurationSeconds))
        const trimOut = clamp(roundSeconds(input.trimOutSeconds ?? (trimIn + duration)), trimIn + minimumTimelineClipDurationSeconds, maximumTimelineSeconds)
        const nextClip: PersistedTimelineClip = {
          id,
          ...(input.sourceNodeId ? { sourceNodeId: input.sourceNodeId } : {}),
          ...(input.takeId ? { takeId: input.takeId } : {}),
          ...(input.assetId ? { assetId: input.assetId } : {}),
          mediaKind: input.mediaKind,
          label: (input.label.trim() || '未命名镜头').slice(0, 160),
          startSeconds: 0,
          durationSeconds: duration,
          sourceDurationSeconds: sourceDuration,
          trimInSeconds: trimIn,
          trimOutSeconds: trimOut,
          linkMode: input.linkMode ?? 'slot-preserving',
          ...(input.gain !== undefined ? { gain: clamp(input.gain, 0, maximumTimelineGain) } : {}),
          ...(input.muted !== undefined ? { muted: input.muted } : {}),
          ...(input.borrowed !== undefined ? { borrowed: input.borrowed } : {}),
          ...(input.requestId ? { requestId: input.requestId } : {}),
          ...(input.unconfirmed !== undefined ? { unconfirmed: input.unconfirmed } : {}),
          ...(input.unrecorded !== undefined ? { unrecorded: input.unrecorded } : {}),
        }
        const clips = [...sequence.clips]
        const insertIndex = input.insertAtIndex === undefined
          ? clips.length
          : clamp(input.insertAtIndex, 0, clips.length)
        // Appending from the pool must preserve earlier cuts, padding and captions.
        if (insertIndex === clips.length) {
          nextClip.startSeconds = checkTimelineAppend(clips, [duration])
          added = nextClip
          return { ...sequence, clips: [...clips, nextClip] }
        }
        clips.splice(insertIndex, 0, nextClip)
        const reflowed = reflowClipStarts(clips, sequence.subtitles)
        added = reflowed.clips.find((item) => item.id === id) ?? nextClip
        return {
          ...sequence,
          clips: reflowed.clips,
          ...(reflowed.subtitles !== undefined ? { subtitles: reflowed.subtitles } : {}),
        }
      }, true)
      if (!added) throw new Error('未能将片段添加到时间轴')
      return added
    },
    findClipsBySourceNodeId(sourceNodeId) {
      const sequence = cachedSnapshot.activeSequence
      if (!sequence) return []
      return sequence.clips.filter((clip) => clip.sourceNodeId === sourceNodeId)
    },
    getLinkedNodeId(clipId) {
      const sequence = cachedSnapshot.activeSequence
      if (!sequence) return undefined
      return sequence.clips.find((clip) => clip.id === clipId)?.sourceNodeId
    },
    switchClipTake(clipId, nextTake) {
      if (!nextTake.assetId || !Number.isFinite(nextTake.durationSeconds) || nextTake.durationSeconds <= 0) return null
      let updatedClip: PersistedTimelineClip | null = null
      replaceActiveSequence((sequence) => {
        const index = sequence.clips.findIndex((item) => item.id === clipId)
        if (index < 0) return null
        const current = sequence.clips[index]
        const linkMode = current.linkMode ?? 'slot-preserving'
        const incomingDuration = clamp(roundSeconds(nextTake.durationSeconds), minimumTimelineClipDurationSeconds, maximumTimelineSeconds)
        const next: PersistedTimelineClip = {
          ...current,
          takeId: nextTake.takeId,
          mediaKind: nextTake.mediaKind ?? current.mediaKind,
          assetId: nextTake.assetId,
          ...(nextTake.label ? { label: nextTake.label.trim().slice(0, 160) } : {}),
          sourceDurationSeconds: incomingDuration,
        }
        if (linkMode === 'slot-preserving') {
          // Preserve the slot duration so downstream clips never drift; when the new
          // take is shorter, trimOut matches the playable range and computeClipShortfallGap
          // exposes the trailing shortfall for one-click snap-pull.
          const safeTrimIn = Math.min(current.trimInSeconds, Math.max(0, incomingDuration - minimumTimelineClipDurationSeconds))
          next.trimInSeconds = roundSeconds(safeTrimIn)
          next.trimOutSeconds = roundSeconds(Math.min(incomingDuration, safeTrimIn + current.durationSeconds))
          next.durationSeconds = current.durationSeconds
        } else if (linkMode === 'follow-duration') {
          next.trimInSeconds = 0
          next.trimOutSeconds = incomingDuration
          next.durationSeconds = incomingDuration
        }
        if (!parsePersistedTimelineClip(next)) return null
        const clips = sequence.clips.map((item, idx) => (idx === index ? next : item))
        const reflowed = linkMode === 'follow-duration'
          ? reflowClipStarts(clips, sequence.subtitles)
          : { clips, subtitles: sequence.subtitles }
        updatedClip = reflowed.clips[index]
        return {
          ...sequence,
          clips: reflowed.clips,
          ...(reflowed.subtitles !== undefined ? { subtitles: reflowed.subtitles } : {}),
        }
      })
      return updatedClip
    },
    closeClipShortfallGap(clipId, strategy = 'snap-pull') {
      let updatedClip: PersistedTimelineClip | null = null
      replaceActiveSequence((sequence) => {
        const index = sequence.clips.findIndex((item) => item.id === clipId)
        if (index < 0) return null
        const current = sequence.clips[index]
        const gap = computeClipShortfallGap(current)
        if (!gap.hasGap) {
          updatedClip = current
          return null
        }
        const nextDuration = Math.max(minimumTimelineClipDurationSeconds, roundSeconds(gap.playableDurationSeconds))
        const next: PersistedTimelineClip = {
          ...current,
          durationSeconds: nextDuration,
          trimOutSeconds: roundSeconds(current.trimInSeconds + nextDuration),
        }
        const clips = sequence.clips.map((item, idx) => (idx === index ? next : item))
        const reflowed = strategy === 'snap-pull'
          ? reflowClipStarts(clips, sequence.subtitles)
          : { clips, subtitles: sequence.subtitles }
        updatedClip = reflowed.clips[index]
        return {
          ...sequence,
          clips: reflowed.clips,
          ...(reflowed.subtitles !== undefined ? { subtitles: reflowed.subtitles } : {}),
        }
      })
      return updatedClip
    },
    editClip(clipId, patch) {
      return replaceActiveSequence((sequence) => {
        const clip = sequence.clips.find((item) => item.id === clipId)
        if (!clip || (patch.label !== undefined && !patch.label.trim())) return null
        const next = parsePersistedTimelineClip({
          ...clip,
          label: patch.label ?? clip.label,
          startSeconds: patch.startSeconds ?? clip.startSeconds,
          durationSeconds: patch.durationSeconds ?? clip.durationSeconds,
          trimInSeconds: patch.trimInSeconds ?? clip.trimInSeconds,
          trimOutSeconds: patch.trimOutSeconds ?? clip.trimOutSeconds,
        })
        if (!next) return null
        const timing = next.startSeconds !== clip.startSeconds || next.durationSeconds !== clip.durationSeconds
          || next.trimInSeconds !== clip.trimInSeconds || next.trimOutSeconds !== clip.trimOutSeconds
        if (!timing && next.label === clip.label) return null
        if (timing) {
          if (next.durationSeconds < minimumTimelineClipDurationSeconds || next.trimOutSeconds <= next.trimInSeconds
            || (next.sourceDurationSeconds !== undefined && next.trimOutSeconds > next.sourceDurationSeconds)) return null
          const end = roundSeconds(next.startSeconds + next.durationSeconds)
          if (end > maximumTimelineSeconds || sequence.clips.some((item) => item.id !== clipId
            && item.startSeconds < end && roundSeconds(item.startSeconds + item.durationSeconds) > next.startSeconds)) return null
        }
        return { ...sequence, clips: sequence.clips.map((item) => item.id === clipId ? next : item) }
      })
    },
    trimClip(clipId, patch) {
      let updatedClip: PersistedTimelineClip | null = null
      replaceActiveSequence((sequence) => {
        const index = sequence.clips.findIndex((item) => item.id === clipId)
        if (index < 0) return null
        const current = sequence.clips[index]
        const maxSource = current.sourceDurationSeconds ?? Math.max(current.trimOutSeconds, current.durationSeconds)
        const nextTrimIn = patch.trimInSeconds !== undefined
          ? clamp(roundSeconds(patch.trimInSeconds), 0, Math.max(0, maxSource - minimumTimelineClipDurationSeconds))
          : current.trimInSeconds
        let nextTrimOut = patch.trimOutSeconds !== undefined
          ? clamp(roundSeconds(patch.trimOutSeconds), nextTrimIn + minimumTimelineClipDurationSeconds, maximumTimelineSeconds)
          : current.trimOutSeconds
        let nextDuration = patch.durationSeconds !== undefined
          ? clamp(roundSeconds(patch.durationSeconds), minimumTimelineClipDurationSeconds, maximumTimelineSeconds)
          : roundSeconds(nextTrimOut - nextTrimIn)
        if (patch.durationSeconds !== undefined && patch.trimOutSeconds === undefined) {
          nextTrimOut = roundSeconds(nextTrimIn + nextDuration)
        } else {
          nextDuration = Math.max(minimumTimelineClipDurationSeconds, roundSeconds(nextTrimOut - nextTrimIn))
        }
        const next: PersistedTimelineClip = {
          ...current,
          trimInSeconds: nextTrimIn,
          trimOutSeconds: nextTrimOut,
          durationSeconds: nextDuration,
        }
        const clips = sequence.clips.map((item, idx) => (idx === index ? next : item))
        const reflowed = reflowClipStarts(clips, sequence.subtitles)
        updatedClip = reflowed.clips[index]
        return {
          ...sequence,
          clips: reflowed.clips,
          ...(reflowed.subtitles !== undefined ? { subtitles: reflowed.subtitles } : {}),
        }
      })
      return updatedClip
    },
    splitClipAt(clipId, timelineSeconds) {
      let splitPair: [PersistedTimelineClip, PersistedTimelineClip] | null = null
      replaceActiveSequence((sequence) => {
        if (!Number.isFinite(timelineSeconds) || sequence.clips.length >= maximumSequenceClips) return null
        const index = sequence.clips.findIndex((item) => item.id === clipId)
        if (index < 0) return null
        const target = sequence.clips[index]
        const offset = roundSeconds(timelineSeconds - target.startSeconds)
        if (offset < minimumTimelineClipDurationSeconds || target.durationSeconds - offset < minimumTimelineClipDurationSeconds) {
          return null
        }
        const prefix = target.id.length + 7 <= maximumTimelineIdLength ? `${target.id}-b` : 'clip'
        const secondId = uniqueId(prefix, new Set(sequence.clips.map((item) => item.id)), prefix)
        const splitSourceTime = roundSeconds(target.trimInSeconds + offset)
        if (splitSourceTime >= target.trimOutSeconds || (target.sourceDurationSeconds !== undefined && splitSourceTime >= target.sourceDurationSeconds)) return null
        const first: PersistedTimelineClip = {
          ...target,
          durationSeconds: offset,
          trimOutSeconds: splitSourceTime,
          transitionOut: undefined,
        }
        delete first.transitionOut
        const second: PersistedTimelineClip = {
          ...target,
          id: secondId,
          startSeconds: roundSeconds(target.startSeconds + offset),
          durationSeconds: roundSeconds(target.durationSeconds - offset),
          trimInSeconds: splitSourceTime,
          trimOutSeconds: target.trimOutSeconds,
          ...(target.transitionOut ? { transitionOut: { ...target.transitionOut } } : {}),
        }
        const clips = [...sequence.clips]
        if (!parsePersistedTimelineClip(first) || !parsePersistedTimelineClip(second)) return null
        clips.splice(index, 1, first, second)
        // Splitting does not change total time. Only re-link captions starting in the second half.
        const subtitles = sequence.subtitles?.map((sub) => sub.clipId === clipId && sub.startSeconds >= second.startSeconds
          ? { ...sub, clipId: second.id } : sub)
        splitPair = [first, second]
        return { ...sequence, clips, ...(subtitles ? { subtitles } : {}) }
      })
      return splitPair
    },
    reorderClips(fromIndex, toIndex) {
      return replaceActiveSequence((sequence) => {
        if (
          fromIndex < 0 || fromIndex >= sequence.clips.length
          || toIndex < 0 || toIndex >= sequence.clips.length
          || fromIndex === toIndex
        ) {
          return null
        }
        const clips = [...sequence.clips]
        const [moved] = clips.splice(fromIndex, 1)
        clips.splice(toIndex, 0, moved)
        const reflowed = reflowClipStarts(clips, sequence.subtitles)
        return {
          ...sequence,
          clips: reflowed.clips,
          ...(reflowed.subtitles !== undefined ? { subtitles: reflowed.subtitles } : {}),
        }
      })
    },
    removeClip(clipId, ripple = true) {
      return replaceActiveSequence((sequence) => {
        const index = sequence.clips.findIndex((item) => item.id === clipId)
        if (index < 0) return null
        const remainingClips = sequence.clips.filter((item) => item.id !== clipId)
        const remainingSubtitles = sequence.subtitles?.filter((subtitle) => subtitle.clipId !== clipId)
        const reflowed = ripple
          ? reflowClipStarts(remainingClips, remainingSubtitles)
          : { clips: remainingClips, subtitles: remainingSubtitles }
        return {
          ...sequence,
          clips: reflowed.clips,
          ...(reflowed.subtitles !== undefined ? { subtitles: reflowed.subtitles } : {}),
        }
      })
    },
    updateClipAudio(clipId, patch) {
      let updatedClip: PersistedTimelineClip | null = null
      replaceActiveSequence((sequence) => {
        const index = sequence.clips.findIndex((item) => item.id === clipId)
        if (index < 0) return null
        const current = sequence.clips[index]
        const next: PersistedTimelineClip = {
          ...current,
          ...(patch.gain !== undefined ? { gain: clamp(roundSeconds(patch.gain), 0, maximumTimelineGain) } : {}),
          ...(patch.muted !== undefined ? { muted: patch.muted } : {}),
        }
        updatedClip = next
        return {
          ...sequence,
          clips: sequence.clips.map((item, idx) => (idx === index ? next : item)),
        }
      })
      return updatedClip
    },
    setClipLinkMode(clipId, linkMode) {
      let updatedClip: PersistedTimelineClip | null = null
      replaceActiveSequence((sequence) => {
        const index = sequence.clips.findIndex((item) => item.id === clipId)
        if (index < 0) return null
        const next: PersistedTimelineClip = { ...sequence.clips[index], linkMode }
        updatedClip = next
        return {
          ...sequence,
          clips: sequence.clips.map((item, idx) => (idx === index ? next : item)),
        }
      })
      return updatedClip
    },
    setClipTransitionOut(clipId, transitionOut) {
      let updatedClip: PersistedTimelineClip | null = null
      replaceActiveSequence((sequence) => {
        const index = sequence.clips.findIndex((item) => item.id === clipId)
        if (index < 0) return null
        const current = sequence.clips[index]
        const neighbor = sequence.clips[index + 1]
        const next: PersistedTimelineClip = { ...current }
        if (!transitionOut || transitionOut.kind === 'cut') {
          next.transitionOut = { kind: 'cut', durationSeconds: 0 }
        } else {
          const maxSeamDuration = neighbor
            ? Math.min(maximumTransitionSeconds, current.durationSeconds / 2, neighbor.durationSeconds / 2)
            : Math.min(maximumTransitionSeconds, current.durationSeconds / 2)
          next.transitionOut = {
            kind: transitionOut.kind,
            durationSeconds: clamp(roundSeconds(transitionOut.durationSeconds), 0, Math.max(0, roundSeconds(maxSeamDuration))),
          }
        }
        updatedClip = next
        return {
          ...sequence,
          clips: sequence.clips.map((item, idx) => (idx === index ? next : item)),
        }
      })
      return updatedClip
    },
    addSubtitle(input) {
      let added: PersistedTimelineSubtitle | null = null
      replaceActiveSequence((sequence) => {
        const list = sequence.subtitles ?? []
        if (list.length >= maximumSequenceSubtitles) {
          throw new Error(`单条序列最多支持 ${maximumSequenceSubtitles} 条字幕`)
        }
        const id = uniqueId('sub', new Set(list.map((item) => item.id)), input.id)
        const next: PersistedTimelineSubtitle = {
          id,
          ...(input.clipId ? { clipId: input.clipId } : {}),
          text: input.text.slice(0, 2_000),
          startSeconds: clamp(roundSeconds(input.startSeconds), 0, maximumTimelineSeconds),
          durationSeconds: clamp(roundSeconds(input.durationSeconds), minimumTimelineClipDurationSeconds, maximumTimelineSeconds),
          ...(input.position ? { position: input.position } : {}),
          ...(input.size ? { size: input.size } : {}),
        }
        added = next
        return { ...sequence, subtitles: [...list, next] }
      }, true)
      if (!added) throw new Error('未能添加字幕')
      return added
    },
    updateSubtitle(subtitleId, patch) {
      let updated: PersistedTimelineSubtitle | null = null
      replaceActiveSequence((sequence) => {
        const list = sequence.subtitles ?? []
        const index = list.findIndex((item) => item.id === subtitleId)
        if (index < 0) return null
        const current = list[index]
        const next: PersistedTimelineSubtitle = {
          ...current,
          ...(patch.text !== undefined ? { text: patch.text.slice(0, 2_000) } : {}),
          ...(patch.startSeconds !== undefined ? { startSeconds: clamp(roundSeconds(patch.startSeconds), 0, maximumTimelineSeconds) } : {}),
          ...(patch.durationSeconds !== undefined ? { durationSeconds: clamp(roundSeconds(patch.durationSeconds), minimumTimelineClipDurationSeconds, maximumTimelineSeconds) } : {}),
          ...(patch.position !== undefined ? { position: patch.position } : {}),
          ...(patch.size !== undefined ? { size: patch.size } : {}),
        }
        updated = next
        if (sameFields(current, next)) return null
        return {
          ...sequence,
          subtitles: list.map((item, idx) => (idx === index ? next : item)),
        }
      })
      return updated
    },
    removeSubtitle(subtitleId) {
      return replaceActiveSequence((sequence) => {
        const list = sequence.subtitles ?? []
        if (!list.some((item) => item.id === subtitleId)) return null
        return { ...sequence, subtitles: list.filter((item) => item.id !== subtitleId) }
      })
    },
    addAudioClip(input) {
      let added: PersistedTimelineAudioClip | null = null
      replaceActiveSequence((sequence) => {
        const list = sequence.audioClips ?? []
        if (list.length >= maximumSequenceAudioClips) {
          throw new Error(`单条序列最多支持 ${maximumSequenceAudioClips} 个音频片段`)
        }
        const id = uniqueId('aud', new Set(list.map((item) => item.id)), input.id)
        const next: PersistedTimelineAudioClip = {
          id,
          track: input.track,
          ...(input.assetId ? { assetId: input.assetId } : {}),
          label: (input.label.trim() || '音频片段').slice(0, 160),
          startSeconds: clamp(roundSeconds(input.startSeconds ?? 0), 0, maximumTimelineSeconds),
          durationSeconds: clamp(roundSeconds(input.durationSeconds), minimumTimelineClipDurationSeconds, maximumTimelineSeconds),
          ...(input.trimInSeconds !== undefined ? { trimInSeconds: clamp(roundSeconds(input.trimInSeconds), 0, maximumTimelineSeconds) } : {}),
          gain: clamp(roundSeconds(input.gain ?? 1), 0, maximumTimelineGain),
          ...(input.muted !== undefined ? { muted: input.muted } : {}),
          ...(input.fadeOutSeconds !== undefined ? { fadeOutSeconds: clamp(roundSeconds(input.fadeOutSeconds), 0, maximumFadeOutSeconds) } : {}),
        }
        added = next
        return { ...sequence, audioClips: [...list, next] }
      }, true)
      if (!added) throw new Error('未能添加音频片段')
      return added
    },
    updateAudioClip(audioClipId, patch) {
      let updated: PersistedTimelineAudioClip | null = null
      replaceActiveSequence((sequence) => {
        const list = sequence.audioClips ?? []
        const index = list.findIndex((item) => item.id === audioClipId)
        if (index < 0) return null
        const current = list[index]
        const next: PersistedTimelineAudioClip = {
          ...current,
          ...(patch.label !== undefined ? { label: (patch.label.trim() || current.label).slice(0, 160) } : {}),
          ...(patch.startSeconds !== undefined ? { startSeconds: clamp(roundSeconds(patch.startSeconds), 0, maximumTimelineSeconds) } : {}),
          ...(patch.durationSeconds !== undefined ? { durationSeconds: clamp(roundSeconds(patch.durationSeconds), minimumTimelineClipDurationSeconds, maximumTimelineSeconds) } : {}),
          ...(patch.trimInSeconds !== undefined ? { trimInSeconds: clamp(roundSeconds(patch.trimInSeconds), 0, maximumTimelineSeconds) } : {}),
          ...(patch.gain !== undefined ? { gain: clamp(roundSeconds(patch.gain), 0, maximumTimelineGain) } : {}),
          ...(patch.muted !== undefined ? { muted: patch.muted } : {}),
          ...(patch.fadeOutSeconds !== undefined ? { fadeOutSeconds: clamp(roundSeconds(patch.fadeOutSeconds), 0, maximumFadeOutSeconds) } : {}),
        }
        updated = next
        if (sameFields(current, next)) return null
        return {
          ...sequence,
          audioClips: list.map((item, idx) => (idx === index ? next : item)),
        }
      })
      return updated
    },
    removeAudioClip(audioClipId) {
      return replaceActiveSequence((sequence) => {
        const list = sequence.audioClips ?? []
        if (!list.some((item) => item.id === audioClipId)) return null
        return { ...sequence, audioClips: list.filter((item) => item.id !== audioClipId) }
      })
    },
    beginTransaction() {
      if (transactionStart) return
      transactionStart = cloneDocument(present)
      transactionDirty = false
    },
    commitTransaction() {
      if (!transactionStart) return
      if (transactionDirty) {
        past = [...past.slice(-(maximumTimelineHistoryDepth - 1)), transactionStart]
        future = []
        emit()
      }
      transactionStart = null
      transactionDirty = false
    },
    cancelTransaction() {
      if (!transactionStart) return
      const restored = transactionStart
      transactionStart = null
      transactionDirty = false
      present = restored
      emit()
    },
    undo() {
      if (transactionStart) {
        transactionStart = null
        transactionDirty = false
      }
      if (past.length === 0) return false
      const previous = past[past.length - 1]
      past = past.slice(0, -1)
      future = [counterpart(previous), ...future.slice(0, maximumTimelineHistoryDepth - 1)]
      present = previous
      emit()
      return true
    },
    redo() {
      if (transactionStart) {
        transactionStart = null
        transactionDirty = false
      }
      if (future.length === 0) return false
      const next = future[0]
      future = future.slice(1)
      past = [...past.slice(-(maximumTimelineHistoryDepth - 1)), counterpart(next)]
      present = next
      emit()
      return true
    },
  }
}
