import { findRiskWord, isHarmlessCommand, isStatusText, mayAnswerDialog, readRetreat, type Retreat, type RiskWord } from './command-words'
import { findAgreedRisk, findAnsweredRisk, sortDialogWords, type DialogWords } from './dialog-words'
import { mayReachOutside } from './formulas'
import type { DesktopKeyEffect } from './keys'
import { operationBarLine } from './operation-bar'
import { agentPayloadLimits, type AgentConfirmation, type AgentControl, type DialogLine } from './protocol'
import { compactScreenText, displayFullText, displayScreenText, displayWindowText, measureScreenText, replaceBarMarks } from './screen-text'

/**
 * 点之前先认一认这是什么按钮。判断只看从窗口里读到的名字，不看 AI 说它要点什么。
 * 拿不准的往严里算：多问一次，比替客户多点一下好。
 */

export type ActionRisk =
  | { readonly level: 'plain' }
  /** 先在操作条上问，客户点了头才动。 */
  | { readonly level: 'confirm', readonly kind: AgentConfirmation }
  /** 不替客户做，停下来请他自己来。 */
  | { readonly level: 'hand-over', readonly reason: 'payment' | 'password' }

/** 读到的弹窗。 */
interface DialogFacts {
  /** 写着什么，写在哪。没有弹窗给 null。 */
  readonly dialog: readonly DialogLine[] | null
  /** 没读全，见 `AgentObservation`。 */
  readonly dialogUnread: boolean
  /** 要按的那个就在这个弹窗里，见 `AgentObservation`。 */
  readonly inDialog: boolean
  /** 要按的是窗口标题栏上系统自己的那个关闭按钮，见 `AgentObservation`。 */
  readonly inTitleBar: boolean
}

export type RiskyAction =
  /** `around` 是外面那个按钮，`aroundUnread` 是往外没看全，见 `AgentObservation`。 */
  | { readonly type: 'click', readonly count: 1 | 2, readonly control: AgentControl | null, readonly around: AgentControl | null, readonly aroundUnread: boolean } & DialogFacts
  /** `focused` 是 null 说明读不到光标在哪。 */
  | { readonly type: 'key', readonly effect: DesktopKeyEffect, readonly focused: AgentControl | null } & DialogFacts
  | { readonly type: 'type', readonly control: AgentControl | null, readonly text: string, readonly replace: boolean }

type ControlRoles = ReadonlySet<AgentControl['role']>

/** 点一下只是选中、展开、放进光标，不管叫什么名字都办不成什么事。 */
const passiveRoles: ControlRoles = new Set(['edit', 'document', 'combo-box', 'tab', 'tree-item', 'header', 'spinner', 'slider', 'scroll-bar'])
/** 读不出名字也能点的。别的没有名字就是认不出来。 */
const namelessRoles: ControlRoles = new Set(['edit', 'document', 'combo-box', 'spinner', 'slider', 'scroll-bar', 'cell'])
/** 一整块画出来的东西，点到的到底是什么读不出来。它自己写着付款、删除、提交的照着办，写着别的说明不了什么。 */
const opaqueRoles: ControlRoles = new Set(['container', 'custom'])
/** 点下去就是叫软件做一件事的。文字和图片也算：不少软件的按钮就是一段字、一张图。 */
const commandRoles: ControlRoles = new Set(['button', 'split-button', 'menu-item', 'link', 'text', 'image'])
/** 真的按钮，看种类就知道。别的（字、图、自己画的块）只是也有软件拿来当按钮。 */
const buttonRoles: ControlRoles = new Set(['button', 'split-button', 'menu-item', 'link'])
/** 一行一行的数据里什么字都可能有，点一下只是选中。像按钮那么短的才当按钮看；付款的词不管长短都算。 */
const rowRoles: ControlRoles = new Set(['list-item', 'data-item', 'cell'])
const longestCommandName = 8
/** 能往里填字的。 */
const typableRoles: ControlRoles = new Set(['edit', 'document', 'combo-box', 'cell', 'data-item', 'spinner'])
/** 双击只是选中一个词、开始改这一格的。别的地方双击是打开、运行。 */
const doubleClickRoles: ControlRoles = new Set(['edit', 'document', 'cell'])

const plain: ActionRisk = { level: 'plain' }
const unrecognized: ActionRisk = { level: 'confirm', kind: 'unrecognized' }
const passwordBox: ActionRisk = { level: 'hand-over', reason: 'password' }
const noDialog: DialogFacts = { dialog: null, dialogUnread: false, inDialog: false, inTitleBar: false }

function riskOf(word: RiskWord): ActionRisk {
  return word === 'payment' ? { level: 'hand-over', reason: 'payment' } : { level: 'confirm', kind: word }
}

const retreatRisks: Readonly<Record<Retreat, ActionRisk>> = { 'safe': plain, 'loses-work': riskOf('delete'), 'submits': riskOf('submit'), 'pays': riskOf('payment'), 'unclear': unrecognized }

function readDialog({ dialog }: DialogFacts): DialogWords | null {
  return dialog && sortDialogWords(dialog)
}

/** 弹窗没读全的，不知道它在问什么，上面平常不用问的按钮也照认不出的问：“保存”可能是盖掉原来的。本来就要问的照旧，“确定”还是提交，不说轻了。 */
function classifyPress(control: AgentControl | null, dialog: DialogFacts): ActionRisk {
  if (!control) return unrecognized
  const { role } = control
  if (role === 'password') return passwordBox
  const risk = classifyNamed(control, dialog)
  if (dialog.dialogUnread && commandRoles.has(role) && risk.level === 'plain') return unrecognized
  return risk.level === 'plain' && opaqueRoles.has(role) ? unrecognized : risk
}

function classifyNamed(control: AgentControl, dialog: DialogFacts): ActionRisk {
  const { role } = control
  const name = compactScreenText(control.name)
  if (!name) return namelessRoles.has(role) ? plain : unrecognized
  if (passiveRoles.has(role)) return plain
  const own = findRiskWord(control.name)
  if (own !== 'payment' && rowRoles.has(role) && [...name].length > longestCommandName) return plain
  // “待审核”“待发货”多半是左边的分类、一格里的字，说不上点它就是去审核。弹窗里问着什么照样算；付款的不管怎么写都不替客户点。
  const stands = own !== null && tellsHowItStands(control)
  if (own === 'payment' || (own === 'delete' && !stands)) return riskOf(own)
  const words = readDialog(dialog)
  const retreat = readRetreat(control.name, words, words && words.spoken, dialog.inDialog, dialog.inTitleBar)
  if (retreat) return retreatRisks[retreat]
  const isOrdinary = isHarmlessCommand(control.name)
  const isHarmless = isOrdinary && !mayAnswerDialog(control.name, words)
  // 勾一下、选一行，跟查询、翻页一样，不会答应什么。
  const selects = !commandRoles.has(role) && !opaqueRoles.has(role)
  // “确定”本身说明不了什么，要看弹窗里问的是什么：问的是删除，这个“确定”就是删除。
  // 别的不认得的名字也一样，只要不是退一步的那几个，就当它是同意。
  const asked = words && (isHarmless || selects ? words.spoken : isOrdinary ? findAnsweredRisk(words) : findAgreedRisk(words))
  if (asked) return riskOf(asked)
  if (stands) return unrecognized
  if (own) return riskOf(own)
  return commandRoles.has(role) && !isHarmless ? unrecognized : plain
}

/** 一行、一格、一段字，只说办到哪一步。按钮不算，按钮上写什么都是那个按钮。 */
function tellsHowItStands(control: AgentControl): boolean {
  return (rowRoles.has(control.role) || control.role === 'text') && isStatusText(control.name)
}

/** 付款最重，其次删除、提交，再其次是说不准的。 */
function weigh(risk: ActionRisk): number {
  if (risk.level === 'plain') return 0
  if (risk.level === 'hand-over') return 4
  return risk.kind === 'delete' ? 3 : risk.kind === 'submit' ? 2 : 1
}

function isNamedButton(control: AgentControl): boolean {
  return buttonRoles.has(control.role) && compactScreenText(control.name) !== ''
}

/**
 * 弹窗问着删除，里面的字不管叫什么都当成同意。外面的框框（“Panel1”）不能这么算：它的名字没说办什么事，
 * 里面写着“取消”的那段字才是按钮，已经连着弹窗判过了。里面那个读不出名字的，没有别的可看，还是照弹窗判。
 * 图也一样：图标的名字客户看不见，叫“保存”“关闭”的都可能画在“就这么办”上面。
 *
 * 外面那段字写着“待审核”，自己被点到时说不上是去审核；里面画着别的（“新增”“×”），点到那个时要照审核算，每次都问。
 *
 * 外面是真的按钮、又不认得要办什么事的（“取消订单”），点它自己要问，点它上面的“取消”“刷新”也一样要问。
 * 没名字的按钮、不认得的框框没有什么可说的，不算，不然每一段字都要问。框框自己写着“取消”“关闭”、又说不清是不是退一步的，不是没什么可说，也要问。
 */
function classifyAround(around: AgentControl, control: AgentControl | null, dialog: DialogFacts): ActionRisk {
  const retreat = readRetreat(around.name, readDialog(dialog), null, dialog.inDialog)
  const spoken = control !== null && (opaqueRoles.has(control.role) || control.role === 'text') && compactScreenText(control.name) !== ''
  if (spoken && opaqueRoles.has(around.role) && findRiskWord(around.name) === null && retreat === null) return plain
  const risk = classifyPress(around, dialog)
  const word = findRiskWord(around.name)
  // 一段“待审核”外面再包着一段同样的字，还是同一个，照它自己判过的算。
  const isSame = control !== null && tellsHowItStands(control) && compactScreenText(around.name) === compactScreenText(control.name)
  if (risk.level !== 'confirm' || risk.kind !== 'unrecognized') return risk
  return word && !isSame ? riskOf(word) : isNamedButton(around) || retreat === 'unclear' ? risk : plain
}

/** 外面那个更重就照外面那个算。往外看到一半对方不回话的，不知道外面是什么按钮，照不认得的算。 */
function classifyBoth(action: Omit<Extract<RiskyAction, { readonly type: 'click' }>, 'type' | 'count'>): { readonly risk: ActionRisk, readonly pressed: AgentControl | null } {
  const { control, around, aroundUnread } = action
  const own = classifyPress(control, action)
  // 在标题栏上的只是要点的那一个。
  const outer = around ? classifyAround(around, control, { ...action, inTitleBar: false }) : plain
  // 图标叫什么客户看不见。两样一样重，说外面那个的名字。
  const isPicture = control?.role === 'image' && own.level !== 'plain' && weigh(outer) === weigh(own)
  if (weigh(outer) > weigh(own) || isPicture) return { risk: outer, pressed: around }
  return { risk: aroundUnread && own.level === 'plain' ? unrecognized : own, pressed: around && isNamedButton(around) ? around : control }
}

/** 点在按钮上的字、图上，办的是外面那个按钮的事，问客户时说它的名字。外面是自己画的块、框框的，比里面的重才算点了它。 */
export function pickPressed(action: Parameters<typeof classifyBoth>[0]): AgentControl | null {
  return classifyBoth(action).pressed
}

/** 一格里写着“已付款”“待付款”。点它付不了钱，不该停下来请客户付款：退回去让 AI 点别的格，非点它不可就请客户自己点。 */
export function tellsPaymentStatus(control: AgentControl | null): boolean {
  return control !== null && findRiskWord(control.name) === 'payment' && tellsHowItStands(control)
}

/** 是不是说不清到底是不是按钮的一整块。 */
export function isOpaque(control: AgentControl | null): boolean {
  return control !== null && opaqueRoles.has(control.role)
}

export function classifyActionRisk(action: RiskyAction): ActionRisk {
  if (action.type === 'click') {
    const { risk } = classifyBoth(action)
    return risk.level === 'plain' && action.count === 2 && !(action.control && doubleClickRoles.has(action.control.role)) ? unrecognized : risk
  }
  if (action.type === 'type') {
    const { control, text, replace } = action
    if (control?.role === 'password') return passwordBox
    if (!control || !typableRoles.has(control.role)) return unrecognized
    return mayReachOutside(text, control.value, replace) ? { level: 'confirm', kind: 'submit' } : plain
  }
  const { effect, focused } = action
  if (focused?.role === 'password') return passwordBox
  if (effect === 'move') return plain
  // 读不到光标在哪，就不知道这一下会改到什么。
  if (effect === 'edit') return focused ? plain : unrecognized
  const writing = focused !== null && (focused.role === 'edit' || focused.role === 'document' || focused.role === 'combo-box')
  if (effect === 'delete') return writing ? plain : { level: 'confirm', kind: 'delete' }
  if (effect === 'press') return writing ? plain : classifyPress(focused, action)
  // 回车一律先问：光标停在勾选框上，按下去也可能是弹窗的“确定”。填表换下一格用 Tab。
  const words = readDialog(action)
  const asked = words && findAgreedRisk(words)
  if (asked) return riskOf(asked)
  const pressed = focused && !writing ? classifyPress(focused, noDialog) : plain
  return pressed.level === 'plain' ? riskOf('submit') : pressed
}

/** 填进去的一段字，记着给客户看。同一个框接着填的已经合在一起。 */
export interface TypedText {
  readonly field: string
  readonly text: string
}

export type ConfirmedGesture =
  | { readonly type: 'click', readonly count: 1 | 2 }
  | { readonly type: 'type' }
  /** `label` 是这个键的中文名字。 */
  | { readonly type: 'key', readonly label: string }

export interface ConfirmationText {
  readonly question: string
  /** 弹窗里、那一行里写着什么，在哪个窗口，一共填了多少字。一行，长的后面看不到。 */
  readonly detail: string
  /** 上面两行放不下时的全文：弹窗、那一行、按钮的名字、填的字。客户能往下翻着看完。 */
  readonly fullText: string | null
  readonly accept: string
  readonly refuse: string
}

const clickAnswers: Readonly<Record<AgentConfirmation, readonly [accept: string, refuse: string]>> = {
  submit: ['提交', '不提交'],
  delete: ['删除', '不删除'],
  unrecognized: ['点', '不点'],
}

const separator = ' · '

function fits(text: string, room: number): boolean {
  return measureScreenText(text) <= room
}

/** 要点的那一行写着什么。要点的这个自己的名字不重复说。 */
function describeRow(row: string | null, names: ReadonlyArray<string | undefined>): string {
  const own = new Set(names.map((name) => compactScreenText(name ?? '')))
  return displayWindowText((row ?? '').split('\n').filter((cell) => !own.has(compactScreenText(cell))).join(' '), Infinity)
}

/** 在一行里，可是说不出是哪一行：没读全，或者除了“删除”这几个字自己，什么都没写。 */
function isRowUnknown(row: string | null, names: ReadonlyArray<string | undefined>): boolean {
  return row !== null && (!compactScreenText(row) || (names.some((name) => name && findRiskWord(name)) && !describeRow(row, names)))
}

/** 一个汉字宽的空格。 */
const blank = '\u3000'

/** 助手最多读这么多，正好这么长的后面多半还有。 */
function describeWhole(text: string, source: string | null, limit: number): string {
  return source !== null && source.length >= limit - 1 ? `${text}……后面还有，太长没有读` : text
}

/**
 * 问客户的那句话。按钮名字、窗口标题、弹窗里的字是从窗口里读的，填的字是主进程自己记的；
 * AI 的说法只能放在后面，还要写明是谁说的，不然它能把“删除全部”说成“保存”。
 *
 * 操作条上只有两行，长的后面客户看不到。弹窗问的、那一行写着的、填的字，不是一定放得下的，全文都放到下面能往下翻的那一块。
 */
export function describeConfirmation(input: {
  readonly kind: AgentConfirmation
  readonly gesture: ConfirmedGesture
  readonly control: Pick<AgentControl, 'role' | 'name'> | null
  /** 真正点到的是 `control` 里面的哪个。就是它自己的给 null。 */
  readonly inside: Pick<AgentControl, 'role' | 'name'> | null
  /** `inside` 跟 `control` 中间隔着没名字的按钮，见 `AgentObservation`。 */
  readonly unnamedBetween: boolean
  /** 往外没看全，不知道它在哪个按钮上，见 `AgentObservation`。 */
  readonly aroundUnread: boolean
  /** 在一行里的，那一行写着什么，见 `AgentObservation`。 */
  readonly row: string | null
  readonly dialogText: string | null
  /** 弹窗没读全，见 `AgentObservation`。 */
  readonly dialogUnread: boolean
  readonly windowTitle: string
  /** 从上一次提交以后填的，按先后。这一次要填的也在里面。 */
  readonly typed: readonly TypedText[]
  readonly providerName: string
  readonly note: string | null
}): ConfirmationText {
  const { kind, gesture, control, inside } = input
  const names = [control?.name, inside?.name]
  // 画出来的一整块，因为它写着什么才问的，就说出来；写着别的，说出来反而让人以为点的就是那个。
  const name = control && (kind !== 'unrecognized' || !opaqueRoles.has(control.role)) ? displayWindowText(control.name, Infinity) : ''
  // “提交申请”可能是一整页，里面点的是“新增”，两个都要说，不然客户不知道点的是哪里。
  const part = inside && inside.name !== control?.name ? displayWindowText(inside.name, Infinity) : ''
  // “华为手机”是一张卡片，点的是上面一个只画着爱心的按钮：只说“点‘华为手机’”，客户以为是把它打开。
  // 链接上画着的也一样：一张商品卡片整个是个链接，上面那颗爱心是收藏。真按钮上的图就是那个按钮的样子，不说。
  const unnamed = inside === null || compactScreenText(inside.name) ? '' : input.unnamedBetween ? '一个没写名字的按钮' : control?.role === 'link' ? '一个没写名字的地方' : ''
  const dialog = displayWindowText(input.dialogText ?? '', Infinity)
  const row = describeRow(input.row, names)
  const rowUnknown = isRowUnknown(input.row, names)

  /** `where` 是“‘张三 816.00’这一行”。每一行都有一个“删除”，不说是哪一行，客户点的头就不知道是给谁的。`longest` 是名字最多几个字，0 是名字放到下面去说。 */
  function ask(where: string, longest: number): string {
    const [shown, shownPart] = [name, part].map((text) => displayScreenText(text, longest))
    // 回车会办成什么，看弹窗写着什么，那句话就在下面一行。
    if (gesture.type === 'key') return shown && longest ? `替您在“${shown}”上按${gesture.label}吗？` : `替您按${gesture.label}吗？`
    if (gesture.type === 'type') {
      if (kind === 'submit') return `${where ? `要在${where}填` : '要填'}的是公式，可能会连到外面，替您填吗？`
      return `认不出${where ? `${where}里的` : '这'}是不是能填字的地方，替您填吗？`
    }
    if (!name) return kind === 'delete' ? `替您删除${where}吗？` : kind === 'submit' ? `替您提交${where}吗？` : `认不出${where && `${where}里`}要点的是什么，替您点吗？`
    const press = gesture.count === 2 ? '双击' : '点'
    return longest ? `替您${press}${where && `${where}的`}“${shown}”${shownPart ? `里的“${shownPart}”` : unnamed && `里${unnamed}`}吗？` : `替您${press}${where && `${where}里`}下面写着的这个吗？`
  }

  /** 说得出是哪一行的，能写进问句就写进问句。写不下的说“这一行”，写着什么另说。 */
  let question = `${rowUnknown ? '读不出是哪一行，' : ''}${ask(row && `“${row}”这一行`, Infinity)}`
  const isAskedWhole = fits(question, operationBarLine.title)
  let isNameCut = false
  if (!isAskedWhole) {
    question = ask(row && '这一行', Infinity)
    // 名字放不下就少写几个字，全名写到下面去。再短就看不出是什么了，不如不写。
    for (let longest: number = operationBarLine.title; longest > 2 && !fits(question, operationBarLine.title); longest -= 1) {
      question = ask(row && '这一行', longest > 3 ? longest : 0)
      isNameCut = true
    }
  }

  const facts: Array<readonly [lead: string, text: string]> = []
  if (rowUnknown && !isAskedWhole) facts.push(['读不出是哪一行', ''])
  if (input.aroundUnread) facts.push(['读不出它在哪个按钮上', ''])
  if (dialog) facts.push([input.dialogUnread ? '弹窗没有读全，读到的写着' : '弹窗写着', describeWhole(dialog, input.dialogText, agentPayloadLimits.dialogLength)])
  else if (input.dialogUnread) facts.push(['弹窗没有读全', ''])
  if (row && !isAskedWhole) facts.push(['这一行写着', describeWhole(row, input.row, agentPayloadLimits.rowLength)])
  function sayFacts(longest: number): string[] {
    return facts.map(([lead, text]) => text ? `${lead}“${displayScreenText(text, longest)}”` : lead)
  }

  const total = input.typed.reduce((sum, { text }) => sum + [...text].length, 0)
  const typed = total === 0 ? [] : input.typed.map(({ text }) => `填的字：${displayFullText(text)}`)
  const all = [...sayFacts(Infinity), ...typed].join(separator)
  // 填的字要一个不差地给客户看，不能换。里面有操作条自己用的引号和点的，放到下面去，跟操作条说的话分得开。
  const isPlain = input.typed.every(({ text }) => replaceBarMarks(text) === text)
  const isAllSaid = !isNameCut && typed.length <= 1 && isPlain && fits(all, operationBarLine.detail)
  const windowTitle = displayWindowText(input.windowTitle, Infinity) || '没有标题'
  const note = input.note && total === 0 ? [`${input.providerName} 的说明：${displayWindowText(input.note, 40)}`] : []
  const inWindow = `窗口“${displayScreenText(windowTitle, 24)}”`

  const below = facts.filter(([, text]) => text).map(([lead, text]) => `${lead}：${text}`)
  // 弹窗可能很长，全名排在它后面要翻好几页才看得到。
  if (isNameCut) below.unshift(`${gesture.type === 'key' ? '光标停在' : '要点的是'}：${name}${part ? `，里面的${part}` : unnamed && `，里面${unnamed}`}`)
  if (below.length > 0) below.push(`窗口：${windowTitle}`)
  // 靠最左边的一定是操作条自己说的话。填的字排在最后，单独说一声，每一处空一格，里面换行出来的空两格；一行放不下折下来的，操作条那一页会再往里缩。
  if (total > 0) below.push('下面是填的字', ...input.typed.map(({ field, text }) => `${blank}${displayWindowText(field, 20) || '没有名字的框'}：${displayFullText(text).replace(/\n/g, `\n${blank}${blank}`)}`))

  const [accept, refuse] = gesture.type === 'click' ? clickAnswers[kind] : gesture.type === 'type' ? ['填', '不填'] : ['按', '不按']
  return {
    question, accept, refuse,
    detail: (isAllSaid ? [...all ? [all] : [], inWindow, ...note] : [...sayFacts(22), inWindow, ...total > 0 ? [`填了 ${input.typed.length} 处，一共 ${total} 字`] : note]).join(separator),
    fullText: isAllSaid ? null : below.join('\n'),
  }
}

/** 助手照同样的分法再核一遍，见 agent-rules.test-support.ts。 */
export const actionRiskRules = {
  passiveRoles: [...passiveRoles], namelessRoles: [...namelessRoles], opaqueRoles: [...opaqueRoles], commandRoles: [...commandRoles], rowRoles: [...rowRoles], typableRoles: [...typableRoles],
  buttonRoles: [...buttonRoles], doubleClickRoles: [...doubleClickRoles], longestCommandName,
}
