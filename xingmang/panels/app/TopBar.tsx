import type { ReactNode, RefObject } from 'react'
import { IconButton } from '../ui/controls'
import { Icon } from '../ui/Icon'
import type { DesktopPlatform } from './types'
import { WindowControls, type WindowActions } from './WindowControls'

export interface TopBarProps {
  /** 中间那一行，用 `TopBarNews` 画。 */
  news?: ReactNode
  /** 「消息」没开放时不给，铃铛不显示。 */
  messages?: { unreadCount: number; open: boolean; onOpen(): void }
}

interface TopBarFrame {
  platform: DesktopPlatform
  messagesRef?: RefObject<HTMLButtonElement | null>
  windowActions: WindowActions
  maximized?: boolean
}

/** 一行公告，太长的收短，停上去看得到全部标题。 */
export function TopBarNews({ title, onOpen, onClose }: { title: string; onOpen(): void; onClose(): void }) {
  return (
    <div className="xm-topbar-news">
      <button type="button" className="text" title={title} onClick={onOpen}><Icon name="megaphone" size={16} /><span>{title}</span></button>
      <button type="button" className="close" title="关闭" aria-label="关闭这条公告" onClick={onClose}><Icon name="x" size={14} /></button>
    </div>
  )
}

/**
 * 窗口最上面那一条：中间公告，右边消息和窗口按钮，空的地方拖动窗口。
 * 主面板从它下面开始，页面不用再给窗口按钮让位置；Mac 的三个按钮由系统画在左上角，也压不到页面。
 */
export function TopBar({ news, messages, platform, messagesRef, windowActions, maximized }: TopBarProps & TopBarFrame) {
  return (
    <header className="xm-topbar">
      {news}
      <div className="xm-topbar-end">
        {messages && (
          <IconButton
            ref={messagesRef}
            icon="bell"
            className="xm-topbar-bell"
            label={messages.unreadCount > 0 ? `消息，${messages.unreadCount} 条未读` : '消息'}
            title="消息"
            aria-haspopup="menu"
            aria-expanded={messages.open}
            onClick={messages.onOpen}
          >
            {messages.unreadCount > 0 && <i />}
          </IconButton>
        )}
        {platform !== 'macos' && <WindowControls actions={windowActions} maximized={maximized} />}
      </div>
    </header>
  )
}
