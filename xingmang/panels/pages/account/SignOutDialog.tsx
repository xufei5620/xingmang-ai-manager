import { useState } from 'react'
import { FailureLine } from '../settings/SettingsParts'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { useSettingsAction, type SettingsActionResult } from '../settings/use-settings-action'
import { Avatar } from '../../ui/Avatar'
import { Button } from '../../ui/controls'
import './account.css'

interface SignOutDialogProps {
  name: string
  avatarUrl?: string
  runningTaskCount: number
  onSignOut(): Promise<SettingsActionResult>
  onClose(): void
}

export function SignOutDialog({ name, avatarUrl, runningTaskCount, onSignOut, onClose }: SignOutDialogProps) {
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()

  async function signOut() {
    setFailure(undefined)
    const result = await run(onSignOut)
    if (result && !result.ok) setFailure(result.message)
  }

  return (
    <SettingsSubdialog label="退出登录" width={380} top={270} className="account-sign-out" closeOnScrim={false} onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="danger" disabled={pending} onClick={() => void signOut()}>退出登录</Button></>}>
      <Avatar name={name} imageUrl={avatarUrl} size={56} />
      <h2>退出登录？</h2>
      <p>{runningTaskCount > 0 ? `${runningTaskCount} 个进行中的任务将停止，重新登录后需手动继续。` : '对话和文件会保留在本机。'}</p>
      <FailureLine message={failure} />
    </SettingsSubdialog>
  )
}
