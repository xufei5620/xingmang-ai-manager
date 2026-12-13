import { VideoStudioError } from './errors'

export type VideoStudioVideoCodec = 'avc' | 'vp9' | 'av1'
export type VideoStudioAudioCodec = 'aac' | 'opus'
export type VideoStudioOutputContainer = 'mp4' | 'webm'
export type VideoStudioContainerPreference = 'auto' | VideoStudioOutputContainer
export type VideoStudioMp4FastStart = false | 'fragmented' | 'in-memory'

// H.264 is what every phone, chat app and upload page plays, so it wins whenever
// this machine can encode it (Electron's bundled OpenH264 does on all three
// platforms). The other two only exist so a machine without it still gets a file.
export const videoStudioVideoCodecs: readonly VideoStudioVideoCodec[] = ['avc', 'vp9', 'av1']
// Chromium on Linux ships no AAC encoder; Opus inside MP4 or WebM is the fallback there.
export const videoStudioAudioCodecs: readonly VideoStudioAudioCodec[] = ['aac', 'opus']
export const videoStudioOutputContainers: readonly VideoStudioOutputContainer[] = ['mp4', 'webm']
export const videoStudioWebmVideoCodecs: readonly VideoStudioVideoCodec[] = ['vp9', 'av1']
export const videoStudioWebmAudioCodecs: readonly VideoStudioAudioCodec[] = ['opus']

export interface VideoStudioEncodeProbe {
  video(codec: VideoStudioVideoCodec, size: { width: number, height: number, frameRate: number }): Promise<boolean>
  audio(codec: VideoStudioAudioCodec, format: { sampleRate: number, numberOfChannels: number }): Promise<boolean>
}

export interface VideoStudioEncodingPreference {
  video?: readonly VideoStudioVideoCodec[]
  audio?: readonly VideoStudioAudioCodec[]
  /** 输出封装容器偏好：缺省 'mp4'；'auto' 在缺 H.264/AAC 的 Linux 环境允许自动降级 WebM + Opus；'webm' 强制 WebM + Opus。 */
  container?: VideoStudioContainerPreference
  /** MP4 fastStart 策略：流式导出默认 false（无整包内存缓存），也支持 'fragmented'。 */
  mp4FastStart?: VideoStudioMp4FastStart
  /** 在 container === 'auto' 且本机缺 AAC（如 Linux）时，优先降级到 WebM + Opus 而非 MP4 + Opus。 */
  preferWebmWithoutAac?: boolean
}

export interface VideoStudioEncoding {
  video: VideoStudioVideoCodec
  /** 所有片段都没有声音时是 null，成片就不带音轨。 */
  audio: VideoStudioAudioCodec | null
}

export interface VideoStudioContainerEncoding extends VideoStudioEncoding {
  container: VideoStudioOutputContainer
}

export function isVideoStudioVideoCodec(value: unknown): value is VideoStudioVideoCodec {
  return typeof value === 'string' && (videoStudioVideoCodecs as readonly string[]).includes(value)
}

export function isVideoStudioAudioCodec(value: unknown): value is VideoStudioAudioCodec {
  return typeof value === 'string' && (videoStudioAudioCodecs as readonly string[]).includes(value)
}

export function isVideoStudioOutputContainer(value: unknown): value is VideoStudioOutputContainer {
  return typeof value === 'string' && (videoStudioOutputContainers as readonly string[]).includes(value)
}

export function isVideoStudioContainerPreference(value: unknown): value is VideoStudioContainerPreference {
  return value === 'auto' || isVideoStudioOutputContainer(value)
}

export function isVideoStudioMp4FastStart(value: unknown): value is VideoStudioMp4FastStart {
  return value === false || value === 'fragmented' || value === 'in-memory'
}

async function firstSupported<T>(candidates: readonly T[], supported: (candidate: T) => Promise<boolean>): Promise<T | null> {
  for (const candidate of candidates) {
    // 探测本身抛错（比如编码器初始化失败）就当这台电脑不支持，接着试下一个。
    if (await supported(candidate).catch(() => false)) return candidate
  }
  return null
}

export async function chooseVideoStudioEncoding(
  output: { width: number, height: number, frameRate: number, sampleRate: number, numberOfChannels: number },
  needsAudio: boolean,
  probe: VideoStudioEncodeProbe,
  preference: VideoStudioEncodingPreference = {},
): Promise<VideoStudioEncoding> {
  const size = { width: output.width, height: output.height, frameRate: output.frameRate }
  const video = await firstSupported(preference.video ?? videoStudioVideoCodecs, (codec) => probe.video(codec, size))
  if (!video) throw new VideoStudioError('本机系统没有可用的视频编码器，无法导出视频')
  if (!needsAudio) return { video, audio: null }
  const format = { sampleRate: output.sampleRate, numberOfChannels: output.numberOfChannels }
  const audio = await firstSupported(preference.audio ?? videoStudioAudioCodecs, (codec) => probe.audio(codec, format))
  if (!audio) throw new VideoStudioError('本机系统没有可用的音频编码器，无法导出带声音的视频')
  return { video, audio }
}

function webmCompatibleVideoCodecs(candidates?: readonly VideoStudioVideoCodec[]): readonly VideoStudioVideoCodec[] {
  const filtered = (candidates ?? videoStudioWebmVideoCodecs).filter((codec) => codec !== 'avc')
  return filtered.length > 0 ? filtered : videoStudioWebmVideoCodecs
}

function webmCompatibleAudioCodecs(candidates?: readonly VideoStudioAudioCodec[]): readonly VideoStudioAudioCodec[] {
  const filtered = (candidates ?? videoStudioWebmAudioCodecs).filter((codec) => codec === 'opus')
  return filtered.length > 0 ? filtered : videoStudioWebmAudioCodecs
}

async function tryChooseWebmEncoding(
  output: { width: number, height: number, frameRate: number, sampleRate: number, numberOfChannels: number },
  needsAudio: boolean,
  probe: VideoStudioEncodeProbe,
  preference: VideoStudioEncodingPreference,
): Promise<VideoStudioContainerEncoding | null> {
  const size = { width: output.width, height: output.height, frameRate: output.frameRate }
  const video = await firstSupported(webmCompatibleVideoCodecs(preference.video), (codec) => probe.video(codec, size))
  if (!video) return null
  if (!needsAudio) return { container: 'webm', video, audio: null }
  const format = { sampleRate: output.sampleRate, numberOfChannels: output.numberOfChannels }
  const audio = await firstSupported(webmCompatibleAudioCodecs(preference.audio), (codec) => probe.audio(codec, format))
  if (!audio) return null
  return { container: 'webm', video, audio }
}

/**
 * 在 MP4 与 WebM 之间选出当前机器可编码的最佳封装与编解码器组合：
 * - 缺省（'mp4'）与旧行为 100% 一致；
 * - 'webm' 强制使用 WebM + VP9/AV1 + Opus；
 * - 'auto' 优先 MP4（H.264 + AAC）；在缺少 H.264 或（开启 preferWebmWithoutAac 且缺 AAC 的 Linux 环境）自动降级到 WebM + Opus。
 */
export async function chooseVideoStudioContainerEncoding(
  output: { width: number, height: number, frameRate: number, sampleRate: number, numberOfChannels: number },
  needsAudio: boolean,
  probe: VideoStudioEncodeProbe,
  preference: VideoStudioEncodingPreference = {},
): Promise<VideoStudioContainerEncoding> {
  const containerPreference = preference.container ?? 'mp4'
  if (containerPreference === 'webm') {
    const webm = await tryChooseWebmEncoding(output, needsAudio, probe, preference)
    if (webm) return webm
    const size = { width: output.width, height: output.height, frameRate: output.frameRate }
    const hasVideo = await firstSupported(webmCompatibleVideoCodecs(preference.video), (codec) => probe.video(codec, size))
    if (!hasVideo) throw new VideoStudioError('本机系统没有可用的视频编码器，无法导出视频')
    throw new VideoStudioError('本机系统没有可用的音频编码器，无法导出带声音的视频')
  }
  if (containerPreference === 'mp4') {
    const mp4 = await chooseVideoStudioEncoding(output, needsAudio, probe, preference)
    return { container: 'mp4', ...mp4 }
  }
  const mp4 = await chooseVideoStudioEncoding(output, needsAudio, probe, preference)
  const missingH264 = mp4.video !== 'avc'
  const missingAac = needsAudio && mp4.audio !== 'aac'
  if (missingH264 || (preference.preferWebmWithoutAac && missingAac)) {
    const webm = await tryChooseWebmEncoding(output, needsAudio, probe, preference)
    if (webm) return webm
  }
  return { container: 'mp4', ...mp4 }
}
