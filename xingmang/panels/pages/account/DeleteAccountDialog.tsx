import { useState } from 'react'
import { formatBalance } from '../../app/balance'
import { CheckLine } from '../settings/SettingsParts'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { useSettingsAction, type SettingsActionResult } from '../settings/use-settings-action'
import { Button } from '../../ui/controls'
import { Field } from '../../ui/Field'
import { Icon, type IconName } from '../../ui/Icon'
import './account.css'

interface DeleteAccountDialogProps {
  /** 还没读到余额是 null，只说会清零，不写 0。 */
  balance: string | null
  /** 没读到就不给，只说全部失效。 */
  keyCount?: number
  onDelete(password: string): Promise<SettingsActionResult>
  onClose(): void
}

export function DeleteAccountDialog({ balance, keyCount, onDelete, onClose }: DeleteAccountDialogProps) {
  const [password, setPassword] = useState('')
  const [understood, setUnderstood] = useState(false)
  const [error, setError] = useState<string>()
  const { pending, run } = useSettingsAction()
  const consequences: ReadonlyArray<{ icon: IconName; text: string }> = [
    { icon: 'wallet', text: `余额${balance === null ? '' : ` ${formatBalance(balance)} `}将清零，不可退回` },
    { icon: 'key-round', text: keyCount === undefined ? '全部 API Key 立即失效' : `${keyCount} 个 API Key 立即失效` },
    { icon: 'user-x', text: '账号无法恢复，用户名不可再次使用' },
  ]

  async function deleteAccount() {
    if (!understood) return
    if (!password) {
      setError('请输入当前密码')
      return
    }
    const result = await run(() => onDelete(password))
    if (result && !result.ok) setError(result.message)
  }

  return (
    <SettingsSubdialog label="注销账号" width={440} top={210} className="small account-delete" onClose={onClose} onSubmit={() => void deleteAccount()} footer={<><Button onClick={onClose}>取消</Button><Button variant="danger" type="submit" disabled={!understood || pending}>注销账号</Button></>}>
      <h2>注销账号</h2>
      <ul className="settings-card account-consequences">{consequences.map(({ icon, text }) => <li key={icon}><Icon name={icon} size={18} />{text}</li>)}</ul>
      <Field data-autofocus password icon="lock" label="当前密码" autoComplete="current-password" value={password} error={error} onValueChange={(value) => {
        setPassword(value)
        setError(undefined)
      }} />
      <CheckLine checked={understood} onChange={setUnderstood}>已了解以上影响</CheckLine>
    </SettingsSubdialog>
  )
}
