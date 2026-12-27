import { commandName, findRiskWord, isStatusText, keepWords, overwriteWords } from './command-words'
import type { DialogLine } from './protocol'
import { compactScreenText, normalizeScreenText } from './screen-text'

/**
 * 弹窗里写着的字，先分清是谁说的，再拿来判。
 *
 * 问客户的只有弹窗自己：标题、写着的话。列表里的一行、输入框里填着的、勾选框上的，是客户自己的数据、客户自己选的，什么词都可能有；
 * “结算方式”“是否含税”是表单里的一格。这些都不是在问“要不要付款”，混在一起，一张订单列表里每个按钮都要停下来。
 */
export interface DialogWords {
  /** 标题，里面的文件名去掉了。 */
  readonly title: string
  /** 弹窗自己说的话，一句一个，里面的文件名去掉了。 */
  readonly said: readonly string[]
  /** 单独摆着的几个字：“已付款”，认不出是什么的一块上写着“付款”。说不上在问客户，可是按“确定”就连着它一起定了。 */
  readonly shown: readonly string[]
  /** 勾选框、单选上写着的：“转账”“删除原文件”。勾不勾客户看得见，写着付款也只是先问。 */
  readonly choices: readonly string[]
  /** 表单里一格一格的名字。 */
  readonly fields: readonly string[]
  /** 列表里的、输入框里填着的。 */
  readonly data: readonly string[]
  /** 是一张要填的表、一个能挑的列表，不是只写着一句话的那种。 */
  readonly isForm: boolean
  /** 弹窗自己就在说的是付款还是删除，见 `findSpokenRisk`。 */
  readonly spoken: 'payment' | 'delete' | null
  /** 全部，一个字都没去掉。只用来看提没提到按钮自己的字：提到了就多问一次。 */
  readonly whole: string
  /** 不算一格一格的名字。“保存到”是一格的名字，不是说还没有保存。 */
  readonly unlabelled: string
  /** 不算列表里只写着“已取消”“已关闭”的：那一单早就取消了，不是在问要不要取消。 */
  readonly unsettled: string
}

const extensions = 'docx?|xlsx?|xlsm|csv|pptx?|pdf|txt|rtf|wps|et|dps|ofd|md|xml|json|html?|jpe?g|png|gif|bmp|zip|rar|7z|bak'
/** 文件叫什么名字是客户自己起的：“是否保存对‘付款明细.xlsx’的更改？”没有在问付款。要看得出从哪里开始是名字才算，不然会把前面的话一起去掉。 */
const fileNames = new RegExp([
  `["“「『《‘'][^"“”「」『』《》‘’']{1,120}(?:\\.(?:${extensions})["”」』》’']|["”」』》’'] ?的(?:更改|修改|改动))`,
  `\\b[a-z]:[\\\\/][^"“”<>|*?!。,;]{1,240}\\.(?:${extensions})\\b`,
  `对 ?[^\\s"“”?!。,;:]{1,80}\\.(?:${extensions}) ?的(?:更改|修改|改动)`,
  `\\bchanges (?:you made )?(?:to|in) (?:["“‘'][^"“”‘’']{1,120}["”’']|[^"“”?!,;]{1,120}\\.(?:${extensions})\\b)`,
  `^[^\\s"“”?!。,;:]{1,120}\\.(?:${extensions})$`,
].join('|'), 'g')

const sentenceEnd = /[。!?;]/

/** 有这些的是一句话，不是一格的名字。 */
const speechWords = /[?!。,;]|[吗呢么哪]|请|确认|确定|立即|现在|继续|不能|不可|不会|不要|不再|无法|将|后|未存|未保存|丢|是否|要不要|是不是|有没有|还是|能不能|\b(?:you|your|will|are|is|was|do|does|did|this|these|can'?t|cannot|won'?t|please|now|after|before|and|then)\b/
/** 带着要紧的词的，末尾是这些才算一格的名字：“付款方式”“审核人”“保存到”。 */
const nounEndings = /(?:方式|条件|状态|日期|时间|期限|周期|类型|种类|类别|分类|科目|金额|总额|余额|账号|帐号|账户|户名|卡号|银行|人|员|方|单位|部门|对象|单|单号|编号|号码|号|名称|名|备注|说明|意见|原因|事由|内容|信息|明细|记录|项目|比例|税率|币种|数量|次数|数|凭证|附件|地址|位置|路径|目录|文件夹|文件|格式|范围|选项|设置|为|到|至|\b(?:method|status|terms|date|time|type|amount|account|name|number|no|reason|location|path|folder|currency|to|as|with|by|what))$/
/** 就算是付款的，也只是写着怎么付、什么时候付的一格，不管在哪都不是在付款。“付款金额”不算：那多半就是付款的那一张。 */
const settledEndings = /(?:方式|条件|状态|日期|时间|期限|周期|类型|科目|\b(?:method|status|terms|date|time|type))$/
/** “是否启用”“是否含税”是表单里的一格。后面是要办的事的，是在问客户。 */
const yesNoField = /^是否(.{1,8})$/
const actingWords = /保存|覆盖|替换|继续|退出|关闭|取消|返回|放弃|修改|更改|新增|新建|重试|重启|打开|提交|发送|发布|发货|出库|入库|审核|打印|登录|安装|执行|同步|上传|导入|导出|更新|升级|过账|记账/

/** 列表里的一格只写着这个的，说的是那一行早就这样了。 */
const settledLine = /^已经?(?:取消|关闭|返回)$/

const longestField = 24

function test(words: RegExp, text: string): boolean {
  return words.test(compactScreenText(text)) || words.test(normalizeScreenText(text))
}

function isLoud(text: string): boolean {
  return findRiskWord(text) !== null || test(keepWords, text) || test(overwriteWords, text)
}

/** 是一句话。一个汉字算两个字宽，太长的也当成一句话。 */
function isSpeech(text: string): boolean {
  const width = [...compactScreenText(text)].reduce((sum, character) => sum + (character < '\u0080' ? 1 : 2), 0)
  return width > longestField || test(speechWords, text)
}

/** 名字后面的星号、括号里的几个字：“付款方式（必填）”“金额(元) *”。 */
const fieldTail = /(?:\s*\([^()]{1,8}\)|[\s*:]+)+$/

function ends(endings: RegExp, text: string): boolean {
  const name = commandName(text).replace(fieldTail, '')
  return endings.test(name) || endings.test(compactScreenText(name))
}

/** 是不是表单里一格的名字。拿不准的不算，当成弹窗在说话。 */
export function isFieldName(text: string): boolean {
  const thing = yesNoField.exec(compactScreenText(commandName(text)))?.[1]
  if (thing !== undefined && !/[?!]/.test(compactScreenText(text))) {
    const risk = findRiskWord(thing)
    return !isSpeech(thing) && !actingWords.test(thing) && !keepWords.test(thing) && ((risk !== 'payment' && risk !== 'delete') || isStatusText(thing))
  }
  return !isSpeech(text) && (!isLoud(text) || ends(nounEndings, text))
}

/** “付款方式：月结”“是否含税：是”，一格的名字跟填着的写在一起。 */
const filledField = /^([^:]{1,24}): *(.{1,40})$/

/** 名字跟填着的写在一起的，拆成两样。名字怎么看都是一格的、后面填着的也没在说话，才拆：“付款金额：816.00”多半就是要付的那一笔。 */
function splitFilled(line: DialogLine): readonly DialogLine[] {
  const [, name, value] = filledField.exec(normalizeScreenText(line.text)) ?? []
  if ((line.from !== 'said' && line.from !== 'shown') || name === undefined || value === undefined) return [line]
  const isField = isFieldName(name) && (ends(settledEndings, name) || yesNoField.test(compactScreenText(name)))
  const grave = gravest([value]) !== null || test(keepWords, value) || test(overwriteWords, value)
  return isField && !isSpeech(value) && (!grave || isStatusText(value)) ? [{ from: 'field', text: name }, { from: 'data', text: value }] : [line]
}

type Kind = 'title' | 'said' | 'shown' | 'choices' | 'fields' | 'data'

function sortLine({ from, text }: DialogLine): Kind {
  if (from === 'title' || from === 'data') return from
  if (from === 'choice') return isFieldName(text) && !isLoud(text) ? 'fields' : 'choices'
  const isShort = !isSpeech(text)
  // 只有“付款方式”这样怎么看都不是在付款的，写在哪都算一格的名字。
  const isSettled = isFieldName(text) && ends(settledEndings, text)
  if (from === 'said') return isSettled && !yesNoField.test(compactScreenText(text)) ? 'fields' : isShort && isStatusText(text) ? 'shown' : 'said'
  if (from === 'shown' && isShort && isLoud(text) && !isSettled) return 'shown'
  return isFieldName(text) ? 'fields' : isShort && isStatusText(text) ? 'shown' : 'said'
}

function withoutFileNames(text: string): string {
  return normalizeScreenText(text).replace(fileNames, ' | ')
}

function splitSentences(text: string): readonly string[] {
  const sentences = ['']
  for (const character of withoutFileNames(text)) {
    sentences[sentences.length - 1] += character
    if (sentenceEnd.test(character)) sentences.push('')
  }
  return sentences.filter((sentence) => sentence.trim())
}

export function sortDialogWords(lines: readonly DialogLine[]): DialogWords {
  const sorted = lines.flatMap(splitFilled).map((line) => ({ ...line, kind: sortLine(line) }))
  const join = (kept: typeof sorted): string => normalizeScreenText(kept.map(({ text }) => text).join('\n'))
  const pick = (kind: Kind): readonly string[] => sorted.filter((line) => line.kind === kind).map(({ text }) => withoutFileNames(text))
  const title = pick('title').join(' ')
  // 里面又写了一遍标题的，还是那个标题。
  const said = sorted.filter(({ kind, text }) => kind === 'said' && compactScreenText(withoutFileNames(text)) !== compactScreenText(title)).flatMap(({ text }) => splitSentences(text))
  const isForm = sorted.some(({ from, kind }) => from === 'data' || (from === 'field' && kind === 'fields'))
  return {
    title,
    said,
    shown: pick('shown'),
    choices: pick('choices'),
    fields: pick('fields'),
    data: pick('data'),
    isForm,
    spoken: findSpokenRisk(title, said, isForm),
    whole: join(sorted),
    unlabelled: join(sorted.filter(({ kind }) => kind !== 'fields')),
    unsettled: join(sorted.filter(({ kind, text }) => kind !== 'data' || !settledLine.test(compactScreenText(text)))),
  }
}

/** 给客户看的：写着的都在里面，写了两遍的只说一遍。 */
export function joinDialogText(lines: readonly DialogLine[]): string {
  return [...new Set(lines.map(({ text }) => text))].join(' ')
}

function gravest(texts: readonly string[]): 'payment' | 'delete' | null {
  const risk = findRiskWord(texts.join(' '))
  return risk === 'payment' || risk === 'delete' ? risk : null
}

/** 按“确定”、按不认得的按钮，答应的是什么：弹窗说的话、标题、单独摆着的那几个字，和“付款金额”这样的一格。勾选框上写着删除的，也说成删除。 */
export function findAgreedRisk(words: DialogWords): 'payment' | 'delete' | null {
  const chosen = gravest(words.choices)
  return gravest([words.title, ...words.said, ...words.shown, ...words.fields.filter((field) => !ends(settledEndings, field))]) ?? (chosen === 'delete' ? chosen : null)
}

/** 弹窗问的是付款还是删除。按“否”是不是退一步，看的是这个，里面有哪些数据不算。 */
export function findAskedRisk({ title, said }: DialogWords): 'payment' | 'delete' | null {
  return gravest([title, ...said])
}

/** 一张单子、一份记录叫什么名字：“付款单录入”“付款记录”。“支付订单”说的是去付，不算。 */
const paperNames = /(?:付款|支付|收款|退款|转账|汇款|充值|购买)(?:申请)?(?:单据?|记录|明细|清单|列表|报表|查询|统计|台账|管理)(?![位笔价号个独])|\bpayment (?:list|records?|history|slip|voucher)\b/g

/**
 * 查询、翻页、保存、勾一下、选一行，不会答应什么，只有弹窗自己就在说付款、删除的才算。
 * 一张要填的表单叫“付款单录入”，那是这张单子的名字，在里面“新增行”不是在付款；叫“确认付款”的，说的就是付款。
 */
function findSpokenRisk(title: string, said: readonly string[], isForm: boolean): 'payment' | 'delete' | null {
  const isName = isForm && !isSpeech(title) && findRiskWord(title.replace(paperNames, ' | ')) === null
  return gravest(isName ? said : [title, ...said])
}

export const dialogRules = {
  fileNames: fileNames.source, speechWords: speechWords.source, nounEndings: nounEndings.source, settledEndings: settledEndings.source, yesNoField: yesNoField.source, fieldTail: fieldTail.source, actingWords: actingWords.source, paperNames: paperNames.source, settledLine: settledLine.source, filledField: filledField.source, longestField,
}
