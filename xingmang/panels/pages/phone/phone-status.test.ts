import { describe, expect, it } from 'vitest'
import type { RemoteControlChannelSnapshot } from '../../../core/remote-control-contract'
import { phoneSample, samplePerson } from '../../fixtures/phone'
import { describeChannel, newerSnapshot, remainingText, resolvePairingView } from './phone-status'

const now = Date.parse('2026-12-26T12:00:00.000Z')
const pairing = { code: '012345', expiresAt: '2026-12-26T12:01:05.000Z' }

function channel(change: Partial<RemoteControlChannelSnapshot>): RemoteControlChannelSnapshot {
  return { channel: 'feishu', state: 'connected', customerMessage: null, boundPerson: null, pairing: null, pairingLocked: false, ...change }
}

describe('describeChannel', () => {
  it('gives every state that needs the customer a button', () => {
    const labels = (['not-connected', 'off', 'pairing', 'needs-login', 'failed'] as const).map((state) => describeChannel(channel({ state })).action?.label)
    expect(labels).toEqual(['连接', '开启', '继续配对', '重新登录', '重新连接'])
    for (const state of ['connecting', 'connected', 'reconnecting'] as const) expect(describeChannel(channel({ state })).action).toBeNull()
  })

  it('shows the reason given by the main process', () => {
    expect(describeChannel(channel({ state: 'failed', customerMessage: '该应用正在另一台电脑上使用' })).detail).toBe('该应用正在另一台电脑上使用')
  })
})

describe('newerSnapshot', () => {
  it('ignores a snapshot older than the one on screen', () => {
    const newer = { ...phoneSample, revision: 5 }
    expect(newerSnapshot(newer, { ...phoneSample, revision: 4 })).toBe(newer)
    expect(newerSnapshot(null, phoneSample)).toBe(phoneSample)
  })
})

describe('remainingText', () => {
  it('counts down and treats a passed or unreadable time as over', () => {
    expect(remainingText(pairing.expiresAt, now)).toBe('1:05')
    expect(remainingText(pairing.expiresAt, now + 65_000)).toBeNull()
    expect(remainingText('?', now)).toBeNull()
  })
})

describe('resolvePairingView', () => {
  it('shows the code until it runs out or is locked', () => {
    expect(resolvePairingView(channel({ state: 'pairing', pairing }), null, now)).toBe('code')
    expect(resolvePairingView(channel({ state: 'pairing', pairing }), null, now + 70_000)).toBe('expired')
    expect(resolvePairingView(channel({ state: 'pairing', pairingLocked: true }), null, now)).toBe('locked')
  })

  it('does not take the old phone for the new one while replacing it', () => {
    const replacing = channel({ boundPerson: samplePerson, pairing })
    expect(resolvePairingView(replacing, samplePerson.boundAt, now)).toBe('code')
    expect(resolvePairingView({ ...replacing, pairing: null, boundPerson: { ...samplePerson, boundAt: '2026-12-26T12:00:00.000Z' } }, samplePerson.boundAt, now)).toBe('bound')
  })
})
