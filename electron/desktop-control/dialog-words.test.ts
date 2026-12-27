import { describe, expect, it } from 'vitest'

import { mayAnswerDialog, readRetreat } from './command-words'
import { findAgreedRisk, isFieldName, joinDialogText, sortDialogWords } from './dialog-words'
import { control } from './fixtures.test-support'
import type { DialogLine } from './protocol'
import { classifyActionRisk } from './risky-actions'

type Written = readonly [DialogLine['from'], string]

function lines(...written: readonly Written[]): readonly DialogLine[] {
  return written.map(([from, text]) => ({ from, text }))
}

function words(...written: readonly Written[]): ReturnType<typeof sortDialogWords> {
  return sortDialogWords(lines(...written))
}

/** 在这个弹窗里按这个按钮。 */
function press(name: string, ...written: readonly Written[]): string {
  const risk = classifyActionRisk({ type: 'click', count: 1, control: control({ role: 'button', name }), around: null, aroundUnread: false, dialog: lines(...written), dialogUnread: false, inDialog: true, inTitleBar: false })
  return risk.level === 'plain' ? 'plain' : risk.level === 'hand-over' ? risk.reason : risk.kind
}

describe('what a dialog says', () => {
  it('knows the name of a field from a sentence', () => {
    const fields = [
      '供应商', '备注', '查找内容(N):', '结算方式', '付款方式', '付款方式（必填） *', '付款日期', '付款金额', '付款人', '支付方式：', '审核人', '审核状态', '提交日期', '删除原因', '保存到', '保存路径', '文件名', '替换为(P):', '是否含税', '是否启用', '是否已付款', '是否开票', '是否默认',
      'Payment method:', 'Save to', 'Name', 'Replace with',
    ]
    const sentences = [
      '是否付款', '是否删除', '是否保存', '是否保留', '是否备份', '是否取消', '是否提交', '是否覆盖原来的', '是否启用？', '是否启用该账户并继续使用它', '请先付款', '保存后立即付款', '确认付款', '付款', '立即付款', '删除', '转账', '修改后不能恢复', '要修改吗', '还没有保存',
      '这个名字实在是太长了一眼看不完', 'Do you agree', 'Pay now', 'Your changes', '',
    ]
    expect(fields.filter((text) => !isFieldName(text))).toEqual([])
    expect(sentences.filter((text) => text && isFieldName(text))).toEqual([])
  })

  it('keeps apart what it says, what stands on it, what a field is called and what is data', () => {
    expect(words(['title', '采购单'], ['said', '这张单子还没有付款。要保存更改吗？'], ['field', '结算方式'], ['data', '已付款'], ['choice', '转账'], ['choice', '区分大小写'], ['choice', '保存后立即付款'], ['said', '已付款'], ['shown', '付款'], ['field', '是否付款'])).toEqual({
      title: '采购单', said: ['这张单子还没有付款。', '要保存更改吗?', '是否付款'], shown: ['已付款', '付款'], choices: ['转账', '保存后立即付款'], fields: ['结算方式', '区分大小写'], data: ['已付款'], isForm: true, spoken: 'payment',
      whole: '采购单 这张单子还没有付款。要保存更改吗? 结算方式 已付款 转账 区分大小写 保存后立即付款 已付款 付款 是否付款', unlabelled: '采购单 这张单子还没有付款。要保存更改吗? 已付款 转账 保存后立即付款 已付款 付款 是否付款',
      unsettled: '采购单 这张单子还没有付款。要保存更改吗? 结算方式 已付款 转账 区分大小写 保存后立即付款 已付款 付款 是否付款',
    })
    // 写在哪拿不准的，只有怎么看都是一格名字的才算一格。
    expect(words(['said', '付款方式'], ['said', '付款金额'], ['said', '供应商'], ['said', '是否启用'])).toMatchObject({ said: ['付款金额', '供应商', '是否启用'], fields: ['付款方式'], isForm: false })
    expect(words(['shown', '付款方式'], ['shown', '付款信息'], ['shown', '基本资料'], ['shown', '确认付款 816.00'])).toMatchObject({ said: ['确认付款 816.00'], shown: ['付款信息'], fields: ['付款方式', '基本资料'] })
    // 名字跟填着的写在一起的，拆开来看。
    expect(words(['said', '付款方式：月结'], ['said', '付款状态: 已付款'], ['shown', '是否含税：是'], ['said', '付款日期：2026-12-28 10:30'])).toMatchObject({ said: [], shown: [], fields: ['付款方式', '付款状态', '是否含税', '付款日期'], data: ['月结', '已付款', '是', '2026-12-28 10:30'], isForm: true })
    for (const value of ['微信支付', '银行转账', '货到付款']) expect(words(['said', `付款方式：${value}`]), value).toMatchObject({ said: [], fields: ['付款方式'], data: [value], spoken: null })
    for (const text of ['付款金额：816.00', '删除方式：彻底删除', '付款方式：确认付款', '付款方式：立即付款', '保存状态：未保存', '付款方式：现在付款吗', '是否付款：是', '提示：已付款', '付款方式：', '付款：月结', '付款期限：过了今天就不能再付款，请现在付款']) expect(words(['said', text]).data, text).toEqual([])
    expect(words(['title', '付款方式：月结'], ['choice', '付款方式：月结'])).toMatchObject({ fields: [], data: [] })
    // 里面又写了一遍标题的，不算它说的话。
    expect(words(['title', '新增采购单'], ['said', '新增 采购单'], ['said', '新增采购单吗？'])).toMatchObject({ said: ['新增采购单吗?'] })
    expect(words()).toMatchObject({ title: '', said: [], whole: '', isForm: false })
  })

  it('does not read the name of a file as something the dialog says', () => {
    const kept = (text: string): string => words(['said', text]).said.join('')
    for (const text of [
      '是否保存对“付款明细.xlsx”的更改？', '是否保存对“付款明细”的更改？', '是否要保存对 付款明细.txt 的更改?', '是否将更改保存到 D:\\付款\\付款明细.txt?', '要打开《付款说明.docx》吗？',
      "Do you want to save changes to 'Payment.xlsx'?", 'Save changes to payment.docx?', 'Do you want to save the changes you made to “payment”?', '付款明细.xlsx',
    ]) {
      expect(kept(text), text).not.toMatch(/付款|payment/i)
    }
    for (const text of ['付款后生成回单.pdf，是否保存？', '是否保存对“付款明细.xlsx”的更改并付款？', '要“付款”吗？', '对这次付款的更改', '确认付款：816.00', 'Pay for changes to your plan?']) {
      expect(kept(text), text).toMatch(/付款|pay/i)
    }
  })

  it('tells what is agreed to, what is asked and what is said', () => {
    const risks = (...written: readonly Written[]): readonly (string | null)[] => {
      const sorted = words(...written)
      return [findAgreedRisk(sorted), sorted.spoken]
    }
    expect(risks(['title', '提示'], ['said', '确认付款 816.00 元？'])).toEqual(['payment', 'payment'])
    expect(risks(['title', '提示'], ['said', '确定要删除吗？'], ['data', '已付款'])).toEqual(['delete', 'delete'])
    expect(risks(['title', '付款确认'], ['said', '¥816.00'])).toEqual(['payment', 'payment'])
    expect(risks(['title', '付款单录入'], ['field', '收款人'], ['data', '张三'])).toEqual(['payment', null])
    expect(risks(['title', '现在付款吗？'], ['field', '收款人'], ['data', '张三'])).toEqual(['payment', 'payment'])
    expect(['付款记录', '新增付款单', 'Payment history'].map((title) => risks(['title', title], ['data', '张三'])[1])).toEqual([null, null, null])
    expect(['支付订单', '确认付款', '确认付款单', '立即付款单', '审核付款单', '付款单位', '付款'].map((title) => risks(['title', title], ['data', '张三'])[1])).toEqual(Array.from({ length: 7 }, () => 'payment'))
    expect(risks(['title', '付款单录入'], ['said', '收款人'])).toEqual(['payment', 'payment'])
    expect(risks(['title', '提示'], ['shown', '付款'])).toEqual(['payment', null])
    expect(risks(['title', '提示'], ['choice', '立即付款'])).toEqual([null, null])
    expect(risks(['title', '提示'], ['choice', '删除原文件'], ['choice', '转账'])).toEqual([null, null])
    expect(risks(['title', '提示'], ['choice', '删除原文件'])).toEqual(['delete', null])
    expect(risks(['title', '提示'], ['field', '付款金额'])).toEqual(['payment', null])
    expect(risks(['title', '提示'], ['field', '付款方式'], ['data', '付款'], ['data', 'Delete it?'])).toEqual([null, null])
    // 拆开了的字照样连着看。
    expect(risks(['title', '提示'], ['said', '付'], ['said', '款'])).toEqual(['payment', 'payment'])
  })

  it('takes an ordinary button for an answer only where the dialog itself asks', () => {
    const asks = (name: string, ...written: readonly Written[]): boolean => mayAnswerDialog(name, words(...written))
    expect(asks('查询', ['title', '库存查询'], ['field', '商品名称'])).toBe(false)
    expect(asks('查找下一个(F)', ['title', '查找'], ['field', '查找内容(N):'], ['choice', '向上(U)'])).toBe(false)
    expect(asks('新增明细', ['title', '新增采购单'], ['said', '新增采购单'], ['field', '供应商'])).toBe(false)
    expect(asks('下一条', ['title', '商品资料'], ['field', '是否启用'], ['data', '要停用吗？'])).toBe(false)
    expect(asks('修改', ['title', '要修改吗？'], ['field', '供应商'])).toBe(true)
    expect(asks('修改', ['title', '提示'], ['said', '修改以后不能恢复'])).toBe(true)
    expect(asks('新增客户', ['title', '提示'], ['said', '新增以后不能改名'])).toBe(true)
    expect(asks('刷新', ['title', '提示'], ['said', '还继续吗'])).toBe(true)
    expect(asks('刷新', ['title', '提示'], ['data', '还继续吗'])).toBe(true)
    expect(asks('刷新', ['title', '提示'], ['choice', '还继续吗'])).toBe(true)
    expect(asks('刷新', ['title', '提示'], ['choice', '还继续吗'], ['field', '备注'])).toBe(false)
    expect(asks('修改', ['title', '提示'], ['choice', '修改后通知他'], ['field', '备注'])).toBe(true)
    expect(asks('刷新', ['title', '提示'], ['data', '张三'])).toBe(false)
    expect(asks('刷新', ['title', '提示'], ['said', '换个颜色'], ['data', '还继续吗'])).toBe(false)
    expect(asks('修改', ['title', '提示'], ['data', '修改以后不能恢复'], ['field', '备注'])).toBe(false)
    expect(asks('修改', ['title', '提示'], ['shown', '修改并付款'], ['field', '备注'])).toBe(true)
    expect(asks('保存单据', ['title', '提示'], ['said', '要保存单据吗？'])).toBe(false)
    expect(mayAnswerDialog('刷新', null)).toBe(false)
  })

  it('hands saving over only for what one sentence says', () => {
    const saving = (...written: readonly Written[]): string | null => readRetreat('保存', words(...written), null, true)
    expect(saving(['said', '保存后立即付款，确定吗？'])).toBe('pays')
    expect(saving(['said', '现在付款吗？'])).toBe('pays')
    expect(saving(['title', '保存付款单'])).toBe('pays')
    expect(saving(['shown', '保存并付款'])).toBe('pays')
    expect(saving(['choice', '保存后立即付款'])).toBe('unclear')
    expect(saving(['choice', '删除原来的'], ['said', '要保存更改吗？'])).toBe('loses-work')
    expect(saving(['said', '这张单子还没有付款。要保存更改吗？'])).toBe('unclear')
    expect(saving(['title', '付款单'], ['said', '要保存更改吗？'])).toBe('unclear')
    expect(saving(['choice', '立即付款'], ['said', '要保存更改吗？'])).toBe('unclear')
    expect(saving(['data', '已付款'], ['said', '要保存更改吗？'])).toBe('unclear')
    expect(saving(['data', '保存后立即付款'])).toBe('unclear')
    expect(saving(['data', '待审核'], ['said', '要保存更改吗？'])).toBe('safe')
    expect(saving(['field', '付款方式'], ['said', '要保存更改吗？'])).toBe('safe')
    expect(saving(['field', '是否含税'], ['field', '结算方式'], ['data', '已付款'])).toBe('safe')
    // 没有问话，弹窗自己却在说付款、删除的，也先问。单子叫什么名字不算。
    expect(saving(['said', '这张单子还没有付款。'])).toBe('unclear')
    expect(saving(['title', '确认付款'], ['field', '备注'], ['data', '要修改吗？'])).toBe('unclear')
    expect(saving(['title', '删除确认'], ['data', '张三'])).toBe('unclear')
    expect(saving(['title', '付款单录入'], ['field', '备注'], ['data', '要修改吗？'])).toBe('safe')
    expect(saving(['title', '付款明细.xlsx'], ['data', '张三'])).toBe('safe')
    expect(saving(['said', '保存后将自动提交审核'])).toBe('submits')
    expect(saving(['said', '保存吗？原来的会删除'])).toBe('loses-work')
    expect(saving(['field', '替换为'])).toBe('loses-work')
    expect(readRetreat('保存', null, null, false)).toBe('safe')
  })

  it('never lets what is listed say that it is about paying', () => {
    const listed: readonly Written[] = [['title', '选择订单'], ['data', '已付款'], ['data', '客户说后天付款'], ['data', '要删除的'], ['field', '备注']]
    expect(['查询', '刷新', '下一页', '全选', '新增行', '返回', '取消', '关闭', '保存', '×'].map((name) => press(name, ...listed))).toEqual(Array.from({ length: 10 }, () => 'plain'))
    expect(press('否', ['title', '付款单录入'], ['field', '备注'], ['data', '张三'])).toBe('unrecognized')
    expect(press('否', ['title', '确认付款'], ['field', '备注'], ['data', '张三'])).toBe('plain')
    const ticking: readonly Written[] = [['title', '提示'], ['said', '换个颜色'], ['choice', '立即付款'], ['choice', '删除原文件']]
    expect(['取消', '关闭', '返回', '查询', '保存', '×'].map((name) => press(name, ...ticking))).toEqual(Array.from({ length: 6 }, () => 'plain'))
    expect(['确定', '否', '选择', '付款', '删除'].map((name) => press(name, ...listed))).toEqual(['submit', 'unrecognized', 'unrecognized', 'payment', 'delete'])
  })

  it('judges each kind of button by its own share of what is written', () => {
    const paying: readonly Written[] = [['title', '单据'], ['said', '共 1 张'], ['field', '付款金额'], ['data', '816.00']]
    const click = (role: 'check-box' | 'list-item' | 'custom' | 'button', name: string): string => {
      const risk = classifyActionRisk({ type: 'click', count: 1, control: control({ role, name }), around: null, aroundUnread: false, dialog: lines(...paying), dialogUnread: false, inDialog: true, inTitleBar: false })
      return risk.level === 'hand-over' ? risk.reason : risk.level === 'confirm' ? risk.kind : 'plain'
    }
    // 查询、勾一下、选一行不会答应什么；“否”只看弹窗问的是什么。
    expect([click('button', '查询'), click('check-box', '含税'), click('list-item', '张三'), click('button', '否'), click('button', '取消')]).toEqual(['plain', 'plain', 'plain', 'unrecognized', 'plain'])
    // “确定”、不认得的按钮、说不清是什么的一块、回车，都是答应。
    expect([click('button', '确定'), click('button', '就这么办')]).toEqual(['payment', 'payment'])
    expect(click('custom', '就这么办')).toBe('payment')
    expect(classifyActionRisk({ type: 'key', effect: 'submit', focused: control({ role: 'edit', name: '备注' }), dialog: lines(...paying), dialogUnread: false, inDialog: true, inTitleBar: false })).toEqual({ level: 'hand-over', reason: 'payment' })
  })

  it('does not take an order that was called off for the question whether to call it off', () => {
    const leave = (name: string, from: DialogLine['from'], text: string): string => press(name, ['title', '选择订单'], ['said', '共 3 张'], [from, text])
    expect(['已取消', '已经取消', '张三'].map((text) => leave('取消', 'data', text))).toEqual(['plain', 'plain', 'plain'])
    expect(leave('关闭', 'data', '已关闭')).toBe('plain')
    expect(['取消', '要取消吗', '已取消，要恢复吗'].map((text) => leave('取消', 'data', text))).toEqual(['unrecognized', 'unrecognized', 'unrecognized'])
    expect((['said', 'choice', 'shown', 'field'] as const).map((from) => leave('取消', from, '已取消'))).toEqual(Array.from({ length: 4 }, () => 'unrecognized'))
  })

  it('shows the customer everything once', () => {
    expect(joinDialogText(lines(['title', '提示'], ['said', '要保存吗？'], ['data', '张三'], ['data', '张三'], ['field', '提示']))).toBe('提示 要保存吗？ 张三')
  })
})
