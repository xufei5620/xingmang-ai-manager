import { describe, expect, it } from 'vitest'
import type { XingmangUiBridgeApi } from '../bridge'
import { readCrashAddress, readRecoveryInfo } from './HostCrashPage'

function bridgeWith(getInfo: () => Promise<unknown>): XingmangUiBridgeApi {
  return { recovery: { getInfo } } as unknown as XingmangUiBridgeApi
}

describe('host crash page', () => {
  it('takes only explicitly enabled display preferences before recovery starts', () => {
    expect(readCrashAddress('?hc=1&largeText=1&reducedMotion=1')).toMatchObject({
      highContrast: true, largeText: true, reducedMotion: true,
    })
    expect(readCrashAddress('?largeText=yes&hc=0&reducedMotion=false')).toMatchObject({
      highContrast: false, largeText: false, reducedMotion: false,
    })
  })

  it('reads everything it needs to draw from its own address', () => {
    expect(readCrashAddress('?theme=dark&platform=macos&again=1&classic=1')).toEqual({ platform: 'macos', theme: 'dark', failedAgain: true, canReturnToClassic: true, largeText: false, highContrast: false, reducedMotion: false })
  })

  it('falls back to safe values when the address is damaged', () => {
    expect(readCrashAddress('?theme=pink&platform=beos&again=yes')).toEqual({ platform: 'windows', theme: undefined, failedAgain: false, canReturnToClassic: false, largeText: false, highContrast: false, reducedMotion: false })
  })

  it('still draws when the main process never answers, answers with an error, or is not there', async () => {
    expect(await readRecoveryInfo(bridgeWith(() => new Promise(() => {})), (done) => done())).toEqual({})
    expect(await readRecoveryInfo(bridgeWith(async () => ({ ok: false, error: { code: 'UNAVAILABLE' } })), () => {})).toEqual({})
    expect(await readRecoveryInfo(undefined, () => {})).toEqual({})
  })

  it('passes on the support code and how many tasks are running', async () => {
    const data = { runningTasks: 1, supportQrUrl: 'data:image/png;base64,AA' }
    expect(await readRecoveryInfo(bridgeWith(async () => ({ ok: true, data })), () => {})).toEqual(data)
  })
})
