import { describe, expect, it } from 'vitest'
import { control, inventoryWindow, says } from './fixtures.test-support'
import type { DesktopToolReply } from './operator'
import type { AgentObservation } from './protocol'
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

  it('asks every time, about a button it does not know as about one that submits, whatever row it is in', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', name: '一键处理' }), control({ ref: 'e2', name: '提交' })], seen: { row: '张三' } })
    const { tools, reply } = await session.begin()
    let latest = reply
    let done = 0
    for (const [ref, question, accept, confirmed] of [['e1', '替您点“张三”这一行的“一键处理”吗？', '点', 'unrecognized'], ['e2', '替您点“张三”这一行的“提交”吗？', '提交', 'submit']] as const) {
      for (let round = 0; round < 3; round += 1) {
        const clicking = tools.call('click', at(latest, ref))
        const shown = await Promise.race([clicking.then(() => 'clicked'), session.shows('confirming')])
        expect(shown, `${ref} ${round}`).toMatchObject({ question, accept })
        expect(session.world.actions).toHaveLength(done)
        await session.agree()
        latest = await clicking
        expect(session.world.actions).toHaveLength(done += 1)
        expect(session.world.actions.at(-1)).toMatchObject({ op: 'click', params: { confirmed } })
      }
    }
    // A no the next time counts, whatever was said before.
    const waiting = tools.call('click', at(latest, 'e1'))
    await session.shows('confirming')
    session.press('stop')
    await waiting
    expect(session.world.actions).toHaveLength(done)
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
      fullText: `下面是填的字\n\u3000收件人：李四\n\u3000正文：${'长'.repeat(60)}，请转给张三`,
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
    expect(await session.shows('confirming')).toMatchObject({ detail: '窗口“出库单 - 进销存” · 填了 5 处，一共 10 字', fullText: '下面是填的字\n\u3000数量：40\n\u3000数量：50\n\u3000数量：60\n\u3000数量：70\n\u3000数量：80' })
    await session.agree()
    latest = await submitting
    const again = tools.call('click', at(latest, 'e3'))
    expect(await session.shows('confirming')).toMatchObject({ detail: '窗口“出库单 - 进销存”', fullText: null })
    session.press('stop')
    await again
  })

  it('leaves words about paying alone, and asks each time about others that only say how it stands', async () => {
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
    // In a row or not, it is asked about each time.
    for (const [ref, name] of [['e25', '待审核'], ['e26', '待发货']] as const) {
      for (const [row, where] of [[null, ''], [null, ''], [`张三\n${name}`, '“张三”这一行的'], [`张三\n${name}`, '“张三”这一行的']] as const) {
        session.world.seen = { row }
        const clicking = tools.call('click', at(latest, ref))
        expect(await settle(clicking), name).toMatchObject({ status: 'confirming', question: `替您点${where}“${name}”吗？`, accept: '点', refuse: '不点' })
        await session.agree()
        latest = await clicking
      }
    }
    expect(session.world.actions).toHaveLength(12)
  })

  it('asks each time about every card that says the same, in whatever row and with whatever around it', async () => {
    const names = ['已收货', '已同意', '已删除']
    const cards = names.flatMap((name, index) => [1, 2].map((card) => control({ ref: `e${index * 2 + card}`, role: 'text', name })))
    const session = createSession({ controls: cards })
    const { tools, reply } = await session.begin()
    let latest = reply
    let done = 0
    const asks = async (ref: string, seen: Record<string, unknown>) => {
      session.world.seen = seen
      const clicking = tools.call('click', at(latest, ref))
      const shown = await Promise.race([clicking.then(() => 'clicked'), session.shows('confirming').then(() => 'asked')])
      expect(shown, `${ref} ${JSON.stringify(seen)}`).toBe('asked')
      await session.agree()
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
    for (const row of ['已收货', '已收货\n取消订单', '张三\n已收货', '李四\n已收货']) {
      for (const seen of [{ row }, { row, around }, { row, around: { ...around, name: '全部处理' } }, { row, aroundUnread: true }]) for (const ref of ['e1', 'e1', 'e2']) await asks(ref, seen)
    }
  })

  it('asks each time about a button nobody knows, and about what is on it', async () => {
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
    const done = session.world.actions.length + 3
    for (const ref of ['e21', 'e21', 'e22']) latest = await tools.call('click', at(latest, ref))
    expect(session.world.actions).toHaveLength(done)
    // Read when it was asked about, and not any more after the nod.
    session.world.seen = { around: control({ ref: 'a1', name: '删除' }) }
    const clicking = tools.call('click', at(latest, 'e20'))
    await session.shows('confirming')
    session.world.seen = { ...session.world.seen, aroundUnread: true }
    await session.agree()
    expect(await clicking).toMatchObject({ failed: true, text: expect.stringContaining('不一样') })
    expect(session.world.actions).toHaveLength(done)
  })

  it('asks each time about whatever is on a dialog that was not read in full', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', name: '取消订单' }), control({ ref: 'e2', name: '保存' }), control({ ref: 'e3', name: '取消' })] })
    const { tools, reply } = await session.begin()
    let latest = reply
    session.world.seen = { row: '张三', dialog: says('换个颜色'), dialogUnread: true, controlInDialog: true }
    for (const [ref, name] of [['e1', '取消订单'], ['e2', '保存'], ['e2', '保存'], ['e3', '取消']]) {
      const clicking = tools.call('click', at(latest, ref))
      expect(await session.shows('confirming')).toMatchObject({ question: `替您点“张三”这一行的“${name}”吗？`, detail: '弹窗没有读全，读到的写着“换个颜色” · 窗口“出库单 - 进销存”', accept: '点' })
      await session.agree()
      latest = await clicking
    }
    session.world.seen = { ...session.world.seen, focused: control({ ref: 'f1', name: '保存' }), focusedInDialog: true }
    const pressing = tools.call('key', { key: 'space' })
    expect(await session.shows('confirming')).toMatchObject({ question: '替您在“保存”上按空格吗？', detail: '弹窗没有读全，读到的写着“换个颜色” · 窗口“出库单 - 进销存”' })
    await session.agree()
    latest = await pressing
    const done = session.world.actions.length
    // Read in full only after the nod: it is not what the customer saw.
    const answering = tools.call('click', at(latest, 'e1'))
    await session.shows('confirming')
    session.world.seen = { ...session.world.seen, dialogUnread: false }
    await session.agree()
    expect(await answering).toMatchObject({ failed: true, text: expect.stringContaining('不一样') })
    expect(session.world.actions).toHaveLength(done)
  })

  it('asks each time about × on a line or a card, and not about the one of the window itself', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', name: '×' })] })
    const { tools, reply } = await session.begin()
    let latest = reply
    const cases = [
      [{ row: '张三\n816.00' }, '替您点“张三 816.00”这一行的“×”吗？'], [{}, '替您点“×”吗？'], [{}, '替您点“×”吗？'], [{ dialog: says('换个颜色') }, '替您点“×”吗？'],
      [{ controlInTitleBar: true }, null], [{ dialog: says('换个颜色'), controlInDialog: true }, null], [{ dialog: says('换个颜色'), controlInTitleBar: true }, null],
    ] as const
    for (const [seen, question] of cases) {
      session.world.seen = seen
      const clicking = tools.call('click', at(latest, 'e1'))
      const shown = await Promise.race([clicking.then(() => null), session.shows('confirming').catch(() => null)])
      expect(shown?.question ?? null, JSON.stringify(seen)).toBe(question)
      if (question !== null) await session.agree()
      latest = await clicking
      expect(latest).not.toHaveProperty('failed')
    }
    expect(session.world.actions).toHaveLength(cases.length)
  })

  it('asks before it answers a dialog with a button that needs no nod elsewhere, by a click and by the space key', async () => {
    const answers = [['修改', '要修改这张单子吗', '点'], ['新增', '是否新增采购单？', '点'], ['刷新', '未保存的内容会丢失，要刷新吗', '点'], ['修改', '修改后不能恢复，请核对', '点'], ['返回', '返回后已填的内容将清空，要返回吗', '点'], ['保存', '保存后将自动提交审核，是否继续？', '提交'], ['保存', '保存后立即付款，确定吗', null]] as const
    const session = createSession({ controls: answers.map(([name], index) => control({ ref: `e${index + 1}`, name })) })
    const { tools, reply } = await session.begin()
    let latest = reply
    for (const [index, [name, dialogText, accept]] of answers.entries()) {
      session.world.seen = { dialog: says(dialogText), controlInDialog: true, focusedInDialog: true, focused: control({ ref: 'f1', name }) }
      for (const way of ['click', 'space'] as const) {
        const done = session.world.actions.length
        const acting = way === 'click' ? tools.call('click', at(latest, `e${index + 1}`)) : tools.call('key', { key: 'space' })
        if (accept === null) {
          const shown = await Promise.race([acting.then(() => 'done'), session.shows('paused')])
          expect(shown, `${way} ${name}`).toMatchObject({ message: '付款请您自己点，好了再继续' })
          session.press('stop')
          await acting
          expect(session.world.actions).toHaveLength(done)
          return
        }
        const shown = await Promise.race([acting.then(() => 'done'), session.shows('confirming')])
        expect(shown, `${way} ${name}`).toMatchObject({ question: way === 'click' ? `替您点“${name}”吗？` : `替您在“${name}”上按空格吗？`, detail: expect.stringContaining(`弹窗写着“${dialogText}”`), accept: way === 'click' ? accept : '按' })
        expect(session.world.actions).toHaveLength(done)
        await session.agree()
        latest = await acting
        expect(latest).not.toHaveProperty('failed')
      }
    }
  })

  it('cancels without asking in a dialog only, and asks each time anywhere else', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', name: '取消' }), control({ ref: 'e2', name: '关闭' })] })
    const { tools, reply } = await session.begin()
    let latest = reply
    const click = async (ref: string, seen: Partial<AgentObservation>, question: string | null): Promise<void> => {
      session.world.seen = seen
      const clicking = tools.call('click', at(latest, ref))
      const shown = await Promise.race([clicking.then(() => null), session.shows('confirming').catch(() => null)])
      expect(shown?.question ?? null).toBe(question)
      if (question !== null) await session.agree()
      latest = await clicking
      expect(latest).not.toHaveProperty('failed')
    }
    const [zhang, li] = [{ row: '张三\n816.00' }, { row: '李四\n816.00' }]
    for (const [ref, name] of [['e1', '取消'], ['e2', '关闭']] as const) {
      await click(ref, zhang, `替您点“张三 816.00”这一行的“${name}”吗？`)
      await click(ref, zhang, `替您点“张三 816.00”这一行的“${name}”吗？`)
      await click(ref, li, `替您点“李四 816.00”这一行的“${name}”吗？`)
      for (let round = 0; round < 2; round += 1) await click(ref, {}, `替您点“${name}”吗？`)
      const dialog = { dialog: says('新增客户 名称 电话') }
      await click(ref, { ...dialog, controlInDialog: true }, null)
      await click(ref, dialog, `替您点“${name}”吗？`)
      await click(ref, { dialog: says('确定要退出吗？'), controlInDialog: true }, `替您点“${name}”吗？`)
      // Space on it is the same, for whatever the cursor is on.
      const focused = control({ ref: 'f1', name })
      for (const [seen, asks] of [[{ focused, ...dialog, focusedInDialog: true }, false], [{ focused, ...dialog, controlInDialog: true }, true], [{ focused }, true]] as const) {
        session.world.seen = seen
        const pressing = tools.call('key', { key: 'space' })
        const shown = await Promise.race([pressing.then(() => null), session.shows('confirming').catch(() => null)])
        expect(shown?.question ?? null).toBe(asks ? `替您在“${name}”上按空格吗？` : null)
        if (asks) await session.agree()
        latest = await pressing
      }
    }
  })

  it('shows on the bar what it clicks, without the quotes the bar uses itself', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', name: '保存', role: 'check-box' }), control({ ref: 'e2', name: '含“税”·运费', role: 'check-box' })] })
    const { tools, reply } = await session.begin()
    const latest = await tools.call('click', at(reply, 'e1'))
    await tools.call('click', at(latest, 'e2'))
    const steps = session.bar().views.map(({ step }) => step)
    expect(steps).toContain('点“保存”')
    expect(steps).toContain('点“含「税」-运费”')
  })

  it('turns the page without asking, but not on a dialog that asks something', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', name: '下一年' })] })
    const { tools, reply } = await session.begin()
    let latest = reply
    let done = 0
    for (const [seen, asked] of [[{}, false], [{ dialog: says('日历'), controlInDialog: true }, false], [{ dialog: says('结转到下一年吗'), controlInDialog: true }, true], [{ dialog: says('要不要看别的') }, true], [{}, false]] as const) {
      session.world.seen = seen
      const clicking = tools.call('click', at(latest, 'e1'))
      const shown = await Promise.race([clicking.then(() => null), session.shows('confirming')])
      expect(shown?.question ?? null, JSON.stringify(seen)).toBe(asked ? '替您点“下一年”吗？' : null)
      if (asked) await session.agree()
      latest = await clicking
      expect(session.world.actions).toHaveLength(done += 1)
    }
  })

  it('does not say it clicks something that only holds a button without a name', async () => {
    const session = createSession({ controls: [control({ ref: 'e1', role: 'image', name: '' }), control({ ref: 'e2', name: '' })] })
    const { tools, reply } = await session.begin()
    let latest = reply
    const around = control({ ref: 'a1', name: '华为手机' })
    for (const [ref, seen, question] of [
      ['e1', { around, unnamedBetween: true }, '替您点“华为手机”里一个没写名字的按钮吗？'], ['e1', { around }, '替您点“华为手机”吗？'], ['e1', { around: { ...around, role: 'link' } }, '替您点“华为手机”里一个没写名字的地方吗？'], ['e2', {}, '认不出要点的是什么，替您点吗？'],
    ] as const) {
      session.world.seen = seen
      const clicking = tools.call('click', at(latest, ref))
      expect(await session.shows('confirming')).toMatchObject({ question, accept: '点' })
      await session.agree()
      latest = await clicking
    }
    // After the nod there is a button in between that was not there before.
    session.world.seen = { around }
    const clicking = tools.call('click', at(latest, 'e1'))
    await session.shows('confirming')
    session.world.seen = { around, unnamedBetween: true }
    await session.agree()
    expect(await clicking).toMatchObject({ failed: true, text: expect.stringContaining('不一样') })
    expect(session.world.actions).toHaveLength(4)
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

    // Every row is asked about each time, the same one as well.
    for (const row of ['张三', '张三', '李四', '张三']) await asks(row, 'e2', `替您点“${row}”这一行的“归档”吗？`)
    for (let round = 0; round < 2; round += 1) await asks('', 'e2', '读不出是哪一行，替您点“归档”吗？')
    // After the nod there is another row, which says the same as far as it is sent over.
    const long = `张三\n${'长'.repeat(197)}`
    session.world.seen = { row: long, rowDigest: 'one' }
    const swapped = tools.call('click', at(latest, 'e1'))
    await session.shows('confirming')
    session.world.seen = { row: long, rowDigest: 'other' }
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
    const session = createSession({ controls: [control({ ref: 'e1', role: 'edit', name: '备注', value: '' })], seen: { focused: null, dialog: says('确定要删除这 3 条记录吗？') } })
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

  it('does not take a nod for a dialog that says something else by now', async () => {
    const before = [{ from: 'title', text: '提示' }, { from: 'said', text: '确定要删除这 3 条记录吗？' }, { from: 'data', text: '张三' }] as const
    for (const [changed, done] of [[before, 1], [[...before.slice(0, 2), { from: 'data', text: '李四' }], 0], [[before[0], { from: 'said', text: '确定要删除这 5 条记录吗？' }, before[2]], 0], [[...before.slice(0, 2), { from: 'said', text: '张三' }], 0]] as const) {
      const session = createSession({ controls: [control({ ref: 'e1', role: 'button', name: '确定' })], seen: { dialog: before, controlInDialog: true } })
      const { tools } = await session.begin()
      const clicking = tools.call('click', at(await tools.call('look', {}), 'e1'))
      await session.shows('confirming')
      session.world.seen = { dialog: changed, controlInDialog: true }
      await session.agree()
      expect((await clicking).failed ?? false, JSON.stringify(changed)).toBe(done === 0)
      expect(session.world.actions, JSON.stringify(changed)).toHaveLength(done)
      tools.end('finished')
    }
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
