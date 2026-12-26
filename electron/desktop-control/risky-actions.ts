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
  | { readonly type: 'type', readonly control: AgentControl | null }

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

/** 点一下只是选中、展开、放进光标，不会办成什么事。 */
const passiveRoles: ReadonlySet<string> = new Set([
  'edit', 'document', 'text', 'tab', 'tree-item', 'header', 'header-item', 'list', 'table', 'tree', 'scroll-bar', 'slider', 'spinner', 'combo-box', 'pane', 'group', 'window', 'title-bar', 'status-bar', 'image',
])
/** 名字读得出来、又不在上面的词里，就照常点。 */
const pressableRoles: ReadonlySet<string> = new Set(['button', 'split-button', 'menu-item', 'link', 'check-box', 'radio-button', 'list-item', 'data-item', 'cell'])
/** 这几种读不出名字也能点：只是放进光标、拉一下滚动条、展开下拉。 */
const namelessRoles: ReadonlySet<string> = new Set(['edit', 'document', 'scroll-bar', 'spinner', 'combo-box', 'tab', 'tree-item', 'cell', 'check-box', 'radio-button'])

/** 一行一行的数据里什么字都可能有，点一下只是选中。像按钮那么短的才当按钮看；付款的词不管长短都算。 */
const rowRoles: ReadonlySet<string> = new Set(['list-item', 'data-item', 'cell'])
const longestCommandName = 8

/** 能往里填字的。 */
const typableRoles: ReadonlySet<string> = new Set(['edit', 'document', 'combo-box', 'cell', 'spinner'])

function riskOf(word: RiskWord): ActionRisk {
  return word === 'payment' ? { level: 'hand-over', reason: 'payment' } : { level: 'confirm', kind: word }
}

const plain: ActionRisk = { level: 'plain' }
const unrecognized: ActionRisk = { level: 'confirm', kind: 'unrecognized' }

function classifyPress(control: AgentControl | null, dialogText: string | null): ActionRisk {
  if (!control) return unrecognized
  if (control.role === 'password') return { level: 'hand-over', reason: 'password' }
  if (!passiveRoles.has(control.role) && !pressableRoles.has(control.role)) return unrecognized
  if (!compactScreenText(control.name)) return namelessRoles.has(control.role) ? plain : unrecognized
  if (passiveRoles.has(control.role)) return plain
  const own = findRiskWord(control.name)
  if (own !== 'payment' && rowRoles.has(control.role) && [...compactScreenText(control.name)].length > longestCommandName) return plain
  // “确定”本身说明不了什么，要看弹窗里问的是什么：问的是删除，这个“确定”就是删除。
  if (own === 'submit' && dialogText) {
    const asked = findRiskWord(dialogText)
    if (asked === 'payment' || asked === 'delete') return riskOf(asked)
  }
  return own ? riskOf(own) : plain
}

export function classifyActionRisk(action: RiskyAction): ActionRisk {
  if (action.type === 'click') return classifyPress(action.control, action.dialogText)
  if (action.type === 'type') {
    if (action.control?.role === 'password') return { level: 'hand-over', reason: 'password' }
    return action.control && typableRoles.has(action.control.role) ? plain : unrecognized
  }
  const { effect, focused, dialogText } = action
  if (focused?.role === 'password') return { level: 'hand-over', reason: 'password' }
  if (effect === 'move' || effect === 'edit') return plain
  if (effect === 'delete') return focused && (focused.role === 'edit' || focused.role === 'document' || focused.role === 'combo-box') ? plain : { level: 'confirm', kind: 'delete' }
  // 回车在聊天框里是发出去，在弹窗里是点“确定”，一律先问。填表换下一格用 Tab。
  if (!focused || focused.role === 'edit' || focused.role === 'document') {
    const asked = dialogText ? findRiskWord(dialogText) : null
    return asked === 'payment' || asked === 'delete' ? riskOf(asked) : { level: 'confirm', kind: 'submit' }
  }
  const pressed = classifyPress(focused, dialogText)
  return pressed.level === 'plain' && !['check-box', 'radio-button'].includes(focused.role) ? { level: 'confirm', kind: 'submit' } : pressed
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
