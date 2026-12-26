import { describe, expect, it } from 'vitest'
import { isRemoteControlOffered } from './offered'

describe('whether the remote control of 1.0 is offered', () => {
  it.each<[string, boolean, NodeJS.ProcessEnv, boolean]>([
    ['the installed app', true, {}, false],
    ['the installed app, whatever the environment says', true, { XINGMANG_REMOTE_CONTROL_PREVIEW: '1' }, false],
    ['a run from source', false, {}, false],
    ['a run from source with another value', false, { XINGMANG_REMOTE_CONTROL_PREVIEW: 'true' }, false],
    ['a run from source that asks for it', false, { XINGMANG_REMOTE_CONTROL_PREVIEW: '1' }, true],
  ])('%s', (_name, packaged, env, offered) => {
    expect(isRemoteControlOffered(packaged, env)).toBe(offered)
  })
})
