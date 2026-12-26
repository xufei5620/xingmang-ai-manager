import { useState } from 'react'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { useSettingsAction, type SettingsActionResult } from '../settings/use-settings-action'
import { Button } from '../../ui/controls'
import { Field } from '../../ui/Field'
import './account.css'

interface ResetCodeDialogProps {
  note: string
  onSubmit(code: string): Promise<SettingsActionResult>
  /** 点了取消。原密码这时已经作废，外面要说清楚接下来怎么办。 */
  onCancel(): void
  /** 验证通过。 */
  onDone(): void
}

/** 开了两步验证的账号在设置里找回密码：输完验证码才会换上新密码。 */
export function ResetCodeDialog({ note, onSubmit, onCancel, onDone }: ResetCodeDialogProps) {
  const [code, setCode] = useState('')
  const [error, setError] = useState<string>()
  const { pending, run } = useSettingsAction()

  async function submit() {
    const wanted = code.trim()
    if (!wanted) {
      setError('请输入验证码')
      return
    }
    const result = await run(() => onSubmit(wanted))
    if (!result) return
    if (result.ok) onDone()
    else setError(result.message)
  }

  return (
    <SettingsSubdialog
      label="两步验证"
      width={440}
      top={190}
      className="account-password-dialog"
      closeOnScrim={false}
      onClose={onCancel}
      onSubmit={() => void submit()}
      footer={<><span className="xm-spacer" /><Button variant="quiet" disabled={pending} onClick={onCancel}>取消</Button><Button variant="primary" type="submit" disabled={pending}>验证</Button></>}
    >
      <h2>两步验证</h2>
      <p className="account-mail-note">{note}</p>
      <Field
        data-autofocus
        icon="shield-check"
        label="验证码"
        autoComplete="one-time-code"
        maxLength={32}
        value={code}
        error={error}
        onValueChange={(value) => {
          setCode(value)
          setError(undefined)
        }}
      />
    </SettingsSubdialog>
  )
}
