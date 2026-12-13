import type { CompositionEncoding, CompositionFormat, CompositionSource, TimelineCodecs } from './composition-codecs'
import { createCompositionMixer, type AudioLayer } from './composition-audio'
import { compositionSampleRate, frameSourceTimes, sampleAtFrame, type CompositionPlan } from './composition-plan'
import type { CanvasLocalStreamingExportWriter } from './local-export-adapter'

interface RenderOptions {
  plan: CompositionPlan
  codecs: TimelineCodecs
  videos: CompositionSource[]
  audio: AudioLayer[]
  signal: AbortSignal
  onEncoding?: (encoding: CompositionEncoding) => void
  onFrame: (count: number) => void
}

async function* pictures({ plan, videos, codecs, signal }: RenderOptions, format: CompositionFormat) {
  let frame = 0
  for (const [index, shot] of plan.shots.entries()) {
    for (; frame < shot.first; frame++) yield null // explicit gaps alone receive black
    const frames = codecs.frames(videos[index], format, frameSourceTimes(shot, plan.fps))
    for await (const picture of frames) {
      signal.throwIfAborted()
      if (!picture) throw new Error(`${shot.label}在该时间点读不出画面，已停止导出`)
      const fade = shot.fade * plan.fps
      const last = shot.trimIn + (frame + 1 - shot.first) / plan.fps >= shot.trimOut - 1e-9
      // Hold the picture (not a composited frame with a stale subtitle).
      do {
        const opacity = fade > 0 ? Math.min(1, (shot.end - frame - 0.5) / fade) : 1
        yield { picture, opacity }
        frame++
      } while (last && frame < shot.end)
      if (frame === shot.end) break
    }
    if (frame !== shot.end) throw new Error(`${shot.label}的画面提前中断，请核对素材和出点`)
  }
  for (; frame < plan.frameCount; frame++) yield null
}

/** All decoding is pull-based. The next picture is requested only after both tracks drain. */
export async function prepareRender(options: RenderOptions) {
  const { plan, audio, codecs, signal, onFrame } = options
  const format: CompositionFormat = {
    width: plan.width, height: plan.height, fps: plan.fps, sampleRate: compositionSampleRate, hasAudio: audio.length > 0,
  }
  if (typeof OffscreenCanvas === 'undefined') throw new Error('这台电脑不支持在画布中合成视频，无法导出成片')
  const canvas = new OffscreenCanvas(plan.width, plan.height)
  const ctx = canvas.getContext('2d', { alpha: false })
  if (!ctx) throw new Error('无法创建视频画面，请降低导出尺寸')
  const captions = plan.captions.map((cue) => ({ ...cue, paint: codecs.caption(ctx, cue) }))
  const { encoding, start } = await codecs.prepare(format)
  signal.throwIfAborted()
  if (Boolean(encoding.audio) !== format.hasAudio) throw new Error('这台电脑无法生成带声音的视频，已停止导出')
  options.onEncoding?.(encoding)
  return async (writer: CanvasLocalStreamingExportWriter) => {
    let written = 0
    const encoder = await start(canvas, async (position, bytes) => {
      signal.throwIfAborted()
      const result = await writer.writeChunk(position, bytes)
      written = result.totalBytes
    })
    const mixer = createCompositionMixer(audio, signal)
    let finished = false
    try {
      let i = 0
      for await (const image of pictures(options, format)) {
        signal.throwIfAborted()
        ctx.fillStyle = '#000'
        ctx.fillRect(0, 0, plan.width, plan.height)
        if (image) {
          ctx.globalAlpha = image.opacity
          ctx.drawImage(image.picture, 0, 0, plan.width, plan.height)
          ctx.globalAlpha = 1
        }
        for (const caption of captions) {
          if (i >= caption.first && i < caption.end) caption.paint()
        }
        await encoder.video(i / plan.fps, 1 / plan.fps)
        signal.throwIfAborted()
        if (format.hasAudio) {
          const first = sampleAtFrame(i, plan.fps)
          const samples = await mixer.read(first, sampleAtFrame(i + 1, plan.fps))
          signal.throwIfAborted()
          await encoder.audio(first / compositionSampleRate, samples)
        }
        onFrame(++i)
      }
      signal.throwIfAborted()
      if (i !== plan.frameCount) throw new Error('合成的画面数量与剪辑不一致，已停止保存')
      const size = await encoder.finalize()
      if (size !== written || !written) throw new Error('成片写入不完整，未能保存')
      finished = true
    } finally {
      await mixer.close()
      if (!finished) await encoder.cancel().catch(() => undefined)
    }
  }
}
