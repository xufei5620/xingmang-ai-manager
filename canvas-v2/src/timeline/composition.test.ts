import { describe, expect, it } from 'vitest'
import { createTimelineStore } from './timeline-store'
import type { PersistedTimelineClip, PersistedWorkflowSequence } from '../model'
import { createCompositionMixer, type AudioLayer } from './composition-audio'
import { buildCompositionPlan, frameSourceTimes } from './composition-plan'

const red = 'A'.repeat(43), blue = 'B'.repeat(43), music = 'M'.repeat(43)

function project(): PersistedWorkflowSequence {
  return {
    id: 's', name: '剪辑', aspectRatio: '16:9', fps: 24,
    clips: [
      { id: 'one', label: '红', assetId: red, mediaKind: 'video', startSeconds: 0, durationSeconds: 1,
        trimInSeconds: 0.5, trimOutSeconds: 1.5, sourceDurationSeconds: 2, gain: 0.35 },
      { id: 'two', label: '蓝', assetId: blue, mediaKind: 'video', startSeconds: 1, durationSeconds: 3,
        trimInSeconds: 0, trimOutSeconds: 3, muted: true },
    ],
    subtitles: [{ id: 'cap', text: '镜头', startSeconds: 0.25, durationSeconds: 0.5, position: 'top', size: 'lg' }],
    audioClips: [{ id: 'music', label: '音乐', track: 'a2-music', assetId: music, startSeconds: 0, durationSeconds: 4, gain: 0.6, fadeOutSeconds: 0.5 }],
  }
}

describe('timeline composition plan', () => {
  it('maps sorted absolute bounds and source in-points without changing the draft', () => {
    const seq = project()
    seq.clips.reverse()
    const original = structuredClone(seq)
    const p = buildCompositionPlan(seq, 720)
    expect(seq).toEqual(original)
    expect(p).toMatchObject({ width: 1280, height: 720, fps: 24, frameCount: 96, sampleCount: 192000 })
    expect(p.shots).toMatchObject([
      { first: 0, end: 24, gain: 0.35, assetId: red }, { first: 24, end: 96, gain: 0, assetId: blue },
    ])
    expect(p.captions[0]).toMatchObject({ first: 6, end: 18, position: 'top', size: 'lg' })
    expect(p.sounds[0]).toMatchObject({ first: 0, end: 192000, gain: 0.6, fade: 24000 })
    const times = [...frameSourceTimes(p.shots[0], p.fps)]
    expect(times).toHaveLength(24)
    expect(times[0]).toBe(0.5)
    expect(times[23]).toBeCloseTo(1.5 - 1 / 24)
  })


  it('uses the unrounded end of the final slot even just before a half-frame boundary', () => {
    const seq = project()
    delete seq.audioClips
    seq.clips[1].durationSeconds = 3.06249
    const plan = buildCompositionPlan(seq, 720)
    expect(plan.frameCount).toBe(97)
    expect(plan.frameCount).toBe(plan.shots.at(-1)?.end)
  })

  it('records only confirmed output metadata without hiding an undo or keeping a stale attachment', () => {
    const store = createTimelineStore()
    const token = {}
    store.appendSequence(project(), () => token)
    store.setSequenceExportedAsset('s', blue)
    expect(store.linkedInsertion('undo')).toBe(token)
    expect(store.getSnapshot().historyDepth).toBe(1)
    store.updateClipAudio('one', { muted: true })
    expect(store.getSnapshot().activeSequence?.exportedAssetId).toBeUndefined()
    store.undo()
    expect(store.getSnapshot().activeSequence?.exportedAssetId).toBe(blue)
    store.updateSequenceFormat('s', { fps: 60 })
    expect(store.toPersisted().sequences?.[0].exportedAssetId).toBeUndefined()
  })

  it('quantizes absolute edges once, including NTSC rates, gaps, overlays and a short held frame', () => {
    const seq = project()
    seq.fps = 29.97
    seq.aspectRatio = '9:16'
    Object.assign(seq.clips[0], { startSeconds: 0.11, durationSeconds: 0.45, trimOutSeconds: 0.8, linkMode: 'slot-preserving' })
    Object.assign(seq.clips[1], { startSeconds: 0.56, durationSeconds: 3 })
    Object.assign(seq.audioClips![0], { startSeconds: 0.2, durationSeconds: 3.36, trimInSeconds: 0.7 })
    seq.subtitles![0].startSeconds = 3.6
    const p = buildCompositionPlan(seq, 1080)
    expect(p).toMatchObject({ width: 1080, height: 1920, fps: 29.97, frameCount: 123 })
    expect(p.sampleCount).toBe(Math.round(123 * 48000 / 29.97))
    expect(p.shots[0].end).toBe(p.shots[1].first)
    expect(p.shots[0].end).toBe(Math.round(0.56 * 29.97))
    const times = [...frameSourceTimes(p.shots[0], p.fps)]
    expect(times.length).toBeLessThan(p.shots[0].end - p.shots[0].first)
    expect(times.at(-1)).toBeLessThan(0.8)
    expect(p.sounds[0]).toMatchObject({ first: 9600, trimIn: 0.7 })
  })

  it.each<[string, Partial<PersistedTimelineClip>, RegExp]>([
    ['image', { mediaKind: 'image' }, /图片/],
    ['missing', { assetId: undefined }, /第 1 个镜头.*已有/],
    ['path', { assetId: 'bad-id' }, /素材/],
    ['pending', { unconfirmed: true }, /确认/],
    ['zero frames', { durationSeconds: 0.001 }, /一帧/],
    ['dissolve', { transitionOut: { kind: 'dissolve', durationSeconds: 0.25 } }, /叠化/],
    ['impossible fade', { transitionOut: { kind: 'fade-black', durationSeconds: 4 } }, /淡出/],
    ['overlap', { durationSeconds: 1.1 }, /重叠/],
    ['unknown speed', { ...{ speed: 2 }, gain: 1 }, /变速/],
  ])('identifies %s before touching media', (_name, patch, message) => {
    const seq = project()
    Object.assign(seq.clips[0], patch)
    expect(() => buildCompositionPlan(seq, 720)).toThrow(message)
  })

  it('does not drop sound, colliding captions or an oversized tail silently', () => {
    const seq = project()
    delete seq.audioClips![0].assetId
    expect(() => buildCompositionPlan(seq, 720)).toThrow(/音乐.*素材/)
    seq.audioClips![0].muted = true
    expect(buildCompositionPlan(seq, 720).sounds).toHaveLength(0)
    seq.subtitles!.push({ ...seq.subtitles![0], id: 'same-position' })
    expect(() => buildCompositionPlan(seq, 720)).toThrow(/字幕.*重叠/)
    seq.subtitles![1].startSeconds = 600
    expect(() => buildCompositionPlan(seq, 720)).toThrow(/600/)
  })
})

describe('timeline sample mixing', () => {
  function layer(options: Partial<AudioLayer> = {}): AudioLayer {
    return {
      first: 480, end: 2400, label: '音乐', gain: 0.5, fade: 480, trimIn: 1,
      async *samples() {
        for (let i = 0; i < 2; i++) yield {
          time: 1 + i * 0.02, channels: 1, sampleRate: 44100, data: new Float32Array(882).fill(0.6),
        }
      },
      ...options,
    }
  }
  it('uses source timestamps across packet and frame boundaries, mixes stereo, and fades at the selected end', async () => {
    const mixer = createCompositionMixer([layer(), layer({ first: 960, trimIn: 1, gain: 1, end: 2160, fade: 0,
      async *samples() {
        const data = new Float32Array(2400)
        for (let i = 0; i < 1200; i++) data[i * 2] = -0.4
        yield { time: 1, channels: 2, sampleRate: 48000, data }
      },
    })], new AbortController().signal)
    const a = await mixer.read(0, 1441)
    expect(a[479 * 2]).toBe(0)
    expect(a[900 * 2]).toBeCloseTo(0.3)
    expect(a[1440 * 2]).toBeCloseTo(-0.1)
    expect(a[1440 * 2 + 1]).toBeCloseTo(0.3)
    const b = await mixer.read(1441, 2800)
    expect(b[0]).toBeCloseTo(-0.1)
    expect(b[2 * (2160 - 1441)]).toBeCloseTo(0.15, 2)
    expect(b[2 * (2399 - 1441)]).toBe(0)
    expect(b.at(-1)).toBe(0)
    await mixer.close()
  })

  it('rejects a decoder that quietly stops returning audio midway', async () => {
    const mixer = createCompositionMixer([layer({
      end: 48_480,
      async *samples() {
        yield { time: 1, sampleRate: 48000, channels: 1, data: new Float32Array(12000) }
      },
    })], new AbortController().signal)
    await expect(mixer.read(0, 48_480)).rejects.toThrow(/声音提前中断/)
    await mixer.close()
  })

  it('limits hot peaks, rejects empty or invalid PCM and releases pending audio on abort', async () => {
    const abort = new AbortController()
    const mixer = createCompositionMixer([layer({ gain: 2 }), layer({ gain: 2 })], abort.signal)
    const loud = await mixer.read(0, 1000)
    expect(loud[1800]).toBeGreaterThan(0.9)
    expect(loud[1800]).toBeLessThan(1)
    abort.abort()
    await expect(mixer.read(1000, 2000)).rejects.toThrow()
    await mixer.close()
    for (const sample of [null, Number.NaN]) {
      const failed = createCompositionMixer([layer({
        async *samples() {
          if (sample !== null) yield { time: 1, sampleRate: 48000, channels: 1, data: new Float32Array(1920).fill(sample) }
        },
      })], new AbortController().signal)
      await expect(failed.read(0, 2400)).rejects.toThrow(/声音|音频/)
      await failed.close()
    }
  })
})
