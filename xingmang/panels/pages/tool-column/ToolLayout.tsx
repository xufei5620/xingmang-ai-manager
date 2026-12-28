import { useEffect, useRef, type ReactNode } from 'react'
import type { BackTarget } from '../../ui/BackButton'
import { IconButton } from '../../ui/controls'
import type { ConversationHeader } from '../conversation/ConversationFrame'
import { ToolColumn, type ToolColumnProps } from './ToolColumn'

interface ToolLayoutProps extends Omit<ToolColumnProps, 'onCollapse' | 'collapseRef'> {
  collapsed: boolean
  onCollapsedChange(collapsed: boolean): void
  /** 右边那一块。这一栏收起时，返回和展开按钮挪到它的标题前面。 */
  children(header: Pick<ConversationHeader, 'back' | 'media'>): ReactNode
}

/** 一个 AI 工具的外框：左边是它自己的一栏，右边是对话。 */
export function ToolLayout({ collapsed, onCollapsedChange, children, ...column }: ToolLayoutProps) {
  const back: BackTarget = column.back
  const collapse = useRef<HTMLButtonElement>(null)
  const expand = useRef<HTMLButtonElement>(null)
  const wasCollapsed = useRef(collapsed)

  // 点过的按钮跟着这一栏一起没了，光标落到另一个上，接着按一下就能还原。
  // 收起按钮只是藏起来，浏览器要过一会儿才把光标从它上面拿走，所以光标还在它上面也算。
  useEffect(() => {
    const focused = document.activeElement
    if (wasCollapsed.current !== collapsed && (focused === null || focused === document.body || focused === collapse.current)) (collapsed ? expand : collapse).current?.focus()
    wasCollapsed.current = collapsed
  }, [collapsed])

  return (
    <div className="xm-app-layout tool-layout" data-collapsed={collapsed}>
      <ToolColumn {...column} collapseRef={collapse} onCollapse={() => onCollapsedChange(true)} />
      <div className="xm-app-content">
        {children(collapsed ? { back, media: <IconButton ref={expand} className="tool-expand" icon="panel-left-open" iconSize={19} label="展开侧栏" onClick={() => onCollapsedChange(false)} /> } : {})}
      </div>
    </div>
  )
}
