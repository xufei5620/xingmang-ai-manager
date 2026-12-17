import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { canvasAssetIsPreviewable, downsampleWaveform, formatMediaTime, isCanvasImagePreviewUrl, isLocalCanvasAssetUrl, isOfficialAssetImagePath, safeImageSource, waveformAreaPath } from './MediaPreview'

describe('canvas media preview protocol', () => {
  it('accepts owned image, video, and audio asset URLs', () => {
    const assetId = 'a'.repeat(43)
    expect(isLocalCanvasAssetUrl(`xingmang-asset://image/${assetId}`)).toBe(true)
    expect(isLocalCanvasAssetUrl(`xingmang-asset://video/${assetId}`)).toBe(true)
    expect(isLocalCanvasAssetUrl(`xingmang-asset://audio/${assetId}`)).toBe(true)
  })

  it('can require the URL media kind to match the renderer', () => {
    const assetId = 'a'.repeat(43)
    expect(isLocalCanvasAssetUrl(`xingmang-asset://image/${assetId}`, 'image')).toBe(true)
    expect(isLocalCanvasAssetUrl(`xingmang-asset://image/${assetId}`, 'video')).toBe(false)
    expect(isLocalCanvasAssetUrl(`xingmang-asset://audio/${assetId}`, 'audio')).toBe(true)
  })

  it('rejects remote URLs, filesystem paths, and malformed asset identifiers', () => {
    expect(isLocalCanvasAssetUrl('https://example.com/video.mp4')).toBe(false)
    expect(isLocalCanvasAssetUrl('C:\\Users\\speaker\\video.mp4')).toBe(false)
    expect(isLocalCanvasAssetUrl('xingmang-asset://video/short-id')).toBe(false)
    expect(isLocalCanvasAssetUrl('xingmang-asset://image/' + 'a'.repeat(42))).toBe(false)
    expect(isLocalCanvasAssetUrl('xingmang-asset://image/' + 'a'.repeat(44))).toBe(false)
  })

  it('treats a derived thumbnail URL as a paintable image still', () => {
    const assetId = 'b'.repeat(43)
    expect(isCanvasImagePreviewUrl(`xingmang-asset://thumb/v1/image/${assetId}`)).toBe(true)
    expect(isCanvasImagePreviewUrl(`xingmang-asset://image/${assetId}`)).toBe(true)
    expect(isCanvasImagePreviewUrl(`xingmang-asset://video/${assetId}`)).toBe(false)
    expect(canvasAssetIsPreviewable({
      mediaType: 'image',
      localUrl: `xingmang-asset://image/${assetId}`,
      thumbnailUrl: `xingmang-asset://thumb/v1/image/${assetId}`,
    })).toBe(true)
    expect(canvasAssetIsPreviewable({
      mediaType: 'video',
      localUrl: `xingmang-asset://video/${assetId}`,
      thumbnailUrl: `xingmang-asset://thumb/v1/video/${assetId}`,
    })).toBe(true)
    expect(canvasAssetIsPreviewable({
      mediaType: 'image',
      localUrl: '',
      thumbnailUrl: `xingmang-asset://video/${assetId}`,
    })).toBe(false)
  })
})

describe('safe image source', () => {
  const thumbnail = `xingmang-asset://thumb/v1/image/${'c'.repeat(43)}`
  const original = `xingmang-asset://image/${'c'.repeat(43)}`

  it('falls back from the thumbnail to the original', () => {
    expect(safeImageSource(thumbnail, original, [])).toBe(thumbnail)
    expect(safeImageSource(thumbnail, original, [thumbnail])).toBe(original)
  })

  it('stops on the placeholder once both addresses failed instead of retrying the thumbnail', () => {
    // Replays the error events the way SafeImage records them: each failure is added, none is forgotten.
    const failed: string[] = []
    const shown: (string | undefined)[] = []
    for (let event = 0; event < 4; event += 1) {
      const active = safeImageSource(thumbnail, original, failed)
      shown.push(active)
      if (active) failed.push(active)
    }
    expect(shown).toEqual([thumbnail, original, undefined, undefined])
  })

  it('ignores a fallback that is not a previewable image or repeats the primary', () => {
    expect(safeImageSource(thumbnail, 'https://example.com/a.png', [thumbnail])).toBeUndefined()
    expect(safeImageSource(original, original, [original])).toBeUndefined()
    expect(safeImageSource('', original, [])).toBe(original)
  })

  it('allows validated official asset paths only when explicitly opted in', () => {
    const official = '/official-assets/v1/original-one.png'
    expect(isOfficialAssetImagePath(official)).toBe(true)
    expect(isOfficialAssetImagePath('/official-assets/v1/../secret.png')).toBe(false)
    expect(isOfficialAssetImagePath('https://example.com/official-assets/v1/a.png')).toBe(false)
    expect(isOfficialAssetImagePath('/official-assets/v1/bad.svg')).toBe(false)
    expect(safeImageSource(official, undefined, [])).toBeUndefined()
    expect(safeImageSource(official, undefined, [], { allowOfficialAssetPath: true })).toBe(official)
    expect(safeImageSource(official, undefined, [official], { allowOfficialAssetPath: true })).toBeUndefined()
    expect(safeImageSource('https://example.com/a.png', undefined, [], { allowOfficialAssetPath: true })).toBeUndefined()
  })

  it('uses SafeImage instead of raw img tags in WorkflowNodes and OfficialAssetBrowser', () => {
    const workflowNodes = readFileSync(new URL('../nodes/WorkflowNodes.tsx', import.meta.url), 'utf8')
    const officialBrowser = readFileSync(new URL('./OfficialAssetBrowser.tsx', import.meta.url), 'utf8')
    expect(workflowNodes).not.toMatch(/<img\b/)
    expect(officialBrowser).not.toMatch(/<img\b/)
    expect(officialBrowser).toContain('<SafeImage')
  })
})

describe('audio waveform preview', () => {
  it('downsamples decoded audio amplitudes and normalizes the strongest bucket', () => {
    const channel = Float32Array.from([0, 0.25, -0.5, 0.1, 0.2, -1, 0.4, 0])
    const peaks = downsampleWaveform({
      numberOfChannels: 1,
      length: channel.length,
      duration: 1,
      getChannelData: () => channel,
    }, 8)

    expect(peaks).toHaveLength(8)
    expect(peaks[5]).toBe(1)
    expect(peaks[2]).toBe(0.5)
    expect(peaks.every((peak) => peak >= 0 && peak <= 1)).toBe(true)
  })

  it('keeps waveform work bounded and formats media time defensively', () => {
    const silent = new Float32Array(400)
    expect(downsampleWaveform({ numberOfChannels: 1, length: silent.length, getChannelData: () => silent }, 1)).toHaveLength(8)
    expect(downsampleWaveform({ numberOfChannels: 1, length: silent.length, getChannelData: () => silent }, 999)).toHaveLength(128)
    expect(formatMediaTime(65.9)).toBe('1:05')
    expect(formatMediaTime(Number.NaN)).toBe('0:00')
  })

  it('builds one continuous filled waveform path', () => {
    const path = waveformAreaPath([0, 0.5, 1], 100, 30)
    expect(path).toBe('M 0 29 L 0.00 27.50 L 50.00 15.50 L 100.00 2.00 L 100 29 Z')
    expect(path.match(/ L /g)).toHaveLength(4)
  })
})
