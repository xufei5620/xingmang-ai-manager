import {
  AudioSample, AudioSampleSink, AudioSampleSource, CanvasSink, CanvasSource, Input, Output, QUALITY_HIGH,
} from 'mediabunny'
import { layoutVideoStudioCaption, paintVideoStudioCaption, videoStudioCaptionFont } from '../captions'
import {
  createVideoStudioCustomSource, createVideoStudioOutputFormat, createVideoStudioStreamTarget,
  mediabunnyEncodeProbe, musicFormats, readableFormats, type VideoStudioByteSink, type VideoStudioByteSource,
} from '../compose'
import { chooseVideoStudioEncoding } from '../encoding'

// Only the desktop build can bind these pure operations. No media URLs, identifiers or host handles.
type CompositionSource = Pick<VideoStudioByteSource, 'getSize' | 'read'> & { kind: 'video' | 'audio' }
interface CompositionFormat {
  width: number
  height: number
  fps: number
  sampleRate: number
  hasAudio: boolean
}
interface Caption {
  text: string
  position: 'top' | 'center' | 'bottom'
  size: 'sm' | 'md' | 'lg'
}

function open(source: CompositionSource) {
  return new Input({
    source: createVideoStudioCustomSource(source, { maxCacheBytes: 4 * 1024 * 1024, maxChunkBytes: 1024 * 1024 }),
    formats: source.kind === 'video' ? readableFormats : musicFormats,
  })
}

export const desktopCodecs = {
  async inspect(source: CompositionSource, needSound: boolean) {
    const input = open(source)
    try {
      if (!await input.canRead()) throw new Error('无法读取素材格式')
      const video = source.kind === 'video' ? await input.getPrimaryVideoTrack() : null
      if (source.kind === 'video' && (!video || !await video.canDecode())) throw new Error('无法解码画面')
      if (video) {
        const width = await video.getCodedWidth(), height = await video.getCodedHeight()
        if (width * height > 4096 * 2304 || width < 1 || height < 1 || width > 8192 || height > 8192) throw new Error('源画面尺寸不支持')
      }
      const audio = needSound ? await input.getPrimaryAudioTrack() : null
      if (audio && (!await audio.canDecode() || await audio.getNumberOfChannels() > 2)) throw new Error('无法解码音轨')
      const track = video ?? audio
      if (!track) throw new Error('缺少素材轨道')
      const origin = Math.max(0, await track.getFirstTimestamp())
      const duration = await track.computeDuration() - origin
      return {
        duration,
        audio: audio ? {
          start: Math.max(0, await audio.getFirstTimestamp()) - origin,
          end: audio === track ? duration : await audio.computeDuration() - origin,
        } : undefined,
      }
    } finally {
      input.dispose()
    }
  },

  async *frames(source: CompositionSource, format: CompositionFormat, times: Iterable<number>) {
    const input = open(source)
    try {
      const track = await input.getPrimaryVideoTrack()
      if (!track) throw new Error('素材缺少视频轨')
      const origin = Math.max(0, await track.getFirstTimestamp())
      function* timestamps() { for (const time of times) yield time + origin }
      const sink = new CanvasSink(track, { width: format.width, height: format.height, fit: 'contain', poolSize: 2 })
      for await (const frame of sink.canvasesAtTimestamps(timestamps())) yield frame?.canvas ?? null
    } finally {
      input.dispose()
    }
  },

  async *samples(source: CompositionSource, start: number, end: number) {
    const input = open(source)
    try {
      const track = await input.getPrimaryAudioTrack()
      if (!track) throw new Error('素材缺少音频轨')
      const reference = source.kind === 'video' ? await input.getPrimaryVideoTrack() : track
      if (!reference) throw new Error('音画同步时间不可用')
      const origin = Math.max(0, await reference.getFirstTimestamp())
      const sink = new AudioSampleSink(track)
      for await (const sample of sink.samples(origin + start, origin + end)) {
        const options = { planeIndex: 0, format: 'f32' as const }
        const data = new Float32Array(sample.allocationSize(options) / 4)
        const time = sample.timestamp - origin, sampleRate = sample.sampleRate, channels = sample.numberOfChannels
        try { sample.copyTo(data, options) } finally { sample.close() }
        yield { time, sampleRate, channels, data }
      }
    } finally {
      input.dispose()
    }
  },

  caption(ctx: OffscreenCanvasRenderingContext2D, cue: Caption) {
    const layout = layoutVideoStudioCaption(cue.text, ctx.canvas, (text, size) => {
      ctx.font = videoStudioCaptionFont(size)
      return ctx.measureText(text).width
    }, {
      position: cue.position === 'center' ? 'middle' : cue.position,
      size: ({ sm: 'small', md: 'medium', lg: 'large' } as const)[cue.size],
    })
    if (!layout || layout.lines.join('').replace(/\s/g, '') !== cue.text.replace(/\s/g, '')) {
      throw new Error('字幕过长，无法完整显示，请拆分字幕或缩小字号')
    }
    ctx.font = layout.font
    if (layout.lines.some((line, i) => {
      const m = ctx.measureText(line), y = layout.baselines[i]
      return m.width + layout.strokeWidth > ctx.canvas.width || y - m.actualBoundingBoxAscent < 0 || y + m.actualBoundingBoxDescent > ctx.canvas.height
    })) throw new Error('字幕超出成片范围，请检查字号和位置')
    return () => paintVideoStudioCaption(ctx, layout)
  },

  async prepare(format: CompositionFormat) {
    const { width, height, fps, hasAudio, sampleRate } = format
    const encoding = await chooseVideoStudioEncoding(
      { width, height, frameRate: fps, sampleRate, numberOfChannels: 2 }, hasAudio, mediabunnyEncodeProbe,
    )
    const start = async (canvas: OffscreenCanvas, write: VideoStudioByteSink['write']) => {
      const { target, totalBytesWritten } = createVideoStudioStreamTarget({ write }, { chunkSize: 256 * 1024 })
      const output = new Output({ format: createVideoStudioOutputFormat('mp4', { streaming: true }), target })
      const video = new CanvasSource(canvas, { codec: encoding.video, quality: QUALITY_HIGH, keyFrameInterval: 2 })
      const audio = encoding.audio ? new AudioSampleSource({ codec: encoding.audio, quality: QUALITY_HIGH }) : null
      output.addVideoTrack(video, { frameRate: fps })
      if (audio) output.addAudioTrack(audio)
      try { await output.start() } catch (err) { await output.cancel().catch(() => undefined); throw err }
      return {
        async video(at: number, duration: number) { await video.add(at, duration) },
        async audio(at: number, stereo: Float32Array) {
          if (!audio) throw new Error('无法写入声音')
          const sample = new AudioSample({ data: stereo, format: 'f32', sampleRate, numberOfChannels: 2, timestamp: at })
          try { await audio.add(sample) } finally { sample.close() }
        },
        async finalize() { await output.finalize(); return totalBytesWritten() },
        async cancel() { await output.cancel() },
      }
    }
    return { encoding, start }
  },
}
