import { describe, expect, it, vi } from 'vitest'
import { createAiAssetChangeNotifier, sanitizeAiAssetsChangedEvent } from './ai-asset-change-notifier'
import { ipcEventChannels } from './ipc-contract'

const validAssetId = 'A'.repeat(43)

describe('sanitizeAiAssetsChangedEvent', () => {
  it('keeps only the sanitized whitelisted fields and drops any extra paths or credentials', () => {
    const poisoned = {
      mediaType: 'video',
      reason: 'created',
      assetId: validAssetId,
      filePath: 'C:\\Users\\secret\\clip.mp4',
      apiKey: 'sk-secret',
      userId: 7,
    }
    expect(sanitizeAiAssetsChangedEvent(poisoned)).toEqual({
      mediaType: 'video',
      reason: 'created',
      assetId: validAssetId,
    })
  })

  it('drops malformed assetId values while preserving valid event envelopes', () => {
    for (const badId of ['', '../etc/passwd', 'short', `${validAssetId}extra`, `${validAssetId.slice(0, 42)}/`]) {
      expect(sanitizeAiAssetsChangedEvent({ mediaType: 'image', reason: 'deleted', assetId: badId })).toEqual({
        mediaType: 'image',
        reason: 'deleted',
      })
    }
  })

  it('returns null for invalid payloads, media types, or reasons', () => {
    for (const invalid of [
      null,
      undefined,
      'image',
      { mediaType: 'pdf', reason: 'created' },
      { mediaType: 'image', reason: 'hacked' },
      { mediaType: 'all' },
    ]) {
      expect(sanitizeAiAssetsChangedEvent(invalid)).toBeNull()
    }
  })
})

describe('createAiAssetChangeNotifier', () => {
  it('broadcasts sanitized events to live targets, skips destroyed ones, deduplicates webContents, and swallows send failures', () => {
    const liveSend = vi.fn()
    const failingSend = vi.fn(() => { throw new Error('window closing') })
    const destroyedSend = vi.fn()
    const liveContents = { isDestroyed: () => false, send: liveSend }
    const failingContents = { isDestroyed: () => false, send: failingSend }
    const destroyedContents = { isDestroyed: () => true, send: destroyedSend }

    const notifier = createAiAssetChangeNotifier({
      targets: () => [
        null,
        undefined,
        { isDestroyed: () => true, webContents: liveContents },
        { isDestroyed: () => false, webContents: destroyedContents },
        { isDestroyed: () => false, webContents: liveContents },
        { isDestroyed: () => false, webContents: liveContents },
        { isDestroyed: () => false, webContents: failingContents },
      ],
    })

    expect(() => notifier.notify({
      mediaType: 'image',
      reason: 'imported',
      assetId: validAssetId,
    })).not.toThrow()

    expect(liveSend).toHaveBeenCalledTimes(1)
    expect(liveSend).toHaveBeenCalledWith(ipcEventChannels.onAiAssetsChanged, {
      mediaType: 'image',
      reason: 'imported',
      assetId: validAssetId,
    })
    expect(failingSend).toHaveBeenCalledTimes(1)
    expect(destroyedSend).not.toHaveBeenCalled()

    // Invalid events never send anything.
    liveSend.mockClear()
    notifier.notify({ mediaType: 'unknown' as never, reason: 'created' })
    expect(liveSend).not.toHaveBeenCalled()
  })
})
