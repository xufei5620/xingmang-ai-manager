import { useState } from 'react'
import type { PendingSupportDraft } from '../../../core/close-window-contract'
import { useAccountLeave } from '../../app/account-leave'
import { describeSupportLoss } from './SupportDraftWarning'
import { FailureLine } from '../settings/SettingsParts'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { useSettingsAction, type SettingsActionResult } from '../settings/use-settings-action'
import { Avatar } from '../../ui/Avatar'
import { Button } from '../../ui/controls'
import './account.css'

interface SignOutDialogProps {
  name: string
  restoring?: boolean
  avatarUrl?: string
  runningTaskCount: number
  runningTaskWarning?: string
  draftWarning?: string
  /** 还没存上的画布，退出就没了。 */
  unsavedBoardCount?: number
  supportDraft?: PendingSupportDraft
  onSignOut(): Promise<SettingsActionResult>
  onClose(): void
}

export function SignOutDialog({ name, restoring, avatarUrl, runningTaskCount, runningTaskWarning, draftWarning, unsavedBoardCount = 0, supportDraft, onSignOut, onClose }: SignOutDialogProps) {
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()
  const { guard, question } = useAccountLeave('before-open')
  const lost = [
    ...(restoring ? ['正在恢复登录。现在退出，下次登录需要重新输入密码。'] : []),
    ...(supportDraft ? [describeSupportLoss(supportDraft, '退出登录')] : []),
    ...(unsavedBoardCount > 0 ? [`有 ${unsavedBoardCount} 个画布还没存上，退出登录后就没了，请先回去存好。`] : []),
    ...(draftWarning ? [draftWarning] : []),
    ...(runningTaskCount > 0 ? [runningTaskWarning ?? `${runningTaskCount} 个进行中的任务将停止，可能已扣费。重新登录后需手动继续。`] : []),
  ]

  async function signOut() {
    setFailure(undefined)
    const result = await run(onSignOut)
    if (result && !result.ok) setFailure(result.message)
  }

  return (
    <SettingsSubdialog label="退出登录" width={380} top={270} className="account-sign-out" closeOnScrim={false} onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="danger" disabled={pending} onClick={() => guard(signOut)}>退出登录</Button></>}>
      <Avatar name={name} imageUrl={avatarUrl} size={56} />
      <h2>退出登录？</h2>
      <p>{lost.join('') || '对话和文件会保留在本机。'}</p>
      <FailureLine message={failure} />
      {question}
    </SettingsSubdialog>
  )
}
