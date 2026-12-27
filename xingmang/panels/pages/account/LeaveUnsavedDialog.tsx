import { SettingsSubdialog } from '../settings/SettingsSubdialog'
import { Button } from '../../ui/controls'

interface LeaveUnsavedDialogProps {
  unsavedBoardCount: number
  onLeave(): void
  onClose(): void
}

/** 登录过期了又要换一个账号：手上没存上的画布只有原来的账号能存，先说一声。 */
export function LeaveUnsavedDialog({ unsavedBoardCount, onLeave, onClose }: LeaveUnsavedDialogProps) {
  return (
    <SettingsSubdialog label="切换账号" width={400} top={250} className="small centered" onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="danger" onClick={onLeave}>仍然切换</Button></>}>
      <h2>还有画布没存上</h2>
      <p>有 {unsavedBoardCount} 个画布还没存上，切换账号后就没了。请先重新登录这个账号，再回到画布存好。</p>
    </SettingsSubdialog>
  )
}
