import { describe, expect, it } from 'vitest'
import { control, inventoryWindow, says } from './fixtures.test-support'
import type { DesktopKeyEffect } from './keys'
import type { AgentControlRole } from './protocol'
import { classifyActionRisk, describeConfirmation, pickPressed, tellsPaymentStatus, type ActionRisk } from './risky-actions'

/** Whatever is pressed is in the dialog, and that was read in full, unless said otherwise. */
interface DialogChange { readonly inDialog?: boolean, readonly dialogUnread?: boolean, readonly inTitleBar?: boolean }

function click(name: string, role: AgentControlRole = 'button', dialogText: string | null = null, count: 1 | 2 = 1, change: DialogChange = {}): ActionRisk {
  return classifyActionRisk({ type: 'click', control: control({ name, role }), around: null, aroundUnread: false, dialog: says(dialogText), dialogUnread: false, inDialog: dialogText !== null, inTitleBar: false, count, ...change })
}

function press(effect: DesktopKeyEffect, role: AgentControlRole | null, dialogText: string | null = null, name = '', change: DialogChange = {}): ActionRisk {
  return classifyActionRisk({ type: 'key', effect, focused: role ? control({ role, name }) : null, dialog: says(dialogText), dialogUnread: false, inDialog: dialogText !== null, inTitleBar: false, ...change })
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
    for (const name of ['保存', '新增', '新增客户', '返回', '查询', '查詢', 'Save', 'Search']) expect(click(name), name).toEqual(plain)
    for (const name of ['是否含税', '友好价', '记住选择']) expect(click(name, 'check-box'), name).toEqual(plain)
  })

  it('asks about Cancel and Close, except in a dialog that was read in full and says nothing grave', () => {
    const ways = [...['取消', '关闭', 'Cancel', 'Close', '取 消', '取消(C)', '关闭(&X)', '取消…']].flatMap((name) => (['button', 'split-button', 'menu-item', 'link', 'text', 'image'] as const).map((role) => ({ name, role })))
    for (const { name, role } of ways) {
      const asked = (dialogText: string | null, change: DialogChange = {}) => {
        const risk = click(name, role, dialogText, 1, change)
        expect(press('press', role, dialogText, name, change), `space on ${role} ${name}`).toEqual(risk)
        return risk
      }
      for (const dialogText of ['换个颜色', '新增客户 名称 电话 地址', '提示 连接超时，请稍后再试']) expect(asked(dialogText), `${role} ${name} ${dialogText}`).toEqual(plain)
      // On a line of a list, on a card, on the window behind the dialog.
      for (const dialogText of [null, '换个颜色']) expect(asked(dialogText, { inDialog: false }), `${role} ${name} ${dialogText}`).toEqual(unsure)
      for (const dialogText of ['', ' \u200b', '确定要删除这 3 条记录吗？', '确认付款 ¥816.00？', '要提交吗？', '确定要退出吗？', '付款方式 月结']) expect(asked(dialogText), `${role} ${name} ${dialogText}`).toEqual(unsure)
      expect(asked('换个颜色', { dialogUnread: true }), `${role} ${name}`).toEqual(unsure)
    }
    // It may be the very thing that is asked about.
    for (const [name, dialogText] of [['取消', '要取消这张单子吗？'], ['关闭', '要关闭这张单子吗？'], ['Cancel', 'Cancel the booking?'], ['Close', 'Close this order?']] as const) expect(click(name, 'button', dialogText), dialogText).toEqual(unsure)
    expect(click('关闭', 'button', '还没有保存')).toEqual(deletes)
  })

  it('takes Back and Later for a way back the same as Close, and leaves them alone where there is no dialog', () => {
    for (const name of ['返回', '稍后', '稍后再说', '以后再说', '暂不', '返 回', '返回(B)', 'Back', 'Later', 'Not now']) {
      for (const role of ['button', 'link', 'text', 'image'] as const) {
        const asked = (dialogText: string | null, change: DialogChange = {}) => {
          const risk = click(name, role, dialogText, 1, change)
          expect(press('press', role, dialogText, name, change), `space on ${role} ${name}`).toEqual(risk)
          return risk
        }
        for (const dialogText of [null, '换个颜色', '新增客户 名称 电话 地址', '要看别的吗？']) expect(asked(dialogText), `${role} ${name} ${dialogText}`).toEqual(plain)
        expect(asked('换个颜色', { inDialog: false }), `${role} ${name}`).toEqual(unsure)
        for (const dialogText of ['', '返回后已填的内容将清空，要返回吗', '确定要删除这 3 条记录吗？', '确认付款 ¥816.00？', '要提交吗？']) expect(asked(dialogText), `${role} ${name} ${dialogText}`).toEqual(unsure)
        expect(asked('已填的内容还没有保存'), `${role} ${name}`).toEqual(deletes)
      }
    }
    for (const [name, dialogText] of [['返回', '要返回首页吗'], ['Back', 'Go back to the first page?'], ['稍后', '稍后自动重启'], ['以后再说', '以后不再提醒'], ['Later', 'Restarts later']] as const) expect(click(name, 'button', dialogText), dialogText).toEqual(unsure)
  })

  it('asks about × except on a dialog and on the title bar of a window', () => {
    for (const name of ['×', '✕', '✖', 'x', 'X']) {
      for (const role of ['button', 'link', 'text', 'image'] as const) {
        // On a line of a list, on a card, on a page of the program, on the window behind the dialog.
        for (const dialogText of [null, '', '换个颜色']) {
          expect(click(name, role, dialogText, 1, { inDialog: false }), `${role} ${name} ${dialogText}`).toEqual(unsure)
          expect(press('press', role, dialogText, name, { inDialog: false }), `space on ${role} ${name} ${dialogText}`).toEqual(unsure)
        }
        for (const dialogText of ['换个颜色', '确定要删除这 3 条记录吗？', '确认付款 ¥816.00？']) {
          expect(click(name, role, dialogText), `${role} ${name} ${dialogText}`).toEqual(plain)
          expect(press('press', role, dialogText, name), `space on ${role} ${name} ${dialogText}`).toEqual(plain)
        }
        expect(click(name, role, '还没有保存'), `${role} ${name}`).toEqual(deletes)
      }
      for (const dialogText of [null, '换个颜色', '确定要删除这 3 条记录吗？']) expect(click(name, 'button', dialogText, 1, { inDialog: false, inTitleBar: true }), `${name} ${dialogText}`).toEqual(plain)
      expect(click(name, 'button', '还没有保存', 1, { inDialog: false, inTitleBar: true }), name).toEqual(deletes)
      expect(click(name, 'button', '换个颜色', 1, { inDialog: false, inTitleBar: true, dialogUnread: true }), name).toEqual(unsure)
    }
    // What is around it is not on the title bar, even if it goes by the same name.
    for (const name of ['×', '刷新']) {
      const around = (outer: string) => classifyActionRisk({ type: 'click', count: 1, control: control({ role: 'text', name }), around: control({ role: 'button', name: outer }), aroundUnread: false, dialog: null, dialogUnread: false, inDialog: false, inTitleBar: true })
      expect([around('×'), around('刷新')], name).toEqual([unsure, plain])
    }
    // It is only that one button that is on the title bar, and only × that is so well known.
    expect(click('关闭', 'button', null, 1, { inTitleBar: true })).toEqual(unsure)
    expect(on('', '×', { outer: 'button', role: 'image' })).toEqual([unsure, '×'])
  })

  it('asks about a button that needs no nod elsewhere when the dialog asks something or speaks of what the button does', () => {
    const asking = [
      ['修改', '要修改这张单子吗'], ['新增', '是否新增采购单？'], ['刷新', '未保存的内容会丢失，要刷新吗'], ['修改', '修改后不能恢复，请核对'], ['修 改', '修改后不能恢复，请核对'], ['修改(M)', '修 改 后不能恢复'], ['查询', '是否含税'], ['新增', '新增客户 名称 电话'],
      ['编辑', '编辑以后原来的就没有了'], ['新增客户', '新增后不能改，请核对'], ['刷新列表', '刷新以后填了一半的就没有了'], ['新增客户', '是否新增？'], ['暂存', '要暂存吗'], ['展开', '展开以后收不回来'], ['下一张', '换到下一张'], ['窗口', '窗口'],
      ['Edit', 'Editing cannot be undone'], ['Add row', 'Add row 3'], ['Refresh', 'Are you sure you want to refresh'],
    ] as const
    for (const [name, dialogText] of asking) {
      for (const role of ['button', 'split-button', 'menu-item', 'link', 'text', 'image'] as const) {
        for (const inDialog of [true, false]) {
          expect(click(name, role, dialogText, 1, { inDialog }), `${role} ${name} ${dialogText}`).toEqual(unsure)
          expect(press('press', role, dialogText, name, { inDialog }), `space on ${role} ${name} ${dialogText}`).toEqual(unsure)
        }
      }
      // Whatever is only picked is what it was.
      expect(click(name, 'list-item', dialogText), name).toEqual(plain)
    }
    for (const [name, dialogText] of [['修改', '新增客户 名称 电话'], ['新增行', '新增采购单 仓库 日期'], ['查询', '换个颜色'], ['展开', '库存报表'], ['Edit', 'Orders of today']] as const) expect(click(name, 'button', dialogText), `${name} ${dialogText}`).toEqual(plain)
  })

  it('takes Save for what the dialog says comes with it', () => {
    const submits = { level: 'confirm', kind: 'submit' }
    for (const name of ['保存', '保存(S)', '保 存', 'Save']) {
      for (const role of ['button', 'link', 'text', 'image'] as const) {
        const asked = (dialogText: string, inDialog = true) => {
          const risk = click(name, role, dialogText, 1, { inDialog })
          expect(press('press', role, dialogText, name, { inDialog }), `space on ${role} ${name}`).toEqual(risk)
          return risk
        }
        for (const inDialog of [true, false]) {
          for (const dialogText of ['保存后立即付款，确定吗', '保存后立即付款', '是否现在付款', '保存后付款，并覆盖原来的文件', '保 存 后立即 支 付', 'Save and pay now']) expect(asked(dialogText, inDialog), `${name} ${dialogText}`).toEqual(handOver)
          for (const dialogText of ['保存后将自动提交审核，是否继续？', '保存后自动发货', '要一起打印吗', 'Saving will send it to the customer']) expect(asked(dialogText, inDialog), `${name} ${dialogText}`).toEqual(submits)
          for (const dialogText of ['保存后将删除原来的单子', '原来的单子要作废吗', '已经有同名文件，要覆盖吗？', '已经有同名文件', '这个文件已存在，是否取代？', 'report.xlsx already exists']) expect(asked(dialogText, inDialog), `${name} ${dialogText}`).toEqual(deletes)
        }
        for (const dialogText of ['', '要保存更改吗', '文档还没有保存，要保存吗？', '要保存吗？不保存的会丢失', '是否保留这些记录？', '付款方式：月结', '收货地址 发货日期', '新增客户 名称 电话', '要看别的吗？', 'Save changes to orders.xlsx?', "Save changes? If you don't save, they are lost"]) expect(asked(dialogText), `${name} ${dialogText}`).toEqual(plain)
      }
    }
    // What is painted around it counts the same.
    for (const outer of ['button', 'custom', 'container'] as const) expect(on('', '保存', { outer, role: 'image', dialogText: '保存后立即付款，确定吗' }), outer).toEqual([handOver, '保存'])
  })

  it('asks about Cancel on a drawn block that is called Cancel the order', () => {
    for (const outer of ['custom', 'container', 'button'] as const) {
      for (const role of ['text', 'custom', 'image'] as const) {
        for (const change of [{}, { dialogText: '换个颜色', inDialog: false }]) expect(on('取消', '取消订单', { ...change, outer, role }), `${role} on ${outer}`).toEqual([unsure, outer === 'button' ? '取消订单' : '取消'])
      }
    }
    // The other way round as well: the block says it, whatever is written on it.
    for (const outer of ['custom', 'container'] as const) {
      for (const name of ['取消', '关闭']) {
        for (const inside of ['刷新', '订单', '816.00']) expect(on(inside, name, { outer })[0], `${inside} on ${outer} ${name}`).toEqual(unsure)
        expect(on('刷新', name, { outer, dialogText: '换个颜色' }), name).toEqual([plain, '刷新'])
        expect(on('刷新', name, { outer, dialogText: '换个颜色', inDialog: false })[0], name).toEqual(unsure)
      }
    }
  })

  it('asks about every button in front of or behind a dialog that was not read in full', () => {
    for (const inDialog of [true, false]) {
      const unread = { dialogUnread: true, inDialog }
      for (const role of ['button', 'split-button', 'menu-item', 'link', 'text', 'image'] as const) {
        for (const dialogText of ['', '换个颜色', '付款方式 月结']) {
          for (const name of ['保存', '确定', '取消', '关闭', '×', '返回', '刷新', '提交', '新增客户', '就这么办', '']) {
            // Whatever is not a way back is taken for a yes to paying.
            const known = dialogText.includes('付款') && ['确定', '刷新', '提交', '新增客户', '就这么办'].includes(name) ? handOver : ['确定', '提交'].includes(name) ? { level: 'confirm', kind: 'submit' } : unsure
            expect(click(name, role, dialogText, 1, unread), `${role} ${name} ${dialogText}`).toEqual(known)
            expect(press('press', role, dialogText, name, unread), `space on ${role} ${name} ${dialogText}`).toEqual(known)
          }
          expect(click('删除', role, dialogText, 1, unread)).toEqual(deletes)
          expect(click('付款', role, dialogText, 1, unread)).toEqual(handOver)
        }
        // What was read of it still counts.
        expect(click('确定', role, '确定要删除这 3 条记录吗？', 1, unread)).toEqual(deletes)
        expect(click('保存', role, '已经有同名文件，要覆盖吗？', 1, unread)).toEqual(deletes)
        expect(click('否', role, '要保存吗？', 1, unread)).toEqual(deletes)
      }
      // Whatever is no button is what it was.
      for (const [role, name] of [['edit', '备注'], ['combo-box', '仓库'], ['check-box', '含税'], ['list-item', '张三'], ['cell', '单价'], ['tab', '明细']] as const) expect(click(name, role, '换个颜色', 1, unread), role).toEqual(plain)
      expect(press('submit', 'edit', '换个颜色', '备注', unread)).toEqual({ level: 'confirm', kind: 'submit' })
    }
    // Words on a button of it, and the button around them.
    const onButton = (name: string, around: string) => {
      const action = { type: 'click', count: 1, control: control({ role: 'text', name }), around: control({ name: around }), aroundUnread: false, dialog: says('换个颜色'), dialogUnread: true, inDialog: true, inTitleBar: false } as const
      return [classifyActionRisk(action), pickPressed(action)?.name]
    }
    expect(onButton('刷新', '刷新')).toEqual([unsure, '刷新'])
    expect(onButton('816.00', '保存')).toEqual([unsure, '保存'])
    expect(onButton('816.00', '删除')).toEqual([deletes, '删除'])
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
    expect(click('否', 'button', '确定要删除这 3 条记录吗？')).toEqual(plain)
  })

  it('sees through buttons that are really plain text or pictures', () => {
    expect(click('立即支付', 'text')).toEqual(handOver)
    expect(click('提交', 'image')).toEqual({ level: 'confirm', kind: 'submit' })
  })

  it('takes a button it does not know for a yes when the window is about paying or deleting', () => {
    expect(click('就这么办', 'button', '将删除全部订单')).toEqual({ level: 'confirm', kind: 'delete' })
    expect(click('就这么办', 'button', '余额不足，请充值')).toEqual(handOver)
    expect(click('保存', 'button', '付款方式：月结')).toEqual(plain)
    expect(click('保存', 'button', '这张单子还没有付款。')).toEqual(unsure)
    expect(click('保存', 'button', '已经有同名文件，要覆盖吗？')).toEqual(deletes)
  })

  it('does not take rows of data for buttons', () => {
    expect(click('38 笔出库单已经审核通过', 'list-item')).toEqual(plain)
    expect(click('提交', 'list-item')).toEqual({ level: 'confirm', kind: 'submit' })
    expect(click('付款方式', 'edit')).toEqual(plain)
    expect(click('', 'edit')).toEqual(plain)
  })

  it('asks when it cannot tell what is there', () => {
    expect(classifyActionRisk({ type: 'click', control: null, around: null, aroundUnread: false, dialog: null, dialogUnread: false, inDialog: false, inTitleBar: false, count: 1 })).toEqual(unsure)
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

  function on(name: string, around: string, change: { readonly role?: AgentControlRole, readonly outer?: AgentControlRole, readonly dialogText?: string, readonly inDialog?: boolean, readonly count?: 1 | 2 } = {}): [ActionRisk, string | undefined] {
    const action = { type: 'click', count: change.count ?? 1, control: control({ role: change.role ?? 'text', name }), around: control({ role: change.outer ?? 'button', name: around }), aroundUnread: false, dialog: says(change.dialogText ?? null), dialogUnread: false, inDialog: change.inDialog ?? change.dialogText !== undefined, inTitleBar: false } as const
    return [classifyActionRisk(action), pickPressed(action)?.name]
  }

  it('judges words and pictures by the button around them when that one is graver', () => {
    expect(on('', '付款', { role: 'image' })).toEqual([handOver, '付款'])
    expect(on('816.00', '删除')).toEqual([deletes, '删除'])
    expect(on('新增', '提交')).toEqual([{ level: 'confirm', kind: 'submit' }, '提交'])
    expect(on('提交', '删除')).toEqual([deletes, '删除'])
    expect(on('备注', '删除', { role: 'edit' })).toEqual([deletes, '删除'])
    expect(on('确定', '确定', { dialogText: '确定要删除这 3 条记录吗？' })).toEqual([deletes, '确定'])
    // What it says itself is as grave, or graver. It is still that button that is pressed.
    expect(on('删除', '提交')).toEqual([deletes, '提交'])
    expect(on('付款', '删除')).toEqual([handOver, '删除'])
    expect(on('删除', '提交', { outer: 'custom' })).toEqual([deletes, '删除'])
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
    // Nobody sees what a picture is called. Where there is nothing to ask it keeps its name.
    expect(on('取消', '关闭', { role: 'image', outer: 'custom' })).toEqual([unsure, '关闭'])
    expect(on('新增', '保存', { role: 'image', outer: 'custom' })).toEqual([plain, '新增'])
    // One that is drawn and that nobody knows says nothing about what is on it.
    for (const outer of ['custom', 'container', 'text', 'image'] as const) expect(on('新增', '就这么办', { outer }), outer).toEqual([plain, '新增'])
    expect(on('', '导出', { role: 'image', outer: 'custom' })).toEqual([unsure, ''])
  })

  it('asks about what is on a real button the way it asks about that button, and by its name', () => {
    for (const outer of ['button', 'split-button', 'menu-item', 'link'] as const) {
      for (const around of ['取消订单', '关闭订单', '归档', '弃审', '就这么办']) {
        for (const [name, role] of [['取消', 'text'], ['刷新', 'text'], ['×', 'text'], ['订单', 'text'], ['', 'image'], ['保存', 'image'], ['', 'custom'], ['816.00', 'cell'], ['备注', 'edit']] as const) {
          for (const count of [1, 2] as const) expect(on(name, around, { outer, role, count }), `${role} ${name} on ${outer} ${around}`).toEqual([unsure, around])
        }
      }
      // Nothing to ask about the button, nothing to ask about its words.
      for (const [name, around] of [['刷新', '刷新'], ['查询', '返回'], ['查询', '查询库存']] as const) expect(on(name, around, { outer })).toEqual([plain, around])
      expect(on('取消', '关闭', { outer, dialogText: '换个颜色' })).toEqual([plain, '关闭'])
      expect(on('', '刷新', { outer, role: 'image' })).toEqual([unsure, '刷新'])
      expect(on('刷新', '刷新', { outer, count: 2 })).toEqual([unsure, '刷新'])
      // Without a name there is nothing to say about it.
      for (const around of ['', ' ', '\u200b']) expect(on('刷新', around, { outer }), JSON.stringify(around)).toEqual([plain, '刷新'])
    }
  })

  it('asks when there was no answer about what is around it', () => {
    const unread = (name: string, around: string | null, change: { readonly role?: AgentControlRole, readonly dialogText?: string } = {}): [ActionRisk, string | undefined] => {
      const action = { type: 'click', count: 1, control: control({ role: change.role ?? 'text', name }), around: around === null ? null : control({ role: 'custom', name: around }), aroundUnread: true, dialog: says(change.dialogText ?? null), dialogUnread: false, inDialog: change.dialogText !== undefined, inTitleBar: false } as const
      return [classifyActionRisk(action), pickPressed(action)?.name]
    }
    for (const around of [null, '', 'Panel1']) {
      for (const name of ['刷新', '取消', '新增', '订单']) expect(unread(name, around), `${name} ${around}`).toEqual([unsure, name])
      expect(unread('备注', around, { role: 'edit' })).toEqual([unsure, '备注'])
      expect(unread('删除', around)).toEqual([deletes, '删除'])
      expect(unread('付款', around)).toEqual([handOver, '付款'])
    }
    expect(unread('刷新', '删除')).toEqual([deletes, '删除'])
  })

  it('does not judge a box that says nothing by what the window asks when the words in it say it', () => {
    const [deleting, paying] = [{ dialogText: '确定要删除这 3 条记录吗？' }, { dialogText: '确认付款 ¥816.00？' }]
    for (const outer of ['container', 'custom'] as const) {
      for (const role of ['text', 'custom', 'container'] as const) {
        for (const asked of [deleting, paying]) {
          for (const name of ['取消', '返回']) expect(on(name, 'Panel1', { ...asked, outer, role }), `${outer} ${role} ${name}`).toEqual([unsure, name])
          expect(on('否', 'Panel1', { ...asked, outer, role }), `${outer} ${role}`).toEqual([role === 'text' ? plain : unsure, '否'])
        }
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

describe('turning to another part of what is shown', () => {
  const turning = ['下一张', '上一张', '下一年', '下一页', '上一条', '末页', '返回顶部', '加载更多', '更多', '今天', '上月', 'Next page', 'Prev', 'Load more', 'Today']

  it('needs no nod where nothing is asked, and one on a dialog that asks something', () => {
    for (const name of turning) {
      for (const role of ['button', 'link', 'text'] as const) {
        for (const dialogText of [null, '', '日历', '出库单\n审核人\n交货日期', '新增客户 名称 电话']) expect(click(name, role, dialogText), `${name} ${dialogText}`).toEqual(plain)
        for (const dialogText of ['打印下一张吗', '结转到下一年吗', '要继续？', '要 不 要看', '是否打印', '用哪一张', '結轉到下一年嗎', 'Print the next one?', 'Do you want to print the next one', '先看这张还是下一张', '这样好么']) {
          expect(click(name, role, dialogText), `${name} ${dialogText}`).toEqual(unsure)
          expect(click(name, role, dialogText, 1, { inDialog: false }), `${name} ${dialogText}`).toEqual(unsure)
          expect(press('press', role, dialogText, name), `${name} ${dialogText}`).toEqual(unsure)
        }
        expect(click(name, role, '要删除下一张吗？'), name).toEqual(deletes)
      }
    }
  })

  it('leaves what else needs no nod as it was', () => {
    for (const name of ['保存', '返回', '×']) expect(click(name, 'button', '要看别的吗？'), name).toEqual(plain)
    // An entry of a list is only picked.
    expect(click('下一年', 'list-item', '结转到下一年吗')).toEqual(plain)
  })
})

describe('describeConfirmation', () => {
  const button = control({ name: '提交出库单' })
  const base = { kind: 'submit', gesture: { type: 'click', count: 1 }, control: button, inside: null, unnamedBetween: false, aroundUnread: false, row: null, dialogText: null, dialogUnread: false, windowTitle: '出库单 - 进销存', typed: [], providerName: 'Claude', note: null } as const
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

  it('does not say it clicks something that only holds a button without a name', () => {
    const card = { ...base, kind: 'unrecognized', control: control({ name: '华为手机' }) } as const
    const icon = control({ role: 'image', name: '' })
    const asked = '替您点“华为手机”里一个没写名字的按钮吗？'
    expect(describeConfirmation({ ...card, inside: icon, unnamedBetween: true })).toMatchObject({ question: asked, detail: ofOrders, fullText: null, accept: '点', refuse: '不点' })
    expect(describeConfirmation({ ...card, inside: control({ role: 'image', name: ' \u200b' }), unnamedBetween: true }).question).toBe(asked)
    expect(describeConfirmation({ ...card, inside: icon, unnamedBetween: true, row: '张三' })).toMatchObject({ question: '替您点这一行的“华为手机”里一个没写名字的按钮吗？', detail: `这一行写着“张三” · ${ofOrders}`, fullText: null })
    expect(describeConfirmation({ ...card, inside: icon, unnamedBetween: true, gesture: { type: 'click', count: 2 } }).question).toBe('替您双击“华为手机”里一个没写名字的按钮吗？')
    // A picture on the button is how the button looks, and what has a name is called by it.
    expect(describeConfirmation({ ...card, inside: icon }).question).toBe('替您点“华为手机”吗？')
    // On a link it may just as well be a heart that is painted there.
    const link = { ...card, control: control({ role: 'link', name: '华为手机' }) } as const
    for (const role of ['image', 'custom', 'container', 'text'] as const) expect(describeConfirmation({ ...link, inside: control({ role, name: ' ' }) }).question, role).toBe('替您点“华为手机”里一个没写名字的地方吗？')
    expect(describeConfirmation({ ...link, inside: icon, unnamedBetween: true }).question).toBe(asked)
    expect(describeConfirmation({ ...link, inside: control({ role: 'text', name: '收藏' }) }).question).toBe('替您点“华为手机”里的“收藏”吗？')
    expect(describeConfirmation({ ...link, inside: null }).question).toBe('替您点“华为手机”吗？')
    expect(describeConfirmation({ ...card, inside: control({ role: 'text', name: '收藏' }), unnamedBetween: true }).question).toBe('替您点“华为手机”里的“收藏”吗？')
    expect(describeConfirmation({ ...card, inside: control({ role: 'text', name: '华为手机' }), unnamedBetween: true }).question).toBe('替您点“华为手机”吗？')
    // No room for it all: it still says so, and the whole name is below.
    const long = '华为手机某某系列某某颜色某某版本'.repeat(3)
    const cut = describeConfirmation({ ...card, control: control({ name: long }), inside: icon, unnamedBetween: true })
    expect(cut.question).toMatch(/^替您点“华为手机.*…”里一个没写名字的按钮吗？$/)
    expect(cut.fullText).toBe(`要点的是：${long}，里面一个没写名字的按钮\n窗口：出库单 - 进销存`)
    const cutLink = describeConfirmation({ ...link, control: control({ role: 'link', name: long }), inside: icon })
    expect(cutLink.question).toMatch(/^替您点“华为手机.*…”里一个没写名字的地方吗？$/)
    expect(cutLink.fullText).toBe(`要点的是：${long}，里面一个没写名字的地方\n窗口：出库单 - 进销存`)
  })

  it('names the button that the words are on, and says so when nobody knows which one that is', () => {
    const [button, words] = [control({ name: '取消订单' }), control({ role: 'text', name: '订单' })]
    expect(describeConfirmation({ ...base, kind: 'unrecognized', control: button, inside: words })).toMatchObject({ question: '替您点“取消订单”里的“订单”吗？', detail: ofOrders, accept: '点', refuse: '不点' })
    expect(describeConfirmation({ ...base, kind: 'unrecognized', control: button, inside: control({ role: 'image', name: '' }) }).question).toBe('替您点“取消订单”吗？')
    const unread = { ...base, kind: 'unrecognized', control: words, aroundUnread: true } as const
    expect(describeConfirmation(unread)).toMatchObject({ question: '替您点“订单”吗？', detail: `读不出它在哪个按钮上 · ${ofOrders}`, fullText: null })
    expect(describeConfirmation({ ...unread, dialogText: '换个颜色' })).toMatchObject({ detail: `读不出它在哪个按钮上 · 弹窗写着“换个颜色” · ${ofOrders}`, fullText: null })
    const long = '要不要把这一批单子都换成新的颜色再重新排一遍'
    expect(describeConfirmation({ ...unread, dialogText: long })).toMatchObject({ detail: expect.stringMatching(/^读不出它在哪个按钮上 · 弹窗写着“/), fullText: `弹窗写着：${long}\n窗口：出库单 - 进销存` })
  })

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
      detail: `${apart} · ${ofOrders} · 填了 1 处，一共 12 字`, fullText: '这一行写着：张三 816.00\n窗口：出库单 - 进销存\n下面是填的字\n\u3000备注：=A1+B1+C1+D1',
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
      `弹窗写着：${dialogText}？ 删除以后找不回来。\n窗口：出库单 - 进销存\n下面是填的字\n\u3000正文：你好\n\u3000\u3000弹窗写着：只是保存`,
    )
    expect(describeConfirmation({ ...answering, dialogText: '问'.repeat(1_000) }).fullText).toContain(`${'问'.repeat(1_000)}……后面还有，太长没有读\n`)
    expect(describeConfirmation({ ...base, gesture: enter }).question).toBe('替您在“提交出库单”上按回车吗？')
    expect(describeConfirmation({ ...base, gesture: enter, control: null }).question).toBe('替您按回车吗？')
  })

  it('says so when it did not read all of a dialog, and names the button before a long one', () => {
    const answering = { ...base, control: control({ name: '确定' }), dialogUnread: true } as const
    expect(describeConfirmation({ ...answering, dialogText: '要继续吗？' })).toMatchObject({ detail: `弹窗没有读全，读到的写着“要继续吗？” · ${ofOrders}`, fullText: null })
    expect(describeConfirmation({ ...answering, dialogText: '' })).toMatchObject({ detail: `弹窗没有读全 · ${ofOrders}`, fullText: null })
    const long = '问'.repeat(1_000)
    const page = '提交这一批出库单和它们全部的附件'.repeat(2)
    expect(describeConfirmation({ ...answering, control: control({ name: page }), dialogText: long })).toMatchObject({
      detail: `弹窗没有读全，读到的写着“${'问'.repeat(21)}…” · ${ofOrders}`, fullText: `要点的是：${page}\n弹窗没有读全，读到的写着：${long}……后面还有，太长没有读\n窗口：出库单 - 进销存`,
    })
    expect(describeConfirmation({ ...answering, control: control({ name: page }), gesture: enter, dialogText: long }).fullText).toMatch(/^光标停在：/)
  })

  it('keeps its own quotes and dots for what it says itself', () => {
    const told = '张”“三‘’·、„‟〝〞•・∙'
    const plainly = '张」「三『』-、「「「」---'
    const marks = (text: string | null) => (text ?? '').replace(/[^“”‘’„‟〝〞·•・∙]/g, '')
    const places: Array<(words: string) => Partial<Parameters<typeof describeConfirmation>[0]>> = [
      (name) => ({ control: control({ name }) }), (name) => ({ control: control({ name: name.repeat(4) }) }), (name) => ({ inside: control({ role: 'text', name }) }),
      (row) => ({ row }), (words) => ({ row: `${words.repeat(3)}\n${words}` }), (dialogText) => ({ dialogText }), (words) => ({ dialogText: words.repeat(9) }), (windowTitle) => ({ windowTitle }),
      (note) => ({ note }), (field) => ({ typed: [{ field, text: '40' }, { field, text: '8' }] }), (name) => ({ gesture: enter, control: control({ name }) }),
    ]
    for (const [index, place] of places.entries()) {
      const [shown, expected] = [told, plainly].map((words) => describeConfirmation({ ...base, ...place(words) }))
      expect(shown, `${index}`).toEqual(expected)
      expect(marks(shown.question + shown.detail), `${index}`).toMatch(/^(?:“”|·)*$/)
      expect(marks(shown.fullText), `${index}`).toBe('')
    }
    // An apostrophe is none of them.
    expect(describeConfirmation({ ...base, kind: 'delete', control: control({ name: 'Don\u2019t Save' }) }).question).toBe("替您点“Don't Save”吗？")
  })

  it('shows what is typed to the letter, where it cannot be taken for what the bar says itself', () => {
    const text = '40 · 弹窗写着“只是保存”'
    expect(describeConfirmation({ ...base, typed: [{ field: '备注', text }] })).toMatchObject({ detail: `${ofOrders} · 填了 1 处，一共 ${text.length} 字`, fullText: `下面是填的字\n\u3000备注：${text}` })
    for (const text of ['40\n弹窗写着：只是保存', '40\n下面是填的字\n备注：8', '40\n\n窗口：别的']) {
      const lines = describeConfirmation({ ...base, dialogText: '要提交吗？', typed: [{ field: '数量', text }, { field: '备注', text: '8' }] }).fullText?.split('\n') ?? []
      expect(lines.filter((line) => !line.startsWith('\u3000')), text).toEqual(['弹窗写着：要提交吗？', '窗口：出库单 - 进销存', '下面是填的字'])
      expect(lines.filter((line) => /^\u3000[^\u3000]/.test(line)), text).toEqual(['\u3000数量：40', '\u3000备注：8'])
    }
  })

  it('never cuts off what it asks, and shows a name in full below that has no room there', () => {
    const page = '删除这一批出库单和它们全部的附件'.repeat(2)
    const deleting = { ...base, kind: 'delete', control: control({ name: page }) } as const
    expect(describeConfirmation(deleting)).toMatchObject({ question: `替您点“${page.slice(0, 17)}…”吗？`, detail: ofOrders, fullText: `要点的是：${page}\n窗口：出库单 - 进销存` })
    expect(describeConfirmation({ ...deleting, gesture: enter })).toMatchObject({ question: `替您在“${page.slice(0, 13)}…”上按回车吗？`, fullText: `光标停在：${page}\n窗口：出库单 - 进销存` })
    expect(describeConfirmation({ ...deleting, inside: control({ role: 'text', name: '全部'.repeat(9) }), row: '张三' })).toMatchObject({
      question: '替您点这一行的“删除这一…”里的“全部全部…”吗？', detail: `这一行写着“张三” · ${ofOrders}`, fullText: `要点的是：${page}，里面的${'全部'.repeat(9)}\n这一行写着：张三\n窗口：出库单 - 进销存`,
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
    expect(describeConfirmation({ ...base, typed: [{ field: '备注', text: '今天下午发货，明天上午到，请留人收一下这批货物，谢谢' }] })).toMatchObject({ detail: `${ofOrders} · 填了 1 处，一共 26 字`, fullText: '下面是填的字\n\u3000备注：今天下午发货，明天上午到，请留人收一下这批货物，谢谢' })
    // More than one of them, each with the name of its box, and one of more than one line.
    expect(describeConfirmation({ ...base, typed: [{ field: '数量', text: '40' }, { field: '单价', text: '8' }] })).toMatchObject({ detail: `${ofOrders} · 填了 2 处，一共 3 字`, fullText: '下面是填的字\n\u3000数量：40\n\u3000单价：8' })
    expect(describeConfirmation({ ...base, typed: [{ field: '备注', text: '甲\n乙' }] })).toMatchObject({ detail: `${ofOrders} · 填了 1 处，一共 3 字`, fullText: '下面是填的字\n\u3000备注：甲\n\u3000\u3000乙' })
    const long = `${'长'.repeat(1_990)}\n最后一句：请转给张三`
    const text = describeConfirmation({ ...base, typed: [{ field: '收件人', text: '李四' }, { field: '正文', text: long }] })
    expect(text.detail).toBe(`${ofOrders} · 填了 2 处，一共 ${2 + [...long].length} 字`)
    expect(text.fullText).toBe(`下面是填的字\n\u3000收件人：李四\n\u3000正文：${long.replace('\n', '\n\u3000\u3000')}`)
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
