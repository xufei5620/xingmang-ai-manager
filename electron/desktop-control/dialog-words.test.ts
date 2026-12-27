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

/** 在这个弹窗里按回车。 */
function enter(...written: readonly Written[]): string {
  const risk = classifyActionRisk({ type: 'key', effect: 'submit', focused: control({ role: 'edit', name: '备注' }), dialog: lines(...written), dialogUnread: false, inDialog: true, inTitleBar: false })
  return risk.level === 'plain' ? 'plain' : risk.level === 'hand-over' ? risk.reason : risk.kind
}

const agreeing = ['确定', '是', '提交', '下一步', '继续', '完成', '好的', 'OK', '就这么办', '导出']
/** 写在标题、话里以外的地方。 */
const elsewhere = ['field', 'choice', 'data'] as const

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
      title: '采购单', said: ['这张单子还没有付款。', '要保存更改吗?', '是否付款'], shown: ['已付款', '付款'], choices: ['转账', '保存后立即付款'], fields: ['结算方式', '区分大小写'], data: ['已付款'], isForm: true, isPaper: true, spoken: 'payment', pays: true,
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
    // 引号里写着付多少钱的，是在说付款。
    for (const text of ['“确认付款 ¥816.00”的更改', '要保留“付款 816 元”的修改吗？', 'Save changes to "Pay $816"?', '“转账 1,200”的更改', '“付款 816.00”的更改']) expect(kept(text), text).toMatch(/付款|转账|pay/i)
    for (const text of ['“付款明细2026”的更改', '“付款单 20261227-0001”的更改', '“库存 816 元”的更改', '“付款 816 元.xlsx”的更改', 'Save changes to "Payment 2026"?', 'Save changes to Payment 816.00.xlsx?']) expect(kept(text), text).not.toMatch(/付款|库存|payment/i)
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
    expect(risks(['title', '提示'], ['choice', '立即付款'])).toEqual(['payment', null])
    expect(risks(['title', '提示'], ['choice', '删除原文件'], ['choice', '转账'])).toEqual(['payment', null])
    expect(risks(['title', '提示'], ['choice', '删除原文件'])).toEqual(['delete', null])
    expect(risks(['title', '提示'], ['choice', '已付款'], ['choice', '删除原文件'])).toEqual(['delete', null])
    expect(risks(['title', '提示'], ['field', '付款记录'], ['said', '确定要删除吗？'])).toEqual(['delete', 'delete'])
    expect(risks(['title', '提示'], ['field', '付款金额'])).toEqual(['payment', null])
    expect(risks(['title', '提示'], ['field', '付款方式'], ['data', 'Delete it?'])).toEqual([null, null])
    // 拆开了的字照样连着看。
    expect(risks(['title', '提示'], ['said', '付'], ['said', '款'])).toEqual(['payment', 'payment'])
  })

  it('leaves whatever agrees to the customer wherever paying is written', () => {
    const texts = [
      '确认付款 ¥816.00 给张三吗？', '立即付款', '请支付 816.00 元', '付款金额', '付款金额：816.00', '实付 ¥816.00', '余额支付', '支付方式', '支付方式：余额支付', '付款账户', '付款日期', '付款时间', '付款条件', '保存后立即付款', '同时付款', '确定后自动扣款', '充值 100 元', '充值卡', '转账手续费',
      '客户说后天付款', '已付款，还要再付款', '已付款？', '已付款 816.00', '待付款', '待支付', '未付款', '尚未支付', '还没有付款', '部分付款', '付款中', '付款状态', '付款状态：待付款', '未付款 / 已付款', '已下单', '待付款完成', '付款单', '结算方式：银行转账', '付款方式：立即', 'Pay now', 'Payment method',
    ]
    for (const text of texts) for (const from of elsewhere) {
      const written: readonly Written[] = [['title', '提示'], ['said', '请核对以下信息'], [from, text]]
      expect(agreeing.map((name) => press(name, ...written)), `${from} ${text}`).toEqual(agreeing.map(() => 'payment'))
      expect(enter(...written), `${from} ${text}`).toBe('payment')
    }
    // 标题里、弹窗自己的话里的，一样都不放过。
    for (const from of ['title', 'said', 'shown'] as const) for (const text of ['已付款', '付款记录', '付款单录入', '待付款']) expect(press('确定', [from, text], ['data', '张三']), `${from} ${text}`).toBe('payment')
    // 同一个窗口里，不会答应什么的那几个照旧不问。
    for (const from of ['choice', 'data'] as const) for (const text of ['客户说后天付款', '待付款', '确认付款 ¥816.00']) expect(['查询', '刷新', '下一页', '全选', '新增行', '取消', '关闭'].map((name) => press(name, ['title', '选择订单'], ['field', '备注'], [from, text])), `${from} ${text}`).toEqual(Array.from({ length: 7 }, () => 'plain'))
  })

  it('asks instead only where what is written plainly pays nothing', () => {
    const told = (...written: readonly Written[]): readonly string[] => [press('确定', ['title', '选择订单'], ...written), enter(['title', '选择订单'], ...written)]
    const asked = ['submit', 'submit'], left = ['payment', 'payment']
    for (const text of ['已付款', '已支付', '已经付款', '已结清', '付款完成', '付款记录', '充值历史', '付款明细.xlsx', 'D:\\付款\\付款明细.xlsx', '结算方式', '付款方式：', '付款方式（必填）*', '付款方式：月结', '货物 816.00']) {
      expect(told(['field', '备注'], ['data', text], ['data', '816.00']), text).toEqual(asked)
    }
    for (const from of ['field', 'choice'] as const) expect(told([from, '付款方式'], ['data', '816.00']), from).toEqual(asked)
    expect(told(['said', '付款方式：月结'])).toEqual(asked)
    // 别处写着有一笔钱要付的，说得清的那几样也不算说得清了。
    for (const text of ['应付', '应付金额：816.00', '实付', '需付 816.00', '待付金额']) for (const known of ['已付款', '付款方式', '付款记录'] as const) expect(told(['said', text], ['data', known]), `${text} ${known}`).toEqual(left)
    expect(told(['said', '应付金额：816.00'])).toEqual(asked)
    // 怎么付的那一格，填着、挑着的是点一下钱就出去的。
    for (const text of ['余额', '微信', '银联', '银行卡(尾号 1234)', '余额(816.00)']) {
      for (const from of ['choice', 'data', 'said'] as const) expect(told(['field', '付款方式'], [from, text]), `${from} ${text}`).toEqual(left)
      expect(told(['data', '已付款'], ['data', text]), text).toEqual(asked)
    }
    expect(told(['field', '付款方式'], ['choice', '现金'], ['choice', '月结'])).toEqual(asked)
    expect(told(['field', '付款方式'], ['choice', '转账'])).toEqual(left)
  })

  it('leaves agreeing to the customer where how it is paid is picked from a drop-down', () => {
    const order: readonly Written[] = [['title', '采购单'], ['field', '供应商'], ['data', '华为']]
    for (const text of ['付款方式', '结算方式：', '支付方式', '付款方式（必填）*']) {
      for (const rest of [[], [['data', '月结']]] as const) {
        const picked = [...order, ['pick', text], ...rest] as const
        expect([agreeing.map((name) => press(name, ...picked)), enter(...picked)].flat(), text).toEqual(Array.from({ length: agreeing.length + 1 }, () => 'payment'))
        expect(['查询', '刷新', '下一页', '全选', '新增行', '取消', '保存'].map((name) => press(name, ...picked)), text).toEqual(Array.from({ length: 7 }, () => 'plain'))
      }
    }
    // 别的都跟输入框前面的一样。
    expect(press('确定', ...order, ['pick', '仓库'])).toBe('submit')
    expect(press('确定', ...order, ['field', '结算方式'], ['data', '月结'], ['pick', '仓库'])).toBe('submit')
    expect(words(['title', '付款单录入'], ['pick', '仓库'])).toMatchObject({ fields: ['仓库'], isForm: true, spoken: null })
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

  it('hands saving over wherever the dialog asks and says itself that it pays', () => {
    const paying: readonly (readonly Written[])[] = [
      // 写成一句，写成两句、两段。
      [['said', '这张单子还没有付款，要保存更改吗？']],
      [['said', '这张单子还没有付款。要保存更改吗？']],
      [['said', '这张单子还没有付款。'], ['said', '要保存更改吗？']],
      [['said', '保存以后不能修改。'], ['said', '将付款 816.00 元']],
      [['said', '是否继续？'], ['shown', '付款']],
      [['said', '是否继续？'], ['said', '将付'], ['said', '816.00 元']],
      // 写在标题里。
      [['title', '确认付款'], ['said', '要保存更改吗？']],
      [['title', '付款确认'], ['said', '是否继续？'], ['field', '备注']],
      [['title', '保存付款单']],
      // 写在勾选框上。
      [['choice', '保存后立即付款']],
      [['choice', '立即付款'], ['said', '要保存更改吗？']],
      [['title', '采购单'], ['field', '供应商'], ['choice', '同时付款'], ['said', '保存后将自动提交审核']],
      [['field', '付款方式'], ['choice', '转账'], ['said', '要保存更改吗？']],
      [['choice', '立即付款'], ['choice', '删除原来的'], ['said', '要保存更改吗？']],
    ]
    for (const written of paying) for (const name of ['保存', '保存(S)', 'Save']) expect(press(name, ['title', '提示'], ...written), `${name} ${JSON.stringify(written)}`).toBe('payment')
    // 标题只是单子的名字、一格的名字、列表里的字、文件名，都不是弹窗在说会付款。
    const known: ReadonlyArray<readonly [string, readonly Written[]]> = [
      ['unrecognized', [['title', '付款单'], ['said', '要保存更改吗？']]],
      ['unrecognized', [['title', '付款单录入'], ['field', '备注'], ['said', '是否保存对这张单子的修改？']]],
      ['unrecognized', [['title', '提示'], ['data', '已付款'], ['said', '要保存更改吗？']]],
      ['plain', [['title', '提示'], ['field', '付款方式'], ['field', '付款金额'], ['said', '要保存更改吗？']]],
      ['plain', [['title', '付款明细.xlsx'], ['said', '是否保存对“付款明细.xlsx”的更改？']]],
      ['plain', [['title', '提示'], ['said', '要保存更改吗？']]],
      // 一句问话都没有的，照旧先问。
      ['unrecognized', [['title', '提示'], ['said', '这张单子还没有付款。']]],
      ['unrecognized', [['title', '采购单'], ['choice', '同时付款']]],
    ]
    for (const [expected, written] of known) expect(press('保存', ...written), JSON.stringify(written)).toBe(expected)
  })

  it('knows a paper by its name', () => {
    const papers = ['付款单', '付款单录入', '付款记录', '新增付款单', '采购单', '提示', ''], others = ['确认付款', '确认付款单', '审核付款单', '付款', '付款确认', '支付订单', '付款单位', '要付款吗？', '删除记录']
    for (const title of papers) expect(words(['title', title]).isPaper, title).toBe(true)
    for (const title of others) expect(words(['title', title]).isPaper, title).toBe(false)
  })

  it('tells what else saving does from what the dialog says', () => {
    const saving = (...written: readonly Written[]): string | null => readRetreat('保存', words(...written), null, true)
    expect(saving(['said', '保存后立即付款，确定吗？'])).toBe('pays')
    expect(saving(['said', '现在付款吗？'])).toBe('pays')
    expect(saving(['title', '保存付款单'])).toBe('pays')
    expect(saving(['shown', '保存并付款'])).toBe('pays')
    expect(saving(['choice', '保存后立即付款'])).toBe('pays')
    expect(saving(['choice', '删除原来的'], ['said', '要保存更改吗？'])).toBe('loses-work')
    expect(saving(['said', '这张单子还没有付款。要保存更改吗？'])).toBe('pays')
    expect(saving(['title', '付款单'], ['said', '要保存更改吗？'])).toBe('unclear')
    expect(saving(['choice', '立即付款'], ['said', '要保存更改吗？'])).toBe('pays')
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

  it('asks before saving where a box to tick does something along with it', () => {
    const saving = (...written: readonly Written[]): string | null => readRetreat('保存', words(['title', '采购单'], ['field', '供应商'], ...written), null, true)
    expect(['同时付款', '审核后付款', '自动扣款', '付款', '转账', '生成付款单'].map((text) => saving(['choice', text]))).toEqual(Array.from({ length: 6 }, () => 'unclear'))
    expect(['同时删除原文件', '删除原文件', '清空原来的明细', '同时作废原单', '保存后停用', 'Delete the original'].map((text) => saving(['choice', text]))).toEqual(Array.from({ length: 6 }, () => 'loses-work'))
    expect(saving(['choice', '同时付款'], ['choice', '删除原文件'])).toBe('loses-work')
    // 在挑怎么付、挑这张单子是什么状态的，不是跟着保存一起办。
    expect(['转账', '微信支付', '货到付款'].map((text) => saving(['field', '付款方式'], ['choice', text]))).toEqual(['safe', 'safe', 'safe'])
    expect(['同时付款', '审核后付款', '保存后付款'].map((text) => saving(['field', '付款方式'], ['choice', text]))).toEqual(['unclear', 'unclear', 'pays'])
    expect(['停用', '作废', '已付款', '已删除', '是否含税', '自动提交审核'].map((text) => saving(['choice', text]))).toEqual(Array.from({ length: 6 }, () => 'safe'))
    expect(saving(['data', '同时付款'])).toBe('safe')
  })

  it('knows that something is not saved yet however it is put', () => {
    const leaving = (from: DialogLine['from'], text: string): readonly string[] => ['×', '关闭', '返回', '稍后', '否'].map((name) => press(name, ['title', '提示'], [from, text]))
    for (const text of ['没存', '还没有存盘', '您有内容没存，确定离开？', '没有存过', '单据没存', '还没存的单号']) for (const from of ['said', 'shown', 'field', 'choice', 'data'] as const) expect(leaving(from, text), `${from} ${text}`).toEqual(Array.from({ length: 5 }, () => 'delete'))
    for (const text of ['没有存货', '没存货', '没有存储卡']) expect(leaving('said', text).slice(0, 4), text).toEqual(['plain', 'plain', 'plain', 'plain'])
  })

  it('never lets what is listed say that it is about paying', () => {
    const listed: readonly Written[] = [['title', '选择订单'], ['data', '已付款'], ['data', '客户说后天付款'], ['data', '要删除的'], ['field', '备注']]
    expect(['查询', '刷新', '下一页', '全选', '新增行', '返回', '取消', '关闭', '保存', '×'].map((name) => press(name, ...listed))).toEqual(Array.from({ length: 10 }, () => 'plain'))
    expect(press('否', ['title', '付款单录入'], ['field', '备注'], ['data', '张三'])).toBe('unrecognized')
    expect(press('否', ['title', '确认付款'], ['field', '备注'], ['data', '张三'])).toBe('plain')
    const ticking: readonly Written[] = [['title', '提示'], ['said', '换个颜色'], ['choice', '立即付款'], ['choice', '删除原文件']]
    expect(['取消', '关闭', '返回', '查询', '×'].map((name) => press(name, ...ticking))).toEqual(Array.from({ length: 5 }, () => 'plain'))
    expect(['否', '付款', '删除'].map((name) => press(name, ...listed))).toEqual(['unrecognized', 'payment', 'delete'])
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
