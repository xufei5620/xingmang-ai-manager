import type { ChatQuestionItem } from '../ui-bridge/core/chat-contract'
import type { UiAccountLease, UiUnsubscribe } from '../ui-bridge/core/common'
import type { TeamworkBillingSource } from '../ui-bridge/core/teamwork-contract'

/**
 * 分工要用各家 AI 的地方只有这一个口子。真的那一头由 electron/native-chat/internal/ 接，
 * 密钥、线路和模型都在它那边；测试里换成三家假的。
 */
export interface AgentProvider {
  readonly providerId: string
  readonly displayName: string
  readonly available: boolean
  /** 「未安装」「暂不可用」这类短词；可用时为 null。 */
  readonly unavailableLabel: string | null
  readonly billingSource: TeamworkBillingSource
  /** 每次写文件之前都会先来问。做不到的只能当主 AI，不能领任务，也不能当检查的那一家。 */
  readonly asksBeforeWriting: boolean
  /** 连看一个文件都要运行命令、都会先来问（Windows 上的 Codex）。检查时要把这一问交给客户，不然它什么都看不到。 */
  readonly readsByCommand?: boolean
}

export type AgentFailureKind =
  | 'local-network-offline'
  | 'service-unreachable'
  | 'service-busy'
  | 'conversation-in-use'
  | 'insufficient-balance'
  | 'no-available-account'
  | 'tool-exited'
  | 'unknown-error'

/** 每次调用都带上这组分工是谁的、哪一次登录。跟当前登录对不上就拒绝，算确定没发出去。 */
export interface AgentCaller {
  readonly lease: UiAccountLease
}

export interface AgentOpenInput extends AgentCaller {
  readonly providerId: string
  readonly folder: string
  /** 接着用原来那个对话；接不回时返回 resumed: false，由这边决定要不要新开。 */
  readonly sessionId: string | null
  /** 只看不改：写文件和命令一律不答应，工具自己有只读档的就用只读档。 */
  readonly access: 'read-only' | 'ask-before-writing'
  /** 没写就用这一家自己的默认。 */
  readonly modelId?: string
  readonly reasoningEffort?: string
}

export type AgentOpenResult =
  | { readonly ok: true; readonly sessionId: string; readonly resumed: boolean }
  | { readonly ok: false; readonly failure: AgentFailureKind }

/** 说不准时不自动再发。 */
export type AgentSendResult =
  | { readonly outcome: 'accepted' }
  | { readonly outcome: 'not-sent'; readonly failure: AgentFailureKind }
  | { readonly outcome: 'unknown' }

export interface AgentFileAction {
  readonly path: string
  readonly operation: 'write' | 'delete' | 'move'
  readonly destination?: string
}

export type AgentRequestedAction =
  | { readonly kind: 'files'; readonly files: ReadonlyArray<AgentFileAction> }
  | { readonly kind: 'command'; readonly command: string }
  | { readonly kind: 'other'; readonly summary: string }

export type AgentEvent =
  | {
      readonly type: 'text'
      readonly sessionId: string
      readonly roundId: string
      readonly delta: string
      /** 同一条助手消息可分多次到达。工具操作之前的进度不能接进随后的成稿。 */
      readonly messageId?: string
      readonly afterTool?: boolean
    }
  | {
      readonly type: 'approval-requested'
      readonly sessionId: string
      readonly roundId: string
      readonly approvalId: string
      readonly action: AgentRequestedAction
      /** 路径不确定、内容被截断：只能拒绝。 */
      readonly incomplete: boolean
    }
  | { readonly type: 'question-requested'; readonly sessionId: string; readonly roundId: string; readonly questionId: string; readonly questions: ReadonlyArray<ChatQuestionItem> }
  /** 答应过的那一次动作做完了，成没成都要说。 */
  | { readonly type: 'action-finished'; readonly sessionId: string; readonly roundId: string; readonly approvalId: string }
  /** text 是这一轮最后的回答，不含中途说的话和工具输出。toolClosed 不是 true 时，工具可能还在写文件。 */
  | { readonly type: 'round-completed'; readonly sessionId: string; readonly roundId: string; readonly text: string; readonly toolClosed: boolean }
  | { readonly type: 'round-failed'; readonly sessionId: string; readonly roundId: string; readonly failure: AgentFailureKind; readonly hasProgress: boolean; readonly toolClosed: boolean }

export interface AgentPort {
  listProviders(): Promise<ReadonlyArray<AgentProvider>>
  openSession(input: AgentOpenInput): Promise<AgentOpenResult>
  /** 同一个 roundId 只发一次。 */
  send(input: AgentCaller & Readonly<{ sessionId: string; roundId: string; text: string }>): Promise<AgentSendResult>
  /** 停住这一轮。toolClosed 是 true 才说明工具已经关掉，不会再碰文件。 */
  stop(input: AgentCaller & Readonly<{ sessionId: string }>): Promise<{ readonly toolClosed: boolean }>
  respondApproval(input: AgentCaller & Readonly<{ sessionId: string; approvalId: string; allow: boolean; reason?: string }>): Promise<boolean>
  respondQuestion(input: AgentCaller & Readonly<{
    sessionId: string
    questionId: string
    answers: Readonly<Record<string, ReadonlyArray<string>>>
    freeTextAnswers: Readonly<Record<string, string>>
    skipped: boolean
  }>): Promise<boolean>
  closeSession(input: AgentCaller & Readonly<{ sessionId: string }>): Promise<void>
  subscribe(listener: (event: AgentEvent) => void): UiUnsubscribe
}
