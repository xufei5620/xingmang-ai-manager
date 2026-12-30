import { createContext, useContext, useLayoutEffect } from 'react'
import { useUpdateEditor, type DraftEditor } from '../shared/unsaved-text'

/** 关窗和托盘退出由主程序询问。只登记还有字没存，不传原文。 */
export const MailDraftContext = createContext<(() => () => void) | null>(null)

export function useUnsavedMail(label: string, dirty: boolean, saving = false): DraftEditor | null {
  const editor = useUpdateEditor(label, dirty, saving)
  const track = useContext(MailDraftContext)
  useLayoutEffect(() => dirty ? track?.() : undefined, [dirty, track])
  return editor
}
