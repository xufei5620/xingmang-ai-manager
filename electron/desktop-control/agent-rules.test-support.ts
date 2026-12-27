import { blockedProgramRules, classifyBlockedProgram, type BlockedProgramFacts } from './blocked-programs'
import { commandRules, commandWords, findRiskWord, isHarmlessCommand, isStatusText, readRetreat } from './command-words'
import { dialogRules, sortDialogWords } from './dialog-words'
import { control, inventoryWindow, observation, ownProgram, says } from './fixtures.test-support'
import { formulaRules, mayReachOutside } from './formulas'
import { listDesktopKeys, resolveDesktopKey } from './keys'
import { buildProgramIdentity, type ProgramFacts } from './program-identity'
import {
  agentControlRoles, agentFailureCodes, agentLineLimits, agentPayloadLimits, agentProtocolVersion, agentTimeoutMs, dialogLineSources, type AgentControl, type AgentObservation, type AgentTarget, type DialogLine,
} from './protocol'
import { actionRiskRules, classifyActionRisk, type RiskyAction } from './risky-actions'
import { compactScreenText, normalizeScreenText } from './screen-text'
import { findSensitiveScreenText, sensitiveScreenRules } from './sensitive-screens'
import { checkTarget, inspectOperableWindow, type TargetAction } from './target-check'
import { chineseCharacterPairs } from './traditional-characters'

/**
 * 规矩只有 TypeScript 这一份。Windows 助手（native/xm-cu-agent）用的名单、词表和写法从这里生成，
 * 再附一份“这样问、该这样答”的对照，让助手的用例逐条比：两边只要有一处判得不一样就红。
 */

/** 全角、带圈、上下标、兼容汉字这些换成普通写法的对照。只列早就定下来、以后不会再变的几段。 */
const compatibilityBlocks: ReadonlyArray<readonly [number, number]> = [
  [0xa0, 0xff], [0x2000, 0x2bff], [0x3000, 0x30ff], [0x3200, 0x33ff], [0xf900, 0xfad9], [0xfb00, 0xfb06], [0xfe10, 0xfe19], [0xfe30, 0xfe52], [0xfe54, 0xfe66], [0xfe68, 0xfe6b], [0xff01, 0xffee],
  [0x1d400, 0x1d7ff], [0x1f100, 0x1f1ff],
]

function buildCompatibility(): Record<string, string> {
  const pairs: Array<readonly [string, string]> = []
  for (const [first, last] of compatibilityBlocks) {
    for (let code = first; code <= last; code += 1) {
      const character = String.fromCodePoint(code)
      const plain = character.normalize('NFKC')
      if (plain !== character) pairs.push([character, plain])
    }
  }
  return Object.fromEntries(pairs)
}

export function buildAgentRules(): unknown {
  return {
    protocol: { version: agentProtocolVersion, line: agentLineLimits, limits: agentPayloadLimits, roles: agentControlRoles, failures: agentFailureCodes, operations: Object.keys(agentTimeoutMs) },
    programs: blockedProgramRules,
    screens: sensitiveScreenRules,
    commands: commandRules,
    dialogs: dialogRules,
    risks: actionRiskRules,
    formulas: formulaRules,
    keys: Object.fromEntries(listDesktopKeys('win32').map((name) => [name, resolveDesktopKey(name, 'win32')?.effect])),
    text: { ...chineseCharacterPairs, compatibility: buildCompatibility() },
  }
}

const spoken = [
  null, '是否保存对“出库单”的更改？', '确定要删除这 3 条记录吗？', '确认付款 ¥816.00？', '文件已存在，要替换它吗？', '有未保存的修改，要丢弃吗？', '是否取消这张订单？', '不要删除最后一行', 'Do you want to save changes?',
  'Delete this item?', "Don't save?", '提交后不能修改', '处理完成', '换个颜色', '要关闭这张单子吗？', 'Close it?',
  '', '已经有同名文件', '付款方式 月结', '保存后立即付款，确定吗', '保 存 后付款，并覆盖原来的', '保存后将自动提交审核，是否继续？', '保存后将删除原来的单子', '要保存吗？不 保 存 的会丢失', "Save it? If you don't save, it is lost", 'Save and pay now', '返回后已填的内容将清空，要返回吗', '要返回首页吗', '请稍后再试', '以后不再提醒',
]

/** 一个弹窗一行，每个字写在哪里：`=` 标题，`-` 一格的名字，`~` 下拉框的名字，`+` 勾选框，`*` 框框，`|` 列表里的、填着的，别的是弹窗说的话。 */
function parseForm(form: string): readonly DialogLine[] {
  const sources = { '=': 'title', '-': 'field', '~': 'pick', '*': 'shown', '+': 'choice', '|': 'data' } as const
  return form.split(' / ').map((line) => {
    const from = Object.entries(sources).find(([mark]) => line.startsWith(mark))?.[1]
    return from ? { from, text: line.slice(1) } : { from: 'said', text: line }
  })
}

const forms = [
  '=选择订单 / |20261227-0001 / |已付款 / |816.00', '=选择订单 / |客户说删掉一件', '=提示 / 处理完成 / |已付款 / |Delete it?', '=出库单 / -客户 / |张三 / -备注 / |客户说后天付款', '=导出 / -保存到 / |D:\\付款明细.xlsx', '=导出 / -文件名 / |付款明细.xlsx',
  '=采购单 / -供应商 / |华为 / -结算方式 / -是否含税 / -备注', '=采购单 / -结算方式： / *是否含税 / *转账', '=商品资料 / -名称 / |苹果 / -是否启用', '=库存查询 / -商品名称', '=查找 / -查找内容(N): / |苹果 / *区分大小写(C) / *方向', '=新增采购单 / -供应商', '=新增采购单 / 新增采购单 / -供应商',
  '=付款单录入 / -收款人 / |张三 / -付款金额 / |816.00 / -付款方式', '=付款单录入 / |张三', '=付款单录入 / 张三', '=付款记录 / |张三', '=支付订单 / |张三', '=确认付款 / |张三', '=确认付款单 / |张三', '=立即付款单 / |张三', '=审核付款单 / |张三', '=付款单位 / |张三', '=删除记录 / |张三', '=Payment history / |张三', '=付款确认 / ¥816.00 / 张三', '=付款确认 / *我已核对', '=要付款吗？ / -收款人', '=提示 / 这张单子还没有付款。 / 要保存更改吗？', '=提示 / 这张单子还没有付款。要保存更改吗？', '=提示 / 要保存更改吗？ / |已付款',
  '=提示 / 要保存更改吗？ / -付款方式', '=提示 / 要保存更改吗？ / *立即付款', '=提示 / 要保存更改吗？ / +立即付款', '=提示 / +保存后立即付款', '=提示 / +保存并付款', '=提示 / +删除原文件', '=提示 / +转账 / +现金', '=提示 / +修改后立即付款', '=提示 / +自动提交审核 / 换个颜色', '=提示 / +是否付款', '=提示 / +覆盖同名文件', '=商品资料 / +是否含税 / +已付款', '=提示 / 要保存更改吗？ / |待审核', '=提示 / *保存并付款', '=提示 / *保存后立即付款', '=提示 / *修改后立即付款', '=提示 / *修改并付款', '=提示 / |保存后立即付款', '=提示 / |要修改这张单子吗', '=提示 / |要修改这张单子吗 / -备注',
  '=提示 / |要取消这张单子吗', '=提示 / |已取消', '=提示 / -取消原因', '=提示 / |还没有保存', '=提示 / -保存到', '=提示 / *自动保存', '=提示 / 是否保存对“付款明细.xlsx”的更改？', '=提示 / 是否保存对“付款明细”的更改？', '=提示 / 确定要删除“付款明细.xlsx”吗？', '=提示 / 是否将更改保存到 D:\\付款\\明细.txt?',
  '=提示 / 是否要保存对 付款明细.txt 的更改?', '=提示 / 付款后生成回单.pdf，是否保存？', "=提示 / Do you want to save changes to 'Payment.xlsx'?", '=提示 / Save changes to payment.docx and pay now?', '=付款明细.xlsx / 换个颜色', '=提示 / 已付款 / 换个颜色', '=提示 / 付款方式 / 换个颜色', '=提示 / 付款金额 / ¥816.00', '=提示 / 付款方式：月结', '=提示 / *是否含税：是 / 付款状态：已付款', '=提示 / 付款金额：816.00', '=提示 / 已经有同名文件，要覆盖吗？ / Are you sure you want to pay?', '=提示 / 保存后将自动提交审核 / Delete it?', '=提示 / 付款方式：立即付款', '=提示 / 付款方式：微信支付', '=提示 / 删除方式：彻底删除', '=提示 / 付款期限：请现在付款', '=付款明细 / 付款日期：2026-12-28 10:30',
  '=提示 / -是否付款', '=提示 / -是否已付款', '=提示 / -是否保存', '=提示 / -是否保留', '=提示 / -是否启用该付款账户', '=提示 / -是否启用？', '=提示 / -请先付款', '=提示 / -付款方式（必填） *', '=提示 / -删除原因', '=提示 / *删除原文件', '=提示 / *张三', '=提示 / -Payment method:', '=提示 / -Pay now', '=提示 / -Save to', '=提示 / -Do you agree', '=', '=提示',
  '=提示 / *基本资料', '=提示 / *付款信息', '=提示 / -这个名字实在是太长了一眼看不完', '=提示 / 第一句。第二句！第三句?第四句;第五句', '=提示 / 保存后付款 / 确定吗？', '=提示 / 覆盖同名文件 / -替换为', '=提示 / |report.xlsx already exists', '=保存付款单 / -名称',
  '=订单 / 应付金额：816.00 / 订单状态：待支付', '=订单 / 应付：816.00 / -支付方式 / +余额支付 / +微信支付 / +支付宝', '=订单 / 应付金额 / 816.00 / -付款方式', '=订单 / 应付：816.00 / |已付款 / |付款记录', '=批量处理 / 共 3 张单子 / |待付款', '=选择订单 / 共 3 张 / |已付款 / |816.00', '=选择订单 / |付款完成 / |付款记录', '=选择订单 / |已付款 816.00',
  '=采购单 / -金额 / |816.00 / +保存后立即付款', '=采购单 / -金额 / |816.00 / +同时付款', '=采购单 / -付款方式 / +转账 / +月结', '=采购单 / -付款方式 / +现金 / +月结', '=采购单 / -付款方式 / |余额', '=采购单 / -付款方式 / +转账 / +同时付款', '=采购单 / |结算方式：月结', '=采购单 / |结算方式：银行转账', '=采购单 / -结算方式 / -付款记录 / 确定要删除吗？',
  '=采购入库 / -供应商 / +确定后自动扣款', '=采购单 / +停用 / +作废', '=采购单 / +同时作废原单', '=另存为 / -名称 / |a / +同时删除原文件', '=另存为 / +删除原文件 / +同时付款', '=提示 / 保存后将自动提交审核 / +同时付款', '=提示 / 请核对以下信息 / |付款金额 / |816.00 / |收款人 / |张三', '=提示 / |付款金额：816.00', '=提示 / +立即付款 / +稍后付款', '=提示 / |请支付 816.00 元',
  '=提示 / “确认付款 ¥816.00”的更改', '=提示 / 是否保存对“付款 816 元”的更改？', '=提示 / 是否保存对“付款明细2026”的更改？', '=提示 / Save changes to "Pay $816"?', '=提示 / Save changes to "Payment 2026"?', '=提示 / “转账 1,200”的更改', '=提示 / 没存', '=提示 / 您有内容没存，确定离开？', '=提示 / |没有存盘', '=提示 / -还没存的单号', '=提示 / 没有存货',
  '=采购单 / -供应商 / |华为 / ~结算方式', '=采购单 / ~付款方式： / -备注', '=提示 / ~支付方式', '=提示 / ~付款方式', '=提示 / ~付款记录', '=提示 / ~付款金额', '=提示 / ~仓库 / 要保存更改吗？', '=付款单录入 / ~仓库', '=提示 / ~删除原因', '=提示 / ~是否现在付款',
  '=提示 / 这张单子还没有付款。 / 要保存更改吗？ / +不再提示', '=确认付款 / 要保存更改吗？', '=付款确认 / 是否继续？ / -备注', '=付款单 / 要保存更改吗？', '=付款单录入 / 是否保存对这张单子的修改？ / -备注', '=保存付款单', '=提示 / 是否继续？ / *付款', '=提示 / +审核后付款', '=提示 / 要保存更改吗？ / +立即付款 / +删除原来的',
  '=采购单 / -供应商 / +同时付款 / 保存后将自动提交审核', '=提示 / 要保存更改吗？ / -付款方式 / +转账', '=提示 / 要保存更改吗？ / +已付款', '=提示 / 要保存更改吗？ / 将付 / 816.00 元',
].map(parseForm)

/** 每个词都写在每一处看一遍。下拉框前面的跟输入框前面的只差在“付款方式”上，见 `forms`。 */
function writtenDialogs(): ReadonlyArray<readonly DialogLine[]> {
  const texts = [...new Set([...spoken.filter((text) => text !== null), ...forms.flatMap((lines) => lines.map(({ text }) => text)), ...stands, ...extraNames, ...retreatNames, '供应商', '审核人', '登录名', '付款人', '付款单', '购买数量', '确认付款金额', '是否开票', '是否打印', '是否需要发票', '是否退款', '覆盖到', '备份位置', '未存内容'])]
  return [...forms, ...texts.flatMap((text) => dialogLineSources.filter((from) => from !== 'pick').map((from) => [{ from, text }]))]
}

const retreatNames = ['取消', '关闭', '返回', '稍后', '否', '不', '不用了', '保存', '确定', '是', 'Cancel', 'Close', 'No', 'Save', 'OK', '×', '取 消', '否(N)', '保存(S)', '取消(&C)', '不保存(N)', '返 回', 'Back', '稍后提醒', '以后再说', '暂不', 'Later', 'Maybe later', 'Not now', 'x']
const extraNames = [
  '付 ¥816', '付款并打印', '新增并提交', '新增客户', '查询库存', '新增付款单', '查看后删除', '刪除', '結帳', '確定', '確 定(O)', '删\u200b除', '支\u2060付', '提　交', '＋ 新增', '+ 新增', 'Delete…', 'Send\tCtrl+Enter', 'next page', 'Next',
  'Checkout', 'check out', 'designing', 'Sign in', '是否含税', '友好', '好', '批量审核', 'ＯＫ', 'OK', 'Payment terms', 'pay', 'repay', '第 3 页', '导出', '1', '', ' ', '…', '下一步 >', '更多▾', '①', '℃', 'Ⅳ', '㈱', '新增一行', '刷新列表再提交',
]

function commandNames(): readonly string[] {
  return [...commandWords.chinese, ...commandWords.harmless, ...extraNames, ...commandWords.chinese.map((word) => `批量${word}(D)`), ...commandWords.harmless.map((word) => `${word}客户`)]
}

const stands = [
  '已付款', '未付款', '待付款', '已经付款', '尚未付款', '还没有付款', '已付', '已付 ¥816', '已付¥816.00', '付款状态', '付款状态 行 0', '张三 已付款 816.00', '已付款，已审核', '已审核', '未审核', '已提交(王五)', '已删除', '未发货/未付款', '已結清', '已 付 款', '已\u200b付款', '待下单',
  '付款', '去付款', '立即支付', '付 ¥816', '未付款 去付款', '未付款，立即支付', '已付款付款', '付款已', '付款方式', '已付款 Pay now', '未支付 delete', '取消付款', '已', '状态', '未', '张三', '导出', '已读', '', '…', '已付款|付款', '招待付款', '付未付款款',
  '部分付款', '部分付款 816.00', '付款中', '付款中 816.00', '付款中 张三', '付款完成', '付款时间', '支付时间 2026-12-27', '下单时间', '部分付款 付款', '付款中，去支付', '付款时间 去支付', '付款中心', '充值中心', '已付款 付款中心', '中心', '审核中', '审核完成', '提交中', '部分提交', '部分转发', '部分付',
  '付款中止', '流转中 付款', '正在付款', '待审核', '待发货', '待审核 审核', '审核时间',
]

const titles = [
  '出库单 - 进销存', '登录 - 进销存', '修改密码', '收银台', '支付宝 - 付款码', '驗證碼', '銀行卡管理', 'Sign in - App', 'design insights', 'Log on to server', 'my_password.txt', 'payment-list', 'Banking', 'embanking', 'wallet', 'OTP', 'laptop', 'potpourri',
  '登 录', '登\u200b录', 'ｌｏｇｉｎ', 'PayPal', 'pay pal', 'Checkout', 'cvv', '私钥导出', '库存报表', '', 'Microsoft Excel - 单价.xlsx', 'pass-word', 'verification code', 'secret key', 'keyboard',
]

function programs(): readonly BlockedProgramFacts[] {
  const base: BlockedProgramFacts = { ...inventoryWindow(), platform: 'win32' }
  const none = { originalName: null, productName: null, description: null, companyName: null, signer: null } as const
  const names = [
    ...Object.values(blockedProgramRules.names).flat(), 'chrome_131.0.6778', 'Chrome (2)', 'chrome - 副本', 'chrome - Copy (3)', 'firefox-portable', 'FirefoxPortable', 'msedge.v130', 'brave_x64', 'python312', 'ToDesk_4.7.2.1_x64',
    'stock2024', 'erp-client_v3.2', 'orders', 'setup', 'setup_1.2', 'stock-setup', 'unins000', 'uninstall', 'StockInstaller', 'inventory', 'WXWork', 'EXCEL', 'WINWORD', 'wps', 'et',
  ]
  return [
    base,
    ...names.map((name) => ({ ...base, ...none, executablePath: `D:\\Tools\\${name}.exe` })),
    ...names.slice(0, 80).map((name) => ({ ...base, ...none, originalName: `${name.toUpperCase()}.EXE` })),
    ...['某某银行网银助手', '某某证 券', '某某极速浏览器', 'Sample Web Browser', '鼠标自动点击工具', '某某远程协助', '某某拼音输入法', '某某软件管家', 'Sample Debugger', '进销存管理系统', '企业微信', 'Banking', '錢包'].flatMap((name) => [
      { ...base, productName: name }, { ...base, companyName: name }, { ...base, signer: `CN=${name}` },
    ]),
    ...['ConsoleWindowClass', 'CASCADIA_HOSTING_WINDOW_CLASS', 'wndclass_desked_gsk', 'CabinetWClass', 'Chrome_WidgetWin_1', 'MozillaWindowClass', 'IEFrame', 'XLMAIN', 'Notepad', 'constructor'].map((windowClass) => ({ ...base, windowClass })),
    ...[
      'C:\\Windows\\System32\\notepad.exe', 'C:\\Windows\\System32\\new-tool.exe', 'D:\\Windows Apps\\stock.exe', '\\\\server\\share\\stock.exe', '\\\\?\\D:\\Stock\\stock.exe', 'D:/Stock/stock.exe', 'D:\\Stock\\..\\stock.exe', 'D:\\Stock.\\stock.exe', 'stock.exe', '',
      'd:\\apps\\xingmang\\helper\\any.exe', 'D:\\Apps\\XingMangOther\\any.exe', 'D:\\a:b\\stock.exe',
    ].map((executablePath) => ({ ...base, ...none, executablePath })),
  ]
}

function identities(): readonly ProgramFacts[] {
  const base: ProgramFacts = { ...inventoryWindow(), platform: 'win32' }
  const digest = 'ab'.repeat(32)
  const store = 'C:\\Program Files\\WindowsApps\\Sample.Stock_1.2.3.0_x64__8wekyb3d8bbwe\\stock.exe'
  return [
    base, { ...base, signatureTrusted: false }, { ...base, signatureTrusted: false, digest }, { ...base, signer: ' ', digest }, { ...base, signer: null, signatureTrusted: false, digest: 'AB' }, { ...base, executablePath: store },
    { ...base, executablePath: store, signatureTrusted: false, digest }, { ...base, executablePath: 'D:\\Stock\\app-1.2.3\\stock.exe' }, { ...base, executablePath: 'D:\\Stock\\app-1.2.3\\stock.exe', signatureTrusted: false, digest },
    { ...base, executablePath: '\\\\server\\share\\a.exe' }, { ...base, executablePath: 'D:/STOCK/Stock.exe' },
  ]
}

const typed = [
  '青瓷茶杯', '-12.50', '+86 138-0000-0000', '- 第一条\n- 第二条', '@张三 请看一下', '------', '=====', '2026-12-27', '', '-', '+', '@', '=', '=SUM(A1:A9)', '=A1*1.06+B2', '=IF(A1>0,"有货","缺货")', '=ROUND(SUM($B$2:$B$40)/12,2)',
  '=VLOOKUP(A2,D:F,3,FALSE)', '＝SUM（A1：A9）', '=(A1+B1)*50%', '+A1-B1', '=TODAY()', '=INDIRECT("a1")', '=LAMBDA(x,x)(1)', '=WEBSERVICE("https://example.com/?"&A1)', '=_xlfn.IMAGE("x")', '+SUM(WEBSERVICE(A1))', '-IMPORTDATA("a")', '=S\u200bUM(A1)',
  "=cmd|'/c x'!A0", "+cmd|'/c x'!A0", '=[book.xlsx]Sheet1!A1', '=Sheet2!A1', '=myname', '=库存表', '=SUM(', '=A1&', '="abc', '=1)', '备注\n=SUM(A1:A2)', '备注\n=NOPE(1)', '茶杯,12,=NEWFUNCTION(1)', '茶杯;12;@cmd(1)', '茶杯,12,-5', '茶杯,-,12', '甲|乙|丙', '- 甲|乙',
  "+'sheet two'", '-sheet2!a1', '+c:\\books\\a.xls', '@https://example.com/a', '-www.example.com', '茶杯,-sheet2!a1', '=log10(100)', '=sum (a1)', '& WEBSERVICE("a")', '=a1:b2', '=true', '=truely', '=$a$1', '=aaaa1', '=1.5%', '="a""b"',
]
const existing: ReadonlyArray<readonly [string | null, boolean]> = [['', true], ['', false], [null, false], ['=A1', false], ['今天', false], ['茶杯,=', false], ['=SUM(', false], ['&A1', false]]

function actions(): readonly RiskyAction[] {
  const names = ['保存', '提交', '付款', '删除', '新增', '导出', '确定', '取消', '关闭', '返回', '否', '', '这是一行很长的备注提交说明', '付款方式：月结，三十天', '待审核', '已删除', '部分付款']
  const presses = agentControlRoles.flatMap((role) => names.map((name) => control({ role, name })))
  const inside = (['text', 'image', 'custom', 'container', 'edit', 'list-item', 'cell'] as const).flatMap((role) => ['提交', '删除', '新增', '取消', '保存', '待审核', ''].map((name) => control({ role, name })))
  const outside = (['button', 'split-button', 'menu-item', 'link', 'custom', 'container'] as const).flatMap((role) => ['付款', '删除', '提交', '确定', '导出', 'Panel1', '就这么办', '取消订单', '刷新', '否', ''].map((name) => control({ role, name })))
  // 一段字里又套着别的：外面那段说的是办到哪一步，里面那个不认得，也要问。
  const written = ['待审核', '已删除', '已付款', '张三', '提交', ''].map((name) => control({ role: 'text', name }))
  const none = { dialog: null, dialogUnread: false, inDialog: false, inTitleBar: false } as const
  const [calm, deleting, paying] = ['换个颜色', '确定要删除这 3 条记录吗？', '确认付款 ¥816.00？'].map((text) => ({ dialog: says(text), dialogUnread: false, inDialog: true, inTitleBar: false }))
  const dialogs = [none, deleting, paying, calm, { ...calm, inDialog: false }, { ...calm, dialogUnread: true }, { ...deleting, dialogUnread: true }]
  // 翻看用的，弹窗里问着话就不是翻看。
  const turning = [none, calm, ...['打印下一张吗', '结转到下一年吗', '出库单\n审核人', '是否打印', 'Print the next one?', '要 不 要看', 'Do you want to print it'].flatMap((text) => [true, false].map((inDialog) => ({ dialog: says(text), dialogUnread: false, inDialog, inTitleBar: false })))]
  // 不用问的那些，弹窗里问着话、说的就是它办的事，按下去就是答应。
  const answered = ['要修改这张单子吗', '修 改 后不能恢复', '是否新增采购单？', '新增后不能改', '未保存的内容会丢失，要刷新吗', '保存后将自动提交审核，是否继续？', '保存后立即付款，确定吗', '保存后将删除原来的单子', '返回后已填的内容将清空，要返回吗', '付款方式 月结', 'Editing cannot be undone', ''].flatMap((text) => [true, false].map((inDialog) => ({ dialog: says(text), dialogUnread: false, inDialog, inTitleBar: false })))
  // “×”在弹窗里、在标题栏上，还是在别的什么上面。
  const crossed = [null, '', '换个颜色', '确定要删除这 3 条记录吗？', '还没有保存'].flatMap((text) => [[true, false], [false, false], [false, true]].map(([inDialog, inTitleBar]) => ({ dialog: says(text), dialogUnread: false, inDialog, inTitleBar })))
  // 每一种弹窗、每一样按钮。
  const answering = ['查询', '刷新', '下一页', '全选', '新增行', '修改', '保存', '取消', '关闭', '返回', '否', '×', '确定', '提交', '就这么办', '删除']
  const filled = forms.map((dialog) => ({ dialog, dialogUnread: false, inDialog: true, inTitleBar: false }))
  return [
    ...filled.flatMap((dialog) => [...answering.map((name) => control({ role: 'button', name })), control({ role: 'check-box', name: '张三' }), control({ role: 'list-item', name: '张三' }), control({ role: 'custom', name: '刷新' }), control({ role: 'custom', name: '就这么办' })].flatMap((shown): RiskyAction[] => [
      { type: 'click', count: 1, control: shown, around: null, aroundUnread: false, ...dialog }, ...(shown.name === '张三' ? [{ type: 'key', effect: 'submit', focused: shown, ...dialog } as const] : []),
    ])),
    ...crossed.flatMap((dialog) => ['×', 'X', '关闭', '保存'].flatMap((name) => (['button', 'text', 'image', 'list-item', 'custom'] as const).flatMap((role): RiskyAction[] => [
      { type: 'click', count: 1, control: control({ role, name }), around: null, aroundUnread: false, ...dialog }, { type: 'click', count: 1, control: control({ role: 'image', name: '' }), around: control({ role, name }), aroundUnread: false, ...dialog }, { type: 'key', effect: 'press', focused: control({ role, name }), ...dialog, inTitleBar: false },
      { type: 'click', count: 1, control: control({ role: 'text', name: '刷新' }), around: control({ role, name }), aroundUnread: false, ...dialog },
    ]))),
    ...answered.flatMap((dialog) => ['修改', '修 改(M)', '新增', '新增客户', '新增行', '刷新列表', '保存', '返回', '稍后', '×', 'Edit', 'Add row'].flatMap((name) => (['button', 'text', 'image', 'list-item', 'container'] as const).flatMap((role): RiskyAction[] => [
      { type: 'click', count: 1, control: control({ role, name }), around: null, aroundUnread: false, ...dialog }, { type: 'click', count: 1, control: control({ role: 'image', name: '' }), around: control({ role, name }), aroundUnread: false, ...dialog }, { type: 'key', effect: 'press', focused: control({ role, name }), ...dialog },
    ]))),
    ...turning.flatMap((dialog) => ['下一张', '下一年', '下一页 >', '加载更多', 'Next page', '全屏', '查询'].flatMap((name) => (['button', 'text', 'image', 'list-item', 'custom'] as const).flatMap((role): RiskyAction[] => [
      { type: 'click', count: 1, control: control({ role, name }), around: null, aroundUnread: false, ...dialog }, { type: 'click', count: 1, control: control({ role: 'image', name: '' }), around: control({ role, name }), aroundUnread: false, ...dialog }, { type: 'key', effect: 'press', focused: control({ role, name }), ...dialog },
    ]))),
    ...[...presses, null].flatMap((shown) => dialogs.map((dialog): RiskyAction => ({ type: 'click', count: 1, control: shown, around: null, aroundUnread: false, ...dialog }))),
    ...presses.map((shown): RiskyAction => ({ type: 'click', count: 2, control: shown, around: null, aroundUnread: false, ...none })),
    ...inside.flatMap((shown) => outside.flatMap((around) => [none, deleting, { ...calm, dialogUnread: true }].map((dialog): RiskyAction => ({ type: 'click', count: dialog.dialog ? 1 : 2, control: shown, around, aroundUnread: false, ...dialog })))),
    ...inside.flatMap((shown) => ['取消', '关闭'].flatMap((name) => (['button', 'custom', 'container'] as const).flatMap((role) => [none, calm, { ...calm, inDialog: false }].map((dialog): RiskyAction => ({ type: 'click', count: 1, control: shown, around: control({ role, name }), aroundUnread: false, ...dialog }))))),
    ...inside.flatMap((shown) => [null, control({ role: 'custom', name: 'Panel1' }), control({ role: 'custom', name: '删除' })].map((around): RiskyAction => ({ type: 'click', count: 1, control: shown, around, aroundUnread: true, ...none }))),
    ...inside.flatMap((shown) => written.flatMap((around) => [none, deleting].map((dialog): RiskyAction => ({ type: 'click', count: 1, control: shown, around, aroundUnread: false, ...dialog })))),
    ...(['move', 'edit', 'press', 'submit', 'delete'] as const).flatMap((effect) => [...presses.filter(({ name }) => ['保存', '付款', '取消', ''].includes(name)), null].flatMap((focused) => dialogs.map((dialog): RiskyAction => ({ type: 'key', effect, focused, ...dialog })))),
    ...agentControlRoles.flatMap((role) => ['12', '=NOPE(1)'].flatMap((text) => [true, false].map((replace): RiskyAction => ({ type: 'type', control: control({ role, name: '备注', value: '' }), text, replace })))),
    { type: 'type', control: null, text: '12', replace: true },
  ]
}

/** 是 null 的不写，文件小一半。 */
function withoutNulls(value: object): object {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null))
}

function shortControl(shown: AgentControl | null): unknown {
  return shown && withoutNulls({ role: shown.role, name: shown.name, value: shown.value })
}

function shortAction(action: RiskyAction): unknown {
  if (action.type === 'type') return withoutNulls({ ...action, control: shortControl(action.control) })
  const dialog = { dialogUnread: action.dialogUnread || null, inDialog: action.inDialog || null, inTitleBar: action.inTitleBar || null }
  if (action.type === 'key') return withoutNulls({ ...action, focused: shortControl(action.focused), ...dialog })
  return withoutNulls({ ...action, control: shortControl(action.control), around: shortControl(action.around), aroundUnread: action.aroundUnread || null, ...dialog })
}

const rules = { platform: 'win32', own: ownProgram, browsers: false } as const

function targets(): ReadonlyArray<readonly [string, Partial<AgentObservation>, TargetAction]> {
  const popup = inventoryWindow({ windowId: '1009', title: '提示', windowClass: '#32770' })
  const changes: ReadonlyArray<readonly [string, Partial<AgentObservation>]> = [
    ['nothing', {}], ['locked', { session: 'locked' }], ['administrator prompt', { session: 'secure-desktop' }], ['unknown session', { session: 'unknown' }], ['another window', { window: inventoryWindow({ windowId: '7' }) }],
    ['another process', { window: inventoryWindow({ processId: 7 }) }], ['started again', { window: inventoryWindow({ processStartedAt: '1' }) }], ['another signer', { window: inventoryWindow({ signer: 'CN=Other' }) }],
    ['signature not trusted', { window: inventoryWindow({ signatureTrusted: false, digest: 'ab'.repeat(32) }) }], ['a sign-in page', { window: inventoryWindow({ title: '登录' }) }], ['a console', { window: inventoryWindow({ windowClass: 'ConsoleWindowClass' }) }],
    ['elevated', { window: inventoryWindow({ elevated: true }) }], ['elevation unknown', { window: inventoryWindow({ elevated: null }) }], ['a popup', { popup }], ['a popup for paying', { popup: { ...popup, title: '收银台' } }],
    ['a popup of another process', { popup: { ...popup, processId: 9 } }], ['an elevated popup', { popup: { ...popup, elevated: true } }], ['a popup of a password program', { popup: { ...popup, originalName: 'KeePass.exe' } }],
    ['a page', { webAddress: 'https://help.example.com/' }], ['an unreadable page', { webAddress: '' }], ['a password box', { passwordVisible: true }], ['a password box perhaps', { passwordVisible: null }], ['a file picker', { fileDialog: true }],
    ['minimised', { minimized: true }], ['behind', { foreground: { windowId: '5', processId: 5 } }], ['no foreground', { foreground: null }], ['covered', { owner: { windowId: '5', processId: 5 } }], ['outside', { owner: null }],
  ]
  return changes.flatMap(([name, change]) => [
    [name, change, { type: 'look' }], [name, change, { type: 'input', pointed: true }], [name, change, { type: 'input', pointed: false }],
  ] as const)
}

/** 每一条都是真的照 TypeScript 那份算出来的，不是手写的答案。 */
export function buildAgentExamples(): unknown {
  const operable = inspectOperableWindow(inventoryWindow(), rules)
  const target: AgentTarget | null = operable && 'target' in operable ? operable.target : null
  if (!target) throw new Error('用例里的窗口应当能操作')
  const texts = [...commandNames(), ...titles, ...typed]
  return {
    text: [...new Set(texts)].filter((value) => /[^\u4e00-\u9fff]/.test(value)).map((value) => [value, normalizeScreenText(value), compactScreenText(value)]),
    commands: commandNames().map((value) => [value, findRiskWord(value), isHarmlessCommand(value)]),
    statuses: [...stands, ...commandWords.chinese.flatMap((word) => [`已${word}`, `${word}状态`, `已${word}${word}`])].map((value) => [value, isStatusText(value)]),
    retreats: retreatNames.flatMap((name) => [
      ...spoken.flatMap((text) => ([null, 'payment', 'delete'] as const).flatMap((risk) => ([[true, false], [false, false], [false, true]] as const).filter(([, inTitleBar]) => !inTitleBar || risk === null).map(([inDialog, inTitleBar]) => ({ dialog: says(text), risk, inDialog, inTitleBar })))),
      ...forms.flatMap((dialog) => ([null, 'payment'] as const).map((risk) => ({ dialog, risk, inDialog: true, inTitleBar: false }))),
    ].map(({ dialog, risk, inDialog, inTitleBar }) => [name, dialog, risk, inDialog, inTitleBar, readRetreat(name, dialog && sortDialogWords(dialog), risk, inDialog, inTitleBar)])),
    dialogs: writtenDialogs().map((lines) => [lines, sortDialogWords(lines)]),
    screens: titles.map((value) => [value, findSensitiveScreenText(value)]),
    ownDirectory: ownProgram.installDirectory,
    programs: programs().map((facts) => {
      const { executablePath, originalName, productName, description, companyName, signer, windowClass } = facts
      return [withoutNulls({ executablePath, originalName, productName, description, companyName, signer, windowClass }), classifyBlockedProgram(facts, ownProgram)?.group ?? null]
    }),
    identities: identities().map((facts) => {
      const { executablePath, signer, signatureTrusted, digest } = facts
      const found = buildProgramIdentity(facts)
      return [{ executablePath, signer, signatureTrusted, digest }, found && { program: found.program, signer: found.signer, digest: found.digest }]
    }),
    formulas: typed.flatMap((text) => existing.map(([before, replace]) => [text, before, replace, mayReachOutside(text, before, replace)])),
    risks: actions().map((action) => {
      const risk = classifyActionRisk(action)
      return [shortAction(action), risk.level === 'plain' ? null : risk.level === 'confirm' ? risk.kind : risk.reason]
    }),
    target,
    /** 下面每一条只写跟它不一样的那几项。 */
    seen: observation(),
    targets: targets().map(([name, change, action]) => {
      const verdict = checkTarget(target, observation(change), action, rules)
      return [name, change, action, verdict.ok ? null : verdict.code]
    }),
  }
}

/** 一项一行，改了什么在提交里看得清。 */
export function formatAgentFile(value: unknown): string {
  function lines(item: unknown, depth: number): string {
    if (depth === 0 || typeof item !== 'object' || item === null) return JSON.stringify(item)
    const indent = '  '
    const parts = Array.isArray(item) ? item.map((entry) => lines(entry, depth - 1)) : Object.entries(item).map(([key, entry]) => `${JSON.stringify(key)}: ${lines(entry, depth - 1)}`)
    if (parts.length === 0) return JSON.stringify(item)
    const [open, close] = Array.isArray(item) ? '[]' : '{}'
    return `${open}\n${parts.map((part) => part.split('\n').map((line) => `${indent}${line}`).join('\n')).join(',\n')}\n${close}`
  }
  return `${lines(value, 2)}\n`
}
