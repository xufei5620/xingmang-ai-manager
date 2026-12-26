import { describe, expect, it, vi } from 'vitest'
import { createMicrophoneAccess, describesMicrophoneUse, type MicrophoneAccessParts } from './microphone-access'

function access(platform: MicrophoneAccessParts['platform'], status: ReturnType<MicrophoneAccessParts['mediaStatus']>) {
  const parts = { platform, mediaStatus: () => status, askSystem: vi.fn(async () => true), openAddress: vi.fn(async () => undefined) }
  return { parts, microphone: createMicrophoneAccess(parts) }
}

describe('microphone access', () => {
  it.each([
    ['windows', 'granted', 'allowed'], ['windows', 'denied', 'denied'], ['windows', 'unknown', 'allowed'], ['windows', 'not-determined', 'allowed'],
    ['macos', 'not-determined', 'ask'], ['macos', 'unknown', 'ask'], ['macos', 'granted', 'allowed'], ['macos', 'denied', 'denied'], ['macos', 'restricted', 'denied'],
    ['linux', 'denied', 'allowed'],
  ] as const)('reads %s %s as %s', (platform, status, expected) => {
    expect(access(platform, status).microphone.permission()).toBe(expected)
  })

  it.each([
    ['windows', 'ms-settings:privacy-microphone'],
    ['macos', 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'],
  ] as const)('opens the fixed %s settings page', async (platform, address) => {
    const { parts, microphone } = access(platform, 'denied')
    await expect(microphone.openSettings()).resolves.toBe(true)
    expect(parts.openAddress).toHaveBeenCalledWith(address)
    parts.openAddress.mockRejectedValueOnce(new Error('no handler'))
    await expect(microphone.openSettings()).resolves.toBe(false)
  })

  it('has no page to open on Linux', async () => {
    const { parts, microphone } = access('linux', 'granted')
    await expect(microphone.openSettings()).resolves.toBe(false)
    expect(parts.openAddress).not.toHaveBeenCalled()
  })

  it('notices a Mac package without a microphone description', () => {
    expect(describesMicrophoneUse('<key>NSMicrophoneUsageDescription</key><string>语音输入</string>')).toBe(true)
    expect(describesMicrophoneUse('<key>NSCameraUsageDescription</key>')).toBe(false)
  })
})
