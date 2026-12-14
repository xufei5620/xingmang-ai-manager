import {
  AudioSample, AudioSampleSink, AudioSampleSource, CanvasSink, CanvasSource, Input, Output, QUALITY_HIGH,
} from 'mediabunny'
import { layoutVideoStudioCaption, paintVideoStudioCaption, videoStudioCaptionFont } from '../captions'
import {
  createVideoStudioCustomSource, createVideoStudioOutputFormat, createVideoStudioStreamTarget,
  mediabunnyEncodeProbe, musicFormats, readableFormats, type VideoStudioByteSink, type VideoStudioByteSource,
} from '../compose'
import { chooseVideoStudioEncoding } from '../encoding'
import { isVideoStudioAbort, VideoStudioError } from '../errors'

// 创作工坊（画布内核）时间轴「导出成片」的解码、编码和字幕，只有桌面构建经 canvas-v2/vite.config.ts
// 接到这里。画布交来的只有已绑定的字节读取函数、一张画布和按位置写入的函数：没有素材路径、网址或宿主句柄，
// 这里也不出网、不碰宿主桥，复用的是创作页「视频」拼片那一套。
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

// 画布把这里抛出的报错原样显示给客户（工坊导出区下方那行）。
const failureMessage = '合成时出现问题，请更换部分镜头或降低分辨率后重试'
const memoryMessage = '内存不足，无法合成这么长的视频，请缩短剪辑或降低分辨率后重试'
// 视频页那两句带「编码器」，工坊沿用画布里已经定过的两句（kernel composition-render.ts）。
const noVideoMessage = '这台电脑不支持在画布中合成视频，无法导出成片'
const noSoundMessage = '这台电脑无法生成带声音的视频，已停止导出'

// 画布自己的读写函数抛出的（工程已切换、已取消、素材读取异常）是给客户看的中文，原样交回；
// 浏览器解码、编码时抛出的英文报错才换成上面能照着做的一句。
const fromCanvas = new WeakSet<object>()

function rethrowFromCanvas(error: unknown): never {
  if (typeof error === 'object' && error !== null) fromCanvas.add(error)
  throw error
}

function forCustomer(error: unknown): unknown {
  if (error instanceof VideoStudioError || isVideoStudioAbort(error)) return error
  if (typeof error === 'object' && error !== null && fromCanvas.has(error)) return error
  if (error instanceof RangeError || (error instanceof DOMException && error.name === 'QuotaExceededError')) {
    return new VideoStudioError(memoryMessage)
  }
  return new VideoStudioError(failureMessage)
}

function open(source: CompositionSource) {
  const bytes = {
    getSize: () => source.getSize().catch(rethrowFromCanvas),
    read: (start: number, end: number) => source.read(start, end).catch(rethrowFromCanvas),
  }
  return new Input({
    source: createVideoStudioCustomSource(bytes, { maxCacheBytes: 4 * 1024 * 1024, maxChunkBytes: 1024 * 1024 }),
    formats: source.kind === 'video' ? readableFormats : musicFormats,
  })
}

async function chooseEncoding(format: CompositionFormat) {
  const output = { width: format.width, height: format.height, frameRate: format.fps, sampleRate: format.sampleRate, numberOfChannels: 2 }
  try {
    return await chooseVideoStudioEncoding(output, format.hasAudio, mediabunnyEncodeProbe)
  } catch (error) {
    if (!(error instanceof VideoStudioError)) throw forCustomer(error)
    if (!format.hasAudio) throw new VideoStudioError(noVideoMessage)
    const picture = await chooseVideoStudioEncoding(output, false, mediabunnyEncodeProbe).catch(() => null)
    throw new VideoStudioError(picture ? noSoundMessage : noVideoMessage)
  }
}

export const desktopCodecs = {
  // 画布核对素材时把这里的失败一律换成「（镜头）的素材缺失或无法读取」，这几句不上屏。
  async inspect(source: CompositionSource, needSound: boolean) {
    const input = open(source)
    try {
      if (!await input.canRead()) throw new Error('无法读取素材格式')
      const video = source.kind === 'video' ? await input.getPrimaryVideoTrack() : null
      if (source.kind === 'video' && (!video || !await video.canDecode())) throw new Error('无法解码画面')
      if (video) {
        const width = await video.getCodedWidth()
        const height = await video.getCodedHeight()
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
      if (!track) throw new VideoStudioError(failureMessage)
      const origin = Math.max(0, await track.getFirstTimestamp())
      function* timestamps() { for (const time of times) yield time + origin }
      const sink = new CanvasSink(track, { width: format.width, height: format.height, fit: 'contain', poolSize: 2 })
      for await (const frame of sink.canvasesAtTimestamps(timestamps())) yield frame?.canvas ?? null
    } catch (error) {
      throw forCustomer(error)
    } finally {
      input.dispose()
    }
  },

  async *samples(source: CompositionSource, start: number, end: number) {
    const input = open(source)
    try {
      const track = await input.getPrimaryAudioTrack()
      if (!track) throw new VideoStudioError(failureMessage)
      const reference = source.kind === 'video' ? await input.getPrimaryVideoTrack() : track
      if (!reference) throw new VideoStudioError(failureMessage)
      const origin = Math.max(0, await reference.getFirstTimestamp())
      const sink = new AudioSampleSink(track)
      for await (const sample of sink.samples(origin + start, origin + end)) {
        const options = { planeIndex: 0, format: 'f32' as const }
        const data = new Float32Array(sample.allocationSize(options) / 4)
        const time = sample.timestamp - origin
        const sampleRate = sample.sampleRate
        const channels = sample.numberOfChannels
        try { sample.copyTo(data, options) } finally { sample.close() }
        yield { time, sampleRate, channels, data }
      }
    } catch (error) {
      throw forCustomer(error)
    } finally {
      input.dispose()
    }
  },

  // 画布在开写之前逐条量字幕：放不下就整句报出来，不悄悄截掉几个字。
  caption(ctx: OffscreenCanvasRenderingContext2D, cue: Caption) {
    const layout = layoutVideoStudioCaption(cue.text, ctx.canvas, (text, size) => {
      ctx.font = videoStudioCaptionFont(size)
      return ctx.measureText(text).width
    }, {
      position: cue.position === 'center' ? 'middle' : cue.position,
      size: ({ sm: 'small', md: 'medium', lg: 'large' } as const)[cue.size],
    })
    if (!layout || layout.lines.join('').replace(/\s/g, '') !== cue.text.replace(/\s/g, '')) {
      throw new VideoStudioError('字幕过长，无法完整显示，请拆分字幕或缩小字号')
    }
    ctx.font = layout.font
    if (layout.lines.some((line, i) => {
      const m = ctx.measureText(line)
      const y = layout.baselines[i]
      return m.width + layout.strokeWidth > ctx.canvas.width || y - m.actualBoundingBoxAscent < 0 || y + m.actualBoundingBoxDescent > ctx.canvas.height
    })) throw new VideoStudioError('字幕超出画面范围，请调整字号或位置')
    return () => paintVideoStudioCaption(ctx, layout)
  },

  // 先按这台电脑实际能用的编码挑好（MP4：画面 H.264、VP9、AV1，声音 AAC、Opus），挑不到就不开写入。
  async prepare(format: CompositionFormat) {
    const { fps, sampleRate } = format
    const encoding = await chooseEncoding(format)
    async function start(canvas: OffscreenCanvas, write: VideoStudioByteSink['write']) {
      const sink = { write: (position: number, bytes: Uint8Array) => write(position, bytes).catch(rethrowFromCanvas) }
      const { target, totalBytesWritten } = createVideoStudioStreamTarget(sink, { chunkSize: 256 * 1024 })
      const output = new Output({ format: createVideoStudioOutputFormat('mp4', { streaming: true }), target })
      const video = new CanvasSource(canvas, { codec: encoding.video, quality: QUALITY_HIGH, keyFrameInterval: 2 })
      const audio = encoding.audio ? new AudioSampleSource({ codec: encoding.audio, quality: QUALITY_HIGH }) : null
      output.addVideoTrack(video, { frameRate: fps })
      if (audio) output.addAudioTrack(audio)
      try {
        await output.start()
      } catch (error) {
        await output.cancel().catch(() => undefined)
        throw forCustomer(error)
      }
      return {
        async video(at: number, duration: number) {
          try { await video.add(at, duration) } catch (error) { throw forCustomer(error) }
        },
        async audio(at: number, stereo: Float32Array) {
          if (!audio) throw new VideoStudioError(failureMessage)
          const sample = new AudioSample({ data: stereo, format: 'f32', sampleRate, numberOfChannels: 2, timestamp: at })
          try { await audio.add(sample) } catch (error) { throw forCustomer(error) } finally { sample.close() }
        },
        async finalize() {
          try { await output.finalize() } catch (error) { throw forCustomer(error) }
          return totalBytesWritten()
        },
        async cancel() { await output.cancel() },
      }
    }
    return { encoding, start }
  },
}
