import { createContext, useContext, useState, type ReactNode } from 'react'
import type { PendingSupportDraft } from '../../../core/close-window-contract'

/** 客服页可能早就关了。账号菜单和重新登录窗口只需知道会丢什么，不拿草稿本身。 */
interface SupportWarning {
  readonly pending?: PendingSupportDraft
  report(pending?: PendingSupportDraft): void
}

const WarningContext = createContext<SupportWarning>({ report: () => undefined })

export function SupportDraftProvider({ children }: { children: ReactNode }) {
  const [pending, report] = useState<PendingSupportDraft>()
  return <WarningContext value={{ pending, report }}>{children}</WarningContext>
}

export function useSupportWarning(): SupportWarning {
  return useContext(WarningContext)
}

function pendingContent(draft: PendingSupportDraft): string {
  return draft === 'both' ? '客服截图和未保存的文字' : draft === 'text' ? '客服草稿里未保存的文字' : '客服截图'
}

export function describeSupportLoss(draft: PendingSupportDraft, action: string): string {
  const copy = draft === 'screenshot' ? '填好问题描述后再复制' : '复制'
  return `${pendingContent(draft)}在${action}后不会保留，请先在“帮助与客服”${copy}。`
}

/** 登录过期时，先取消退出才能回到登录框。 */
export function describeLockedSupportLoss(draft: PendingSupportDraft): string {
  return `${pendingContent(draft)}在退出星芒 AI 后不会保留。请先关闭此对话框，重新登录原账号后再处理客服草稿。`
}

/** 原账号直接重登会继续用当前草稿，最近一次没存上时也不会换回旧文字。 */
export function describeSupportAfterRelogin(draft: PendingSupportDraft): string {
  const words = draft === 'screenshot' ? '可以继续编辑已保存的文字' : '会保留正在编辑的文字'
  const image = draft === 'text' ? '' : '如果截图已失效，请重新截取。'
  return `直接重新登录原账号，${words}。切换账号后，${pendingContent(draft)}不会保留。${image}`
}
