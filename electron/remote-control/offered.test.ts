import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isRemoteControlOffered, resolveRemoteControlMode, resolveRemoteTrayState } from './offered'

describe('whether the remote control of 1.0 is offered', () => {
  it.each<[string, boolean, NodeJS.ProcessEnv, boolean]>([
    ['the installed app', true, {}, false],
    ['the installed app, whatever the environment says', true, { XINGMANG_REMOTE_CONTROL_PREVIEW: '1' }, false],
    ['a run from source', false, {}, false],
    ['a run from source with another value', false, { XINGMANG_REMOTE_CONTROL_PREVIEW: 'true' }, false],
    ['a run from source that asks for it', false, { XINGMANG_REMOTE_CONTROL_PREVIEW: '1' }, true],
  ])('%s', (_name, packaged, env, offered) => {
    expect(isRemoteControlOffered(packaged, env)).toBe(offered)
    expect(resolveRemoteControlMode('classic', packaged, env)).toBe('classic')
    expect(resolveRemoteControlMode('1.0', packaged, env)).toBe(packaged ? 'paused' : offered ? 'current' : 'classic')
  })

  it('keeps both controls hidden in installed 1.0 regardless of flags or stale channel state', () => {
    fc.assert(fc.property(fc.string(), fc.boolean(), fc.boolean(), (preview, on, ready) => {
      const mode = resolveRemoteControlMode('1.0', true, { XINGMANG_REMOTE_CONTROL_PREVIEW: preview })
      expect(resolveRemoteTrayState(mode, on, ready)).toEqual({ remoteControlOn: false, remoteControlReady: false })
    }))
    expect(resolveRemoteTrayState('current', true, true)).toEqual({ remoteControlOn: true, remoteControlReady: false })
    expect(resolveRemoteTrayState('classic', false, true)).toEqual({ remoteControlOn: false, remoteControlReady: true })
  })
})
