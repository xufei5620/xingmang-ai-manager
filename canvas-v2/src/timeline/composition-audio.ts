import type { DecodedPcm } from './composition-codecs'
import { compositionSampleRate as rate, type CompositionSound } from './composition-plan'

export type AudioLayer = Omit<CompositionSound, 'assetId'> & {
  samples(): AsyncIterable<DecodedPcm>
}

const edge = Math.round(rate * 0.005)

function mixPacket(target: Float32Array, start: number, layer: AudioLayer, packet: DecodedPcm, first: number, end: number) {
  const { data, channels, sampleRate } = packet
  const frames = data.length / channels
  for (let i = first; i < end; i++) {
    const time = layer.trimIn + (i - layer.first) / rate
    const at = Math.max(0, Math.min(frames - 1, (time - packet.time) * sampleRate))
    const lower = Math.floor(at)
    const upper = Math.min(lower + 1, frames - 1)
    // A short ramp at both edit boundaries prevents a hard cut through a waveform.
    const level = layer.gain * Math.min(1, (i - layer.first) / edge, (layer.end - i - 1) / Math.max(edge, layer.fade))
    for (let ch = 0; ch < 2; ch++) {
      const channel = channels === 1 ? 0 : ch
      const a = data[lower * channels + channel]
      const b = data[upper * channels + channel]
      target[(i - start) * 2 + ch] += (a + (b - a) * (at - lower)) * level
    }
  }
}

function createLayerCursor(layer: AudioLayer) {
  let iterator: AsyncIterator<DecodedPcm> | undefined
  let packet: DecodedPcm | undefined
  let done = false
  let through = layer.first

  async function close() {
    const active = iterator
    iterator = undefined
    packet = undefined
    done = true
    await active?.return?.()
  }

  async function mix(stereo: Float32Array, start: number, end: number, signal: AbortSignal) {
    if (layer.end <= start || layer.first >= end) return
    const until = Math.min(end, layer.end)
    while (!done && through < until) {
      signal.throwIfAborted()
      if (!packet) {
        iterator ??= layer.samples()[Symbol.asyncIterator]()
        const result = await iterator.next()
        signal.throwIfAborted()
        if (result.done) { done = true; break }
        packet = result.value
      }
      const { data, channels, time, sampleRate } = packet
      if (!Number.isFinite(time) || !Number.isFinite(sampleRate) || sampleRate <= 0 ||
        (channels !== 1 && channels !== 2) || !data.length || data.length % channels !== 0) {
        throw new Error(`${layer.label}的声音无法读取`)
      }
      // Anchor each decoded packet to its timestamp, not the rounded length of the previous one.
      const origin = (time - layer.trimIn) * rate + layer.first
      const left = Math.max(start, through, Math.round(origin))
      const right = Math.round(origin + data.length / channels * rate / sampleRate)
      if (left >= until) break
      if (left < right) {
        through = Math.min(until, right)
        mixPacket(stereo, start, layer, packet, left, through)
      }
      if (right <= until) packet = undefined
    }
    if (end >= layer.end) {
      await close()
      if (through === layer.first) throw new Error(`${layer.label}读不到声音，请检查裁切或将该段静音`)
      // Allow a final codec packet of padding, never synthesize a missing tail.
      if (layer.end - through > rate * 0.035) throw new Error(`${layer.label}的声音提前中断，请检查素材`)
    }
  }

  return { mix, close }
}

/** One output block plus at most one current packet per active layer. */
export function createCompositionMixer(layers: AudioLayer[], signal: AbortSignal) {
  const cursors = layers.map(createLayerCursor)
  return {
    async read(first: number, end: number) {
      signal.throwIfAborted()
      const stereo = new Float32Array((end - first) * 2)
      for (const cursor of cursors) await cursor.mix(stereo, first, end, signal)
      for (let i = 0; i < stereo.length; i++) {
        const value = stereo[i]
        if (!Number.isFinite(value)) throw new Error('音频采样异常，已停止导出')
        // Retain unity gain for ordinary levels, leave headroom when tracks sum above it.
        if (Math.abs(value) > 0.88) stereo[i] = Math.sign(value) * (0.88 + 0.1 * Math.tanh((Math.abs(value) - 0.88) / 0.1))
      }
      return stereo
    },
    async close() {
      await Promise.allSettled(cursors.map((cursor) => cursor.close()))
    },
  }
}
