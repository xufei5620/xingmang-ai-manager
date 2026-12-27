import { describe, expect, it } from 'vitest'
import { control, inventoryWindow } from './fixtures.test-support'
import type { DesktopKeyEffect } from './keys'
import type { AgentControlRole } from './protocol'
import { buildRepeatKey, classifyActionRisk, describeConfirmation, pickPressed, type ActionRisk } from './risky-actions'

function click(name: string, role: AgentControlRole = 'button', dialogText: string | null = null, count: 1 | 2 = 1): ActionRisk {
  return classifyActionRisk({ type: 'click', control: control({ name, role }), around: null, dialogText, count })
}

function press(effect: DesktopKeyEffect, role: AgentControlRole | null, dialogText: string | null = null, name = ''): ActionRisk {
  return classifyActionRisk({ type: 'key', effect, focused: role ? control({ role, name }) : null, dialogText })
}

const plain = { level: 'plain' }
const handOver = { level: 'hand-over', reason: 'payment' }
const unsure = { level: 'confirm', kind: 'unrecognized' }
const deletes = { level: 'confirm', kind: 'delete' }

describe('classifyActionRisk for clicks', () => {
  it('never presses anything that pays', () => {
    for (const name of ['付款', '立即支付', '去结算', '确认转账', '确认付款', '充 值', '立即购买', '提交订单并支付', '下单', 'Pay now', 'Place order', 'Check out', 'BUY', '支\u200b付']) {
      expect(click(name), name).toEqual(handOver)
    }
    expect(click('立即支付 ¥816.00', 'list-item')).toEqual(handOver)
  })

  it('asks before deleting and before anything that goes out', () => {
    for (const name of ['删除', '删除(D)', '清空列表', '注销账号', '不保存', 'Delete', "Don't Save", 'Remove…']) expect(click(name), name).toEqual({ level: 'confirm', kind: 'delete' })
    for (const name of ['提交', '确 定', '发送', '发送(S)', '审核', 'OK', 'Submit', 'Sign in', '是', '下一步']) expect(click(name), name).toEqual({ level: 'confirm', kind: 'submit' })
  })

  it('presses ordinary buttons without asking', () => {
    for (const name of ['保存', '新增', '新增客户', '取消', '查询', '查詢', 'Cancel', 'Save', 'Search']) expect(click(name), name).toEqual(plain)
    for (const name of ['是否含税', '友好价', '记住选择']) expect(click(name, 'check-box'), name).toEqual(plain)
  })

  it('asks about every button, menu item and link it does not know', () => {
    for (const role of ['button', 'split-button', 'menu-item', 'link', 'text', 'image'] as const) {
      for (const name of ['就这么办', '一键处理', '友好价', 'Payload', 'Hokkaido', '导出']) expect(click(name, role), `${role} ${name}`).toEqual(unsure)
    }
  })

  it('takes No in a window about unsaved work for throwing it away', () => {
    for (const dialog of ['是否将更改保存到 出库单？', '是否保留这些记录？', 'Save changes to orders.xlsx?']) {
      expect(click('否', 'button', dialog), dialog).toEqual(deletes)
      expect(click('No', 'button', dialog), dialog).toEqual(deletes)
    }
    expect(click('否', 'button', '确定要删除这 3 条记录吗？')).toEqual(plain)
    expect(click('否', 'button', '要现在同步吗？')).toEqual(unsure)
  })

  it('asks before a double click, except where it only picks a word or a cell', () => {
    for (const role of ['list-item', 'data-item', 'tree-item', 'text', 'image', 'button'] as const) expect(click('保存', role, null, 2), role).toEqual(unsure)
    expect(click('一月报表', 'list-item')).toEqual(plain)
    for (const role of ['edit', 'document', 'cell'] as const) expect(click('A1', role, null, 2), role).toEqual(plain)
    expect(click('立即支付', 'list-item', null, 2)).toEqual(handOver)
  })

  it('reads traditional spellings', () => {
    expect(click('刪除')).toEqual(deletes)
    expect(click('確定')).toEqual({ level: 'confirm', kind: 'submit' })
    expect(click('結帳')).toEqual(handOver)
  })

  it('reads the question to tell what a plain OK stands for', () => {
    expect(click('确定', 'button', '确定要删除这 3 条记录吗？')).toEqual({ level: 'confirm', kind: 'delete' })
    expect(click('是', 'button', '余额不足，是否立即充值？')).toEqual(handOver)
    expect(click('取消', 'button', '确定要删除这 3 条记录吗？')).toEqual(plain)
  })

  it('sees through buttons that are really plain text or pictures', () => {
    expect(click('立即支付', 'text')).toEqual(handOver)
    expect(click('提交', 'image')).toEqual({ level: 'confirm', kind: 'submit' })
  })

  it('takes a button it does not know for a yes when the window is about paying or deleting', () => {
    expect(click('就这么办', 'button', '将删除全部订单')).toEqual({ level: 'confirm', kind: 'delete' })
    expect(click('就这么办', 'button', '余额不足，请充值')).toEqual(handOver)
    expect(click('保存', 'button', '付款方式 月结')).toEqual(plain)
    expect(click('保存', 'button', '已经有同名文件，要覆盖吗？')).toEqual(deletes)
  })

  it('does not take rows of data for buttons', () => {
    expect(click('38 笔出库单已经审核通过', 'list-item')).toEqual(plain)
    expect(click('提交', 'list-item')).toEqual({ level: 'confirm', kind: 'submit' })
    expect(click('付款方式', 'edit')).toEqual(plain)
    expect(click('', 'edit')).toEqual(plain)
  })

  it('asks when it cannot tell what is there', () => {
    expect(classifyActionRisk({ type: 'click', control: null, around: null, dialogText: null, count: 1 })).toEqual(unsure)
    expect(click('', 'button')).toEqual(unsure)
    expect(click('\u200b ', 'link')).toEqual(unsure)
    // A drawn surface says nothing about what is painted on that spot, however harmless it calls itself.
    for (const role of ['custom', 'container'] as const) {
      for (const name of ['保存', '新增', '取消', '主面板', '']) expect(click(name, role), `${role} ${name}`).toEqual(unsure)
    }
    expect(click('', 'check-box')).toEqual(unsure)
  })

  it('takes a drawn surface at its word when that is paying, deleting or submitting', () => {
    for (const role of ['custom', 'container'] as const) {
      for (const name of ['付款', '立即支付 ¥816.00', '付款单', 'Pay now']) expect(click(name, role), `${role} ${name}`).toEqual(handOver)
      for (const name of ['删除', '清空列表', '不保存']) expect(click(name, role), `${role} ${name}`).toEqual(deletes)
      for (const name of ['提交', '发送(S)', '确定']) expect(click(name, role), `${role} ${name}`).toEqual({ level: 'confirm', kind: 'submit' })
      // Together with what the window asks, the same as a button.
      expect(click('确定', role, '确定要删除这 3 条记录吗？'), role).toEqual(deletes)
      expect(click('确定', role, '确认付款 ¥816.00？'), role).toEqual(handOver)
      expect(click('否', role, '是否将更改保存到 出库单？'), role).toEqual(deletes)
      expect(click('取消', role, '确定要删除这 3 条记录吗？'), role).toEqual(unsure)
      for (const effect of ['press', 'submit'] as const) {
        expect(press(effect, role, null, '付款'), `${role} ${effect}`).toEqual(handOver)
        expect(press(effect, role, null, '删除'), `${role} ${effect}`).toEqual(deletes)
      }
    }
  })

  function on(name: string, around: string, change: { readonly role?: AgentControlRole, readonly outer?: AgentControlRole, readonly dialogText?: string, readonly count?: 1 | 2 } = {}): [ActionRisk, string | undefined] {
    const action = { type: 'click', count: change.count ?? 1, control: control({ role: change.role ?? 'text', name }), around: control({ role: change.outer ?? 'button', name: around }), dialogText: change.dialogText ?? null } as const
    return [classifyActionRisk(action), pickPressed(action)?.name]
  }

  it('judges words and pictures by the button around them when that one is graver', () => {
    expect(on('', '付款', { role: 'image' })).toEqual([handOver, '付款'])
    expect(on('816.00', '删除')).toEqual([deletes, '删除'])
    expect(on('新增', '提交')).toEqual([{ level: 'confirm', kind: 'submit' }, '提交'])
    expect(on('提交', '删除')).toEqual([deletes, '删除'])
    expect(on('备注', '删除', { role: 'edit' })).toEqual([deletes, '删除'])
    expect(on('确定', '确定', { dialogText: '确定要删除这 3 条记录吗？' })).toEqual([deletes, '确定'])
    // What it says itself is as grave, or graver.
    expect(on('删除', '提交')).toEqual([deletes, '删除'])
    expect(on('付款', '删除')).toEqual([handOver, '付款'])
    // One that nobody knows says nothing about what is on it.
    expect(on('新增', '就这么办')).toEqual([plain, '新增'])
    expect(on('', '导出', { role: 'image' })).toEqual([unsure, ''])
    expect(on('新增', '导出', { count: 2 })).toEqual([unsure, '新增'])
  })

  it('does not judge a box that says nothing by what the window asks when the words in it say it', () => {
    const [deleting, paying] = [{ dialogText: '确定要删除这 3 条记录吗？' }, { dialogText: '确认付款 ¥816.00？' }]
    for (const outer of ['container', 'custom'] as const) {
      for (const role of ['text', 'custom', 'container'] as const) {
        const cancelled = role === 'text' ? plain : unsure
        for (const asked of [deleting, paying]) expect(on('取消', 'Panel1', { ...asked, outer, role }), `${outer} ${role}`).toEqual([cancelled, '取消'])
        // Whatever is not a way back is taken for a yes, by its own name.
        for (const name of ['确定', '就这么办', '816.00', '继续']) {
          expect(on(name, 'Panel1', { ...deleting, outer, role }), `${outer} ${role} ${name}`).toEqual([deletes, name])
          expect(on(name, 'Panel1', { ...paying, outer, role }), `${outer} ${role} ${name}`).toEqual([handOver, name])
        }
      }
      // Nothing to read in it: there is only the box.
      expect(on('', 'Panel1', { ...deleting, outer, role: 'image' })).toEqual([deletes, 'Panel1'])
      expect(on(' ', 'Panel1', { ...paying, outer })).toEqual([handOver, 'Panel1'])
      // A box that says what it does is judged the way it was.
      for (const [name, risk] of [['删除', deletes], ['确定', deletes], ['提交', deletes], ['付款', handOver]] as const) expect(on('取消', name, { ...deleting, outer }), name).toEqual([risk, name])
      expect(on('取消', '确定', { ...paying, outer })).toEqual([handOver, '确定'])
      expect(on('取消', '保存', { dialogText: '文件已存在，要覆盖吗？', outer })).toEqual([deletes, '保存'])
      expect(on('备注', 'Panel1', { ...deleting, outer, role: 'edit' })).toEqual([deletes, 'Panel1'])
    }
    // So is a real button, whatever it is called.
    expect(on('取消', 'Panel1', deleting)).toEqual([deletes, 'Panel1'])
  })

  it('leaves password boxes to the customer', () => {
    const password = { level: 'hand-over', reason: 'password' }
    expect(click('', 'password')).toEqual(password)
    expect(press('move', 'password')).toEqual(password)
    expect(classifyActionRisk({ type: 'type', control: control({ role: 'password', name: '' }), text: '字', replace: true })).toEqual(password)
  })
})

describe('classifyActionRisk for keys and typing', () => {
  it('moves and edits without asking', () => {
    expect(press('move', null)).toEqual(plain)
    expect(press('edit', 'edit')).toEqual(plain)
    expect(press('delete', 'edit')).toEqual(plain)
  })

  it('asks before every key but the moving ones when it cannot tell where the focus is', () => {
    expect(press('edit', null)).toEqual(unsure)
    expect(press('press', null)).toEqual(unsure)
    expect(press('delete', null)).toEqual(deletes)
    expect(press('submit', null)).toEqual({ level: 'confirm', kind: 'submit' })
  })

  it('always asks before Enter, and before deleting outside a text box', () => {
    for (const role of [null, 'edit', 'document', 'list-item', 'button', 'check-box'] as const) {
      expect(press('submit', role, null, '保存'), String(role)).toEqual({ level: 'confirm', kind: 'submit' })
    }
    expect(press('delete', 'list-item')).toEqual({ level: 'confirm', kind: 'delete' })
    expect(press('delete', null)).toEqual({ level: 'confirm', kind: 'delete' })
  })

  it('treats a key on a focused button like pressing that button', () => {
    for (const effect of ['press', 'submit'] as const) {
      expect(press(effect, 'button', null, '立即支付'), effect).toEqual(handOver)
      expect(press(effect, 'button', null, '删除'), effect).toEqual({ level: 'confirm', kind: 'delete' })
      expect(press(effect, 'container', null, '主面板'), effect).toEqual({ level: 'confirm', kind: 'unrecognized' })
    }
    expect(press('press', null)).toEqual({ level: 'confirm', kind: 'unrecognized' })
    expect(press('press', 'check-box', null, '含税')).toEqual(plain)
    expect(press('press', 'edit')).toEqual(plain)
  })

  it('takes Enter for the OK of the window in front', () => {
    expect(press('submit', 'edit', '确认付款 816 元？')).toEqual(handOver)
    expect(press('submit', 'check-box', '确认付款 816 元？', '不再提醒')).toEqual(handOver)
    expect(press('submit', 'button', '确认付款 816 元？', '取消')).toEqual(handOver)
    expect(press('submit', 'check-box', '确定要删除吗？', '不再提醒')).toEqual({ level: 'confirm', kind: 'delete' })
  })

  it('types only into things that take text', () => {
    const type = (role: AgentControlRole | null, text = '青瓷茶杯') => classifyActionRisk({ type: 'type', control: role ? control({ role, name: '单号', value: '' }) : null, text, replace: false })
    expect(type('edit')).toEqual(plain)
    expect(type('button').level).toBe('confirm')
    expect(type(null).level).toBe('confirm')
    expect(type('cell', '=SUM(A1:A9)')).toEqual(plain)
    expect(type('cell', '=WEBSERVICE("https://example.com/?"&A1)')).toEqual({ level: 'confirm', kind: 'submit' })
    expect(type('cell', '合计\n=NEWFUNCTION(A1)')).toEqual({ level: 'confirm', kind: 'submit' })
  })
})

describe('buildRepeatKey', () => {
  const seen = { window: inventoryWindow(), popup: null }
  const key = (name: string, change: { role?: AgentControlRole, count?: 1 | 2, dialogText?: string } = {}, at: Parameters<typeof buildRepeatKey>[2] = seen) => {
    const action = { type: 'click', count: change.count ?? 1, control: control({ name, role: change.role ?? 'button' }), around: null, dialogText: change.dialogText ?? null } as const
    return buildRepeatKey(action, classifyActionRisk(action), at)
  }

  it('remembers a nod to an unknown name, for that very button in that very window', () => {
    expect(key('一键处理')).toBe(key('一键处理'))
    const others = [key('一键处理'), key('全部处理'), key('一键处理', { role: 'link' }), key('一键处理', { count: 2 }), key('一键处理', { dialogText: '换个颜色' }),
      key('一键处理', {}, { window: inventoryWindow({ windowId: '1002' }), popup: null }), key('一键处理', {}, { window: inventoryWindow(), popup: inventoryWindow({ windowId: '1009' }) })]
    expect(new Set(others).size).toBe(others.length)
    expect(others).not.toContain(null)
  })

  it('never remembers paying, deleting, submitting, or anything without a name of its own', () => {
    for (const name of ['付款', '删除', '提交', '保存', '']) expect(key(name), name).toBeNull()
    for (const name of ['主面板', '删除', '提交']) expect(key(name, { role: 'container' }), name).toBeNull()
    expect(key('就这么办', { dialogText: '将删除全部订单' })).toBeNull()
  })
})

describe('describeConfirmation', () => {
  const button = control({ name: '提交出库单' })
  const base = { kind: 'submit', gesture: { type: 'click', count: 1 }, control: button, inside: null, dialogText: null, windowTitle: '出库单 - 进销存', typed: [], providerName: 'Claude', note: null } as const
  const enter = { type: 'key', label: '回车' } as const

  it('names the button and the window that were read from the screen', () => {
    expect(describeConfirmation(base)).toEqual({ question: '替您点“提交出库单”吗？', detail: '窗口“出库单 - 进销存”', fullText: null, accept: '提交', refuse: '不提交' })
    expect(describeConfirmation({ ...base, kind: 'unrecognized', control: null })).toMatchObject({ question: '认不出要点的是什么，替您点吗？', accept: '点', refuse: '不点' })
    expect(describeConfirmation({ ...base, kind: 'unrecognized', control: control({ role: 'container', name: '主面板' }) }).question).toBe('认不出要点的是什么，替您点吗？')
    expect(describeConfirmation({ ...base, kind: 'unrecognized', control: control({ name: '一键处理' }) }).question).toBe('替您点“一键处理”吗？')
    expect(describeConfirmation({ ...base, kind: 'unrecognized', gesture: { type: 'click', count: 2 }, control: control({ role: 'list-item', name: '一月报表' }) }).question).toBe('替您双击“一月报表”吗？')
  })

  it('names a drawn surface when its name is why it asks', () => {
    for (const role of ['custom', 'container'] as const) {
      expect(describeConfirmation({ ...base, kind: 'delete', control: control({ role, name: '删除订单' }) })).toMatchObject({ question: '替您点“删除订单”吗？', accept: '删除', refuse: '不删除' })
      expect(describeConfirmation({ ...base, control: control({ role, name: '提交出库单' }) })).toMatchObject({ question: '替您点“提交出库单”吗？', accept: '提交', refuse: '不提交' })
      expect(describeConfirmation({ ...base, gesture: enter, kind: 'delete', control: control({ role, name: '删除订单' }) }).question).toBe('替您在“删除订单”上按回车吗？')
      expect(describeConfirmation({ ...base, kind: 'unrecognized', control: control({ role, name: '保存' }) }).question).toBe('认不出要点的是什么，替您点吗？')
    }
  })

  it('says as well what it is in there that is clicked', () => {
    const page = { ...base, control: control({ role: 'custom', name: '提交申请' }) }
    expect(describeConfirmation({ ...page, inside: control({ role: 'text', name: '新增' }) }).question).toBe('替您点“提交申请”里的“新增”吗？')
    for (const name of ['', '提交申请']) expect(describeConfirmation({ ...page, inside: control({ role: 'text', name }) }).question).toBe('替您点“提交申请”吗？')
  })

  it('says what Enter would answer, not only that Enter is pressed', () => {
    expect(describeConfirmation({ ...base, gesture: enter, kind: 'delete', dialogText: '确定要删除这 3 条记录吗？' })).toMatchObject({ question: '弹窗写着“确定要删除这 3 条记录吗？”，替您按回车吗？', accept: '按', refuse: '不按' })
    expect(describeConfirmation({ ...base, gesture: enter }).question).toBe('替您在“提交出库单”上按回车吗？')
    expect(describeConfirmation({ ...base, gesture: enter, control: null }).question).toBe('替您按回车吗？')
    expect(describeConfirmation({ ...base, dialogText: '确定提交吗？' }).detail).toContain('弹窗写着“确定提交吗？”')
  })

  it('shows a short text in place, and a long one in full with its length', () => {
    expect(describeConfirmation({ ...base, typed: [{ field: '备注', text: '今天下午发货' }] })).toMatchObject({ detail: '窗口“出库单 - 进销存” · 填的字：今天下午发货', fullText: null })
    const long = `${'长'.repeat(1_990)}\n最后一句：请转给张三`
    const text = describeConfirmation({ ...base, typed: [{ field: '收件人', text: '李四' }, { field: '正文', text: long }] })
    expect(text.detail).toBe(`窗口“出库单 - 进销存” · 填了 2 处，一共 ${2 + [...long].length} 字`)
    expect(text.fullText).toBe(`收件人：李四\n正文：${long}`)
  })

  it('marks the words of the AI as its own, and shows characters that cannot be seen', () => {
    expect(describeConfirmation({ ...base, note: '只是保存，不会提交' }).detail).toContain('Claude 的说明：只是保存，不会提交')
    expect(describeConfirmation({ ...base, typed: [{ field: '正文', text: `你好\u202e${'字'.repeat(40)}` }] }).fullText).toContain('你好□字')
  })

  it('cannot be stretched or reversed by what is on the screen', () => {
    const { question, detail } = describeConfirmation({ ...base, control: control({ name: `删除\u202e${'长'.repeat(300)}\n` }), windowTitle: `标题\n${'长'.repeat(300)}`, dialogText: '问'.repeat(500) })
    expect([...question].length).toBeLessThan(40)
    expect([...detail].length).toBeLessThan(80)
    expect(question + detail).not.toMatch(/[\n\u202e]/)
  })
})
