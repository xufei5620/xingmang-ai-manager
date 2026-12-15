import type { CanvasCapabilityProfile } from '../host-capabilities'
import type { PersistedWorkflowSequence } from '../model'
import {
  canUseCanvasLocalExport, createHostMediaRangeReader, MAXIMUM_CANVAS_LOCAL_CHUNK_BYTES,
  runCanvasLocalStreamingExport, type CanvasLocalExportHostBridge,
} from './local-export-adapter'
import type { AudioLayer } from './composition-audio'
import type { CompositionEncoding, CompositionMetadata, CompositionSource, LoadTimelineCodecs } from './composition-codecs'
import { buildCompositionPlan, compositionSampleRate as rate, sampleAtFrame, type CompositionResolution } from './composition-plan'
import { prepareRender } from './composition-render'

interface CompositionOptions {
  resolution: CompositionResolution
  loadCodecs: LoadTimelineCodecs
  capabilities: CanvasCapabilityProfile
  bridge: CanvasLocalExportHostBridge
  signal: AbortSignal
  isCurrent: () => boolean
  onEncoding?: (encoding: CompositionEncoding) => void
  onProgress: (stageLabel: string, progress: number, finalizing?: boolean) => void
}

/** Only ever hand a codec a closed-over byte reader for one validated timeline asset. */
export async function exportTimelineComposition(sequence: PersistedWorkflowSequence, options: CompositionOptions) {
  const { signal, capabilities, bridge, onProgress } = options
  function check() {
    signal.throwIfAborted()
    if (!options.isCurrent()) throw new Error('当前工程或剪辑已变化，请重新导出')
  }
  check()
  if (capabilities.host !== 'desktop' || !capabilities.features.timelineDock || !canUseCanvasLocalExport(bridge, capabilities)) {
    throw new Error('当前版本暂不支持在画布中导出成片')
  }
  const plan = buildCompositionPlan(sequence, options.resolution)
  onProgress('准备合成', 0)
  const codecs = await options.loadCodecs()
  check()
  const media = new Map<string, CompositionMetadata & { source: CompositionSource }>()
  const total = plan.shots.length + plan.sounds.length
  let checked = 0

  async function inspect(kind: 'video' | 'audio', assetId: string, label: string, sound: boolean) {
    check()
    const key = kind + assetId
    let item = media.get(key)
    if (!item) {
      const reader = createHostMediaRangeReader(kind, assetId, { bridge, capabilities })
      try {
        const size = await reader.getSize()
        const mime = await reader.getMimeType()
        check()
        if (!Number.isSafeInteger(size) || size <= 0 || !mime.startsWith(kind + '/')) throw new Error()
        const source: CompositionSource = {
          kind,
          async getSize() { check(); return size },
          async read(start, end) {
            check()
            if (end - start > MAXIMUM_CANVAS_LOCAL_CHUNK_BYTES) throw new Error('素材读取异常，已停止导出')
            const bytes = await reader.read(start, end)
            check()
            return bytes
          },
        }
        const metadata = await codecs.inspect(source, sound)
        check()
        const { duration, audio } = metadata
        if (!Number.isFinite(duration) || duration <= 0 || (kind === 'audio' && !audio)) throw new Error()
        if (audio && (!Number.isFinite(audio.start) || !Number.isFinite(audio.end) || audio.end <= audio.start)) throw new Error()
        item = { source, duration, audio }
        media.set(key, item)
      } catch {
        check()
        throw new Error(`${label}的素材缺失或无法读取，请核对已有素材`)
      }
    }
    checked++
    onProgress(`核对素材 ${checked}/${total}`, 0.12 * checked / total)
    return item
  }

  const videos: CompositionSource[] = []
  const audio: AudioLayer[] = []
  const audible = new Set(plan.shots.filter((shot) => shot.gain > 0).map((shot) => shot.assetId))
  for (const shot of plan.shots) {
    const { source, duration, audio: track } = await inspect('video', shot.assetId, shot.label, audible.has(shot.assetId))
    if (shot.trimIn >= duration || shot.trimOut > duration + 0.005) {
      throw new Error(`${shot.label}的入出点超出实际视频时长（${duration.toFixed(3)} 秒），请检查裁切`)
    }
    videos.push(source)
    if (track && shot.gain > 0) {
      const slot = sampleAtFrame(shot.first, plan.fps)
      const trimIn = Math.max(shot.trimIn, track.start)
      const trimOut = Math.min(shot.trimOut, track.end)
      const first = slot + Math.round((trimIn - shot.trimIn) * rate)
      const end = Math.min(sampleAtFrame(shot.end, plan.fps), slot + Math.round((trimOut - shot.trimIn) * rate))
      if (end <= first) continue
      audio.push({
        label: shot.label, first, end, gain: shot.gain, trimIn, fade: Math.round(shot.fade * rate),
        samples: () => codecs.samples(source, trimIn, trimIn + (end - first) / rate),
      })
    }
  }
  for (const sound of plan.sounds) {
    const { source, duration } = await inspect('audio', sound.assetId, sound.label, true)
    const end = sound.trimIn + (sound.end - sound.first) / rate
    if (sound.trimIn >= duration || end > duration + 0.005) {
      throw new Error(`${sound.label}的裁切超过实际音频时长（${duration.toFixed(3)} 秒），请缩短或调整入点`)
    }
    audio.push({ ...sound, samples: () => codecs.samples(source, sound.trimIn, end) })
  }
  check()
  const produce = await prepareRender({
    plan, codecs, videos, audio, signal, onEncoding: options.onEncoding,
    onFrame(count) {
      check()
      if (count % Math.ceil(plan.fps / 8) === 0 || count === 1 || count === plan.frameCount) {
        onProgress(`合成 ${count}/${plan.frameCount} 帧`, 0.12 + 0.83 * count / plan.frameCount)
      }
    },
  })
  check()
  const result = await runCanvasLocalStreamingExport({
    bridge, capabilities, signal, produce, isCurrent: options.isCurrent,
    onProgress({ stage }) {
      check()
      if (stage === 'preparing') onProgress('准备写入', 0.12)
      if (stage === 'finalizing') onProgress('确认保存', 0.99, true)
    },
  })
  check()
  return result
}
