import { useState } from 'react'
import { Button } from '../../ui/controls'
import { useDeliberateClick } from '../../ui/deliberate-click'
import { Icon } from '../../ui/Icon'
import { ProviderLogo, type ProviderLogoName } from '../../ui/ProviderLogo'
import { FailureLine } from './SettingsParts'
import { SettingsSubdialog } from './SettingsSubdialog'
import { useSettingsAction, type SettingsActionResult } from './use-settings-action'

export interface ToolBackup {
  id: string
  /** 只备份了一家时给，全部工具一起备份的不给。 */
  tool?: { name: string; logo: ProviderLogoName }
  reason: string
  timeLabel: string
  /** 不是当前账号的备份，还原前要先说清楚。 */
  warning?: string
}

export interface BackupHandlers {
  /** `warned` 是确认时有没有把 `warning` 给客户看过。 */
  onRestore(id: string, warned: boolean): Promise<SettingsActionResult>
  onBackUpNow(): Promise<SettingsActionResult>
}

interface BackupDialogProps extends BackupHandlers {
  backups: ReadonlyArray<ToolBackup>
  limit: number
  onClose(): void
}

/** 它就出现在刚点过的那个「还原」的位置上。 */
function ConfirmRestoreButton({ disabled, onConfirm }: { disabled: boolean; onConfirm(): void }) {
  const accept = useDeliberateClick()
  return <Button variant="primary" disabled={disabled} onClick={(event) => accept(event, onConfirm)}>还原</Button>
}

/** 还原前在原来那一行里再问一次，还原成功就关掉，由外面的提示条说结果。 */
export function BackupDialog({ backups, limit, onRestore, onBackUpNow, onClose }: BackupDialogProps) {
  const [askingId, setAskingId] = useState<string>()
  const [failure, setFailure] = useState<string>()
  const { pending, run } = useSettingsAction()

  async function submit(action: () => Promise<SettingsActionResult>, onDone?: () => void) {
    setFailure(undefined)
    const result = await run(action)
    if (!result) return
    if (result.ok) onDone?.()
    else setFailure(result.message)
  }

  return (
    <SettingsSubdialog
      label="工具配置备份"
      width={600}
      top={120}
      onClose={onClose}
      footer={<><Button disabled={pending} onClick={() => void submit(onBackUpNow)}><Icon name="archive" size={16} />立即备份</Button><span className="xm-spacer" /><Button variant="primary" onClick={onClose}>完成</Button></>}
    >
      <h2>工具配置备份</h2>
      <p className="settings-lead">修改配置前自动备份，保留最近 {limit} 份</p>
      <div className="settings-card settings-backups">
        {backups.map(({ id, tool, reason, timeLabel, warning }) => id === askingId
          ? (
            <div key={id} className="settings-row asking">
              <div className="settings-row-text"><span>还原到 {timeLabel}？</span>{warning && <small className="settings-backup-warning">{warning}</small>}<small>当前配置会先自动备份</small></div>
              <Button variant="quiet" autoFocus disabled={pending} onClick={() => setAskingId(undefined)}>取消</Button>
              <ConfirmRestoreButton disabled={pending} onConfirm={() => void submit(() => onRestore(id, warning !== undefined), onClose)} />
            </div>
          )
          : (
            <div key={id} className="settings-row">
              <span className="settings-backup-icon">{tool ? <ProviderLogo name={tool.logo} size={18.7} onLight /> : <Icon name="archive" size={17} />}</span>
              <div className="settings-row-text"><span>{tool?.name ?? '全部工具'}</span><small>{reason}</small></div>
              <span className="settings-faint">{timeLabel}</span>
              <Button disabled={pending} aria-label={`还原 ${tool?.name ?? '全部工具'} 到 ${timeLabel}`} onClick={() => setAskingId(id)}>还原</Button>
            </div>
          ))}
        {backups.length === 0 && <p className="settings-empty-list">暂无备份</p>}
      </div>
      <FailureLine message={failure} />
    </SettingsSubdialog>
  )
}
