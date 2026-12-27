import { describe, expect, it } from 'vitest'
import { control, inventoryWindow } from './fixtures.test-support'
import type { DesktopKeyEffect } from './keys'
import type { AgentControlRole } from './protocol'
import { buildRepeatKey, classifyActionRisk, describeConfirmation, pickPressed, tellsPaymentStatus, type ActionRisk } from './risky-actions'

function click(name: string, role: AgentControlRole = 'button', dialogText: string | null = null, count: 1 | 2 = 1): ActionRisk {
  return classifyActionRisk({ type: 'click', control: control({ name, role }), around: null, dialogText, count })
}

function press(effect: DesktopKeyEffect, role: AgentControlRole | null, dialogText: string | null = null, name = ''): ActionRisk {
  return classifyActionRisk({ type: 'key', effect, focused: role ? control({ role, name }) : null, dialogText })
}

const plain = { level: 'plain' }
const handOver = { level: 'hand-over', reason: 'payment' }
const unsure = { level: 'confirm', kind: 'unrecognized' } as const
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
    // Words that only say how it stands count for what they are about when something else is drawn on them.
    const submits = { level: 'confirm', kind: 'submit' }
    for (const [around, name, risk] of [['待审核', '新增', submits], ['待审核', '×', submits], ['待发货', '816.00', submits], ['已删除', '新增', deletes], ['已删除', '提交', deletes], ['已同意', '取消', submits]] as const) {
      for (const role of ['text', 'image', 'button'] as const) expect(on(name, around, { outer: 'text', role }), `${name} on ${around}`).toEqual([risk, around])
    }
    expect(on('提交', '待审核', { outer: 'text', role: 'button' })).toEqual([submits, '提交'])
    // The same words again are the same label, not something drawn on it.
    for (const name of ['待审核', '已删除']) {
      for (const role of ['text', 'cell'] as const) expect(on(` ${name}`, name, { outer: 'text', role })).toEqual([unsure, ` ${name}`])
      // On something that would be clicked without a word it is not.
      for (const role of ['tree-item', 'tab', 'edit'] as const) expect(on(name, name, { outer: 'text', role })).toEqual([name === '已删除' ? deletes : submits, name])
    }
    expect(on('新增', '待审核', { outer: 'text', dialogText: '确定要删除这 3 条记录吗？' })).toEqual([deletes, '新增'])
    expect(on('新增', '已付款', { outer: 'text' })).toEqual([handOver, '已付款'])
    expect(on('新增', '张三', { outer: 'text' })).toEqual([plain, '新增'])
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
      // What a picture is called is not written on it: there is only the box.
      for (const name of ['保存', '关闭', '取消', '返回']) {
        expect(on(name, '就这么办', { ...paying, outer, role: 'image' }), name).toEqual([handOver, '就这么办'])
        expect(on(name, '就这么办', { ...deleting, outer, role: 'image' }), name).toEqual([deletes, '就这么办'])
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

  it('does not know what words are for that only say how something stands, unless they are about paying', () => {
    for (const role of ['text', 'list-item', 'data-item', 'cell'] as const) {
      for (const name of ['待审核', '待发货', '已提交', '已删除', '审核状态']) expect(click(name, role), `${role} ${name}`).toEqual(unsure)
      for (const name of ['待付款', '部分付款', '付款中']) expect(click(name, role), `${role} ${name}`).toEqual(handOver)
      for (const [name, kind] of [['审核', 'submit'], ['删除', 'delete'], ['未审核 审核', 'submit'], ['审核完成', 'submit'], ['已删除 删除', 'delete']] as const) expect(click(name, role), `${role} ${name}`).toEqual({ level: 'confirm', kind })
      // What the window asks still counts.
      expect(click('待审核', role, '确定要删除这 3 条记录吗？')).toEqual(deletes)
      expect(click('已删除', role, '确认付款 ¥816.00？')).toEqual(handOver)
    }
    // Only words about paying are left alone altogether, and only where they are not a button.
    for (const name of ['待付款', '部分付款 816.00', '付款时间']) for (const role of ['text', 'cell', 'button', 'custom'] as const) expect(tellsPaymentStatus(control({ role, name })), `${role} ${name}`).toBe(role === 'text' || role === 'cell')
    for (const name of ['待审核', '已删除', '付款', '未付款 去付款', '张三', '']) expect(tellsPaymentStatus(control({ role: 'text', name })), name).toBe(false)
    expect(tellsPaymentStatus(null)).toBe(false)
    // On a button they are what the button does.
    for (const role of ['button', 'link', 'menu-item', 'image', 'custom', 'container'] as const) expect(click('待审核', role), role).toEqual({ level: 'confirm', kind: 'submit' })
    expect(on('待审核', '提交')).toEqual([{ level: 'confirm', kind: 'submit' }, '提交'])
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
  const seen = { window: inventoryWindow(), popup: null, row: null, rowMark: null }
  const inRow = (row: string, rowMark: string | null = `mark of ${row}`) => ({ ...seen, row, rowMark })
  const key = (name: string, change: { role?: AgentControlRole, count?: 1 | 2, dialogText?: string, around?: string } = {}, at: Parameters<typeof buildRepeatKey>[2] = seen) => {
    const around = change.around === undefined ? null : control({ ref: 'a1', name: change.around })
    const action = { type: 'click', count: change.count ?? 1, control: control({ name, role: change.role ?? 'button' }), around, dialogText: change.dialogText ?? null } as const
    return buildRepeatKey(action, classifyActionRisk(action), at)
  }

  it('remembers a nod to an unknown name, for that very button in that very window', () => {
    expect(key('一键处理')).toBe(key('一键处理'))
    const others = [key('一键处理'), key('全部处理'), key('一键处理', { role: 'link' }), key('一键处理', { count: 2 }), key('一键处理', { dialogText: '换个颜色' }),
      key('一键处理', {}, { ...seen, window: inventoryWindow({ windowId: '1002' }) }), key('一键处理', {}, { ...seen, popup: inventoryWindow({ windowId: '1009' }) }),
      key('一键处理', { around: '全部处理' }), key('一键处理', { around: '导出' }),
      key('一键处理', {}, inRow('张三\n816.00')), key('一键处理', {}, inRow('李四\n816.00')), key('一键处理', {}, inRow('李四\n816.00', 'the same as far as it goes'))]
    expect(new Set(others).size).toBe(others.length)
    expect(others).not.toContain(null)
  })

  it('never remembers paying, deleting, submitting, or anything without a name of its own', () => {
    for (const name of ['付款', '删除', '提交', '保存', '']) expect(key(name), name).toBeNull()
    for (const name of ['主面板', '删除', '提交']) expect(key(name, { role: 'container' }), name).toBeNull()
    expect(key('就这么办', { dialogText: '将删除全部订单' })).toBeNull()
    // In a row that cannot be read, nobody knows whether it is the same one.
    for (const row of ['', ' \n\u200b']) expect(key('一键处理', {}, inRow(row, null))).toBeNull()
    expect(key('一键处理', {}, inRow(' \n\u200b'))).toBeNull()
  })

  it('remembers words about deleting and submitting only for a row that can be told from the others', () => {
    for (const name of ['已收货', '已同意', '已删除', '待审核', '待发货']) {
      for (const role of ['text', 'list-item', 'cell'] as const) {
        for (const change of [{ role }, { role, around: '一键处理' }]) {
          expect(key(name, change), name).toBeNull()
          for (const row of ['', name, `${name}\n ${name} `]) expect(key(name, change, inRow(row, row ? 'mark' : null)), `${name} in ${row}`).toBeNull()
          expect(key(name, change, inRow(`张三\n${name}`)), name).not.toBeNull()
          expect(key(name, change, inRow(`张三\n${name}`))).not.toBe(key(name, change, inRow(`李四\n${name}`)))
        }
      }
    }
    // Something else drawn on words like that is asked about each time, in whatever row, and so is a button nobody knows in one of them.
    for (const around of ['待审核', '已删除']) {
      for (const [role, name] of [['text', '816.00'], ['button', '新增'], ['button', '提交'], ['button', '一键处理']] as const) {
        const action = { type: 'click', count: 1, control: control({ name, role }), around: control({ ref: 'a1', role: 'text', name: around }), dialogText: null } as const
        for (const at of [seen, inRow(`${around}\n816.00`), inRow(`张三\n${around}\n816.00`)]) expect(buildRepeatKey(action, classifyActionRisk(action), at), `${name} on ${around}`).toBeNull()
      }
    }
    // Should what is around it ever be taken for something unknown, its words still count here.
    const inside = { type: 'click', count: 1, control: control({ name: '一键处理' }), around: control({ ref: 'a1', name: '全部删除' }), dialogText: null } as const
    expect(buildRepeatKey(inside, unsure, seen)).toBeNull()
    expect(buildRepeatKey(inside, unsure, inRow('全部删除'))).toBeNull()
    expect(buildRepeatKey(inside, unsure, inRow('张三'))).not.toBeNull()
  })
})

describe('describeConfirmation', () => {
  const button = control({ name: '提交出库单' })
  const base = { kind: 'submit', gesture: { type: 'click', count: 1 }, control: button, inside: null, row: null, dialogText: null, windowTitle: '出库单 - 进销存', typed: [], providerName: 'Claude', note: null } as const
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

  const ofOrders = '窗口“出库单 - 进销存”'

  it('says which row it is, and all that is written in it', () => {
    const row = '张三\n816.00'
    const ask = (change: Partial<Parameters<typeof describeConfirmation>[0]>) => describeConfirmation({ ...base, control: control({ name: '删除' }), kind: 'delete', row, ...change })
    expect(ask({})).toMatchObject({ question: '替您点“张三 816.00”这一行的“删除”吗？', detail: ofOrders, fullText: null })
    expect(ask({ control: control({ role: 'image', name: '' }) }).question).toBe('替您删除“张三 816.00”这一行吗？')
    expect(ask({ control: null, kind: 'submit' }).question).toBe('替您提交“张三 816.00”这一行吗？')
    expect(ask({ inside: control({ role: 'text', name: '816.00' }) })).toMatchObject({ question: '替您点这一行的“删除”里的“816.00”吗？', detail: `这一行写着“张三” · ${ofOrders}`, fullText: null })
    const apart = '这一行写着“张三 816.00”'
    expect(ask({ kind: 'unrecognized', control: null })).toMatchObject({ question: '认不出这一行里要点的是什么，替您点吗？', detail: `${apart} · ${ofOrders}`, fullText: null })
    const typing = { gesture: { type: 'type' }, control: control({ role: 'cell', name: '备注' }), typed: [{ field: '备注', text: '=A1' }] } as const
    expect(ask({ ...typing, kind: 'submit' })).toMatchObject({ question: '要在这一行填的是公式，可能会连到外面，替您填吗？', detail: `${apart} · 填的字：=A1 · ${ofOrders}`, fullText: null })
    expect(ask({ ...typing, kind: 'unrecognized' }).question).toBe('认不出这一行里的是不是能填字的地方，替您填吗？')
    // What is typed no longer fits next to the row: both go below, in full.
    expect(ask({ ...typing, kind: 'submit', typed: [{ field: '备注', text: '=A1+B1+C1+D1' }] })).toMatchObject({
      detail: `${apart} · ${ofOrders} · 填了 1 处，一共 12 字`, fullText: '这一行写着：张三 816.00\n窗口：出库单 - 进销存\n备注：=A1+B1+C1+D1',
    })
    // Pressing a key is not about a row.
    expect(ask({ gesture: enter, row: null }).question).toBe('替您在“删除”上按回车吗？')
  })

  it('shows all of a row that does not fit on one line', () => {
    const cells = ['2026-12-27', 'CK20261227001', '杭州某某贸易有限公司', '李四', '816.00', '删除']
    const deleting = { ...base, kind: 'delete', control: control({ name: '删除' }) } as const
    expect(describeConfirmation({ ...deleting, row: cells.join('\n') })).toEqual({
      question: '替您点这一行的“删除”吗？', detail: `这一行写着“2026-12-27 CK20261227…” · ${ofOrders}`,
      fullText: '这一行写着：2026-12-27 CK20261227001 杭州某某贸易有限公司 李四 816.00\n窗口：出库单 - 进销存', accept: '删除', refuse: '不删除',
    })
    // As much as is ever sent over: it says that there is more.
    expect(describeConfirmation({ ...deleting, row: '长'.repeat(1_000) }).fullText).toBe(`这一行写着：${'长'.repeat(1_000)}……后面还有，太长没有读\n窗口：出库单 - 进销存`)
  })

  it('says so when there is no telling which row it is', () => {
    const deleting = { ...base, kind: 'delete', control: control({ name: '删除' }) } as const
    for (const row of ['', ' ', '删除', '删除\n 删除']) expect(describeConfirmation({ ...deleting, row }), JSON.stringify(row)).toMatchObject({ question: '读不出是哪一行，替您点“删除”吗？', detail: ofOrders })
    expect(describeConfirmation({ ...deleting, control: null, row: '' }).question).toBe('读不出是哪一行，替您删除吗？')
    expect(describeConfirmation({ ...base, kind: 'unrecognized', control: null, row: '' }).question).toBe('读不出是哪一行，认不出要点的是什么，替您点吗？')
    // No room left in the question: at the very front of what is below it.
    const long = describeConfirmation({ ...deleting, control: control({ name: '删除这一张单子和它的附件' }), row: '', dialogText: '确定吗？' })
    expect(long).toMatchObject({ question: '替您点“删除这一张单子和它的附件”吗？', detail: `读不出是哪一行 · 弹窗写着“确定吗？” · ${ofOrders}` })
    const typing = { gesture: { type: 'type' }, control: control({ role: 'cell', name: '备注' }), typed: [{ field: '备注', text: '=A1' }], kind: 'submit', row: '' } as const
    expect(describeConfirmation({ ...base, ...typing })).toMatchObject({ question: '要填的是公式，可能会连到外面，替您填吗？', detail: `读不出是哪一行 · 填的字：=A1 · ${ofOrders}` })
    // Not in a row at all, and an entry of a list that is what it is called.
    expect(describeConfirmation({ ...deleting, row: null }).question).toBe('替您点“删除”吗？')
    expect(describeConfirmation({ ...base, kind: 'unrecognized', gesture: { type: 'click', count: 2 }, control: control({ role: 'list-item', name: '一月报表' }), row: '一月报表' }).question).toBe('替您双击“一月报表”吗？')
  })

  it('says all that a dialog asks, before the title of the window', () => {
    const dialogText = '确定要删除全部 326 张出库单吗'
    const answering = { ...base, kind: 'delete', control: control({ name: '确定' }), dialogText } as const
    expect(describeConfirmation(answering)).toMatchObject({ question: '替您点“确定”吗？', detail: `弹窗写着“${dialogText}” · ${ofOrders}`, fullText: null })
    // Enter: what is asked about the key is never pushed out by the words of the dialog.
    expect(describeConfirmation({ ...answering, gesture: enter })).toMatchObject({ question: '替您在“确定”上按回车吗？', detail: `弹窗写着“${dialogText}” · ${ofOrders}`, fullText: null, accept: '按', refuse: '不按' })
    expect(describeConfirmation({ ...answering, gesture: enter, control: null }).question).toBe('替您按回车吗？')
    const long = `${dialogText}？\n删除以后找不回来。`
    for (const gesture of [base.gesture, enter]) {
      expect(describeConfirmation({ ...answering, gesture, dialogText: long })).toMatchObject({
        detail: `弹窗写着“确定要删除全部 326 张出库单吗？ 删除…” · ${ofOrders}`, fullText: `弹窗写着：${dialogText}？ 删除以后找不回来。\n窗口：出库单 - 进销存`,
      })
    }
    expect(describeConfirmation({ ...answering, row: '张三\n816.00', dialogText: long, typed: [{ field: '正文', text: '你好\n弹窗写着：只是保存' }] }).fullText).toBe(
      `弹窗写着：${dialogText}？ 删除以后找不回来。\n窗口：出库单 - 进销存\n正文：你好\n弹窗写着：只是保存`,
    )
    expect(describeConfirmation({ ...answering, dialogText: '问'.repeat(1_000) }).fullText).toContain(`${'问'.repeat(1_000)}……后面还有，太长没有读\n`)
    expect(describeConfirmation({ ...base, gesture: enter }).question).toBe('替您在“提交出库单”上按回车吗？')
    expect(describeConfirmation({ ...base, gesture: enter, control: null }).question).toBe('替您按回车吗？')
  })

  it('never cuts off what it asks, and shows a name in full below that has no room there', () => {
    const page = '删除这一批出库单和它们全部的附件'.repeat(2)
    const deleting = { ...base, kind: 'delete', control: control({ name: page }) } as const
    expect(describeConfirmation(deleting)).toMatchObject({ question: `替您点“${page.slice(0, 17)}…”吗？`, detail: ofOrders, fullText: `要点的是：${page}\n窗口：出库单 - 进销存` })
    expect(describeConfirmation({ ...deleting, gesture: enter })).toMatchObject({ question: `替您在“${page.slice(0, 13)}…”上按回车吗？`, fullText: `光标停在：${page}\n窗口：出库单 - 进销存` })
    expect(describeConfirmation({ ...deleting, inside: control({ role: 'text', name: '全部'.repeat(9) }), row: '张三' })).toMatchObject({
      question: '替您点这一行的“删除这一…”里的“全部全部…”吗？', detail: `这一行写着“张三” · ${ofOrders}`, fullText: `这一行写着：张三\n要点的是：${page}，里面的${'全部'.repeat(9)}\n窗口：出库单 - 进销存`,
    })
    // Letters nobody measured are not counted on to fit.
    const strange = '\u0e25\u0e1a'
    expect(describeConfirmation({ ...deleting, control: control({ name: strange }) })).toMatchObject({ question: '替您点下面写着的这个吗？', fullText: `要点的是：${strange}\n窗口：出库单 - 进销存` })
    expect(describeConfirmation({ ...deleting, control: control({ name: strange }), gesture: enter })).toMatchObject({ question: '替您按回车吗？', fullText: `光标停在：${strange}\n窗口：出库单 - 进销存` })
    expect(describeConfirmation({ ...deleting, dialogText: strange }).fullText).toContain(`弹窗写着：${strange}\n`)
  })

  it('shows a short text in place, and a long one in full with its length', () => {
    expect(describeConfirmation({ ...base, typed: [{ field: '备注', text: '今天下午发货' }] })).toMatchObject({ detail: `填的字：今天下午发货 · ${ofOrders}`, fullText: null })
    expect(describeConfirmation({ ...base, typed: [{ field: '备注', text: '今天下午发货，明天上午到，请留人收一下货' }] })).toMatchObject({ detail: `填的字：今天下午发货，明天上午到，请留人收一下货 · ${ofOrders}`, fullText: null })
    expect(describeConfirmation({ ...base, typed: [{ field: '备注', text: '今天下午发货，明天上午到，请留人收一下这批货物，谢谢' }] })).toMatchObject({ detail: `${ofOrders} · 填了 1 处，一共 26 字`, fullText: '备注：今天下午发货，明天上午到，请留人收一下这批货物，谢谢' })
    // More than one of them, each with the name of its box, and one of more than one line.
    expect(describeConfirmation({ ...base, typed: [{ field: '数量', text: '40' }, { field: '单价', text: '8' }] })).toMatchObject({ detail: `${ofOrders} · 填了 2 处，一共 3 字`, fullText: '数量：40\n单价：8' })
    expect(describeConfirmation({ ...base, typed: [{ field: '备注', text: '甲\n乙' }] })).toMatchObject({ detail: `${ofOrders} · 填了 1 处，一共 3 字`, fullText: '备注：甲\n乙' })
    const long = `${'长'.repeat(1_990)}\n最后一句：请转给张三`
    const text = describeConfirmation({ ...base, typed: [{ field: '收件人', text: '李四' }, { field: '正文', text: long }] })
    expect(text.detail).toBe(`${ofOrders} · 填了 2 处，一共 ${2 + [...long].length} 字`)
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
