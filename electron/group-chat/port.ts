import type { ChatMessageAttachmentInput, UiDomainError } from '../native-chat/types'
import type { GroupChatMemberOption, GroupChatPendingRequest, GroupChatPendingResponse } from './types'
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
  | { readonly type: 'activity'; readonly conversationId: string; readonly turnId: string; readonly label: string }
  | {
      readonly type: 'request-opened'
      readonly conversationId: string
      readonly turnId: string
      readonly request: GroupChatPendingRequest
      /** 认得准是「只写这几个文件」才给；命令、删除、看不明白的给 null，交给客户。 */
      readonly writeTargets: GroupChatWriteTargets | null
    }
  | { readonly type: 'request-resolved'; readonly conversationId: string; readonly requestId: string }
  | { readonly type: 'completed'; readonly conversationId: string; readonly turnId: string; readonly answer: string }
  | { readonly type: 'stopped'; readonly conversationId: string; readonly turnId: string; readonly hasProgress: boolean }
  | {
      readonly type: 'failed'
      readonly conversationId: string
      readonly turnId: string
      readonly hasProgress: boolean
      readonly failure: UiDomainError
    }

export interface GroupChatPort {
  listMembers(): Promise<readonly GroupChatMemberOption[]>
  /** 在给定的文件夹里新开一个对话，权限是「每次询问」。不进首页的对话列表。 */
  openConversation(input: { readonly providerId: string; readonly folderPath: string; readonly title: string }): Promise<{ readonly conversationId: string }>
  send(input: {
    readonly conversationId: string
    readonly clientRequestId: string
    readonly text: string
    readonly attachments: readonly ChatMessageAttachmentInput[]
  }): Promise<GroupChatSendOutcome>
  /** 返回以后不代表已经停下，以 stopped、completed、failed 事件为准。 */
  stop(input: { readonly conversationId: string }): Promise<void>
  respond(input: { readonly conversationId: string; readonly response: GroupChatPendingResponse }): Promise<void>
  /** 从工具自己的记录里读最近一次回复；读不到返回 null。 */
  readAnswer(conversationId: string): Promise<string | null>
  subscribe(listener: (event: GroupChatTurnEvent) => void): () => void
}

export interface GroupChatFolderPort {
  /** 项目列表里的文件夹在哪。找不到了返回 null。跟智能编程用同一份列表、同一个编号。 */
  resolve(folderId: string): Promise<{ readonly name: string; readonly path: string } | null>
  /** 采用「新建文件夹」的群聊时才调用：真的建出来，并放进项目列表。 */
  create(name: string): Promise<{ readonly folderId: string; readonly name: string; readonly path: string }>
  /** 正有别的 AI 在改这个文件夹时等它做完，再执行 work。 */
  withExclusiveWrite<TResult>(folderPath: string, work: () => Promise<TResult>): Promise<TResult>
}
