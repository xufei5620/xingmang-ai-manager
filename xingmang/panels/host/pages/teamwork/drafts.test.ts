import { describe, expect, it } from 'vitest'
import { teamworkDraftsOf } from './drafts'

function fixture() {
  let count = 0
  const session = {}
  return { session, drafts: teamworkDraftsOf(session, () => `id-${count += 1}`) }
}

describe('unsent teamwork messages', () => {
  it('are still there after leaving and coming back, each with its own teamwork', () => {
    const { session, drafts } = fixture()
    drafts.change('a', '金额保留两位小数')
    expect(teamworkDraftsOf(session).read('a').text).toBe('金额保留两位小数')
    expect(drafts.read('b').text).toBe('')
  })

  it('are not shown to the next account', () => {
    const { drafts } = fixture()
    drafts.change('a', '上一个人写的')
    expect(teamworkDraftsOf({}).read('a').text).toBe('')
  })

  it('keep their id until they change, so that a retry is not a second message', () => {
    const { drafts } = fixture()
    drafts.change('a', '再改一下')
    const { requestId } = drafts.read('a')
    expect(drafts.read('a').requestId).toBe(requestId)
    drafts.change('a', '再改两下')
    expect(drafts.read('a').requestId).not.toBe(requestId)
  })

  it('go away once sent, unless they were edited in the meantime', () => {
    const { drafts } = fixture()
    drafts.change('a', '第一句')
    const first = drafts.read('a')
    drafts.sent('a', first.requestId)
    expect(drafts.read('a').text).toBe('')
    expect(drafts.read('a').requestId).not.toBe(first.requestId)
    drafts.change('a', '第二句')
    const second = drafts.read('a')
    drafts.change('a', '第二句，补充')
    drafts.sent('a', second.requestId)
    expect(drafts.read('a').text).toBe('第二句，补充')
  })
})
