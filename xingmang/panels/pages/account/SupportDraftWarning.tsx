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

export function describeSupportLoss(draft: PendingSupportDraft, action: string): string {
  const what = draft === 'both' ? '客服截图和未保存的文字' : draft === 'text' ? '客服草稿里未保存的文字' : '客服截图'
  return `${what}在${action}后不会保留，请先回到帮助与客服复制。`
}
