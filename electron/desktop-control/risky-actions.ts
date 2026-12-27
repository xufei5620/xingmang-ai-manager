import { findRiskWord, isHarmlessCommand, isStatusText, readRetreat, type RiskWord } from './command-words'
import { mayReachOutside } from './formulas'
import type { DesktopKeyEffect } from './keys'
import type { AgentConfirmation, AgentControl, AgentObservation } from './protocol'
import { compactScreenText, displayFullText, displayScreenText } from './screen-text'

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

export type RiskyAction =
  /** `around` 是外面那个按钮，见 `AgentObservation`。 */
  | { readonly type: 'click', readonly count: 1 | 2, readonly control: AgentControl | null, readonly around: AgentControl | null, readonly dialogText: string | null }
  /** `focused` 是 null 说明读不到光标在哪。 */
  | { readonly type: 'key', readonly effect: DesktopKeyEffect, readonly focused: AgentControl | null, readonly dialogText: string | null }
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

function riskOf(word: RiskWord): ActionRisk {
  return word === 'payment' ? { level: 'hand-over', reason: 'payment' } : { level: 'confirm', kind: word }
}

/** 弹窗里问的是付款或者删除，才值得拿来改判。 */
function gravestDialogRisk(dialogText: string | null): 'payment' | 'delete' | null {
  const asked = dialogText ? findRiskWord(dialogText) : null
  return asked === 'payment' || asked === 'delete' ? asked : null
}

function classifyPress(control: AgentControl | null, dialogText: string | null): ActionRisk {
  if (!control) return unrecognized
  const { role } = control
  if (role === 'password') return passwordBox
  const risk = classifyNamed(control, dialogText)
  return risk.level === 'plain' && opaqueRoles.has(role) ? unrecognized : risk
}

function classifyNamed(control: AgentControl, dialogText: string | null): ActionRisk {
  const { role } = control
  const name = compactScreenText(control.name)
  if (!name) return namelessRoles.has(role) ? plain : unrecognized
  if (passiveRoles.has(role)) return plain
  const own = findRiskWord(control.name)
  if (own !== 'payment' && rowRoles.has(role) && [...name].length > longestCommandName) return plain
  // “待审核”“待发货”多半是左边的分类、一格里的字，说不上点它就是去审核。弹窗里问着什么照样算；付款的不管怎么写都不替客户点。
  const stands = own !== null && tellsHowItStands(control)
  if (own === 'payment' || (own === 'delete' && !stands)) return riskOf(own)
  const asked = gravestDialogRisk(dialogText)
  const retreat = readRetreat(control.name, dialogText, asked)
  if (retreat) return retreat === 'safe' ? plain : retreat === 'loses-work' ? riskOf('delete') : unrecognized
  // “确定”本身说明不了什么，要看弹窗里问的是什么：问的是删除，这个“确定”就是删除。
  // 别的不认得的名字也一样，只要不是退一步的那几个，就当它是同意。
  if (asked) return riskOf(asked)
  if (stands) return unrecognized
  if (own) return riskOf(own)
  return commandRoles.has(role) && !isHarmlessCommand(control.name) ? unrecognized : plain
}

/** 一行、一格、一段字，只说办到哪一步。按钮不算，按钮上写什么都是那个按钮。 */
function tellsHowItStands(control: AgentControl): boolean {
  return (rowRoles.has(control.role) || control.role === 'text') && isStatusText(control.name)
}

/** 付款最重，其次删除、提交。说不准的不算。 */
function weigh(risk: ActionRisk): number {
  if (risk.level === 'plain') return 0
  if (risk.level === 'hand-over') return 3
  return risk.kind === 'delete' ? 2 : risk.kind === 'submit' ? 1 : 0
}

/**
 * 弹窗问着删除，里面的字不管叫什么都当成同意。外面的框框（“Panel1”）不能这么算：它的名字没说办什么事，
 * 里面写着“取消”的那段字才是按钮，已经连着弹窗判过了。里面那个读不出名字的，没有别的可看，还是照弹窗判。
 * 图也一样：图标的名字客户看不见，叫“保存”“关闭”的都可能画在“就这么办”上面。
 */
function weighAround(around: AgentControl, control: AgentControl | null, dialogText: string | null): number {
  const spoken = control !== null && (opaqueRoles.has(control.role) || control.role === 'text') && compactScreenText(control.name) !== ''
  if (spoken && opaqueRoles.has(around.role) && findRiskWord(around.name) === null && readRetreat(around.name, dialogText, null) === null) return 0
  return weigh(classifyPress(around, dialogText))
}

/** 点在按钮上的字、图上，办的是外面那个按钮的事：外面那个更重，就算点了它。判断照它来，问客户时说的也是它的名字。 */
export function pickPressed({ control, around, dialogText }: Pick<Extract<RiskyAction, { readonly type: 'click' }>, 'control' | 'around' | 'dialogText'>): AgentControl | null {
  return around && weighAround(around, control, dialogText) > weigh(classifyPress(control, dialogText)) ? around : control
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
    const risk = classifyPress(pickPressed(action), action.dialogText)
    return risk.level === 'plain' && action.count === 2 && !(action.control && doubleClickRoles.has(action.control.role)) ? unrecognized : risk
  }
  if (action.type === 'type') {
    const { control, text, replace } = action
    if (control?.role === 'password') return passwordBox
    if (!control || !typableRoles.has(control.role)) return unrecognized
    return mayReachOutside(text, control.value, replace) ? { level: 'confirm', kind: 'submit' } : plain
  }
  const { effect, focused, dialogText } = action
  if (focused?.role === 'password') return passwordBox
  if (effect === 'move') return plain
  // 读不到光标在哪，就不知道这一下会改到什么。
  if (effect === 'edit') return focused ? plain : unrecognized
  const writing = focused !== null && (focused.role === 'edit' || focused.role === 'document' || focused.role === 'combo-box')
  if (effect === 'delete') return writing ? plain : { level: 'confirm', kind: 'delete' }
  if (effect === 'press') return writing ? plain : classifyPress(focused, dialogText)
  // 回车一律先问：光标停在勾选框上，按下去也可能是弹窗的“确定”。填表换下一格用 Tab。
  const asked = gravestDialogRisk(dialogText)
  if (asked) return riskOf(asked)
  const pressed = focused && !writing ? classifyPress(focused, null) : plain
  return pressed.level === 'plain' ? riskOf('submit') : pressed
}

/**
 * 认不出名字的按钮，客户点过一次头，同一次操作里再点它就不再问：同一个窗口、同一个弹窗、同一行、同一个名字和种类、同样的点法。
 * 付款、删除、提交每次都问，按键、画出来的一整块、读不出那一行写着什么的也每次都问，都给 null。
 */
export function buildRepeatKey(action: Extract<RiskyAction, { readonly type: 'click' }>, risk: ActionRisk, seen: Pick<AgentObservation, 'window' | 'popup' | 'row'>): string | null {
  const { control, count, dialogText } = action
  if (risk.level !== 'confirm' || risk.kind !== 'unrecognized' || !control || opaqueRoles.has(control.role) || !compactScreenText(control.name)) return null
  if (seen.row !== null && !compactScreenText(seen.row)) return null
  return JSON.stringify([seen.window.windowId, seen.popup?.windowId ?? null, seen.row, control.role, control.name, count, dialogText])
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
  /** 在哪个窗口、一共填了多少字、弹窗里写着什么。 */
  readonly detail: string
  /** 一行写不下时，填的字的全文，客户能往下翻着看完。 */
  readonly fullText: string | null
  readonly accept: string
  readonly refuse: string
}

const clickAnswers: Readonly<Record<AgentConfirmation, readonly [accept: string, refuse: string]>> = {
  submit: ['提交', '不提交'],
  delete: ['删除', '不删除'],
  unrecognized: ['点', '不点'],
}

/** 操作条上那句话放得下多少个汉字。字母、数字、引号算半个多一点。再长就看不到后面的按钮名字了。 */
const questionWidth = 24

function measure(value: string): number {
  return [...value].reduce((sum, character) => sum + (character < '\u2e80' ? 0.55 : 1), 0)
}

/** 要点的那一行写着什么。要点的这个自己的名字不重复说。 */
function describeRow(row: string | null, names: ReadonlyArray<string | undefined>): string {
  const own = new Set(names.map((name) => compactScreenText(name ?? '')))
  return displayScreenText((row ?? '').split('\n').filter((cell) => !own.has(compactScreenText(cell))).join(' '), 40)
}

/**
 * 问客户的那句话。按钮名字、窗口标题、弹窗里的字是从窗口里读的，填的字是主进程自己记的；
 * AI 的说法只能放在后面，还要写明是谁说的，不然它能把“删除全部”说成“保存”。
 */
export function describeConfirmation(input: {
  readonly kind: AgentConfirmation
  readonly gesture: ConfirmedGesture
  readonly control: Pick<AgentControl, 'role' | 'name'> | null
  /** 真正点到的是 `control` 里面的哪个。就是它自己的给 null。 */
  readonly inside: Pick<AgentControl, 'role' | 'name'> | null
  /** 在一行里的，那一行写着什么，见 `AgentObservation`。 */
  readonly row: string | null
  readonly dialogText: string | null
  readonly windowTitle: string
  /** 从上一次提交以后填的，按先后。这一次要填的也在里面。 */
  readonly typed: readonly TypedText[]
  readonly providerName: string
  readonly note: string | null
}): ConfirmationText {
  const { kind, gesture, control, inside } = input
  // 画出来的一整块，因为它写着什么才问的，就说出来；写着别的，说出来反而让人以为点的就是那个。
  const name = control && (kind !== 'unrecognized' || !opaqueRoles.has(control.role)) ? displayScreenText(control.name, 20) : ''
  // “提交申请”可能是一整页，里面点的是“新增”，两个都要说，不然客户不知道点的是哪里。
  const part = inside && inside.name !== control?.name ? displayScreenText(inside.name, 20) : ''
  const dialog = input.dialogText ? displayScreenText(input.dialogText, 24) : ''
  const row = describeRow(input.row, [control?.name, inside?.name])
  const details = [`窗口“${displayScreenText(input.windowTitle, 24) || '没有标题'}”`]

  /** `where` 是“‘张三 816.00’这一行”。每一行都有一个“删除”，不说是哪一行，客户点的头就不知道是给谁的。 */
  function ask(where: string): string {
    if (gesture.type === 'type') {
      if (kind === 'submit') return `${where ? `要在${where}填` : '要填'}的是公式，可能会连到外面，替您填吗？`
      return `认不出${where ? `${where}里的` : '这'}是不是能填字的地方，替您填吗？`
    }
    if (!name) return kind === 'delete' ? `替您删除${where}吗？` : kind === 'submit' ? `替您提交${where}吗？` : `认不出${where && `${where}里`}要点的是什么，替您点吗？`
    return `替您${gesture.type === 'click' && gesture.count === 2 ? '双击' : '点'}${where && `${where}的`}“${name}”${part && `里的“${part}”`}吗？`
  }

  let question: string
  let rowApart = false
  if (gesture.type === 'key') {
    // 回车会办成什么，客户只看“回车”两个字不知道。
    question = dialog ? `弹窗写着“${dialog}”，替您按${gesture.label}吗？` : name ? `替您在“${name}”上按${gesture.label}吗？` : `替您按${gesture.label}吗？`
  } else {
    if (dialog) details.push(`弹窗写着“${dialog}”`)
    question = ask(row && `“${row}”这一行`)
    rowApart = row !== '' && measure(question) > questionWidth
    if (rowApart) {
      question = ask('这一行')
      details.unshift(`这一行写着“${row}”`)
    }
  }

  const total = input.typed.reduce((sum, { text }) => sum + [...text].length, 0)
  const [only] = input.typed
  // 那一行写着什么已经占掉大半行，填的字就放到下面去，别挤得看不见。
  const short = input.typed.length === 1 && total <= 30 && !only.text.includes('\n') && !rowApart
  if (short) details.push(`填的字：${displayScreenText(only.text, 40)}`)
  else if (total > 0) details.push(`填了 ${input.typed.length} 处，一共 ${total} 字`)
  else if (input.note) details.push(`${input.providerName} 的说明：${displayScreenText(input.note, 40)}`)

  const [accept, refuse] = gesture.type === 'click' ? clickAnswers[kind] : gesture.type === 'type' ? ['填', '不填'] : ['按', '不按']
  return {
    question, accept, refuse,
    detail: details.join(' · '),
    fullText: total === 0 || short ? null : input.typed.map(({ field, text }) => `${displayScreenText(field, 20) || '没有名字的框'}：${displayFullText(text)}`).join('\n'),
  }
}

/** 助手照同样的分法再核一遍，见 agent-rules.test-support.ts。 */
export const actionRiskRules = {
  passiveRoles: [...passiveRoles], namelessRoles: [...namelessRoles], opaqueRoles: [...opaqueRoles], commandRoles: [...commandRoles], rowRoles: [...rowRoles], typableRoles: [...typableRoles],
  doubleClickRoles: [...doubleClickRoles], longestCommandName,
}
