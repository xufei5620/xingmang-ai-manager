import { describe, expect, it } from 'vitest'
import { control, inventoryWindow } from './fixtures.test-support'
import type { DesktopToolReply } from './operator'
import { at, createSession, findAppId, until } from './session.test-support'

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

  it('asks once about a button it does not know in a row that can be told, and every time about one that submits', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', name: '一键处理' }), control({ ref: 'e2', name: '提交' })], seen: { row: '张三' } })
    const { tools, reply } = await session.begin()
    const first = tools.call('click', at(reply, 'e1'))
    expect(await session.shows('confirming')).toMatchObject({ question: '替您点“张三”这一行的“一键处理”吗？', accept: '点' })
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

  it('goes on showing what was typed after a nod to something that may not have been the button', async () => {
    const page = control({ ref: 'a1', role: 'custom', name: '提交申请' })
    for (const [landed, around, question] of [
      [control({ ref: 'e2', role: 'container', name: '提交申请' }), null, '替您点“提交申请”吗？'],
      [control({ ref: 'e2', role: 'custom', name: '提交申请' }), null, '替您点“提交申请”吗？'],
      [control({ ref: 'e2', role: 'text', name: '新增' }), page, '替您点“提交申请”里的“新增”吗？'],
      [control({ ref: 'e2', role: 'custom', name: '' }), control({ ref: 'a1', name: '提交申请' }), '替您点“提交申请”吗？'],
    ] as const) {
      const session = createSession({ controls: [control({ ref: 'e1', role: 'edit', name: '数量', value: '' }), landed, control({ ref: 'e3', name: '提交' })] })
      const { tools, reply } = await session.begin()
      let latest = await tools.call('type', at(reply, 'e1', { text: '40' }))
      session.world.seen = { around }
      const clicking = tools.call('click', at(latest, 'e2'))
      expect(await session.shows('confirming')).toMatchObject({ question, accept: '提交', detail: expect.stringContaining('填的字：40') })
      await session.agree()
      latest = await clicking
      session.world.seen = {}
      for (const typed of [true, false]) {
        const submitting = tools.call('click', at(latest, 'e3'))
        const shown = await session.shows('confirming')
        expect(shown.question).toBe('替您点“提交”吗？')
        expect(shown.detail.includes('填的字：40'), question).toBe(typed)
        await session.agree()
        latest = await submitting
      }
      expect(session.world.actions).toHaveLength(4)
      tools.end('finished')
    }
  })

  it('keeps apart what was typed before and after a nod to something that may not have been the button', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', role: 'edit', name: '数量', value: '' }), control({ ref: 'e2', role: 'custom', name: '提交' }), control({ ref: 'e3', name: '提交' }), control({ ref: 'e4', name: '新增' })] })
    const { tools, reply } = await session.begin()
    let latest = reply
    for (const [text, replace] of [['40', true], ['50', false], ['60', true]] as const) {
      latest = await tools.call('type', at(latest, 'e1', { text, replace }))
      const clicking = tools.call('click', at(latest, 'e2'))
      await session.agree()
      latest = await clicking
    }
    // Without anything in between, or only the cursor put there, it is still one piece.
    latest = await tools.call('type', at(latest, 'e1', { text: '7', replace: true }))
    latest = await tools.call('click', at(latest, 'e1'))
    latest = await tools.call('type', at(latest, 'e1', { text: '0' }))
    // A click that needs no nod may have begun another one as well.
    latest = await tools.call('click', at(latest, 'e4'))
    latest = await tools.call('type', at(latest, 'e1', { text: '80' }))
    const submitting = tools.call('click', at(latest, 'e3'))
    expect(await session.shows('confirming')).toMatchObject({ detail: '窗口“出库单 - 进销存” · 填了 5 处，一共 10 字', fullText: '数量：40\n数量：50\n数量：60\n数量：70\n数量：80' })
    await session.agree()
    latest = await submitting
    const again = tools.call('click', at(latest, 'e3'))
    expect(await session.shows('confirming')).toMatchObject({ detail: '窗口“出库单 - 进销存”', fullText: null })
    session.press('stop')
    await again
  })

  it('leaves words about paying alone, and asks once about others that only say how it stands', async () => {
    const stands = [['list-item', '张三 已付款 816.00'], ['cell', '未付款'], ['data-item', '待付款'], ['text', '已付款'], ['cell', '付款状态'], ['text', '部分付款'], ['text', '付款中']] as const
    const session = createSession({ controls: [...stands.map(([role, name], index) => control({ ref: `e${index + 1}`, role, name })), control({ ref: 'e20', role: 'text', name: '去付款' }), control({ ref: 'e21', name: '已付款' }), control({ ref: 'e22', role: 'cell', name: '张三' }), control({ ref: 'e23', role: 'cell', name: '' }), control({ ref: 'e24', role: 'list-item', name: '2026-12-27 王五 已提交 3 张' }), control({ ref: 'e25', role: 'text', name: '待审核' }), control({ ref: 'e26', role: 'list-item', name: '待发货' })] })
    const { tools, reply } = await session.begin()
    let latest = reply
    const settle = (clicking: Promise<DesktopToolReply>) => Promise.race([clicking, until(() => ['paused', 'confirming'].includes(session.view().state.status) && session.view().state).catch(() => null)])
    for (const [index, [, name]] of stands.entries()) {
      const answer = await settle(tools.call('click', at(latest, `e${index + 1}`)))
      expect(answer, name).toMatchObject({ failed: true, text: expect.stringContaining('别的格子') })
      expect(answer, name).toMatchObject({ text: expect.stringContaining('请客户自己点') })
      latest = await tools.call('look', {})
    }
    expect(session.world.actions).toEqual([])
    // What pays, and a button whatever it says, is still for the customer.
    for (const ref of ['e20', 'e21']) {
      const clicking = tools.call('click', at(latest, ref))
      expect(await session.shows('paused')).toMatchObject({ message: '付款请您自己点，好了再继续' })
      session.press('resume')
      await clicking
      latest = await tools.call('look', {})
    }
    expect(session.world.actions).toEqual([])
    // Words like that on a button that deletes are that button, and other words are clicked as before.
    session.world.seen = { around: control({ ref: 'a1', name: '删除' }) }
    const deleting = tools.call('click', at(latest, 'e25'))
    expect(await session.shows('confirming')).toMatchObject({ question: '替您点“删除”里的“待审核”吗？' })
    await session.agree()
    latest = await deleting
    session.world.seen = {}
    // A whole line of data is only picked, whatever is in it.
    for (const ref of ['e22', 'e23', 'e24']) latest = await tools.call('click', at(latest, ref))
    expect(session.world.actions).toHaveLength(4)
    // On its own there is no telling one from the next, so it is asked about each time. In a row that can be told, once.
    for (const [ref, name] of [['e25', '待审核'], ['e26', '待发货']] as const) {
      for (const [row, where] of [[null, ''], [null, ''], [`张三\n${name}`, '“张三”这一行的']] as const) {
        session.world.seen = { row }
        const clicking = tools.call('click', at(latest, ref))
        expect(await settle(clicking), name).toMatchObject({ status: 'confirming', question: `替您点${where}“${name}”吗？`, accept: '点', refuse: '不点' })
        await session.agree()
        latest = await clicking
      }
      latest = await tools.call('click', at(latest, ref))
    }
    expect(session.world.actions).toHaveLength(12)
  })

  it('asks about every card that says the same, wherever there is no telling which one it is', async () => {
    const names = ['已收货', '已同意', '已删除']
    const cards = names.flatMap((name, index) => [1, 2].map((card) => control({ ref: `e${index * 2 + card}`, role: 'text', name })))
    const session = createSession({ controls: cards })
    const { tools, reply } = await session.begin()
    let latest = reply
    let done = 0
    const asks = async (ref: string, seen: Record<string, unknown>, asked = true) => {
      session.world.seen = seen
      const clicking = tools.call('click', at(latest, ref))
      const shown = await Promise.race([clicking.then(() => 'clicked'), session.shows('confirming').then(() => 'asked')])
      expect(shown, `${ref} ${JSON.stringify(seen)}`).toBe(asked ? 'asked' : 'clicked')
      if (asked) await session.agree()
      latest = await clicking
      expect(session.world.actions).toHaveLength(done += 1)
    }
    const around = control({ ref: 'a1', name: '取消订单' })
    for (const index of names.keys()) {
      const [first, second] = [`e${index * 2 + 1}`, `e${index * 2 + 2}`]
      for (const ref of [first, second, first]) await asks(ref, {})
      for (const ref of [first, second, first]) await asks(ref, { around })
    }
    // Another page in the same window.
    session.world.controls = cards.map((card) => ({ ...card }))
    latest = await tools.call('look', {})
    await asks('e1', {})
    // A row that says nothing but these words is as good as no row, and so is one with nothing but the name of the button they are on.
    for (const ref of ['e1', 'e2']) await asks(ref, { row: '已收货' })
    for (const ref of ['e1', 'e2']) await asks(ref, { row: '已收货\n取消订单', around })
    // Without an answer about what they are on, it is asked about each time, in whatever row.
    for (const ref of ['e1', 'e1']) await asks(ref, { row: '张三\n已收货', aroundUnread: true })
    // In a row that can be told: once, and again for another row or with another button around it.
    await asks('e1', { row: '张三\n已收货' })
    await asks('e1', { row: '张三\n已收货' }, false)
    await asks('e2', { row: '李四\n已收货' })
    await asks('e1', { row: '张三\n已收货', around })
    await asks('e1', { row: '张三\n已收货', around: { ...around, name: '全部处理' } })
    await asks('e1', { row: '张三\n已收货', around: { ...around, name: '全部处理' } }, false)
  })

  it('asks each time about a button nobody knows, wherever there is no telling which one it is', async () => {
    const names = ['取消订单', '关闭订单', '归档', '派单']
    const session = createSession({ controls: [...names.flatMap((name, index) => [1, 2].map((card) => control({ ref: `e${index * 2 + card}`, name }))), control({ ref: 'e20', role: 'text', name: '订单' }), control({ ref: 'e21', name: '下一页' }), control({ ref: 'e22', role: 'text', name: '刷新' })] })
    const { tools, reply } = await session.begin()
    let latest = reply
    const asks = async (ref: string, question: string, detail = '窗口“出库单 - 进销存”') => {
      const clicking = tools.call('click', at(latest, ref))
      const shown = await Promise.race([clicking.then(() => 'clicked'), session.shows('confirming')])
      expect(shown, ref).toMatchObject({ question, detail, accept: '点' })
      await session.agree()
      latest = await clicking
    }
    for (const [index, name] of names.entries()) for (const card of [1, 2, 1]) await asks(`e${index * 2 + card}`, `替您点“${name}”吗？`)
    // The words on it are that button.
    session.world.seen = { around: control({ ref: 'a1', name: '取消订单' }) }
    for (let round = 0; round < 2; round += 1) await asks('e20', '替您点“取消订单”里的“订单”吗？')
    for (let round = 0; round < 2; round += 1) await asks('e22', '替您点“取消订单”里的“刷新”吗？')
    expect(session.world.actions.at(-1)).toMatchObject({ params: { expect: { role: 'text', name: '刷新' }, around: { role: 'button', name: '取消订单' }, confirmed: 'unrecognized' } })
    // Nobody knows what they are on.
    session.world.seen = { aroundUnread: true }
    for (let round = 0; round < 2; round += 1) await asks('e22', '替您点“刷新”吗？', '读不出它在哪个按钮上 · 窗口“出库单 - 进销存”')
    session.world.seen = {}
    const done = session.world.actions.length
    for (const ref of ['e21', 'e21', 'e22']) latest = await tools.call('click', at(latest, ref))
    expect(session.world.actions).toHaveLength(done + 3)
    // Read when it was asked about, and not any more after the nod.
    session.world.seen = { around: control({ ref: 'a1', name: '删除' }) }
    const clicking = tools.call('click', at(latest, 'e20'))
    await session.shows('confirming')
    session.world.seen = { ...session.world.seen, aroundUnread: true }
    await session.agree()
    expect(await clicking).toMatchObject({ failed: true, text: expect.stringContaining('不一样') })
    expect(session.world.actions).toHaveLength(done + 3)
  })

  it('says which row it is, and takes a nod for that row only', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', name: '删除' }), control({ ref: 'e2', name: '归档' }), control({ ref: 'e3', role: 'text', name: '删除' }), control({ ref: 'e4', role: 'text', name: '张三' }), control({ ref: 'e5', role: 'image', name: '' })] })
    const { tools, reply } = await session.begin()
    let latest = reply
    const asks = async (row: string | null, ref: string, question: string, detail = '窗口“出库单 - 进销存”', more: Record<string, unknown> = {}, fullText: string | null = null) => {
      session.world.seen = { row }
      const acting = tools.call('click', at(latest, ref, more))
      expect(await session.shows('confirming')).toMatchObject({ question, detail, fullText })
      await session.agree()
      latest = await acting
      expect(latest, question).not.toHaveProperty('failed')
    }
    await asks('张三\n816.00', 'e1', '替您点“张三 816.00”这一行的“删除”吗？')
    await asks('张三\n816.00\n删除', 'e3', '替您点“张三 816.00”这一行的“删除”吗？')
    await asks('张\u200b三\n 81.00\t元\n', 'e1', '替您点“张三 81.00 元”这一行的“删除”吗？')
    // What does not fit goes below, so that the name of the button is never cut off, and all of it can be read there.
    await asks('张三\n816.00 元\n12-27\n删除', 'e1', '替您点这一行的“删除”吗？', '这一行写着“张三 816.00 元 12-27” · 窗口“出库单 - 进销存”')
    await asks(`张三\n${'很长的备注'.repeat(20)}`, 'e1', '替您点这一行的“删除”吗？', `这一行写着“张三 ${'很长的备注'.repeat(3)}很长的…” · 窗口“出库单 - 进销存”`, {}, `这一行写着：张三 ${'很长的备注'.repeat(20)}\n窗口：出库单 - 进销存`)
    await asks('816.00\n张三', 'e4', '替您双击“816.00”这一行的“张三”吗？', undefined, { double: true })
    await asks('张三\n816.00', 'e5', '认不出这一行里要点的是什么，替您点吗？', '这一行写着“张三 816.00” · 窗口“出库单 - 进销存”')
    // Not in a row; nothing but its own words, or a row that cannot be read: it says so.
    await asks(null, 'e1', '替您点“删除”吗？')
    for (const row of ['删除', '', ' ']) await asks(row, 'e1', '读不出是哪一行，替您点“删除”吗？')

    // One nod to a button nobody knows counts for its row, and for nothing when the row cannot be read.
    await asks('张三', 'e2', '替您点“张三”这一行的“归档”吗？')
    const before = session.world.actions.length
    session.world.seen = { row: '张三' }
    latest = await tools.call('click', at(latest, 'e2'))
    expect(session.world.actions).toHaveLength(before + 1)
    await asks('李四', 'e2', '替您点“李四”这一行的“归档”吗？')
    for (let round = 0; round < 2; round += 1) await asks('', 'e2', '读不出是哪一行，替您点“归档”吗？')
    // Two rows that say the same as far as it is sent over, and are not the same.
    const long = `张三\n${'长'.repeat(197)}`
    for (const mark of ['one', 'other']) {
      session.world.seen = { row: long, rowMark: mark }
      const archiving = tools.call('click', at(latest, 'e2'))
      expect(await Promise.race([archiving.then(() => 'clicked'), session.shows('confirming').then(() => 'asked')]), mark).toBe('asked')
      await session.agree()
      latest = await archiving
    }
    session.world.seen = { row: long, rowMark: 'one' }
    const swapped = tools.call('click', at(latest, 'e1'))
    await session.shows('confirming')
    session.world.seen = { row: long, rowMark: 'other' }
    const before2 = session.world.actions.length
    await session.agree()
    expect(await swapped).toMatchObject({ failed: true, text: expect.stringContaining('不一样') })
    expect(session.world.actions).toHaveLength(before2)
    latest = await tools.call('look', {})

    // Another row at that spot after the nod.
    session.world.seen = { row: '张三' }
    const deleting = tools.call('click', at(latest, 'e1'))
    await session.shows('confirming')
    session.world.seen = { row: '李四' }
    const done = session.world.actions.length
    await session.agree()
    expect(await deleting).toMatchObject({ failed: true, text: expect.stringContaining('不一样') })
    expect(session.world.actions).toHaveLength(done)
  })

  it('asks about the button around what is clicked, by the name of that button', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', role: 'image', name: '' }), control({ ref: 'e2', role: 'text', name: '新增' })] })
    const { tools, reply } = await session.begin()
    const deleting = control({ ref: 'a1', name: '删除' })
    session.world.seen = { around: deleting }
    const first = tools.call('click', at(reply, 'e1'))
    expect(await session.shows('confirming')).toMatchObject({ question: '替您点“删除”吗？', accept: '删除' })
    await session.agree()
    const latest = await first
    expect(session.world.actions).toMatchObject([{ op: 'click', params: { expect: { role: 'image', name: '' }, around: { role: 'button', name: '删除' }, confirmed: 'delete' } }])
    // Another button by the time the customer nodded.
    const second = tools.call('click', at(latest, 'e2'))
    await session.shows('confirming')
    session.world.seen = { around: { ...deleting, name: '删除全部' } }
    await session.agree()
    expect(await second).toMatchObject({ failed: true, text: expect.stringContaining('不一样') })
    session.world.seen = { around: control({ ref: 'a1', name: '付款' }) }
    const third = tools.call('click', at(await tools.call('look', {}), 'e2'))
    expect(await session.shows('paused')).toMatchObject({ message: '付款请您自己点，好了再继续' })
    session.press('stop')
    await third
    expect(session.world.actions).toHaveLength(1)
  })

  it('says what Enter answers, and asks about keys when the focus is unknown', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', role: 'edit', name: '备注', value: '' })], seen: { focused: null, dialogText: '确定要删除这 3 条记录吗？' } })
    const { tools } = await session.begin()
    const entering = tools.call('key', { key: 'enter' })
    expect(await session.shows('confirming')).toMatchObject({ question: '替您按回车吗？', detail: '弹窗写着“确定要删除这 3 条记录吗？” · 窗口“出库单 - 进销存”' })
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

describe('software that is a web page inside', () => {
  const chat = inventoryWindow({ windowId: '2002', processId: 77, executablePath: 'D:\\Chat\\chat.exe', originalName: 'chat.exe', productName: '聊天', windowClass: 'Chrome_WidgetWin_1' })

  it('says so before the customer is asked anything, and touches nothing', async () => {
    for (const webPage of [true, null]) {
      const session = createSession({ webPage })
      const tools = session.turn()
      const app = await findAppId(tools)
      expect(await tools.call('open', { app, task: '录入 40 笔出库单' })).toMatchObject({ failed: true, text: expect.stringContaining('里面是网页') })
      expect(session.activities).toEqual([{ conversationId: 'c1', turnId: 't1', app: { id: app, name: '进销存' }, kind: 'unsupported', message: '这个软件暂不支持操作。' }])
      // Before the nod nothing is read out of the window: not its controls, not its picture, not its address.
      expect(new Set(session.world.requests.map(({ op }) => op))).toEqual(new Set(['hello', 'list_windows', 'check_window', 'abort']))
      expect(session.bars).toEqual([])
      expect(session.escape.held).toBe(0)
      expect(session.operator.isBusy()).toBe(false)

      const started = session.children.length
      expect(await tools.call('open', { app, task: '再试一次' })).toMatchObject({ failed: true })
      expect(session.children).toHaveLength(started)
      expect(session.activities).toHaveLength(1)
    }
  })

  it('knows a window that is a page as a whole by its kind, and tells the AI in the list', async () => {
    const session = createSession({ windows: [inventoryWindow(), chat] })
    const tools = session.turn()
    const { text } = await tools.call('list', {})
    const [inventory, web] = text.split('\n').slice(-2)
    expect(inventory).not.toContain('网页')
    expect(web).toContain('里面是网页，不支持操作')
    await tools.call('open', { app: /app-[a-f0-9]{32}/.exec(web)?.[0], task: '发一条消息' })
    expect(session.activities).toMatchObject([{ kind: 'unsupported' }])
    expect(session.world.requests.some(({ op }) => op === 'check_window')).toBe(false)
    // The other one is still there to be used.
    const { reply } = await session.begin(tools)
    expect(reply.text).toContain('新增')
    tools.end('finished')
  })

  it('stops as well when the page came up while the customer was deciding', async () => {
    const session = createSession()
    const tools = session.turn()
    const opening = tools.call('open', { app: await findAppId(tools), task: '录入 40 笔出库单' })
    const { requestId } = await session.activity('request')
    session.world.webPage = true
    session.operator.answerRequest(requestId, 'allow-once')
    expect(await opening).toMatchObject({ failed: true })
    expect(session.activities.map(({ kind }) => kind)).toEqual(['request', 'unsupported'])
    expect(session.bars).toEqual([])
    expect(session.world.requests.some(({ op }) => op === 'begin')).toBe(false)
  })

  it('treats a window that closed during the check as not open', async () => {
    const session = createSession({ before: ({ op }) => (op === 'check_window' ? 'target_gone' : undefined) })
    const tools = session.turn()
    expect(await tools.call('open', { app: await findAppId(tools), task: '录入 40 笔出库单' })).toMatchObject({ failed: true, text: expect.stringContaining('没有这个软件') })
    expect(session.activities).toEqual([])
  })
})
