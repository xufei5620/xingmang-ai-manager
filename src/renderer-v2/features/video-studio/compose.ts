import {
  ADTS,
  AudioSample,
  AudioSampleSink,
  AudioSampleSource,
  BufferSource,
  BufferTarget,
  CanvasSink,
  CanvasSource,
  canEncodeAudio,
  canEncodeVideo,
  CustomSource,
  FLAC,
  Input,
  MATROSKA,
  MP3,
  MP4,
  Mp4OutputFormat,
  OGG,
  Output,
  QTFF,
  QUALITY_HIGH,
  StreamTarget,
  WAVE,
  WEBM,
  WebMOutputFormat,
  type InputAudioTrack,
  type InputVideoTrack,
  type OutputFormat,
  type Source,
  type StreamTargetChunk,
  type Target,
  type WrappedCanvas,
} from 'mediabunny'
import { layoutVideoStudioCaption, paintVideoStudioCaption, videoStudioCaptionFont, type VideoStudioCaptionStyle } from './captions'
import {
  defaultVideoStudioStreamReadCacheBytes,
  defaultVideoStudioStreamWriteChunkBytes,
  maxVideoStudioStreamChunkBytes,
  maxVideoStudioStreamReadCacheBytes,
  minVideoStudioStreamReadCacheBytes,
  videoStudioMusicUnreadableMessage,
  type VideoStudioComposeProgress,
  type VideoStudioComposeRequest,
  type VideoStudioComposeResult,
  type VideoStudioComposeStage,
  type VideoStudioStreamComposeResult,
} from './compose-protocol'
import {
  chooseVideoStudioContainerEncoding,
  type VideoStudioEncodeProbe,
  type VideoStudioEncodingPreference,
  type VideoStudioMp4FastStart,
  type VideoStudioOutputContainer,
} from './encoding'
import { isVideoStudioAbort, throwIfVideoStudioAborted, VideoStudioError } from './errors'
import { createVideoStudioMusicMixer, type VideoStudioMusicMixer, type VideoStudioMusicSource } from './music'
import { createVideoStudioPcmAssembler, type VideoStudioDecodedAudio, type VideoStudioPcmAssembler, type VideoStudioPcmChunk } from './pcm'
import {
  buildVideoStudioRenderPlan,
  videoStudioAudioChannels,
  videoStudioAudioSampleRate,
  videoStudioFadeLevel,
  videoStudioSamplesPerFrame,
  videoStudioSourceFrameTimes,
  type VideoStudioRenderOptions,
  type VideoStudioRenderPlan,
  type VideoStudioSegment,
} from './timeline'

export interface VideoStudioComposeHooks {
  signal?: AbortSignal
  onProgress?(progress: VideoStudioComposeProgress): void
  /** 只给测试用：换掉「这台电脑能编什么」的探测。 */
  probe?: VideoStudioEncodeProbe
}

export interface VideoStudioByteSource {
  getSize(): Promise<number>
  /** 按左闭右开区间 [start, end) 拉取字节，单次跨度受 maxChunkBytes（≤ 4 MB）约束。 */
  read(start: number, end: number): Promise<Uint8Array>
  dispose?(): void | Promise<void>
}

export interface VideoStudioByteSink {
  /** 按绝对文件偏移写入数据块，单块受 maxChunkBytes（≤ 4 MB）约束。 */
  write(position: number, data: Uint8Array): Promise<void>
  close?(): Promise<void>
  abort?(reason?: unknown): Promise<void>
}

export interface VideoStudioStreamComposeClipInput {
  source: VideoStudioByteSource
  trimStart?: number
  trimEnd?: number
  caption?: string
}

export interface VideoStudioStreamComposeInput {
  clips: VideoStudioStreamComposeClipInput[]
  options: VideoStudioRenderOptions
  sink: VideoStudioByteSink
  music?: { source: VideoStudioByteSource, gain: number }
  clipGain?: number
  encoding?: VideoStudioEncodingPreference
  maxReadCacheBytes?: number
  chunkBytes?: number
}

export interface VideoStudioCustomSourceOptions {
  maxCacheBytes?: number
  maxChunkBytes?: number
}

export interface VideoStudioStreamTargetOptions {
  chunkSize?: number
  maxChunkBytes?: number
  onWritten?(totalBytesWritten: number): void
}

interface ReadClip {
  input: Input
  video: InputVideoTrack
  audio: InputAudioTrack | null
  start: number
  end: number
  disposed: boolean
}

// 进度三段的分量：读片段很快，几乎全部时间花在逐帧画和编码上。
const stageWeights: Record<VideoStudioComposeStage, [number, number]> = {
  reading: [0, 0.05],
  rendering: [0.05, 0.95],
  finishing: [0.95, 1],
}
export const readableFormats = [MP4, QTFF, WEBM, MATROSKA]
// 配乐是客户自己电脑里的歌：MP3、M4A（MP4 容器）、WAV、OGG，顺带认 AAC 裸流和 FLAC。
export const musicFormats = [MP3, MP4, QTFF, WAVE, OGG, ADTS, FLAC]
// 配乐收尾时淡出的长度（秒）。
const musicFadeSeconds = 2

interface ReadMusic {
  input: Input
  track: InputAudioTrack
  start: number
  duration: number
}

export const mediabunnyEncodeProbe: VideoStudioEncodeProbe = {
  video(codec, size) {
    return canEncodeVideo(codec, { ...size, quality: QUALITY_HIGH })
  },
  audio(codec, format) {
    return canEncodeAudio(codec, { ...format, quality: QUALITY_HIGH })
  },
}

function createProgressReporter(onProgress: VideoStudioComposeHooks['onProgress']) {
  let lastStage: VideoStudioComposeStage | null = null
  let lastRatio = -1
  return function report(stage: VideoStudioComposeStage, fraction: number) {
    if (!onProgress) return
    const [from, to] = stageWeights[stage]
    const ratio = from + (to - from) * Math.min(1, Math.max(0, fraction))
    // 一帧报一次会在长片子上发几千条消息，进度条每走半个百分点再报。
    if (stage === lastStage && ratio - lastRatio < 0.005 && fraction < 1) return
    lastStage = stage
    lastRatio = ratio
    onProgress({ stage, ratio })
  }
}

function clampInteger(value: number | undefined, minimum: number, maximum: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(maximum, Math.max(minimum, Math.floor(value)))
}

/**
 * 将按需分片字节源包装为 mediabunny CustomSource（fileSystem 预取策略 + 有界缓存）。
 * 若上层某次请求超过 maxChunkBytes（默认 2 MB，硬顶 4 MB），自动经 ReadableStream 逐块拉片，
 * 绝不把整段大视频读入内存或发出超过 4 MB 的 IPC 分片请求。
 */
export function createVideoStudioCustomSource(
  source: VideoStudioByteSource,
  options: VideoStudioCustomSourceOptions = {},
): CustomSource {
  const maxCacheSize = clampInteger(
    options.maxCacheBytes,
    minVideoStudioStreamReadCacheBytes,
    maxVideoStudioStreamReadCacheBytes,
    defaultVideoStudioStreamReadCacheBytes,
  )
  const maxChunkBytes = clampInteger(
    options.maxChunkBytes,
    64 * 1024,
    maxVideoStudioStreamChunkBytes,
    defaultVideoStudioStreamWriteChunkBytes,
  )
  let sizePromise: Promise<number> | null = null

  function resolveSize(): Promise<number> {
    if (!sizePromise) {
      sizePromise = Promise.resolve().then(() => source.getSize()).then((size) => {
        if (!Number.isSafeInteger(size) || size <= 0) throw new VideoStudioError('视频片段大小无效')
        return size
      })
    }
    return sizePromise
  }

  return new CustomSource({
    maxCacheSize,
    prefetchProfile: 'fileSystem',
    getSize: resolveSize,
    read(start: number, end: number) {
      if (end - start <= maxChunkBytes) {
        return source.read(start, end)
      }
      let cursor = start
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (cursor >= end) {
            controller.close()
            return
          }
          const sliceEnd = Math.min(end, cursor + maxChunkBytes)
          const bytes = await source.read(cursor, sliceEnd)
          if (bytes.byteLength === 0) {
            controller.close()
            return
          }
          cursor += bytes.byteLength
          controller.enqueue(bytes)
        },
      })
    },
    dispose() {
      return source.dispose?.()
    },
  })
}

/**
 * 将主进程原子流式写入会话包装为 mediabunny StreamTarget：
 * - 开启 chunked 合并写以减少 IPC 次数，同时硬限单次写块 ≤ 4 MB；
 * - WritableStream.write 串行 await sink.write，天然对编码器施加背压，避免未落盘数据在内存中堆积。
 */
export function createVideoStudioStreamTarget(
  sink: VideoStudioByteSink,
  options: VideoStudioStreamTargetOptions = {},
): { target: StreamTarget, totalBytesWritten: () => number } {
  const maxChunkBytes = clampInteger(
    options.maxChunkBytes,
    64 * 1024,
    maxVideoStudioStreamChunkBytes,
    maxVideoStudioStreamChunkBytes,
  )
  const chunkSize = clampInteger(
    options.chunkSize,
    64 * 1024,
    maxChunkBytes,
    Math.min(defaultVideoStudioStreamWriteChunkBytes, maxChunkBytes),
  )
  let maxEndOffset = 0

  const writable = new WritableStream<StreamTargetChunk>({
    async write(chunk) {
      const { data, position } = chunk
      if (data.byteLength === 0) return
      let offset = 0
      while (offset < data.byteLength) {
        const nextEnd = Math.min(data.byteLength, offset + maxChunkBytes)
        const slice = offset === 0 && nextEnd === data.byteLength ? data : data.subarray(offset, nextEnd)
        await sink.write(position + offset, slice)
        const writtenEnd = position + nextEnd
        if (writtenEnd > maxEndOffset) {
          maxEndOffset = writtenEnd
          options.onWritten?.(maxEndOffset)
        }
        offset = nextEnd
      }
    },
    async close() {
      await sink.close?.()
    },
    async abort(reason) {
      await sink.abort?.(reason)
    },
  })

  return {
    target: new StreamTarget(writable, { chunked: true, chunkSize }),
    totalBytesWritten() {
      return maxEndOffset
    },
  }
}

/** 按容器与流式模式创建 mediabunny OutputFormat（MP4 流式默认 fastStart: false 零整包内存缓存，也支持 fragmented 与 WebM）。 */
export function createVideoStudioOutputFormat(
  container: VideoStudioOutputContainer,
  options: { mp4FastStart?: VideoStudioMp4FastStart, streaming?: boolean } = {},
): OutputFormat {
  if (container === 'webm') return new WebMOutputFormat()
  const fastStart = options.mp4FastStart ?? (options.streaming ? false : 'in-memory')
  return new Mp4OutputFormat({ fastStart })
}

async function readClipFromSource(source: Source, index: number): Promise<ReadClip> {
  const label = `第 ${index + 1} 段`
  const input = new Input({ source, formats: readableFormats })
  try {
    if (!await input.canRead()) throw new VideoStudioError(`${label}不是能读的视频文件（支持 MP4、MOV、WebM）`)
    const video = await input.getPrimaryVideoTrack()
    if (!video) throw new VideoStudioError(`${label}片段中无画面`)
    if (!await video.canDecode()) throw new VideoStudioError(`${label}片段的画面格式本机无法解码`)
    let audio = await input.getPrimaryAudioTrack()
    if (audio && !await audio.canDecode()) throw new VideoStudioError(`${label}片段的音频格式本机无法解码`)
    if (audio && await audio.computeDuration() <= await audio.getFirstTimestamp()) audio = null
    return { input, video, audio, start: await video.getFirstTimestamp(), end: await video.computeDuration(), disposed: false }
  } catch (error) {
    input.dispose()
    if (error instanceof VideoStudioError) throw error
    throw new VideoStudioError(`${label}不是能读的视频文件（支持 MP4、MOV、WebM）`)
  }
}

async function readMusicFromSource(source: Source): Promise<ReadMusic> {
  const input = new Input({ source, formats: musicFormats })
  try {
    if (!await input.canRead()) throw new VideoStudioError(videoStudioMusicUnreadableMessage)
    const track = await input.getPrimaryAudioTrack()
    if (!track || !await track.canDecode()) throw new VideoStudioError(videoStudioMusicUnreadableMessage)
    // 负时间的那几帧同片段一样不放（timeline.ts）。
    const start = Math.max(0, await track.getFirstTimestamp())
    const end = await track.computeDuration()
    if (!Number.isFinite(end) || end <= start) throw new VideoStudioError(videoStudioMusicUnreadableMessage)
    return { input, track, start, duration: end - start }
  } catch {
    input.dispose()
    throw new VideoStudioError(videoStudioMusicUnreadableMessage)
  }
}

function musicSource(music: ReadMusic, signal: AbortSignal | undefined): VideoStudioMusicSource {
  return {
    duration: music.duration,
    async *samples() {
      const sink = new AudioSampleSink(music.track)
      for await (const sample of sink.samples(music.start, music.start + music.duration)) {
        let decoded: VideoStudioDecodedAudio
        try {
          throwIfVideoStudioAborted(signal)
          const data = new Float32Array(sample.allocationSize({ planeIndex: 0, format: 'f32' }) / 4)
          sample.copyTo(data, { planeIndex: 0, format: 'f32' })
          decoded = { data, frameCount: sample.numberOfFrames, channelCount: sample.numberOfChannels, sampleRate: sample.sampleRate, startTime: sample.timestamp - music.start }
        } finally {
          // 先关掉再交出去：配乐铺满成片以后不会再往下要，挂起着的这一段不能一直占着解码器的内存。
          sample.close()
        }
        yield decoded
      }
    },
  }
}

function captionMeasure(context: OffscreenCanvasRenderingContext2D) {
  return function measure(text: string, fontSize: number): number {
    context.font = videoStudioCaptionFont(fontSize)
    return context.measureText(text).width
  }
}

async function renderSegmentFrames(
  clip: ReadClip,
  segment: VideoStudioSegment,
  plan: VideoStudioRenderPlan,
  captionStyle: VideoStudioCaptionStyle,
  context: OffscreenCanvasRenderingContext2D,
  source: CanvasSource,
  onFrame: () => void,
  signal: AbortSignal | undefined,
): Promise<void> {
  // The sink scales, crops or letterboxes each decoded frame into the output
  // box and applies the file's rotation metadata, so a phone clip shot upright
  // lands upright. Two pooled canvases are enough: each one is drawn onto the
  // output canvas before the next frame is requested.
  const sink = new CanvasSink(clip.video, { width: plan.width, height: plan.height, fit: plan.fit, poolSize: 2 })
  const caption = segment.caption ? layoutVideoStudioCaption(segment.caption, plan, captionMeasure(context), captionStyle) : null
  const step = 1 / plan.frameRate
  let previous: WrappedCanvas | null = null
  let index = 0
  for await (const frame of sink.canvasesAtTimestamps(videoStudioSourceFrameTimes(segment, plan.frameRate))) {
    throwIfVideoStudioAborted(signal)
    const current: WrappedCanvas | null = frame ?? previous
    context.fillStyle = '#000000'
    context.fillRect(0, 0, plan.width, plan.height)
    if (current) context.drawImage(current.canvas, 0, 0, plan.width, plan.height)
    if (caption) paintVideoStudioCaption(context, caption)
    // 淡入淡出：字幕画好以后整张盖一层黑，字幕和画面一起淡。画字幕时填充色换成了白色，
    // 盖之前要换回黑色，不然开着字幕的成片切镜和片尾会淡成白的。
    const level = videoStudioFadeLevel(segment, index + 0.5)
    if (level < 1) {
      context.fillStyle = '#000000'
      context.globalAlpha = 1 - level
      context.fillRect(0, 0, plan.width, plan.height)
      context.globalAlpha = 1
    }
    await source.add((segment.firstFrame + index) * step, step)
    previous = current
    index += 1
    onFrame()
  }
}

async function addSegmentAudio(
  clip: ReadClip,
  segment: VideoStudioSegment,
  plan: VideoStudioRenderPlan,
  assembler: VideoStudioPcmAssembler,
  gain: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!clip.audio || gain <= 0) return
  const samplesPerFrame = videoStudioSamplesPerFrame(plan.frameRate)
  const windowStart = segment.firstFrame * samplesPerFrame
  const windowEnd = (segment.firstFrame + segment.frameCount) * samplesPerFrame
  const sourceEnd = segment.sourceStart + segment.frameCount / plan.frameRate
  // 源片段上的时间加上这个差，就是成片上的时间。
  const outputOffset = segment.firstFrame / plan.frameRate - segment.sourceStart
  const sink = new AudioSampleSink(clip.audio)
  for await (const sample of sink.samples(segment.sourceStart, sourceEnd)) {
    try {
      throwIfVideoStudioAborted(signal)
      const data = new Float32Array(sample.allocationSize({ planeIndex: 0, format: 'f32' }) / 4)
      sample.copyTo(data, { planeIndex: 0, format: 'f32' })
      if (gain < 1) for (let index = 0; index < data.length; index += 1) data[index] *= gain
      if (segment.fadeInFrames || segment.fadeOutFrames) {
        // 跟画面同一条淡入淡出：按每个采样点落在成片上的时间，换成这一段里的第几帧（带小数）去取。
        const channels = sample.numberOfChannels
        const segmentStart = sample.timestamp + outputOffset - segment.firstFrame / plan.frameRate
        for (let frame = 0; frame < sample.numberOfFrames; frame += 1) {
          const level = videoStudioFadeLevel(segment, (segmentStart + frame / sample.sampleRate) * plan.frameRate)
          if (level < 1) for (let channel = 0; channel < channels; channel += 1) data[frame * channels + channel] *= level
        }
      }
      await assembler.add({
        data,
        frameCount: sample.numberOfFrames,
        channelCount: sample.numberOfChannels,
        sampleRate: sample.sampleRate,
        startTime: sample.timestamp + outputOffset,
      }, windowStart, windowEnd)
    } finally {
      sample.close()
    }
  }
}

interface ComposePipelineClip {
  source: Source
  trimStart?: number
  trimEnd?: number
  caption?: string
}

interface ComposePipelineInput {
  clips: ComposePipelineClip[]
  options: VideoStudioRenderOptions
  target: Target
  streaming: boolean
  music?: { source: Source, gain: number }
  clipGain?: number
  encoding?: VideoStudioEncodingPreference
}

interface ComposePipelineMetadata {
  mimeType: string
  container: VideoStudioOutputContainer
  videoCodec: VideoStudioComposeResult['videoCodec']
  audioCodec: VideoStudioComposeResult['audioCodec']
  width: number
  height: number
  duration: number
}

async function runComposePipeline(
  input: ComposePipelineInput,
  hooks: VideoStudioComposeHooks,
): Promise<ComposePipelineMetadata> {
  const { signal } = hooks
  const report = createProgressReporter(hooks.onProgress)
  throwIfVideoStudioAborted(signal)
  const clips: ReadClip[] = []
  let music: ReadMusic | null = null
  let output: Output | null = null
  const clipGain = input.clipGain ?? 1
  try {
    for (const [index, clip] of input.clips.entries()) {
      clips.push(await readClipFromSource(clip.source, index))
      throwIfVideoStudioAborted(signal)
      report('reading', clips.length / input.clips.length)
    }
    if (input.music) {
      music = await readMusicFromSource(input.music.source)
      throwIfVideoStudioAborted(signal)
    }
    const plan = buildVideoStudioRenderPlan(clips.map((clip, index) => ({
      start: clip.start,
      end: clip.end,
      trimStart: input.clips[index].trimStart,
      trimEnd: input.clips[index].trimEnd,
      caption: input.clips[index].caption,
    })), input.options)
    const encoding = await chooseVideoStudioContainerEncoding(
      { width: plan.width, height: plan.height, frameRate: plan.frameRate, sampleRate: videoStudioAudioSampleRate, numberOfChannels: videoStudioAudioChannels },
      Boolean(music) || (clipGain > 0 && clips.some((clip) => clip.audio)),
      hooks.probe ?? mediabunnyEncodeProbe,
      input.encoding,
    )
    throwIfVideoStudioAborted(signal)

    const canvas = new OffscreenCanvas(plan.width, plan.height)
    const context = canvas.getContext('2d', { alpha: false })
    if (!context) throw new VideoStudioError('本机不支持后台渲染画面，无法导出视频')
    const format = createVideoStudioOutputFormat(encoding.container, {
      mp4FastStart: input.encoding?.mp4FastStart,
      streaming: input.streaming,
    })
    output = new Output({ format, target: input.target })
    const videoSource = new CanvasSource(canvas, { codec: encoding.video, quality: QUALITY_HIGH, keyFrameInterval: 2 })
    output.addVideoTrack(videoSource, { frameRate: plan.frameRate })
    const audioSource = encoding.audio ? new AudioSampleSource({ codec: encoding.audio, quality: QUALITY_HIGH }) : null
    if (audioSource) output.addAudioTrack(audioSource)
    await output.start()

    const totalAudioFrames = plan.frameCount * videoStudioSamplesPerFrame(plan.frameRate)
    const mixer: VideoStudioMusicMixer | null = music && input.music
      ? createVideoStudioMusicMixer(musicSource(music, signal), {
        sampleRate: videoStudioAudioSampleRate,
        chunkFrames: videoStudioAudioSampleRate,
        totalFrames: totalAudioFrames,
        gain: input.music.gain,
        fadeFrames: musicFadeSeconds * videoStudioAudioSampleRate,
      })
      : null
    const assembler = audioSource
      ? createVideoStudioPcmAssembler({
        sampleRate: videoStudioAudioSampleRate,
        chunkFrames: videoStudioAudioSampleRate,
        async emit(chunk: VideoStudioPcmChunk) {
          if (mixer) {
            try {
              await mixer.mixInto(chunk)
            } catch (error) {
              // 歌开头读得出、解到中间坏了：报那一句「这首歌读不出来」，别笼统地说拼片出错。
              if (isVideoStudioAbort(error)) throw error
              throw new VideoStudioError(videoStudioMusicUnreadableMessage)
            }
          }
          const sample = new AudioSample({
            data: chunk.data,
            format: 'f32',
            numberOfChannels: videoStudioAudioChannels,
            sampleRate: videoStudioAudioSampleRate,
            timestamp: chunk.firstFrame / videoStudioAudioSampleRate,
          })
          try {
            await audioSource.add(sample)
          } finally {
            sample.close()
          }
        },
      })
      : null

    const captionStyle = { size: input.options.captionSize, position: input.options.captionPosition }
    // 记录每个源片段最后一次出现的分段位置：用完立即 dispose() 释放 CustomSource 缓存与解码器内存。
    const lastSegmentForClip = new Map<number, number>()
    for (const [segmentIndex, segment] of plan.segments.entries()) {
      lastSegmentForClip.set(segment.clipIndex, segmentIndex)
    }
    let framesDone = 0
    for (const [segmentIndex, segment] of plan.segments.entries()) {
      const clip = clips[segment.clipIndex]
      await renderSegmentFrames(clip, segment, plan, captionStyle, context, videoSource, () => {
        framesDone += 1
        report('rendering', framesDone / plan.frameCount)
      }, signal)
      // 一段画面接着这一段的声音，两条轨在复用器里始终只差十几秒，不会一条跑到另一条前面太远。
      if (assembler) await addSegmentAudio(clip, segment, plan, assembler, clipGain, signal)
      if (lastSegmentForClip.get(segment.clipIndex) === segmentIndex && !clip.disposed) {
        clip.disposed = true
        clip.input.dispose()
      }
    }
    if (assembler) await assembler.finish(totalAudioFrames)

    report('finishing', 0)
    throwIfVideoStudioAborted(signal)
    await output.finalize()
    const mimeType = await output.getMimeType()
    report('finishing', 1)
    return {
      mimeType,
      container: encoding.container,
      videoCodec: encoding.video,
      audioCodec: encoding.audio,
      width: plan.width,
      height: plan.height,
      duration: plan.duration,
    }
  } catch (error) {
    if (output && output.state !== 'finalized' && output.state !== 'canceled') await output.cancel().catch(() => undefined)
    throw error
  } finally {
    for (const clip of clips) {
      if (!clip.disposed) {
        clip.disposed = true
        clip.input.dispose()
      }
    }
    music?.input.dispose()
  }
}

/**
 * 把几段片段按顺序拼成一个 MP4：统一成同一个画面大小（裁边或补黑边）、烧进字幕、
 * 声音重采样后接在一起，没有声音的片段那一段是静音。整个成片在内存里组装，结束时
 * 一次交回字节。保留既有签名以 100% 兼容原有调用与单测。
 */
export async function composeVideoStudio(request: VideoStudioComposeRequest, hooks: VideoStudioComposeHooks = {}): Promise<VideoStudioComposeResult> {
  const target = new BufferTarget()
  const metadata = await runComposePipeline({
    clips: request.clips.map((clip) => ({
      source: new BufferSource(clip.data),
      trimStart: clip.trimStart,
      trimEnd: clip.trimEnd,
      caption: clip.caption,
    })),
    options: request.options,
    target,
    streaming: false,
    ...(request.music ? { music: { source: new BufferSource(request.music.data), gain: request.music.gain } } : {}),
    ...(request.clipGain === undefined ? {} : { clipGain: request.clipGain }),
    encoding: request.encoding,
  }, hooks)
  const data = target.buffer
  if (!data) throw new VideoStudioError('成片写入失败，请重试')
  return {
    data,
    mimeType: metadata.mimeType,
    videoCodec: metadata.videoCodec,
    audioCodec: metadata.audioCodec,
    width: metadata.width,
    height: metadata.height,
    duration: metadata.duration,
  }
}

/**
 * 流式合成内核：通过 CustomSource 按需分片拉取源视频/配乐，通过 StreamTarget 按块流式输出，
 * 每段渲染完即刻释放解复用器缓冲，避免多段长视频同时驻留内存触及 OOM 墙。
 */
export async function composeVideoStudioStream(
  input: VideoStudioStreamComposeInput,
  hooks: VideoStudioComposeHooks = {},
): Promise<VideoStudioStreamComposeResult> {
  const sourceOptions: VideoStudioCustomSourceOptions = {
    maxCacheBytes: input.maxReadCacheBytes,
    maxChunkBytes: input.chunkBytes,
  }
  const { target, totalBytesWritten } = createVideoStudioStreamTarget(input.sink, {
    chunkSize: input.chunkBytes,
    maxChunkBytes: input.chunkBytes,
  })
  const metadata = await runComposePipeline({
    clips: input.clips.map((clip) => ({
      source: createVideoStudioCustomSource(clip.source, sourceOptions),
      trimStart: clip.trimStart,
      trimEnd: clip.trimEnd,
      caption: clip.caption,
    })),
    options: input.options,
    target,
    streaming: true,
    ...(input.music ? { music: { source: createVideoStudioCustomSource(input.music.source, sourceOptions), gain: input.music.gain } } : {}),
    ...(input.clipGain === undefined ? {} : { clipGain: input.clipGain }),
    encoding: input.encoding,
  }, hooks)
  return {
    ...metadata,
    totalBytesWritten: totalBytesWritten(),
  }
}
