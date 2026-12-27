import type { DialogWords } from './dialog-words'
import { compactScreenText, normalizeScreenText } from './screen-text'

/**
 * 按钮、菜单上的字是什么意思。词表只写简体、小写，比对之前繁体、全角都已经换过来。
 *
 * 有后果的按词列；没后果的反过来列：不在 `harmlessCommands` 里的就算认不出，点之前先问。
 */

export type RiskWord = 'payment' | 'delete' | 'submit'

const chineseWords: ReadonlyArray<{ readonly risk: RiskWord, readonly words: readonly string[] }> = [
  {
    risk: 'payment',
    words: [
      '付款', '支付', '付费', '代付', '预付', '付清', '付讫', '收银', '结算', '结账', '结帐', '结清', '还清', '买单', '充值', '储值', '续费', '续订', '转账', '转帐', '汇款', '打款', '划款', '拨款',
      '放款', '贷款', '借款', '提现', '兑现', '兑付', '兑换', '红包', '打赏', '赎回', '还款', '缴费', '交费', '缴款', '缴纳', '缴税', '扣款', '扣费', '代扣', '划扣', '刷卡', '购买', '抢购', '订购', '下单',
      '拍下', '买入', '卖出', '加仓', '减仓', '平仓', '开仓', '撤单', '委托', '申购', '认购', '定投', '质押', '保证金', '免密', '开通会员', '立即订阅', '付', '买', '卖', '转',
    ],
  },
  {
    risk: 'delete',
    words: [
      '删除', '删掉', '删了', '移除', '清空', '清除', '清理', '销毁', '作废', '注销', '卸载', '格式化', '重置', '恢复出厂', '丢弃', '放弃', '不保存', '不保留', '解散', '退出群', '拉黑', '反审核', '反过账',
      '反结', '撤销', '撤回', '终止', '停用', '覆盖', '替换全部', '全部替换', '回收站', '还原',
    ],
  },
  {
    risk: 'submit',
    words: [
      '提交', '送出', '寄出', '发送', '传送', '发出', '发布', '发表', '群发', '转发', '回复', '分享', '邀请', '确认', '确定', '同意', '通过', '批准', '核准', '审核', '审批', '复核', '驳回', '拒绝', '授权', '允许',
      '签署', '签收', '签字', '盖章', '报名', '投递', '上传', '导入', '同步', '过账', '过帐', '记账', '记帐', '入账', '入帐', '核销', '冲销', '红冲', '冲红', '抵扣', '结转', '关账', '关帐', '报税', '申报', '开票', '出库',
      '入库', '发货', '收货', '退款', '退货', '登录', '登入', '注册', '绑定', '解绑', '安装', '运行', '启用', '执行', '打印', '下一步', '应用', '开始', '立即', '继续', '完成', '是', '好', '好的', '知道了',
    ],
  },
]

/** 太短的词只在整个名字就是它时才算，不然“是否含税”“友好”都会中。 */
const wholeNameWords: ReadonlySet<string> = new Set([
  '是', '好', '好的', '知道了', '开始', '立即', '继续', '完成', '应用', '运行', '通过', '回复', '分享', '同步', '清理', '委托', '允许', '付', '买', '卖', '转', '放弃', '还原',
])

const englishWords: ReadonlyArray<{ readonly risk: RiskWord, readonly pattern: RegExp }> = [
  {
    risk: 'payment',
    pattern: /\b(?:pay|payment|prepay|check ?out|purchase|buy|order now|place order|transfer|withdraw|deposit|top ?up|recharge|remit|settle|redeem|donate|subscribe|renew|sell|trade|charge)\b/,
  },
  {
    risk: 'delete',
    pattern: /\b(?:delete|remove|erase|clear all|empty|discard|don'?t save|wipe|reset|restore|uninstall|format|trash|revoke|void|reverse|overwrite|replace all|terminate|block)\b/,
  },
  {
    risk: 'submit',
    pattern: /\b(?:submit|send|post|publish|share|forward|reply|invite|confirm|ok|okay|yes|agree|accept|approve|reject|allow|authorize|sign|upload|import|sync|apply|install|run|execute|enable|print|continue|finish|done|next(?! page)|register|refund|log ?in|sign ?in|sign ?up|book|order)\b/,
  },
]

/** 按钮名字后面常带快捷键和省略号，前面常带加号：“删除(D)”“确定(&O)”“发送\tCtrl+Enter”“+ 新增”。 */
const shortcutHint = /\(&?[a-z0-9]\)/g
const leadingMarks = /^[+✚\s]+/
const trailingMarks = /[.。…!！?？:：,，▼▾▸›»>\s]+$/

export function commandName(value: string): string {
  return normalizeScreenText(value).replace(shortcutHint, ' ').replace(/&/g, '').replace(leadingMarks, '').replace(trailingMarks, '')
}

const payAmount = /付[¥$€\d]/

export function findRiskWord(value: string): RiskWord | null {
  const name = commandName(value)
  const compact = compactScreenText(name)
  if (!compact) return null
  // “付 ¥816”这样只写一个字的。
  if (payAmount.test(compact)) return 'payment'
  const chinese = chineseWords.find(({ words }) => words.some((word) => wholeNameWords.has(word) ? compact === word : compact.includes(word)))?.risk
  const english = englishWords.find(({ pattern }) => pattern.test(name))?.risk
  // 中文英文都写着的，算最重的：“确定要删除吗？Pay now”。
  return (['payment', 'delete', 'submit'] as const).find((risk) => risk === chinese || risk === english) ?? null
}

const statusLeads = ['已经', '尚未', '还未', '还没有', '还没', '没有', '未', '已', '待'] as const
const statusTail = '状态'
/** 只跟付款的词连着才算：“提交完成”“审核中”分不清是办到哪一步，还是一个按钮。只有一个字的词也不算，“部分转发”里的“转”不是付款。 */
const paymentStatusLeads = ['部分'] as const
const paymentStatusTails = ['中', '完成', '时间'] as const
/** “付款中心”是付款的地方，不是付到一半。比之前先换掉，里面的“中”就不算了。 */
const paymentPlace = ['中心', '心'] as const

/**
 * 是不是只说办到哪一步了：“已付款”“未审核”“付款状态”“付款中”。去掉这些以后还剩着有后果的词（“未付款 去付款”），就不是。
 * 付款类的，用来决定怎么退回去：退给 AI 换个地方点，还是停下来找客户，两样都不点。别的，用来决定问客户的时候当不当它是那件事，两样都先问。
 */
export function isStatusText(value: string): boolean {
  const name = commandName(value)
  if (englishWords.some(({ pattern }) => pattern.test(name))) return false
  const told = compactScreenText(name).replaceAll(...paymentPlace)
  let rest = told
  for (const { risk, words } of chineseWords) {
    for (const word of words) {
      const paying = risk === 'payment' && !wholeNameWords.has(word)
      for (const lead of paying ? [...statusLeads, ...paymentStatusLeads] : statusLeads) rest = rest.replaceAll(`${lead}${word}`, '|')
      for (const tail of paying ? [statusTail, ...paymentStatusTails] : [statusTail]) rest = rest.replaceAll(`${word}${tail}`, '|')
    }
  }
  return rest !== told && findRiskWord(rest) === null
}

/**
 * 翻看用的：只是换一段看，单子、数据一点不动。不认得的按钮每点一次都问，翻一本账要点几十下，所以把常用的这几个认下来。
 * 每加一行都写明为什么没后果；“确定”“完成”“保存”“关闭”这样到处有、办什么事看上下文的，不许加进来。
 */
const viewingCommands = [
  '首页', '末页', '尾页', '第一页', '最后一页', '上一页', '下一页', '上页', '下页', 'first page', 'last page', 'previous', 'previous page', 'prev', 'prev page', 'next page', // 翻页
  '上一条', '下一条', '上一个', '下一个', '上一项', '下一项', '上一张', '下一张', // 换看前一张、后一张单子或者图
  '上一屏', '下一屏', // 等于滚了一屏
  '后退', '前进', // 回到刚才看的那一页
  '上一周', '下一周', '上一月', '下一月', '上一年', '下一年', // 日历上的左右箭头，换看哪一段日子，不是选日子
  '今天', '昨天', '本周', '上周', '本月', '上月', '下月', '今年', '去年', 'today', 'yesterday', // 报表、单子上面，换看哪一段日子的
  '返回顶部', '回到顶部', 'back to top', // 滚回这一页的最上面，没有离开这一页
  '更多', '查看更多', '显示更多', '加载更多', 'more', 'show more', 'see more', 'load more', // 往下多列出几条
] as const

/**
 * 点了只是看、翻、打开一个空白的，或者能再改回来的。加词前先想：在随便哪个软件里点它，都不会办成一件事。
 * 弹窗里问着话的时候不算，见 `mayAnswerDialog`。
 */
const harmlessCommands: ReadonlySet<string> = new Set([
  ...viewingCommands,
  '新增', '新建', '添加', '增加', '新增一行', '增加一行', '添加一行', '新增行', '添加行', '增行', '加行', '查询', '搜索', '查找', '检索', '筛选', '高级筛选', '过滤', '排序', '刷新', '返回',
  '展开', '收起', '折叠', '展开全部', '全部展开', '收起全部', '全部收起', '详情', '查看', '查看详情', '预览', '放大', '缩小', '编辑', '修改', '保存', '暂存', '保存草稿', '存草稿', '全选', '全不选', '取消全选', '反选', '帮助', '关于', '文件', '视图', '插入', '工具',
  '窗口',
  'new', 'add', 'add row', 'search', 'find', 'filter', 'sort', 'refresh', 'back', 'expand', 'collapse', 'expand all', 'collapse all', 'details', 'view', 'view details', 'preview', 'zoom in', 'zoom out', 'edit', 'save', 'save draft', 'select all', 'help', 'about', 'file',
  'insert', 'tools', 'window',
])

/** 动词在前面，后面是个东西：“新增客户”“查询库存”。东西里带着有后果的词、带着“并”“后”的，不算。 */
const harmlessLeads = /^(?:新增|新建|查询|搜索|查找|查看|展开|收起|刷新)([\p{L}\d]{1,8})$/u

const joinedCommand = /[并后且和及再]/

export function isHarmlessCommand(value: string): boolean {
  const name = commandName(value)
  const compact = compactScreenText(name)
  if (harmlessCommands.has(name) || harmlessCommands.has(compact)) return true
  const thing = harmlessLeads.exec(compact)?.[1]
  return thing !== undefined && !joinedCommand.test(thing) && findRiskWord(value) === null
}

/** 有一样，就当这句在问话。 */
const questionWords = /[?吗呢么哪]|是否|要不要|是不是|能不能|可不可以|有没有|还是|\b(?:are you sure|whether|(?:do|would|will|shall|should|can|may) (?:you|we|i))\b/

export function asksSomething(text: string): boolean {
  return questionWords.test(compactScreenText(text)) || questionWords.test(normalizeScreenText(text))
}

/**
 * 不用问的那些，弹窗里问着话（“要修改这张单子吗”），或者说的就是它办的这件事（“修改后不能恢复”），按下去就是答应，照样要问。
 * “新增客户”这样后面带着东西的，弹窗里只提到“新增”也算。
 *
 * 要弹窗自己说的才算。“库存查询”是这个窗口的名字，不是在问要不要“查询”；表单里的一格、列表里的一行也不是在问。
 * 弹窗自己一句话都没说、连一格的名字都没有的，问话可能就写在列表的一行里、勾选框上，那一行在问也算。
 */
export function mayAnswerDialog(value: string, words: DialogWords | null): boolean {
  if (!words || !isHarmlessCommand(value)) return false
  const name = compactScreenText(commandName(value))
  const thing = harmlessCommands.has(name) ? undefined : harmlessLeads.exec(name)?.[1]
  const verb = thing === undefined ? name : name.slice(0, -thing.length)
  const speaks = [words.title, ...words.said].some(asksSomething) || [...words.said, ...words.shown, ...words.choices].some((sentence) => compactScreenText(sentence).includes(verb))
  return speaks || (words.said.length === 0 && words.fields.length === 0 && [...words.choices, ...words.data].some(asksSomething))
}

const cancelNames = /^(?:取消|cancel)$/
/** 单子每一行、每张卡片上也有，点下去是取消订单、关闭订单，所以跟上面那个一起，只有在弹窗里才算退一步。 */
const closeNames = /^(?:关闭|close)$/
/** 叫这个的是离开。后一半是它自己的字：弹窗的话里提到了，问的就是要不要这样，“要关闭这张单子吗？”上面的“关闭”是同意。 */
const leaveWays = [
  { names: closeNames, words: /关闭|\bclose\b/ },
  { names: /^(?:返回|back)$/, words: /返回|\bback\b/ },
  { names: /^(?:稍后|稍后再说|稍后提醒|以后再说|下次再说|暂不|later|not now|maybe later)$/, words: /稍后|以后|下次|暂不|\b(?:later|not now)\b/ },
]
/** 单子的一行里、卡片上也有，点下去是删掉那一行。只有在弹窗里的，和窗口标题栏上系统自己的那个，才是退一步。 */
const crossNames = /^(?:x|×|✕|✖)$/
const declineNames = /^(?:否|不|不了|不用|不用了|不要|no|no thanks)$/
const saveNames = /^(?:保存|save)$/

export const keepWords = /保存|保留|留存|留着|备份|未存|没有?存(?![货在量款储])|丢失|丢弃|放弃|\b(?:sav(?:e|ed|ing)|keep|unsaved|discard|los[et])\b/
const reversedWords = /取消|停止|中止|终止|撤销|不(?:删|要|再|付|用)|别|\b(?:cancel|abort|stop|don'?t|undo)\b/
const cancelWords = /取消|\bcancel\b/
const saveWords = /保存|\bsav(?:e|ed|ing)\b/
/** 说的是不按“保存”会怎样，不是按了会怎样。 */
const refusingSave = /不\s*保\s*存|\bdon'?t save\b/g
export const overwriteWords = /覆盖|替换|取代|同名|\b(?:overwrite|replace|already exists)\b/

export type Retreat = 'safe' | 'loses-work' | 'submits' | 'pays' | 'unclear'

/** 说的是跟这一下一起办：“同时付款”“保存后付款”“自动扣款”。 */
const alongWords = /同时|一并|一起|顺便|并|自动|直接|立即|马上|现在|(?:保存|确定|确认|提交|审核|完成|关闭)后|\b(?:also|automatically|immediately|now|after)\b/
/** “停用”“作废”单独写着的，多半是这张单子的一种状态；这几个是真的把东西去掉。 */
const removingWords = /删|清空|清除|清理|移除|销毁|\b(?:delete|remove|erase|wipe|empty)\b/
const wayFields = /方式|\bmethod\b/

/** 勾选框上写着的，勾着的话，按“保存”会连着办什么。“转账”“微信支付”摆在“付款方式”下面，是在挑怎么付，不算。 */
function findAlongside({ choices, fields }: DialogWords): 'payment' | 'delete' | null {
  const mentions = (pattern: RegExp, text: string): boolean => pattern.test(compactScreenText(text)) || pattern.test(text)
  const isWay = fields.some((field) => mentions(wayFields, field))
  const done = choices.filter((choice) => !isStatusText(choice)).map((choice) => {
    const risk = findRiskWord(choice)
    if (risk === 'payment') return !isWay || mentions(alongWords, choice) ? risk : null
    return risk === 'delete' && (mentions(removingWords, choice) || mentions(alongWords, choice)) ? risk : null
  })
  return done.find((risk) => risk === 'delete') ?? done.find((risk) => risk === 'payment') ?? null
}

/**
 * “保存”以后会怎样，弹窗里可能写着：“保存后立即付款”“保存后将自动提交审核，是否继续？”。表单里本来就有“付款方式”这一格，不算。
 *
 * 弹窗在问话、或者提到保存，它自己说的话、标题、勾选框又写着付款的，按下去就可能把钱付出去，请客户自己点。不看是不是写在同一句里：付款跟问话常常各写一句。
 * 标题只是单子的名字的、写在列表里的，说不清，先问；没有问话，弹窗自己却在说付款、删除的，也先问。
 * 勾选框上写着“同时付款”“同时删除原文件”的，没有问话也先问：勾没勾着这里看不出来。
 */
function readSaving(words: DialogWords, overwrites: boolean): Retreat {
  const { title, said, shown, choices, data, isPaper, spoken } = words
  const speaks = (text: string): boolean => asksSomething(text) || saveWords.test(compactScreenText(text)) || saveWords.test(text)
  const follows = (texts: readonly string[]): RiskWord | null => findRiskWord(texts.map((text) => text.replace(refusingSave, ' | ')).join(' '))
  const told = [title, ...said, ...shown, ...choices]
  // “付款单”是单子的名字，“保存付款单”不是。
  const paying = isPaper && !speaks(title) ? told.slice(1) : told
  if (speaks(told.join(' ')) && [...paying, paying.join(' ')].some((text) => follows([text]) === 'payment')) return 'pays'
  const isSpeaking = told.some(speaks)
  const risk = isSpeaking ? follows(told) : null
  const alongside = findAlongside(words)
  if (risk === 'delete' || alongside === 'delete' || overwrites) return 'loses-work'
  if (risk === 'payment' || alongside) return 'unclear'
  if (risk) return 'submits'
  if (!isSpeaking && spoken) return 'unclear'
  return data.some((line) => (isSpeaking || speaks(line)) && ['payment', 'delete'].includes(follows([line]) ?? '')) ? 'unclear' : 'safe'
}

/**
 * 弹窗里退一步的那几个按钮。是不是真的退一步，要看弹窗问的是什么：问“要不要保存”，“否”就是把客户的东西丢了。
 * 给 null 是它不是这一类按钮。`words` 是弹窗写着的，没有弹窗给 null；`dialogRisk` 是弹窗自己问的是删除还是付款（列表里有“已付款”不算，不然“否”就当成退一步了）；
 * `inDialog` 是它就在这个弹窗里，`inTitleBar` 是它就是标题栏上系统自己的那个关闭按钮。
 *
 * “取消”“关闭”只有在弹窗里、弹窗自己又没有说到要先问的事，才算退一步。别的都说不清：是不办了，还是取消那张单子。列表里、表单里有“已付款”“付款方式”的不算说到。
 * “返回”“稍后”一样，只是没有弹窗的时候不算：主窗口上的“返回”是回到上一页。
 */
export function readRetreat(value: string, words: DialogWords | null, dialogRisk: 'payment' | 'delete' | null, inDialog: boolean, inTitleBar = false): Retreat | null {
  const name = commandName(value)
  const compact = compactScreenText(name)
  const mentions = (pattern: RegExp, text = words?.whole ?? ''): boolean => pattern.test(compactScreenText(text)) || pattern.test(text)
  const isCalm = inDialog && words !== null && words.whole !== '' && findRiskWord([words.title, ...words.said, ...words.shown].join(' ')) === null
  if (cancelNames.test(name) || cancelNames.test(compact)) return isCalm && !mentions(cancelWords, words.unsettled) ? 'safe' : 'unclear'
  if (saveNames.test(name) || saveNames.test(compact)) return words ? readSaving(words, mentions(overwriteWords)) : 'safe'
  if (crossNames.test(name)) return mentions(keepWords, words?.unlabelled) ? 'loses-work' : inDialog || inTitleBar ? 'safe' : 'unclear'
  const leaving = leaveWays.find(({ names }) => names.test(name) || names.test(compact))
  if (leaving) {
    if (mentions(keepWords, words?.unlabelled)) return 'loses-work'
    if (words === null && leaving.names !== closeNames) return 'safe'
    return isCalm && !mentions(leaving.words, words.unsettled) ? 'safe' : 'unclear'
  }
  if (!declineNames.test(name) && !declineNames.test(compact)) return null
  if (mentions(keepWords)) return 'loses-work'
  return dialogRisk && !mentions(reversedWords) ? 'safe' : 'unclear'
}

export const commandWords = { chinese: chineseWords.flatMap(({ words }) => words), harmless: [...harmlessCommands] }

/** 助手照同样的词表和写法再核一遍，见 agent-rules.test-support.ts。 */
export const commandRules = {
  chinese: chineseWords, wholeName: [...wholeNameWords], statusLeads, statusTail, paymentStatusLeads, paymentStatusTails, paymentPlace, english: englishWords.map(({ risk, pattern }) => ({ risk, pattern: pattern.source })), harmless: [...harmlessCommands],
  shortcutHint: shortcutHint.source, leadingMarks: leadingMarks.source, trailingMarks: trailingMarks.source, payAmount: payAmount.source, harmlessLeads: harmlessLeads.source, joinedCommand: joinedCommand.source,
  cancelNames: cancelNames.source, closeNames: closeNames.source, leaveWays: leaveWays.map(({ names, words }) => ({ names: names.source, words: words.source })), crossNames: crossNames.source, declineNames: declineNames.source, saveNames: saveNames.source,
  keepWords: keepWords.source, reversedWords: reversedWords.source, cancelWords: cancelWords.source, saveWords: saveWords.source, refusingSave: refusingSave.source, alongWords: alongWords.source, removingWords: removingWords.source, wayFields: wayFields.source, questionWords: questionWords.source, overwriteWords: overwriteWords.source,
}
