import { describe, expect, it } from 'vitest'
import type { UiDomainMethodDefinition } from './define'
import { remoteControlDomain } from './remote-control'

const { methods } = remoteControlDomain

const valid = {
  startScan: { channel: 'weixin' },
  submitScanCode: { scanId: 'scan-1', code: '12' },
  cancelScan: { scanId: 'scan-1' },
  connectFeishuManually: { appId: 'cli_sample1234', appSecret: 'SampleSecret123456' },
  setEnabled: { channel: 'feishu', enabled: true },
  startPairing: { channel: 'feishu' },
  cancelPairing: { channel: 'feishu' },
  disconnect: { channel: 'feishu' },
  reconnect: { channel: 'weixin' },
  updatePreferences: { viewOnly: true },
} as const satisfies Partial<Record<keyof typeof methods, object>>

function parse(name: string, value: unknown): unknown {
  const { input } = (methods as Readonly<Record<string, UiDomainMethodDefinition>>)[name]
  if (typeof input !== 'function') throw new Error('不收参数')
  return input(value)
}

describe('remote control domain', () => {
  it('takes a parameter everywhere except where none is needed', () => {
    const withoutInput = Object.entries(methods).filter(([, { input }]) => input === 'none').map(([name]) => name)
    expect(withoutInput).toEqual(['getSnapshot', 'openFeishuConsole'])
    expect(Object.keys(methods).filter((name) => !withoutInput.includes(name)).sort()).toEqual(Object.keys(valid).sort())
  })

  it.each(Object.entries(valid))('%s accepts exactly its own fields', (name, value) => {
    expect(parse(name, value)).toEqual(value)
    expect(() => parse(name, { ...value, folder: 'C:\\' })).toThrow('未知字段')
    for (const field of Object.keys(value)) {
      const { [field]: _missing, ...rest } = value as Record<string, unknown>
      expect(() => parse(name, rest), field).toThrow()
      expect(() => parse(name, { ...value, [field]: {} }), field).toThrow()
    }
    for (const wrong of [undefined, null, 'feishu', [], [value]]) expect(() => parse(name, wrong)).toThrow()
  })

  it('accepts only the two channels', () => {
    for (const channel of ['wecom', '__proto__', 'Feishu', '']) expect(() => parse('disconnect', { channel })).toThrow()
  })

  it('accepts a bounded task confirmation only when switching a phone channel off', () => {
    const off = { channel: 'weixin', enabled: false }
    const confirmed = { ...off, confirmedTaskId: '_task-1' }
    expect(parse('setEnabled', off)).toEqual(off)
    expect(parse('setEnabled', confirmed)).toEqual(confirmed)
    expect(() => parse('setEnabled', { ...confirmed, enabled: true })).toThrow()
    for (const confirmedTaskId of [true, {}, null, '', 'a\nb', 'x'.repeat(129)]) {
      expect(() => parse('setEnabled', { ...off, confirmedTaskId })).toThrow()
    }
  })

  it('needs at least one preference, and only booleans', () => {
    expect(() => parse('updatePreferences', {})).toThrow()
    expect(() => parse('updatePreferences', { viewOnly: 'true' })).toThrow()
    expect(parse('updatePreferences', { notifyOnRequest: false, notifyOnComplete: true, viewOnly: false, autoStart: true }))
      .toEqual({ notifyOnRequest: false, notifyOnComplete: true, viewOnly: false, autoStart: true })
  })

  it('never logs what goes with a secret, and always needs a sign-in', () => {
    expect(methods.connectFeishuManually.log).toBe('secret')
    expect(methods.submitScanCode.log).toBe('secret')
    for (const [name, method] of Object.entries<UiDomainMethodDefinition<unknown>>(methods)) expect(method.login, name).toBeUndefined()
    expect(remoteControlDomain.events).toBe('account')
  })
})
