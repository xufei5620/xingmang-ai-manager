import { describe, expect, it } from 'vitest'
import { control } from './fixtures.test-support'
import { at, createSession, until } from './session.test-support'

describe('what is asked before a step', () => {
  it('writes line breaks only into a box for several lines, and never as Enter', async () => {
    const session = createSession({
      controls: [control({ ref: 'e1', role: 'edit', name: '备注', value: '' }), control({ ref: 'e2', role: 'document', name: '正文', value: '' })],
    })
    const { tools, reply } = await session.begin()
    const refused = await tools.call('type', at(reply, 'e1', { text: '第一行\n第二行' }))
    expect(refused).toMatchObject({ failed: true, text: expect.stringContaining('写不进换行') })
    expect(session.world.actions).toEqual([])
    const looked = await tools.call('look', {})
    await tools.call('type', at(looked, 'e2', { text: '第一行\n第二行' }))
    expect(session.world.actions).toMatchObject([{ op: 'type_text', params: { text: '第一行\n第二行', expect: { role: 'document' } } }])
    tools.end('finished')
  })

  it('asks once about a button it does not know, and every time about one that submits', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', name: '一键处理' }), control({ ref: 'e2', name: '提交' })] })
    const { tools, reply } = await session.begin()
    const first = tools.call('click', at(reply, 'e1'))
    expect(await session.shows('confirming')).toMatchObject({ question: '替您点“一键处理”吗？', accept: '点' })
    expect(session.world.actions).toEqual([])
    await session.agree()
    let latest = await first
    expect(session.world.actions).toMatchObject([{ op: 'click', params: { confirmed: 'unrecognized' } }])
    const asked = session.bar().views.filter(({ state }) => state.status === 'confirming').length
    latest = await tools.call('click', at(latest, 'e1'))
    expect(session.world.actions).toHaveLength(2)
    expect(session.bar().views.filter(({ state }) => state.status === 'confirming')).toHaveLength(asked)

    for (let round = 1; round <= 2; round += 1) {
      const submitting = tools.call('click', at(latest, 'e2'))
      await session.agree()
      latest = await submitting
      expect(session.world.actions).toHaveLength(2 + round)
    }
    // A new operation starts from nothing.
    await tools.call('finish', {})
    const again = await session.begin(tools)
    const waiting = tools.call('click', at(again.reply, 'e1'))
    await session.shows('confirming')
    session.press('stop')
    await waiting
    expect(session.world.actions).toHaveLength(4)
  })

  it('shows everything typed since the last submit, put together, with the window it goes to', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', role: 'edit', name: '收件人', value: '' }), control({ ref: 'e2', role: 'document', name: '正文', value: '', bounds: null }), control({ ref: 'e3', name: '发送' })] })
    const { tools, reply } = await session.begin()
    let latest = await tools.call('type', at(reply, 'e1', { text: '李四' }))
    latest = await tools.call('type', at(latest, 'e2', { text: `${'长'.repeat(60)}，` }))
    latest = await tools.call('type', at(latest, 'e2', { text: '请转给张三' }))
    const sending = tools.call('click', at(latest, 'e3'))
    expect(await session.shows('confirming')).toMatchObject({
      question: '替您点“发送”吗？',
      detail: '窗口“出库单 - 进销存” · 填了 2 处，一共 68 字',
      fullText: `收件人：李四\n正文：${'长'.repeat(60)}，请转给张三`,
    })
    await session.agree()
    latest = await sending
    const next = tools.call('click', at(latest, 'e3'))
    expect(await session.shows('confirming')).toMatchObject({ detail: '窗口“出库单 - 进销存”', fullText: null })
    session.press('stop')
    await next
  })

  it('says what Enter answers, and asks about keys when the focus is unknown', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', role: 'edit', name: '备注', value: '' })], seen: { focused: null, dialogText: '确定要删除这 3 条记录吗？' } })
    const { tools } = await session.begin()
    const entering = tools.call('key', { key: 'enter' })
    expect(await session.shows('confirming')).toMatchObject({ question: '弹窗写着“确定要删除这 3 条记录吗？”，替您按回车吗？' })
    session.world.seen = { focused: null }
    await session.agree()
    // The window asked something else by the time the customer nodded.
    expect(await entering).toMatchObject({ failed: true })
    expect(session.world.actions).toEqual([])
    await tools.call('look', {})
    const undoing = tools.call('key', { key: 'ctrl+z' })
    expect(await session.shows('confirming')).toMatchObject({ question: '替您按“撤销”吗？', accept: '按' })
    await session.agree()
    await undoing
    expect(session.world.actions).toMatchObject([{ op: 'hotkey', params: { keys: 'ctrl+z', confirmed: 'unrecognized' } }])
    tools.end('finished')
    await until(() => session.escape.held === 0)
  })
})
