import type { ChatMessageAttachmentInput, UiDomainError } from '../native-chat/types'
import type { GroupChatLease, GroupChatMemberOption, GroupChatPendingRequest, GroupChatPendingResponse } from './types'
import type { GroupChatWriteTargets } from './write-permission'

/**
 * 群聊跟各家 AI 说话只经过这一层。真的那份由对话服务（M1-27）给主进程内部用的入口接上，
 * 用例里换成假的三家。每一轮都由主进程在客户点过以后发起，这里没有「自动再来一次」。
 */

export type GroupChatSendOutcome =
  | { readonly status: 'accepted'; readonly turnId: string }
  /** 确定没有交给工具，没花钱，可以用新编号再发。 */
  | { readonly status: 'rejected'; readonly failure: UiDomainError }
  /** 不知道工具收没收到。不自动再发。 */
  | { readonly status: 'unknown' }

/** 事件只认对话编号。turnId 用来丢掉上一轮迟到的消息。 */
export type GroupChatTurnEvent =
  | { readonly type: 'text'; readonly conversationId: string; readonly turnId: string; readonly delta: string }
  | { readonly type: 'activity'; readonly conversationId: string; readonly turnId: string; readonly label: string; readonly sendUnconfirmed?: true }
  | {
      readonly type: 'request-opened'
      readonly conversationId: string
      readonly turnId: string
      readonly request: GroupChatPendingRequest
      /** 对话服务确定要写到工作文件夹外。只能用来拒绝，不能凭未标记就答应。 */
      readonly outsideWrite?: boolean
      /** 认得准是「只写这几个文件」才给；命令、删除、看不明白的给 null，交给客户。 */
      readonly writeTargets: GroupChatWriteTargets | null
    }
  | { readonly type: 'request-resolved'; readonly conversationId: string; readonly requestId: string; readonly confirmed?: boolean }
  | { readonly type: 'completed'; readonly conversationId: string; readonly turnId: string; readonly answer: string }
  | { readonly type: 'stopped'; readonly conversationId: string; readonly turnId: string; readonly hasProgress: boolean; readonly mayHaveCharged?: true; readonly sendUnconfirmed?: true }
  | {
      readonly type: 'failed'
      readonly conversationId: string
      readonly turnId: string
      readonly hasProgress: boolean
      /** 没有回字，也没确认过没发出去。原样再发一遍可能再扣一次。 */
      readonly mayHaveCharged?: true
      readonly sendUnconfirmed?: true
      readonly failure: UiDomainError
    }

/**
 * 每次调用都带着这件事属于哪个账号、哪一次登录。取客户点下去那一刻的，不在调用前临时取：
 * 对不上现在登录的就拒绝，算确定没发出去，不会花到别人的钱。
 */
export interface GroupChatConversationInput {
  readonly lease: GroupChatLease
  readonly conversationId: string
  /** 这个对话干活的文件夹。重启以后接着用同一个对话要先报上它。 */
  readonly folderPath: string
}

export interface GroupChatPort {
  listMembers(input: { readonly lease: GroupChatLease }): Promise<readonly GroupChatMemberOption[]>
  /** 在给定的文件夹里新开一个对话，权限是「每次询问」。不进首页的对话列表。 */
  openConversation(input: { readonly lease: GroupChatLease; readonly providerId: string; readonly folderPath: string; readonly title: string }): Promise<{ readonly conversationId: string }>
  send(input: GroupChatConversationInput & {
    readonly clientRequestId: string
    readonly text: string
    readonly attachments: readonly ChatMessageAttachmentInput[]
  }): Promise<GroupChatSendOutcome>
  /**
   * closed 为 true 才能认定工具已经停下、不会再碰文件。
   * unsent 为 true 时，那句话还没交出去就作罢了：send 马上会回 rejected，由发送那边收尾。
   */
  stop(input: GroupChatConversationInput): Promise<{ readonly closed: boolean; readonly unsent?: boolean }>
  /** 停下并放开这个对话占着的文件夹，closed 为 true 才算放开了。记录还在，以后照样能接着发。 */
  close(input: GroupChatConversationInput): Promise<{ readonly closed: boolean }>
  respond(input: GroupChatConversationInput & {
    readonly response: GroupChatPendingResponse
    /** 只有群聊自己拒绝越界写入时带上，不从界面的 response 里取。 */
    readonly reason?: string
  }): Promise<void>
  /** 从工具自己的记录里读最近一次回复；读不到返回 null。 */
  readAnswer(input: GroupChatConversationInput): Promise<string | null>
  subscribe(listener: (event: GroupChatTurnEvent) => void): () => void
}

/** 名单是谁的。写到一半可能换了账号，所以由发起的那一方报上，不看现在登录的是谁。 */
export type GroupChatFolderOwner = Pick<GroupChatLease, 'siteId' | 'userId'>

export interface GroupChatFolderPort {
  /** 项目列表里的文件夹在哪。找不到了返回 null。跟智能编程用同一份列表、同一个编号。 */
  resolve(folderId: string, owner: GroupChatFolderOwner): Promise<{ readonly name: string; readonly path: string } | null>
  /** 采用「新建文件夹」的群聊时才调用：真的建出来，并放进项目列表。 */
  create(name: string, owner: GroupChatFolderOwner): Promise<{ readonly folderId: string; readonly name: string; readonly path: string }>
  /** 正有别的 AI 在改这个文件夹时等它做完，再执行 work。 */
  withExclusiveWrite<TResult>(folderPath: string, work: () => Promise<TResult>): Promise<TResult>
}
