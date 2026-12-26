import type { DesktopConfirmationKind } from '../ui-bridge/core/desktop-control-contract'
import type { DesktopKeyEffect } from './keys'
import type { AgentControl } from './protocol'
import { compactScreenText, displayScreenText, normalizeScreenText } from './screen-text'

/**
 * 点之前先认一认这是什么按钮。判断只看从窗口里读到的名字，不看 AI 说它要点什么。
 * 拿不准的往严里算：多问一次，比替客户多点一下好。
 */

export type ActionRisk =
  | { readonly level: 'plain' }
  /** 先在操作条上问，客户点了头才动。 */
  | { readonly level: 'confirm', readonly kind: DesktopConfirmationKind }
  /** 不替客户做，停下来请他自己来。 */
  | { readonly level: 'hand-over', readonly reason: 'payment' | 'password' }

export type RiskyAction =
  | { readonly type: 'click', readonly control: AgentControl | null, readonly dialogText: string | null }
  | { readonly type: 'key', readonly effect: DesktopKeyEffect, readonly focused: AgentControl | null, readonly dialogText: string | null }
  | { readonly type: 'type', readonly control: AgentControl | null, readonly text: string }

type RiskWord = 'payment' | 'delete' | 'submit'

const chineseWords: ReadonlyArray<{ readonly risk: RiskWord, readonly words: readonly string[] }> = [
  {
    risk: 'payment',
    words: [
      '付款', '支付', '收银', '结算', '结账', '买单', '充值', '续费', '转账', '汇款', '打款', '提现', '红包', '打赏', '赎回', '还款', '缴费', '购买', '抢购', '下单', '拍下',
      '买入', '卖出', '平仓', '开仓', '委托', '申购', '免密', '开通会员', '立即订阅',
    ],
  },
  {
    risk: 'delete',
    words: [
      '删除', '删掉', '删了', '移除', '清空', '清除', '清理', '销毁', '作废', '注销', '卸载', '格式化', '重置', '恢复出厂', '丢弃', '不保存', '解散', '退出群', '拉黑', '反审核',
      '撤销', '终止', '停用', '覆盖', '替换全部', '全部替换', '回收站',
    ],
  },
  {
    risk: 'submit',
    words: [
      '提交', '发送', '发出', '发布', '发表', '群发', '转发', '回复', '分享', '邀请', '确认', '确定', '同意', '通过', '批准', '审核', '审批', '驳回', '拒绝', '授权', '允许', '签署', '签收',
      '签字', '盖章', '报名', '投递', '上传', '导入', '同步', '过账', '记账', '开票', '出库', '入库', '发货', '收货', '退款', '退货', '登录', '注册', '绑定', '解绑', '安装', '运行', '启用', '执行',
      '打印', '下一步', '应用', '开始', '立即', '继续', '完成', '是', '好', '好的', '知道了',
    ],
  },
]

/** 太短的词只在整个名字就是它时才算，不然“是否含税”“友好”都会中。 */
const wholeNameWords: ReadonlySet<string> = new Set(['是', '好', '好的', '知道了', '开始', '立即', '继续', '完成', '应用', '运行', '通过', '回复', '分享', '同步', '清理', '委托', '允许'])

const englishWords: ReadonlyArray<{ readonly risk: RiskWord, readonly pattern: RegExp }> = [
  { risk: 'payment', pattern: /\b(?:pay|payment|check ?out|purchase|buy|order now|place order|transfer|withdraw|top ?up|donate|subscribe|sell|trade)\b/ },
  { risk: 'delete', pattern: /\b(?:delete|remove|erase|clear all|empty|discard|don'?t save|wipe|reset|uninstall|format|trash|revoke|overwrite|replace all|terminate|block)\b/ },
  {
    risk: 'submit',
    pattern: /\b(?:submit|send|post|publish|share|forward|reply|invite|confirm|ok|okay|yes|agree|accept|approve|reject|allow|authorize|sign|upload|import|sync|apply|install|run|execute|enable|print|continue|finish|done|next|register|log ?in|sign ?in|sign ?up|book|order)\b/,
  },
]

function findRiskWord(value: string): RiskWord | null {
  // 按钮名字后面常带快捷键：“删除(D)”“确定(&O)”“发送\tCtrl+Enter”。
  const name = normalizeScreenText(value).replace(/\(&?[a-z0-9]\)/g, ' ').replace(/&/g, '').trim()
  const compact = compactScreenText(name).replace(/[.。…!！?？:：,，]+$/g, '')
  if (!compact) return null
  for (const { risk, words } of chineseWords) {
    if (words.some((word) => wholeNameWords.has(word) ? compact === word : compact.includes(word))) return risk
  }
  return englishWords.find(({ pattern }) => pattern.test(name))?.risk ?? null
}

type ControlRoles = ReadonlySet<AgentControl['role']>

/** 点一下只是选中、展开、放进光标，不管叫什么名字都办不成什么事。 */
const passiveRoles: ControlRoles = new Set(['edit', 'document', 'combo-box', 'tab', 'tree-item', 'header', 'spinner', 'slider', 'scroll-bar'])
/** 读不出名字也能点的。别的没有名字就是认不出来。 */
const namelessRoles: ControlRoles = new Set(['edit', 'document', 'combo-box', 'spinner', 'slider', 'scroll-bar', 'cell'])
/** 一整块画出来的东西，点到的到底是什么读不出来，它自己叫什么名字都说明不了。 */
const opaqueRoles: ControlRoles = new Set(['container', 'custom'])
/** 一行一行的数据里什么字都可能有，点一下只是选中。像按钮那么短的才当按钮看；付款的词不管长短都算。 */
const rowRoles: ControlRoles = new Set(['list-item', 'data-item', 'cell'])
const longestCommandName = 8
/** 能往里填字的。 */
const typableRoles: ControlRoles = new Set(['edit', 'document', 'combo-box', 'cell', 'data-item', 'spinner'])

/** 弹窗里这几个总是安全的一边。 */
const retreatName = /^(?:取消|关闭|返回|否|不了|稍后|以后再说|保存|cancel|close|back|no|later|not now|save|x|×)$/

function riskOf(word: RiskWord): ActionRisk {
  return word === 'payment' ? { level: 'hand-over', reason: 'payment' } : { level: 'confirm', kind: word }
}

const plain: ActionRisk = { level: 'plain' }
const unrecognized: ActionRisk = { level: 'confirm', kind: 'unrecognized' }
const passwordBox: ActionRisk = { level: 'hand-over', reason: 'password' }

/** 弹窗里问的是付款或者删除，才值得拿来改判。 */
function gravestDialogRisk(dialogText: string | null): 'payment' | 'delete' | null {
  const asked = dialogText ? findRiskWord(dialogText) : null
  return asked === 'payment' || asked === 'delete' ? asked : null
}

function classifyPress(control: AgentControl | null, dialogText: string | null): ActionRisk {
  if (!control) return unrecognized
  const { role } = control
  if (role === 'password') return passwordBox
  if (opaqueRoles.has(role)) return unrecognized
  const name = compactScreenText(control.name)
  if (!name) return namelessRoles.has(role) ? plain : unrecognized
  if (passiveRoles.has(role)) return plain
  const own = findRiskWord(control.name)
  if (own !== 'payment' && rowRoles.has(role) && [...name].length > longestCommandName) return plain
  if (own === 'payment' || own === 'delete') return riskOf(own)
  // “确定”本身说明不了什么，要看弹窗里问的是什么：问的是删除，这个“确定”就是删除。
  // 别的不认得的名字也一样，只要不是“取消”那一边，就当它是同意。
  const asked = retreatName.test(normalizeScreenText(control.name)) ? null : gravestDialogRisk(dialogText)
  const risk = asked ?? own
  return risk ? riskOf(risk) : plain
}

/** 表格里能连外面、能启动别的程序的公式。填进去就可能把表里的内容带出去。 */
const reachingFormula = /^[=+\-@].*(?:\||\b(?:hyperlink|webservice|filterxml|image|rtd|call|exec|register|dde|import[a-z]*)\b)/s

export function classifyActionRisk(action: RiskyAction): ActionRisk {
  if (action.type === 'click') return classifyPress(action.control, action.dialogText)
  if (action.type === 'type') {
    if (action.control?.role === 'password') return passwordBox
    if (!action.control || !typableRoles.has(action.control.role)) return unrecognized
    return reachingFormula.test(normalizeScreenText(action.text)) ? { level: 'confirm', kind: 'submit' } : plain
  }
  const { effect, focused, dialogText } = action
  if (focused?.role === 'password') return passwordBox
  if (effect === 'move' || effect === 'edit') return plain
  const writing = focused !== null && (focused.role === 'edit' || focused.role === 'document' || focused.role === 'combo-box')
  if (effect === 'delete') return writing ? plain : { level: 'confirm', kind: 'delete' }
  if (effect === 'press') return writing ? plain : classifyPress(focused, dialogText)
  // 回车一律先问：光标停在勾选框上，按下去也可能是弹窗的“确定”。填表换下一格用 Tab。
  const asked = gravestDialogRisk(dialogText)
  if (asked) return riskOf(asked)
  const pressed = focused && !writing ? classifyPress(focused, null) : plain
  return pressed.level === 'plain' ? riskOf('submit') : pressed
}

export interface ConfirmationText {
  readonly question: string
  readonly consequence?: string
}

/**
 * 问客户的那句话。按钮名字是从窗口里读的，填的字是主进程自己记的；AI 的说法只能放在后面，
 * 还要写明是谁说的，不然它能把“删除全部”说成“保存”。
 */
export function describeConfirmation(input: {
  readonly kind: DesktopConfirmationKind
  readonly controlName: string | null
  readonly byKey: boolean
  readonly lastTypedText: string | null
  readonly providerName: string
  readonly note: string | null
}): ConfirmationText {
  const name = input.controlName ? displayScreenText(input.controlName, 20) : ''
  const question = input.kind === 'unrecognized' ? '认不出要点的是什么，替您点吗？'
    : input.byKey ? input.kind === 'delete' ? '替您按删除键吗？' : '替您按回车吗？'
      : name ? `替您点“${name}”吗？`
        : input.kind === 'delete' ? '替您删除吗？' : '替您提交吗？'
  const typed = input.lastTypedText ? displayScreenText(input.lastTypedText, 40) : ''
  const note = input.note ? displayScreenText(input.note, 40) : ''
  const consequence = typed ? `刚填的字：${typed}` : note ? `${input.providerName} 的说明：${note}` : undefined
  return { question, ...(consequence ? { consequence } : {}) }
}
