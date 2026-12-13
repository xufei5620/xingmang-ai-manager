import type { PersistedWorkflowSequence, TimelineSubtitlePosition, TimelineSubtitleSize } from '../model'
import { parsePersistedWorkflowSequence } from '../persistence/timeline-schema'

export const compositionSampleRate = 48_000
export type CompositionResolution = 480 | 720 | 1080
export type FrameSpan = { first: number; end: number }
export type CompositionShot = FrameSpan & {
  assetId: string
  label: string
  trimIn: number
  trimOut: number
  gain: number
  fade: number
}
export type CompositionCaption = FrameSpan & {
  text: string
  position: TimelineSubtitlePosition
  size: TimelineSubtitleSize
}
/** Sound bounds and fade are sample indices. Video and text bounds are frame indices. */
export interface CompositionSound {
  first: number
  end: number
  assetId: string
  label: string
  trimIn: number
  gain: number
  fade: number
}
export interface CompositionPlan {
  width: number
  height: number
  fps: number
  frameCount: number
  sampleCount: number
  shots: CompositionShot[]
  captions: CompositionCaption[]
  sounds: CompositionSound[]
}

export function compositionSize(aspect: PersistedWorkflowSequence['aspectRatio'], shortSide: CompositionResolution) {
  if (![480, 720, 1080].includes(shortSide)) throw new Error('请选择支持的输出尺寸')
  const [x, y] = aspect.split(':').map(Number)
  const scale = shortSide / Math.min(x, y)
  return { width: 2 * Math.round(x * scale / 2), height: 2 * Math.round(y * scale / 2) }
}

export function sampleAtFrame(frame: number, fps: number): number {
  return Math.round(frame * compositionSampleRate / fps)
}

/** Read just the playable part. The renderer holds its final decoded frame for a longer slot. */
export function* frameSourceTimes(shot: CompositionShot, fps: number): Generator<number> {
  for (let i = 0; i < shot.end - shot.first; i++) {
    const time = shot.trimIn + i / fps
    if (time >= shot.trimOut - 1e-9) return
    yield time
  }
}

export function buildCompositionPlan(input: PersistedWorkflowSequence, resolution: CompositionResolution): CompositionPlan {
  const sequence = parsePersistedWorkflowSequence(input)
  if (!sequence) {
    const clips = Array.isArray(input?.clips) ? input.clips : []
    const variableSpeed = clips.findIndex((clip) =>
      clip && typeof clip === 'object' && ('speed' in clip || 'speedCurve' in clip || 'playbackRate' in clip))
    if (variableSpeed >= 0) throw new Error(`第 ${variableSpeed + 1} 个镜头含暂不支持的变速，请先恢复原速`)
    throw new Error('时间轴含无法识别的素材、时间参数或未支持的字段，请检查剪辑')
  }
  const { fps } = sequence
  if (!sequence.clips.length) throw new Error('请先在时间轴中添加视频')
  const duration = [...sequence.clips, ...(sequence.subtitles ?? []), ...(sequence.audioClips ?? [])]
    .reduce((end, item) => Math.max(end, item.startSeconds + item.durationSeconds), 0)
  if (sequence.clips.length > 50 || duration > 600) {
    throw new Error('一次最多导出 50 个视频镜头、600 秒，请分段导出')
  }
  // Round absolute boundaries, never a running sum of rounded clip lengths.
  function span(start: number, duration: number, label: string) {
    const first = Math.round(start * fps)
    const end = Math.round((start + duration) * fps)
    if (first >= end) throw new Error(`${label}不足一帧，请延长后导出`)
    return { first, end }
  }
  const frameCount = Math.round(duration * fps)
  const sampleCount = sampleAtFrame(frameCount, fps)
  const clips = [...sequence.clips].sort((a, b) => a.startSeconds - b.startSeconds)
  const shots = clips.map((clip, index): CompositionShot => {
    const label = `第 ${index + 1} 个镜头`
    if (!clip.assetId) throw new Error(`${label}缺少素材，请选择已有镜次或核对源节点`)
    if (clip.unconfirmed || clip.unrecorded) throw new Error(`${label}的结果尚未确认，请先核对源节点`)
    if (clip.mediaKind !== 'video') throw new Error(`${label}是图片，当前成片导出仅支持视频镜头`)
    const previous = clips[index - 1]
    if (previous && previous.startSeconds + previous.durationSeconds > clip.startSeconds + 1e-6) {
      throw new Error(`${label}与前一个镜头重叠，请调整时间槽`)
    }
    if (clip.trimOutSeconds <= clip.trimInSeconds) throw new Error(`${label}的出点必须晚于入点`)
    const transition = clip.transitionOut
    if (transition?.kind === 'dissolve') throw new Error(`${label}使用了暂不支持的叠化，请改为直切或黑场淡出`)
    if (transition?.kind === 'cut' && transition.durationSeconds !== 0) throw new Error(`${label}的直切时长应为零`)
    const fade = transition?.durationSeconds ?? 0
    if (transition?.kind === 'fade-black' && (fade > clip.durationSeconds || fade * fps < 1)) {
      throw new Error(`${label}的黑场淡出时长需要在一帧和镜头时长之间`)
    }
    return {
      ...span(clip.startSeconds, clip.durationSeconds, label),
      assetId: clip.assetId, label, trimIn: clip.trimInSeconds, trimOut: clip.trimOutSeconds,
      gain: clip.muted ? 0 : clip.gain ?? 1, fade,
    }
  })
  const captions: CompositionCaption[] = []
  for (const sub of sequence.subtitles ?? []) {
    if (!sub.text.trim()) continue
    const bounds = span(sub.startSeconds, sub.durationSeconds, '字幕')
    const position = sub.position ?? 'bottom'
    if (captions.some((other) => other.position === position && bounds.first < other.end && bounds.end > other.first)) {
      throw new Error('同一位置的字幕时间重叠，请错开时间或位置')
    }
    captions.push({ ...bounds, text: sub.text, position, size: sub.size ?? 'md' })
  }
  const sounds: CompositionSound[] = []
  for (const audio of sequence.audioClips ?? []) {
    if (audio.muted || audio.gain === 0) continue
    if (!audio.assetId) throw new Error(`音轨「${audio.label}」缺少素材，请核对已有音频或将该段静音`)
    const first = Math.round(audio.startSeconds * compositionSampleRate)
    const end = Math.min(sampleCount, Math.round((audio.startSeconds + audio.durationSeconds) * compositionSampleRate))
    if (first >= end) throw new Error(`音轨「${audio.label}」太短，请延长后导出`)
    if ((audio.fadeOutSeconds ?? 0) > audio.durationSeconds) throw new Error(`音轨「${audio.label}」的淡出超过了片段长度`)
    sounds.push({
      first, end, label: `音轨「${audio.label}」`, assetId: audio.assetId,
      trimIn: audio.trimInSeconds ?? 0, gain: audio.gain, fade: Math.round((audio.fadeOutSeconds ?? 0) * compositionSampleRate),
    })
  }
  if (sounds.some(({ first }) => sounds.filter((s) => first >= s.first && first < s.end).length > 4)) {
    throw new Error('同时发声的附加音轨超过 4 段，请错开音频片段或将部分静音')
  }
  return { ...compositionSize(sequence.aspectRatio, resolution), fps, frameCount, sampleCount, shots, captions, sounds }
}
