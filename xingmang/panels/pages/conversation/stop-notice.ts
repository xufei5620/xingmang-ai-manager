import type { ChatBlockedDecision, ChatErrorCode, ChatTurnStopReason } from '../../../core/chat-contract'
import type { UiDomainError } from '../../../core/common'
import type { IconName } from '../../ui/Icon'

export type NoticeActionId = 'retry' | 'fork' | 'continue' | 'recharge' | 'install' | 'configure' | 'enable-key' | 'sign-in' | 'compact' | 'new-conversation' | 'choose-folder' | 'change-model' | 'reload-models'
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

/** 这个错误码也用于密钥停用和工具配置错误，不能一律叫客户去配置。 */
export function needsModelReload(cause: Pick<StopCause, 'code' | 'customerMessage'>): boolean {
  return cause.code === 'TOOL_NOT_CONFIGURED' && cause.customerMessage === '当前账号没有可供这个工具使用的模型。'
}

export function needsReinstall(cause: Pick<StopCause, 'code' | 'actionHint'>): boolean {
  return cause.code === 'PROVIDER_UNAVAILABLE' && cause.actionHint === 'install-tool'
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
      if (cause.unsent && needsReinstall(cause)) {
        return {
          tone: 'warning', icon: 'package', title: '消息未发送', detail: `请在星芒里重新安装 ${providerName}。`,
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
      return { tone: 'danger', icon: 'wifi-off', title: '网络连接已断开', detail: hasProgress ? '已生成的内容已保留' : cause.unsent ? cause.customerMessage : undefined, actions: actions(resume) }
    case 'APP_RESTARTED':
      return { tone: 'warning', icon: 'circle-pause', title: '回答已中断', detail: '星芒 AI 已退出，未完成的部分需要手动继续', actions: actions(resume) }
    case 'TOOL_EXITED':
      return { tone: 'warning', icon: 'circle-pause', title: '回答已中断', detail: `${providerName} 已退出${hasProgress ? '，未完成的部分需要手动继续' : ''}`, actions: actions(resume) }
    case 'INSUFFICIENT_BALANCE':
    case 'MODEL_TEMPORARILY_UNAVAILABLE':
      if (hasProgress) return { tone: 'warning', icon: 'circle-pause', title: '回答已中断', detail: '已保留本轮进度', actions: actions('continue') }
      if (cause.code === 'MODEL_TEMPORARILY_UNAVAILABLE') {
        return { tone: 'warning', icon: 'box', title: '这个模型暂时用不了，换一个模型试试', actions: actions('change-model', resume) }
      }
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
      if (period) return { tone: 'warning', icon: 'wallet', title: `订阅的${period}限额已用完`, detail: '下一周期开始时自动恢复，也可以调整扣费方式', actions: actions(resume) }
      const title = message.startsWith('没有生效的订阅') ? '没有生效的订阅'
        : message.startsWith('订阅额度已用完') ? '订阅额度已用完' : '订阅额度暂不可用'
      return { tone: 'warning', icon: 'wallet', title, detail: '请检查订阅或调整扣费方式', actions: actions(resume) }
    }
    case 'TOOL_NOT_INSTALLED':
      return { tone: 'warning', icon: 'package', title: `未安装 ${providerName}`, detail: '安装后可继续此对话', actions: actions('install') }
    case 'TOOL_NOT_CONFIGURED':
      if (cause.unsent && needsModelReload(cause)) {
        return { tone: 'warning', icon: 'box', title: '消息未发送', detail: cause.customerMessage, actions: cause.reloadInComposer ? [] : actions('reload-models') }
      }
      if (cause.customerMessage === '对话用的 API Key 被你停用了') {
        return { tone: 'warning', icon: 'settings', title: cause.customerMessage, detail: '在设置中启用原来的 API Key 后，回到这里重试', actions: actions('enable-key', resume) }
      }
      if (cause.customerMessage === '当前账号的密钥已失效，重新发送后将自动更换新密钥') {
        return { tone: 'warning', icon: 'settings', title: '当前账号的密钥已失效', detail: '重新发送后将自动更换新密钥', actions: actions(resume) }
      }
      return { tone: 'warning', icon: 'settings', title: `${providerName} 未完成配置`, detail: '配置后可继续此对话', actions: actions('configure') }
    case 'UNAUTHENTICATED':
      return { tone: 'warning', icon: 'log-in', title: '登录已失效', detail: '重新登录后可继续此对话', actions: actions('sign-in') }
    case 'CONTEXT_FULL':
      return { tone: 'warning', icon: 'fold-vertical', title: '上下文已满', detail: '压缩后可继续，较早的内容将保留摘要', actions: actions('compact', 'new-conversation') }
    case 'ATTACHMENT_LIMIT_EXCEEDED':
      // 压缩也要把整段对话发一遍，一样发不出去，所以只给新建。
      return { tone: 'warning', icon: 'image', title: '对话里的图片或内容太多', detail: '无法继续发送，请新建对话继续', actions: actions('new-conversation') }
    case 'PROJECT_FOLDER_NOT_FOUND':
      if (cause.movingFolder) return { tone: 'busy', icon: 'loader-circle', title: '正在换到新文件夹', actions: [] }
      if (cause.checkingFolder) return { tone: 'busy', icon: 'loader-circle', title: '正在核对项目文件夹', actions: [] }
      if (cause.unsent && !cause.hasReplacement && cause.customerMessage === '请重新选择这段对话的项目文件夹，再继续。') {
        return {
          tone: 'warning', icon: 'folder-search', title: '需要重新选择项目文件夹',
          detail: cause.canChooseFolder ? cause.customerMessage : '请在对话页重新选择这段对话的项目文件夹，再继续。',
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
        ? { tone: 'warning', icon: 'folder-search', title: '找不到项目文件夹', detail: '可能已改名、移走或删除，重新选择后在新对话中继续', actions: actions('choose-folder', resume) }
        : { tone: 'warning', icon: 'folder-search', title: '找不到项目文件夹', detail: '可能已改名、移走或删除，恢复原来的文件夹后可以重试', actions: actions(resume) }
    case 'MODEL_UNAVAILABLE':
      return {
        tone: 'warning', icon: 'box', title: cause.modelName ? `${cause.modelName} 暂不可用` : '模型暂不可用',
        detail: hasProgress ? '更换模型后可继续' : '更换模型后可重试',
        actions: cause.inConversation ? actions('change-model', resume) : actions('change-model'),
      }
    case 'SEND_UNCONFIRMED':
      // 不知道上一次到底收没收到，给“重试”就可能发两遍，所以没有按钮。
      return { tone: 'warning', icon: 'circle-alert', title: '发送结果未确认', detail: cause.customerMessage ?? '请先核对对话内容', actions: [] }
    default:
      return { tone: 'danger', icon: 'circle-alert', title: hasProgress ? '回答已中断' : '回答失败', detail: '未返回具体原因', actions: actions(resume) }
  }
}

function quotaPeriod(message: string): string | undefined {
  return /的([1-9]\d{0,2}小时|每日|每周|每月)限额已用完/.exec(message)?.[1]
}

/** 什么都没做、请求却已经发出去的，重试之前要说清可能再扣一次。 */
export function describeStop(cause: StopCause): StopNotice {
  const notice = describeCause(cause)
  if (!cause.requestSent || !notice.actions.some(({ id }) => id === 'retry')) return notice
  return { ...notice, detail: notice.detail === undefined ? '重试可能再次扣费' : `${notice.detail}，重试可能再次扣费` }
}

export function describeRecharged(balanceLabel: string, hasProgress: boolean): StopNotice {
  return { tone: 'success', icon: 'circle-check', title: `充值成功，当前余额 ${balanceLabel}`, actions: actions(resumeAction(hasProgress)) }
}

export function describeInstalling(providerName: string): StopNotice {
  return { tone: 'busy', icon: 'loader-circle', title: `正在安装 ${providerName}`, actions: [] }
}
