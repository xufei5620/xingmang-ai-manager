import type { ReactNode, RefObject } from 'react'
import { PageHeader } from '../../app/PageHeader'
import type { BackTarget } from '../../ui/BackButton'
import { classNames } from '../../ui/class-names'
import { ScrollArea } from '../../ui/ScrollArea'
import './conversation.css'

export interface ConversationHeader {
  title: string
  back: BackTarget
}

export interface ConversationFrameProps {
  /** 不给就没有标题栏，例如智能编程里的一个窗口，标题由外面画。 */
  header?: ConversationHeader
  /** 标题栏右边的按钮。 */
  actions?: ReactNode
  /** 输入框的位置：输入框、批准、提问、计划确认。正在读取时不给，就不显示。 */
  footer?: ReactNode
  /** 浮在底部那块上方的，例如“回到最新”。 */
  floating?: ReactNode
  /** 右边那一块。自己这一格不够宽时不显示。 */
  aside?: ReactNode
  viewRef?: RefObject<HTMLDivElement | null>
  children: ReactNode
}

/** 对话的外框：标题栏、800 宽的一列、底部的输入框。铺满外面那一格，窄了就按自己的宽度收，不看窗口多大。 */
export function ConversationFrame({ header, actions, footer, floating, aside, viewRef, children }: ConversationFrameProps) {
  return (
    <div className={classNames('conversation', !header && 'headless', aside !== undefined && 'with-aside')}>
      {header && <PageHeader {...header}>{actions}</PageHeader>}
      <div className="conversation-column">
        <div className="conversation-view"><ScrollArea viewRef={viewRef}><div className="conversation-transcript">{children}</div></ScrollArea></div>
        <div className="conversation-floating">{floating}</div>
        {footer}
      </div>
      {aside}
    </div>
  )
}
