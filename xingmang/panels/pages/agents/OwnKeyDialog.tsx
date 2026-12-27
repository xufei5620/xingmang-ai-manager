import { useState } from 'react'
import { Button } from '../../ui/controls'
import { Field } from '../../ui/Field'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'

interface OwnKeyDialogProps {
  toolName: string
  /** 已经填过一把，这次是换。原来那把不给看，所以输入框总是空的。 */
  replacing: boolean
  /** 存好了回 undefined，没存成回一句原因，留在原处改。 */
  onSave(ownApiKey: string): Promise<string | undefined>
  onClose(): void
}

/** 填自己的 API Key。填的内容只在这个弹窗里，关掉就没了。 */
export function OwnKeyDialog({ toolName, replacing, onSave, onClose }: OwnKeyDialogProps) {
  const [ownApiKey, setOwnApiKey] = useState('')
  const [failure, setFailure] = useState<string>()
  const [saving, setSaving] = useState(false)

  async function save() {
    if (saving) return
    if (!ownApiKey.trim()) {
      setFailure('请填写 API Key')
      return
    }
    setSaving(true)
    setFailure(await onSave(ownApiKey))
    setSaving(false)
  }

  return (
    <SettingsSubdialog
      label={`${toolName} 的 API Key`}
      className="small"
      width={460}
      top={210}
      onClose={saving ? undefined : onClose}
      onSubmit={() => void save()}
      footer={<><Button disabled={saving} onClick={onClose}>取消</Button><Button type="submit" variant="primary" disabled={saving}>{saving ? '正在验证' : '保存'}</Button></>}
    >
      <h2>{replacing ? '更换 API Key' : '使用自有 API Key'}</h2>
      <p className="settings-lead">{replacing ? `保存后将替换 ${toolName} 正在使用的 API Key。` : `${toolName} 将改用该 API Key。`}保存后不能再查看，只能更换。仅支持当前账号所属服务的 API Key，不支持其他服务商。</p>
      <Field
        icon="key-round"
        label="API Key"
        password
        value={ownApiKey}
        error={failure}
        maxLength={4_096}
        autoComplete="off"
        spellCheck={false}
        data-autofocus
        readOnly={saving}
        onValueChange={(value) => {
          setOwnApiKey(value)
          setFailure(undefined)
        }}
      />
    </SettingsSubdialog>
  )
}
