import type { CompositionCaption } from './composition-plan'

/** A bound source has no URL, path, asset key or reference to the host. */
export interface CompositionSource {
  kind: 'video' | 'audio'
  getSize(): Promise<number>
  read(start: number, end: number): Promise<Uint8Array>
}

export interface CompositionMetadata {
  /** Presentation seconds on the primary track. */
  duration: number
  /** Audio may start later or end earlier than the picture. Same clock as DecodedPcm. */
  audio?: { start: number; end: number }
}

export interface CompositionFormat {
  width: number
  height: number
  fps: number
  hasAudio: boolean
  sampleRate: number
}

export interface DecodedPcm {
  /** Relative to the first video frame, or to the first audio sample for audio-only inputs. */
  time: number
  sampleRate: number
  channels: number
  data: Float32Array
}

export interface CompositionEncoder {
  /** Capture the canvas supplied at start, respecting backpressure. */
  video(time: number, duration: number): Promise<void>
  audio(time: number, stereo: Float32Array): Promise<void>
  /** Finalize the MP4 container and return the high-water mark of successful positioned writes. */
  finalize(): Promise<number>
  cancel(): Promise<void>
}

export interface CompositionEncoding {
  video: 'avc' | 'vp9' | 'av1'
  audio: 'aac' | 'opus' | null
}

export type StartComposition = (
  canvas: OffscreenCanvas,
  write: (position: number, bytes: Uint8Array) => Promise<void>,
) => Promise<CompositionEncoder>

/** Resolved by the desktop build only. No installation, runtime registration or privileged IPC. */
export interface TimelineCodecs {
  inspect(source: CompositionSource, needSound: boolean): Promise<CompositionMetadata>
  /** One rotated, contained picture per time. Valid until the next request. */
  frames(source: CompositionSource, format: CompositionFormat, times: Iterable<number>): AsyncIterable<CanvasImageSource | null>
  samples(source: CompositionSource, start: number, end: number): AsyncIterable<DecodedPcm>
  /** Measure before opening a session. Reject overflow instead of omitting lines. */
  caption(context: OffscreenCanvasRenderingContext2D, cue: CompositionCaption): () => void
  /** Probe actual codecs. Only MP4, with an audio encoder whenever requested. */
  prepare(format: CompositionFormat): Promise<{ encoding: CompositionEncoding; start: StartComposition }>
}

export type LoadTimelineCodecs = () => Promise<TimelineCodecs>
