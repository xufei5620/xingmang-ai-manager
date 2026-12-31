import { createContext, useContext, useLayoutEffect } from 'react'
import { useUpdateEditor, type DraftEditor } from '../shared/unsaved-text'

interface MailDrafts {
  /** 关窗和托盘退出只登记还有字没存，不传原文。 */
  track(): () => void
  /** 续期会卸载过滤表单。未添加的词只留在当前邮件页，不进跨页记忆。 */
  readonly keyword: readonly [string, (text: string) => void]
}

export const MailDraftContext = createContext<MailDrafts | null>(null)

export function useUnsavedMail(label: string, dirty: boolean, discard: () => void): DraftEditor | null {
  const editor = useUpdateEditor(label, dirty, false, discard)
  const track = useContext(MailDraftContext)?.track
  useLayoutEffect(() => dirty ? track?.() : undefined, [dirty, track])
  return editor
}
