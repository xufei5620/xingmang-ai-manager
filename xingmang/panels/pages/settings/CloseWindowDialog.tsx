import { useState } from 'react'
import type { PendingSupportDraft } from '../../../core/close-window-contract'
import { describeLockedSupportLoss, describeSupportLoss } from '../account/SupportDraftWarning'
import type { DesktopPlatform } from '../../app/types'
import { Button } from '../../ui/controls'
import type { IconName } from '../../ui/Icon'
import { backgroundLabel, type CloseBehavior } from './GeneralPage'
import { CheckLine, IconTile } from './SettingsParts'
import { SettingsSubdialog } from './SettingsSubdialog'

type CloseChoice = Exclude<CloseBehavior, 'ask'>

interface CloseWindowDialogProps {
  platform: DesktopPlatform
  runningTaskCount: number
  quitWarning?: string
  /** 还没存上的画布，退出就没了，留在后台还在。 */
  unsavedBoardCount?: number
  supportDraft?: PendingSupportDraft
  loginExpired?: boolean
  settingsDraftWarning?: string
  /** `remember` 是勾了“不再询问”，设置里“关闭窗口时”跟着改。 */
  onConfirm(choice: CloseChoice, remember: boolean): void
  onClose(): void
}

export function CloseWindowDialog({ platform, runningTaskCount, quitWarning, unsavedBoardCount = 0, supportDraft, loginExpired, settingsDraftWarning, onConfirm, onClose }: CloseWindowDialogProps) {
  const [choice, setChoice] = useState<CloseChoice>('background')
  const [remember, setRemember] = useState(false)
  const busy = runningTaskCount > 0
  const cancelLabel = settingsDraftWarning ? '继续编辑' : '取消'
  const options: ReadonlyArray<{ value: CloseChoice; icon: IconName; label: string; detail: string }> = [
    { value: 'background', icon: platform === 'macos' ? 'app-window' : 'panel-bottom-close', label: backgroundLabel(platform), detail: busy ? `${runningTaskCount} 个任务继续进行` : '自动任务按时执行' },
    { value: 'quit', icon: 'power', label: '退出星芒 AI', detail: busy ? `${runningTaskCount} 个任务将停止` : '自动任务不会执行' },
  ]
  return (
    <SettingsSubdialog label="关闭窗口" width={440} top={210} className="small" onClose={onClose} footer={<><Button onClick={onClose}>{cancelLabel}</Button><Button variant="primary" onClick={() => onConfirm(choice, remember)}>确定</Button></>}>
      <h2>关闭窗口</h2>
      {settingsDraftWarning && <p className="settings-lead">{settingsDraftWarning}</p>}
      {supportDraft && <p className="settings-lead">{loginExpired ? describeLockedSupportLoss(supportDraft) : describeSupportLoss(supportDraft, '退出星芒 AI')}</p>}
      {unsavedBoardCount > 0 && <p className="settings-lead">有 {unsavedBoardCount} 个画布还没存上，退出星芒 AI 后就没了。可以点“{cancelLabel}”回去存好。</p>}
      <div className="settings-close-choices" role="radiogroup" aria-label="关闭窗口">
        {options.map(({ value, icon, label, detail }) => (
          <button key={value} type="button" role="radio" aria-checked={value === choice} onClick={() => setChoice(value)}>
            <IconTile icon={icon} /><span><b>{label}</b><small>{detail}</small></span><i className="settings-radio" />
          </button>
        ))}
      </div>
      {choice === 'quit' && quitWarning && <p className="settings-lead" role="status">{quitWarning}</p>}
      <CheckLine checked={remember} onChange={setRemember}>不再询问</CheckLine>
    </SettingsSubdialog>
  )
}
