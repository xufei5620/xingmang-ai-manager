import type { MessageCenterCategory, MessageTarget } from '../ui-bridge/core/messages-contract'

export interface SourceMessage {
  /** 在这一块里认得出是哪一条、停在哪一步。同一件事有了新进展要换一个，才会重新算未读。 */
  readonly key: string
  readonly category: MessageCenterCategory
  readonly title: string
  readonly detail: string
  /** 说不出是什么时候的给 null，由消息中心写第一次看见它的时间。 */
  readonly at: string | null
  readonly target: MessageTarget
  /** 只由每日邮件最新的已完成汇报提供。待处理消息是故障，不能拿来数信。 */
  readonly mailPendingReplyCount?: number
  /** 自己记已读的来源才给。 */
  readonly read?: boolean
  /** 没做成的、中断的。桌面通知按这个归到「任务中断」那个开关。 */
  readonly interrupted?: true
  /** 一起做的几家都停下了，有的做成、有的没做成。桌面通知写「部分未完成」。 */
  readonly partial?: true
  /** 同一件事里还有别的 AI 在做，先不弹桌面通知，最后一个做完再弹。 */
  readonly quiet?: true
}

/** 一块功能把自己的消息交给消息中心。只报当前账号的，不联网，读不到就抛错。 */
export interface SourceMessages {
  read(): Promise<readonly SourceMessage[]>
  /** 变了就叫。手上正好有整份的直接给，没有给 null，由消息中心过一会儿来读。 */
  subscribe(listener: (messages: readonly SourceMessage[] | null) => void): () => void
  /** 自己记已读的来源才给，公告的已读跟弹窗、旧版界面是同一份。 */
  markRead?(keys: readonly string[]): Promise<void>
}
