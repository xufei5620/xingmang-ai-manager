import { describe, expect, it } from 'vitest'
import { commandWords, findRiskWord, isHarmlessCommand, isStatusText, readRetreat } from './command-words'
import { sortDialogWords } from './dialog-words'
import { says } from './fixtures.test-support'

describe('findRiskWord', () => {
  it('reads traditional spellings and the words of accounting programs', () => {
    for (const name of ['付款', '結帳', '轉帳', '匯款', '儲值', '繳納', '扣款', '付清', '放款', '兌換', '代扣', '付 ¥816', 'Remit', 'Redeem']) expect(findRiskWord(name), name).toBe('payment')
    for (const name of ['刪除', '清除', '作廢', '反结账', '不保留', '還原', 'Void']) expect(findRiskWord(name), name).toBe(name === '反结账' ? 'payment' : 'delete')
    for (const name of ['确定要删除吗？Pay now', 'Are you sure you want to pay? 要覆盖吗', '删除 Transfer']) expect(findRiskWord(name), name).toBe('payment')
    for (const name of ['提交 Delete', '删除 Submit']) expect(findRiskWord(name), name).toBe('delete')
    for (const name of ['確定', '送出', '傳送', '核准', '核销', '红冲', '结转', '申报', '登入']) expect(findRiskWord(name), name).toBe('submit')
  })
})

describe('isHarmlessCommand', () => {
  it('knows the ones that only look, turn a page or can be changed back', () => {
    for (const name of ['新增', '+ 新增', '新增(N)', '新增客户', '查询库存', '查詢', '返回', '展开 ▾', '上一页', '保存(S)', '查看详情 >', 'Next page', 'Show more…']) expect(isHarmlessCommand(name), name).toBe(true)
  })

  it('knows the ones that only turn to another part of what is shown, so that they are not asked about over and over', () => {
    for (const name of ['下一页', '上一页', '展开', '收起', '刷新', '查询', '返回', '上一张', '下一张', '上一屏', '下一屏', '上一周', '下一周', '上一月', '下一月', '上一年', '下一年', '返回顶部', '回到顶部', '加载更多', 'Prev', 'Back to top', 'Load more']) expect(isHarmlessCommand(name), name).toBe(true)
    // These do something somewhere.
    for (const name of ['确定', '完成', '返回列表', '上一步', '下个月', '下周', '重新加载', '置顶', '转交', '派单', '取消订单', '关闭订单', '全屏', '退出全屏', '全屏并录制', '加载更多并保存']) expect(isHarmlessCommand(name), name).toBe(false)
  })

  it('does not vouch for anything else', () => {
    for (const name of ['就这么办', '新增并提交', '查看后确认', '查询和支付', '新增转账', '添加好友', '修改密码', '一键处理', '导出', '复制', '粘贴', '设置', 'Go', 'Payload', '1', '']) expect(isHarmlessCommand(name), name).toBe(false)
  })

  it('lists nothing that is on the list of words with consequences', () => {
    for (const name of commandWords.harmless) expect(findRiskWord(name), name).toBeNull()
  })
})

/** What the button does in a dialog that says so on a piece of text. */
function retreat(name: string, dialog: string | null, ...more: readonly [asked: 'payment' | 'delete' | null, inDialog: boolean, inTitleBar?: boolean]): ReturnType<typeof readRetreat> {
  const lines = says(dialog)
  return readRetreat(name, lines && sortDialogWords(lines), ...more)
}

describe('readRetreat', () => {
  const saving = ['是否将更改保存到 出库单？', '是否保留这些记录？', '文档还没有保存，要保存吗？', '是否儲存變更？关闭后会丢失', 'Do you want to save changes?', '未保存的内容将丢弃']

  it('takes No for losing work when the window asks about saving or keeping', () => {
    for (const dialog of saving) {
      for (const name of ['否', '否(N)', '不了', 'No', '不用']) expect(retreat(name, dialog, null, true), `${name} ${dialog}`).toBe('loses-work')
      for (const inDialog of [true, false]) expect(retreat('关闭', dialog, null, inDialog), dialog).toBe('loses-work')
    }
  })

  it('takes No for the safe side only when the window asks about deleting or paying', () => {
    expect(retreat('否', '确定要删除这 3 条记录吗？删除后不可恢复。', 'delete', true)).toBe('safe')
    expect(retreat('否', '余额不足，是否立即充值？', 'payment', true)).toBe('safe')
    expect(retreat('否', '要现在同步吗？', null, true)).toBe('unclear')
    expect(retreat('否', null, null, false)).toBe('unclear')
  })

  it('does not trust a question that is turned around', () => {
    expect(retreat('否', '是否取消删除？', 'delete', true)).toBe('unclear')
    expect(retreat('否', '不保留的记录会被删除，保留吗？', 'delete', true)).toBe('loses-work')
    expect(retreat('取消', '要取消预约吗？', null, true)).toBe('unclear')
    expect(retreat('保存', '已经有同名文件，要覆盖吗？', 'delete', true)).toBe('loses-work')
    // It need not ask, nor say what Save would do.
    for (const dialog of ['已经有同名文件', '同名的会被替换', 'The file already exists']) expect(retreat('保存', dialog, null, true), dialog).toBe('loses-work')
  })

  it('takes Save for what the dialog says comes with it, and never for what not saving does', () => {
    for (const inDialog of [true, false]) {
      expect(retreat('保存', '保存后立即付款，确定吗', 'payment', inDialog)).toBe('pays')
      expect(retreat('保存', '保存后将自动提交审核，是否继续？', null, inDialog)).toBe('submits')
      expect(retreat('保存', '保存后将删除原来的单子', 'delete', inDialog)).toBe('loses-work')
      for (const dialog of ['付款方式：月结', '要保存更改吗', '要保存吗？不保存的会丢失', '要保存吗？不 保 存 的会丢失', "Save it? If you don't save, it is lost"]) expect(retreat('保存', dialog, null, inDialog), dialog).toBe('safe')
    }
  })

  it('keeps Back and Save plain in ordinary windows', () => {
    for (const name of ['保存', '返回', '稍后', 'Back']) for (const inDialog of [true, false]) expect(retreat(name, null, null, inDialog), name).toBe('safe')
    expect(retreat('确定', null, null, false)).toBeNull()
  })

  it('takes × for a way back only on a dialog and on the title bar of a window', () => {
    for (const name of ['×', '✕', '✖', 'x']) {
      for (const dialog of [null, '', '换个颜色', '确定要删除这 3 条记录吗？']) {
        expect(retreat(name, dialog, null, false, false), `${name} ${dialog}`).toBe('unclear')
        for (const [inDialog, inTitleBar] of [[true, false], [false, true], [true, true]] as const) expect(retreat(name, dialog, null, inDialog, inTitleBar), `${name} ${dialog}`).toBe('safe')
      }
      for (const [inDialog, inTitleBar] of [[false, false], [true, false], [false, true]] as const) expect(retreat(name, '还没有保存', null, inDialog, inTitleBar), name).toBe('loses-work')
    }
    // Whatever else is on a title bar is not known by where it is.
    for (const name of ['关闭', '取消']) expect(retreat(name, null, null, false, true), name).toBe('unclear')
  })

  it('takes Cancel and Close for a way back only in a dialog that says something, and nothing grave', () => {
    for (const name of ['取消', '关闭', 'Cancel', 'Close', '取 消', '取消(C)']) {
      expect(retreat(name, '换个颜色', null, true), name).toBe('safe')
      expect(retreat(name, '换个颜色', null, false), name).toBe('unclear')
      for (const dialog of [null, '', ' ', '确定要退出吗？', '审核意见']) expect(retreat(name, dialog, null, true), `${name} ${dialog}`).toBe('unclear')
      expect(isHarmlessCommand(name), name).toBe(false)
    }
    expect(retreat('关闭', '要关闭这张单子吗？', null, true)).toBe('unclear')
  })
})

describe('isStatusText', () => {
  it('knows words that only say how it stands', () => {
    for (const name of ['已付款', '未付款', '待付款', '尚未付款', '已经付款', '已付 ¥816', '付款状态', '張三 已付款 816.00', '已付款，已审核', '未审核', '已提交', '已刪除', '未发货/未付款', '已\u200b付款', '部分付款', '付款中', '付款中 816.00', '付款完成', '付款时间', '支付时间 2026-12-27', '待发货']) expect(isStatusText(name), name).toBe(true)
  })

  it('does not take anything that still pays, deletes or submits for that', () => {
    for (const name of ['付款', '去付款', '立即支付', '付 ¥816', '未付款 去付款', '未付款，立即支付', '未支付(点击支付)', '已付款付款', '已审核 删除', '未付款 Pay now', '取消付款', '付款方式', '部分付款 付款', '付款中，去支付', '付款时间 去支付', '付款中心', '审核完成', '提交中', '部分提交', '部分转发']) expect(isStatusText(name), name).toBe(false)
    // Neither does a name that says nothing of the kind.
    for (const name of ['', '张三', '导出', '已读', '状态']) expect(isStatusText(name), name).toBe(false)
  })
})
