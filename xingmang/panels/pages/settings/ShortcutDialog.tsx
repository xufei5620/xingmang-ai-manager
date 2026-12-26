import { useState, type KeyboardEvent } from 'react'
import type { DesktopPlatform } from '../../app/types'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { KeyCaps } from './SettingsParts'
import { SettingsSubdialog } from './SettingsSubdialog'
import { findShortcutProblem, formatShortcut, readShortcut, type ReservedShortcut } from './shortcut'
import { useSettingsAction, type SettingsActionResult } from './use-settings-action'

interface ShortcutDialogProps {
  platform: DesktopPlatform
  initialKeys: ReadonlyArray<string> | null
  reserved: ReadonlyArray<ReservedShortcut>
  onSave(keys: ReadonlyArray<string>): Promise<SettingsActionResult>
  onClose(): void
}

export function ShortcutDialog({ platform, initialKeys, reserved, onSave, onClose }: ShortcutDialogProps) {
  const [keys, setKeys] = useState(initialKeys)
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()
  const problem = failure ?? (keys ? findShortcutProblem(keys, reserved, platform) : undefined)

  function capture(event: KeyboardEvent<HTMLDivElement>) {
    // Esc 关弹窗，Tab 走到按钮上，这两个不收，不然键盘用户出不去。
    if (event.key === 'Escape' || event.key === 'Tab') return
    event.preventDefault()
    event.stopPropagation()
    const next = readShortcut({ key: event.key, code: event.code, ctrlKey: event.ctrlKey, altKey: event.altKey, shiftKey: event.shiftKey, metaKey: event.metaKey })
    if (!next || pending) return
    setKeys(next)
    setFailure(undefined)
  }

  async function save() {
    if (!keys) return
    const result = await run(() => onSave(keys))
    if (!result) return
    if (result.ok) onClose()
    else setFailure(result.message)
  }

  return (
    <SettingsSubdialog
      label="设置语音快捷键"
      width={440}
      top={270}
      className="small centered"
      onClose={onClose}
      footer={<><Button onClick={onClose}>取消</Button><Button variant="primary" disabled={!keys || Boolean(problem) || pending} onClick={() => void save()}>保存</Button></>}
    >
      <h2>语音快捷键</h2>
      <div data-autofocus tabIndex={0} role="group" aria-label={keys ? `已按下 ${formatShortcut(keys, platform).join(' ')}，可重新按` : '请按下组合键'} className={classNames('settings-key-capture', problem && 'invalid')} onKeyDown={capture}>
        {keys ? <KeyCaps large keys={formatShortcut(keys, platform)} /> : <span>请按下组合键</span>}
      </div>
      <div className="xm-field-error" role="alert">{problem}</div>
    </SettingsSubdialog>
  )
}
