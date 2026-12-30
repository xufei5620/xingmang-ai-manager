import type { PendingSupportDraft } from '../../../core/close-window-contract'
import { describeSupportAfterRelogin } from './SupportDraftWarning'
import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { Button } from '../../ui/controls'

interface LeaveUnsavedDialogProps {
  /** 点的就是切换账号。找回密码、输验证码时多半还是登原来的账号，不能说成要换人。 */
  switching: boolean
  unsavedBoardCount: number
  supportDraft?: PendingSupportDraft
  draftWarning?: string
  onLeave(): void
  onClose(): void
}

/** 登录过期了要去登录页：手上没存上的画布只有原来的账号能存，先说一声。 */
export function LeaveUnsavedDialog({ switching, unsavedBoardCount, supportDraft, draftWarning, onLeave, onClose }: LeaveUnsavedDialogProps) {
  return (
    <SettingsSubdialog label={switching ? '切换账号' : '继续登录'} width={400} top={250} className="small centered" onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant={switching ? 'danger' : 'primary'} onClick={onLeave}>{switching ? '仍然切换' : '继续'}</Button></>}>
      <h2>{draftWarning ? '还有没保存的内容' : supportDraft ? '还有客服草稿没发出' : '还有画布没存上'}</h2>
      {draftWarning && <p>{draftWarning}请登录原来的账号继续编辑，换账号后可能会丢失。</p>}
      {supportDraft && <p>{describeSupportAfterRelogin(supportDraft)}</p>}
      {unsavedBoardCount > 0 && <p>有 {unsavedBoardCount} 个画布还没存上，{switching ? '切换账号后就没了。请先重新登录这个账号' : '登录别的账号后就没了。请登录原来的账号'}，再回到画布存好。</p>}
    </SettingsSubdialog>
  )
}
