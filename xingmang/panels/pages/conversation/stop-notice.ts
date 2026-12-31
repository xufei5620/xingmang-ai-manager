import type { ChatBlockedDecision, ChatErrorCode, ChatTurnStopReason } from '../../../core/chat-contract'
import type { UiDomainError } from '../../../core/common'
import type { IconName } from '../../ui/Icon'

export type NoticeActionId = 'retry' | 'fork' | 'continue' | 'recharge' | 'install' | 'configure' | 'enable-key' | 'sign-in' | 'compact' | 'new-conversation' | 'choose-folder' | 'change-model' | 'reload-models' | 'network-settings'
export type NoticeTone = 'danger' | 'warning' | 'success' | 'busy'

export interface StopNotice {
  tone: NoticeTone
  icon: IconName
  title: string
  detail?: string
  actions: ReadonlyArray<{ id: NoticeActionId; label: string; primary: boolean }>
}

export type SendFailure = Partial<Pick<UiDomainError, 'customerMessage' | 'actionHint' | 'retryable'>>

export interface StopCause extends SendFailure {
  code?: ChatErrorCode | ChatBlockedDecision['code']
  reason?: ChatTurnStopReason
  reloadInComposer?: boolean
  /** 主程序退回来的那一句：没有交出去过。 */
  unsent?: boolean
  /** 占用时，独立对话页能新开，智能编程只能原地重试。未传时两者都不允许。 */
  canFork?: boolean
  /** 文件夹不在了，这里能重新指一个。智能编程的一格里不能。 */
  canChooseFolder?: boolean
  /** 主程序确认原项目已有另一个可用目录。 */
  hasReplacement?: boolean
  checkingFolder?: boolean
  /** 这段对话没选过文件夹，不在的是星芒 AI 给的默认工作文件夹。 */
  inDefaultWorkspace?: boolean
  /** 正在换到新文件夹，换好以前没有别的可点。 */
  movingFolder?: boolean
  /** 只有对话里的卡片能让客户先换模型，其他入口不能直接替客户重试。 */
  inConversation?: boolean
  historyMissing?: boolean
  /** 原句的候选列表可能为空，例如过滤掉了刚被拒绝的付款分组。 */
  canChangeModel?: boolean
  /** 必须真能执行压缩才给入口。 */
  canCompact?: boolean
  canOpenNetworkSettings?: boolean
  hasProgress: boolean
  requestSent?: boolean
  providerName: string
  modelName?: string
}

type StopCode = NonNullable<StopCause['code']>

const codesByReason: Readonly<Partial<Record<ChatTurnStopReason, StopCode>>> = {
  'network-disconnected': 'NETWORK_ERROR',
  'tool-exited': 'TOOL_EXITED',
  'app-restarted': 'APP_RESTARTED',
  'insufficient-balance': 'INSUFFICIENT_BALANCE',
  'context-full': 'CONTEXT_FULL',
}

const actionLabels: Readonly<Record<NoticeActionId, string>> = {
  'network-settings': '网络设置',
  'reload-models': '重新读取模型',
  'enable-key': '去启用',
  fork: '新开一条接着聊',
  retry: '重试', continue: '继续', recharge: '充值', install: '安装', configure: '配置', 'sign-in': '重新登录', compact: '压缩并继续', 'new-conversation': '新建对话', 'choose-folder': '重新选择文件夹', 'change-model': '更换模型',
}

function actions(...ids: ReadonlyArray<NoticeActionId>): StopNotice['actions'] {
  return ids.map((id, index) => ({ id, label: actionLabels[id], primary: index === 0 }))
}

/** 重试会把同一句话从头再来，命令再跑一遍、钱再扣一次，所以只在什么都没做时给。 */
export function resumeAction(hasProgress: boolean): 'continue' | 'retry' {
  return hasProgress ? 'continue' : 'retry'
}

/** 只认主程序约定的完整提示。读模型和发消息都可能遇到它们，不能拿上游原文当操作指引。 */
export function providerProblem(message?: string) {
  switch (message) {
    case '当前账号不能使用这个分组，请换一个分组或模型后重试。': return 'group'
    case '当前账号没有可供这个工具使用的模型。':
    case '当前账号与这个工具没有共同可用的模型。': return 'no-model'
    case '对话用的 API Key 被你停用了': return 'disabled-key'
    case '当前账号的密钥已失效，重新发送时会重新核对密钥':
    case '当前账号的密钥已失效，重新发送后将自动更换新密钥': return 'invalid-key'
    case '当前无法确认 DeepSeek 模型的付款分组，请重新选择可用模型。': return 'no-group'
    case '请在星芒里重新安装 Codex。':
    case '请在星芒里重新安装 Claude Code。':
    case '请在星芒里重新安装 DeepSeek。':
    case '请在星芒里重新安装 这个工具。': return 'reinstall'
  }
}

/** 这个错误码也用于密钥停用和工具配置错误，不能一律叫客户去配置。 */
export function needsModelReload(cause: Pick<StopCause, 'code' | 'customerMessage'>): boolean {
  return cause.code === 'TOOL_NOT_CONFIGURED' && providerProblem(cause.customerMessage) === 'no-model'
}

export function needsReinstall(cause: Pick<StopCause, 'code' | 'customerMessage' | 'actionHint'>): boolean {
  return cause.code === 'PROVIDER_UNAVAILABLE' && (cause.actionHint === 'install-tool' || providerProblem(cause.customerMessage) === 'reinstall')
}

function modelNotice(cause: StopCause, problem = providerProblem(cause.customerMessage)): StopNotice {
  const resume = resumeAction(cause.hasProgress)
  const group = problem === 'group'
  if (problem === 'no-model' || cause.canChangeModel === false) {
    return {
      tone: 'warning', icon: 'box', title: group ? '当前账号不能使用这个分组' : `${cause.providerName} 暂无可用模型`,
      detail: group ? '暂无其他可用模型，请改用其他 AI 或联系客服' : '请改用其他 AI 或联系客服', actions: [],
    }
  }
  if (!group && cause.code === 'MODEL_TEMPORARILY_UNAVAILABLE') {
    return cause.hasProgress
      ? { tone: 'warning', icon: 'box', title: '回答已中断', detail: '这个模型暂时用不了，已保留本轮进度，模型恢复后可继续', actions: actions('continue') }
      : { tone: 'warning', icon: 'box', title: '这个模型暂时用不了，换一个模型试试', actions: actions('change-model', resume) }
  }
  return {
    tone: 'warning', icon: 'box', title: group ? '当前账号不能使用这个分组' : cause.modelName ? `${cause.modelName} 暂不可用` : '模型暂不可用',
    detail: `更换${group ? '分组或' : ''}模型后可${actionLabels[resume]}`,
    actions: cause.inConversation ? actions('change-model', resume) : actions('change-model'),
  }
}

function describeCause(cause: StopCause): StopNotice {
  const { hasProgress, providerName } = cause
  const resume = resumeAction(hasProgress)
  switch (cause.code ?? (cause.reason && codesByReason[cause.reason])) {
    case 'CONVERSATION_IN_USE': {
      const notice = { tone: 'warning', icon: 'circle-pause', title: '这段对话正在 Codex 里打开着' } as const
      if (!cause.unsent || hasProgress || cause.requestSent || cause.canFork === undefined) return { ...notice, actions: [] }
      return cause.canFork
        ? { ...notice, detail: '完全退出 Codex 后可以重试，也可以接着这些内容新开一条', actions: actions('fork', 'retry') }
        : { ...notice, detail: '完全退出 Codex 后可以重试', actions: actions('retry') }
    }
    case 'PROVIDER_RESPONSE_FAILED':
    case 'PROVIDER_UNAVAILABLE':
      if (needsReinstall(cause)) {
        return {
          tone: 'warning', icon: 'package', title: `${providerName} 需要重新安装`,
          detail: `${cause.unsent ? '消息未发送，' : ''}请在星芒的「AI 智能体」页面重新安装后再试`,
          actions: [{ id: 'install', label: '去重新安装', primary: true }],
        }
      }
      if (cause.unsent && cause.retryable === false && cause.actionHint !== 'retry') {
        return { tone: 'warning', icon: 'circle-alert', title: '消息未发送', detail: cause.customerMessage || `${providerName} 暂不可用`, actions: [] }
      }
      return hasProgress
        ? { tone: 'danger', icon: 'circle-alert', title: '回答已中断', detail: `${providerName} 服务暂时无响应，已完成的步骤已保留`, actions: actions(resume) }
        : { tone: 'danger', icon: 'circle-alert', title: '回答失败', detail: `${providerName} 服务暂时无响应`, actions: actions(resume) }
    case 'NETWORK_ERROR':
      // 和其他本机提示一样只认完整句子，代理返回的网页、地址等不能显示在卡片上。
      if (cause.customerMessage === '当前网络需要先登录认证，或请求被网络拦截。请先在浏览器中完成上网认证，或检查「网络设置」。') {
        const progress = hasProgress ? '已生成的内容已保留。' : cause.unsent ? '消息未发送。' : ''
        return {
          tone: 'warning', icon: 'wifi-off', title: '当前网络需要先登录认证，或请求被网络拦截',
          detail: progress + '请先在浏览器中完成上网认证，或检查「网络设置」',
          actions: cause.canOpenNetworkSettings ? actions('network-settings', resume) : actions(resume),
        }
      }
      return { tone: 'danger', icon: 'wifi-off', title: '网络连接已断开', detail: hasProgress ? '已生成的内容已保留' : cause.unsent ? '网络断了，没有发出去。连上网后再试。' : undefined, actions: actions(resume) }
    case 'APP_RESTARTED':
      return { tone: 'warning', icon: 'circle-pause', title: '回答已中断', detail: '星芒 AI 已退出，未完成的部分需要手动继续', actions: actions(resume) }
    case 'TOOL_EXITED':
      return { tone: 'warning', icon: 'circle-pause', title: '回答已中断', detail: `${providerName} 已退出${hasProgress ? '，未完成的部分需要手动继续' : ''}`, actions: actions(resume) }
    case 'INSUFFICIENT_BALANCE':
      if (hasProgress) return { tone: 'warning', icon: 'circle-pause', title: '回答已中断', detail: '已保留本轮进度', actions: actions('continue') }
      return { tone: 'danger', icon: 'wallet', title: '余额不足', detail: '充值后可从当前进度继续', actions: actions('recharge') }
    case 'CHAT_ALLOWANCE_LIMIT': {
      const message = cause.customerMessage ?? ''
      const key = /^对话密钥（尾号 [A-Za-z0-9_-]{4}）/.exec(message)?.[0] ?? '对话密钥'
      const period = quotaPeriod(message)
      if (period) return { tone: 'warning', icon: 'settings', title: `${key}的${period}限额已用完`, detail: '下一周期开始时自动恢复', actions: actions(resume) }
      const title = message.includes('剩余额度不足') ? `${key}的剩余额度不足以支付本次请求` : `${key}的额度上限已用完`
      return { tone: 'warning', icon: 'settings', title, detail: '请在「设置 › API Key」中找到这把密钥，点「更多」里的「改额度」调高上限', actions: actions(resume) }
    }
    case 'SUBSCRIPTION_LIMIT': {
      const message = cause.customerMessage ?? ''
      const period = quotaPeriod(message)
      if (period) return { tone: 'warning', icon: 'wallet', title: `订阅的${period}限额已用完`, detail: '下一周期开始时自动恢复，也可以调整扣费顺序', actions: actions(resume) }
      const title = message.startsWith('没有生效的订阅') ? '没有生效的订阅'
        : message.startsWith('订阅额度已用完') ? '订阅额度已用完' : '订阅额度暂不可用'
      return { tone: 'warning', icon: 'wallet', title, detail: '请检查订阅或调整扣费顺序', actions: actions(resume) }
    }
    case 'TOOL_NOT_INSTALLED':
      return { tone: 'warning', icon: 'package', title: `未安装 ${providerName}`, detail: '安装后可继续此对话', actions: actions('install') }
    case 'TOOL_NOT_CONFIGURED': {
      const problem = providerProblem(cause.customerMessage)
      if (cause.unsent && needsModelReload(cause)) {
        return {
          ...modelNotice(cause, problem), detail: '消息未发送，请重新读取模型，或改用其他 AI',
          actions: cause.reloadInComposer ? [] : actions('reload-models'),
        }
      }
      if (problem === 'group' || problem === 'no-model') return modelNotice(cause, problem)
      if (problem === 'disabled-key') {
        return { tone: 'warning', icon: 'settings', title: '对话用的 API Key 被你停用了', detail: '在设置中启用原来的 API Key 后，回到这里重试', actions: actions('enable-key', resume) }
      }
      if (problem === 'invalid-key') {
        return { tone: 'warning', icon: 'settings', title: '当前账号的密钥已失效', detail: '重新发送时会重新核对密钥', actions: actions(resume) }
      }
      return { tone: 'warning', icon: 'settings', title: `${providerName} 未完成配置`, detail: '配置后可继续此对话', actions: actions('configure') }
    }
    case 'UNAUTHENTICATED':
      return { tone: 'warning', icon: 'log-in', title: '登录已失效', detail: '重新登录后可继续此对话', actions: actions('sign-in') }
    case 'CONTEXT_FULL':
      return cause.canCompact
        ? { tone: 'warning', icon: 'fold-vertical', title: '上下文已满', detail: '压缩后可继续，较早的内容将保留摘要', actions: actions('compact', 'new-conversation') }
        : { tone: 'warning', icon: 'fold-vertical', title: '上下文已满', detail: '这段对话太长了，请新建对话继续', actions: actions('new-conversation') }
    case 'ATTACHMENT_LIMIT_EXCEEDED':
      // 压缩也要把整段对话发一遍，一样发不出去，所以只给新建。
      return { tone: 'warning', icon: 'image', title: '对话里的图片或内容太多', detail: '无法继续发送，请新建对话继续', actions: actions('new-conversation') }
    case 'PROJECT_FOLDER_NOT_FOUND':
      if (cause.movingFolder) return { tone: 'busy', icon: 'loader-circle', title: '正在换到新文件夹', actions: [] }
      if (cause.checkingFolder) return { tone: 'busy', icon: 'loader-circle', title: '正在核对工作文件夹', actions: [] }
      if (cause.unsent && !cause.hasReplacement && cause.customerMessage === '请重新选择这段对话的工作文件夹，再继续。') {
        return {
          tone: 'warning', icon: 'folder-search', title: '需要重新选择工作文件夹',
          detail: cause.canChooseFolder ? cause.customerMessage : '请在对话页重新选择这段对话的工作文件夹，再继续。',
          actions: cause.canChooseFolder ? actions('choose-folder') : [],
        }
      }
      if (cause.inDefaultWorkspace) {
        const notice = { tone: 'warning', icon: 'folder-search', title: '找不到默认工作文件夹' } as const
        return cause.canChooseFolder
          ? { ...notice, detail: '可能已改名、移走或删除，选择一个文件夹后在新对话中继续', actions: [{ id: 'choose-folder', label: '选择文件夹', primary: true }, { id: resume, label: actionLabels[resume], primary: false }] }
          : { ...notice, detail: '可能已改名、移走或删除，恢复后可以重试', actions: actions(resume) }
      }
      if (cause.hasReplacement && cause.canChooseFolder && cause.unsent && !hasProgress && !cause.requestSent) {
        return {
          tone: 'warning', icon: 'folder-search', title: '项目已换到新文件夹',
          detail: '将带上之前的对话，在新文件夹里发送这句话。原对话会保留。',
          actions: [{ id: 'fork', label: '在新文件夹里接着聊', primary: true }],
        }
      }
      return cause.canChooseFolder
        ? { tone: 'warning', icon: 'folder-search', title: '找不到工作文件夹', detail: '可能已改名、移走或删除，重新选择后在新对话中继续', actions: actions('choose-folder', resume) }
        : { tone: 'warning', icon: 'folder-search', title: '找不到工作文件夹', detail: '可能已改名、移走或删除，恢复原来的文件夹后可以重试', actions: actions(resume) }
    case 'MODEL_UNAVAILABLE':
    case 'MODEL_TEMPORARILY_UNAVAILABLE':
      return modelNotice(cause)
    case 'BACKEND_GUARD_BLOCKED':
      return { tone: 'warning', icon: 'shield-alert', title: '这次操作被拦截了', detail: '请检查操作内容和权限，仍无法继续时请联系客服', actions: [] }
    case 'SEND_UNCONFIRMED':
      // 不知道上一次到底收没收到，给“重试”就可能发两遍，所以没有按钮。
      return { tone: 'warning', icon: 'circle-alert', title: '发送结果未确认', detail: '请先核对对话内容', actions: [] }
    default:
      return { tone: 'danger', icon: 'circle-alert', title: hasProgress ? '回答已中断' : '回答失败', detail: '未返回具体原因', actions: actions(resume) }
  }
}

function quotaPeriod(message: string): string | undefined {
  return /的([1-9]\d{0,2}小时|每日|每周|每月)限额已用完/.exec(message)?.[1]
}

export const retryChargeWarning = '重试可能再次扣费'

/** 什么都没做、请求却已经发出去的，重试之前要说清可能再扣一次。 */
export function describeStop(cause: StopCause): StopNotice {
  const notice = describeCause(cause.historyMissing ? { ...cause, hasProgress: true } : cause)
  if (cause.historyMissing) {
    const reason = cause.reason === 'tool-exited' ? `${cause.providerName} 已退出，` : cause.reason === 'app-restarted' ? '星芒 AI 已退出，' : ''
    return { ...notice, detail: reason + '未读到本轮记录，继续前请先核对对话内容' }
  }
  if (!cause.requestSent || !notice.actions.some(({ id }) => id === 'retry')) return notice
  return { ...notice, detail: notice.detail === undefined ? retryChargeWarning : `${notice.detail}，${retryChargeWarning}` }
}

export function describeRecharged(balanceLabel: string, hasProgress: boolean): StopNotice {
  return { tone: 'success', icon: 'circle-check', title: `充值成功，当前余额 ${balanceLabel}`, actions: actions(resumeAction(hasProgress)) }
}

export function describeInstalling(providerName: string): StopNotice {
  return { tone: 'busy', icon: 'loader-circle', title: `正在安装 ${providerName}`, actions: [] }
}
