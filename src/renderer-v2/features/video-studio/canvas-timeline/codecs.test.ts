import { afterEach, describe, expect, it, vi } from 'vitest'
import { mediabunnyEncodeProbe } from '../compose'
import { loadTimelineCodecs } from './load'

const format = { width: 1280, height: 720, fps: 24, sampleRate: 48000, hasAudio: true }

describe('desktop timeline MP4 encoding', () => {
  afterEach(() => vi.restoreAllMocks())

  it.each([
    [true, 'aac', ['aac']],
    [false, 'opus', ['aac', 'opus']],
  ] as const)('uses the workbench preference, AAC available = %s', async (available, expected, probes) => {
    const video = vi.spyOn(mediabunnyEncodeProbe, 'video').mockResolvedValue(true)
    const audio = vi.spyOn(mediabunnyEncodeProbe, 'audio').mockImplementation(async codec => available || codec === 'opus')
    const codecs = await loadTimelineCodecs()
    const { encoding } = await codecs.prepare(format)
    expect(encoding).toEqual({ video: 'avc', audio: expected })
    expect(video).toHaveBeenCalledWith('avc', { width: 1280, height: 720, frameRate: 24 })
    expect(audio.mock.calls.map(([codec]) => codec)).toEqual(probes)
    expect(audio).toHaveBeenCalledWith(expected, { sampleRate: 48000, numberOfChannels: 2 })
  })

  it('rejects missing encoders before opening a writer and only omits explicitly silent audio', async () => {
    const video = vi.spyOn(mediabunnyEncodeProbe, 'video').mockImplementation(async codec => codec === 'vp9')
    const audio = vi.spyOn(mediabunnyEncodeProbe, 'audio').mockResolvedValue(false)
    const codecs = await loadTimelineCodecs()
    const silent = await codecs.prepare({ ...format, hasAudio: false })
    expect(silent.encoding).toEqual({ video: 'vp9', audio: null })
    expect(audio).not.toHaveBeenCalled()
    await expect(codecs.prepare(format)).rejects.toThrow('音频编码器')
    video.mockResolvedValue(false)
    await expect(codecs.prepare(format)).rejects.toThrow('视频编码器')
  })
})
