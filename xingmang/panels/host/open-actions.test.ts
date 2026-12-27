import { describe, expect, it, vi } from 'vitest'
import { uiErr, uiOk } from '../../core/common'
import { createOpenActions } from './open-actions'

describe('open actions', () => {
  it('keeps other website targets and other actions independent, and retries after a rejected request', async () => {
    const links = createOpenActions()
    const folders = createOpenActions()
    const notify = vi.fn()
    const send = vi.fn(async () => uiOk({ opened: true })).mockRejectedValueOnce(new Error('offline'))
    const open = () => links.open('support', send, notify, '网页未能打开，请重试')
    await Promise.all([open(), open(), links.open('terms', send), folders.open('support', send)])
    expect(send).toHaveBeenCalledTimes(3)
    expect(notify).toHaveBeenCalledExactlyOnceWith('网页未能打开，请重试')
    await open()
    expect(send).toHaveBeenCalledTimes(4)
  })

  it('does not show stale errors or clear a matching target opened in the next session', async () => {
    const links = createOpenActions()
    const notify = vi.fn()
    let finish: () => void = () => undefined
    const waiting = new Promise<void>((resolve) => { finish = resolve })
    const old = links.open('support', async () => uiErr('UNAVAILABLE', '上个账号'), notify)
    links.reset()
    const send = vi.fn(async () => {
      await waiting
      return uiErr('UNAVAILABLE', '当前账号')
    })
    const next = links.open('support', send, notify)
    await old
    const repeat = links.open('support', send, notify)
    finish()
    await Promise.all([next, repeat])
    expect(send).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledExactlyOnceWith('当前账号')
  })
})
