import { classNames } from '../../../ui/class-names'
import { Button } from '../../../ui/controls'
import { Dialog } from '../../../ui/Dialog'
import { Icon } from '../../../ui/Icon'
import { Working } from '../records/RecordParts'
import '../purchase/payment.css'
import './recharge.css'

interface RechargeCodeDialogProps {
  code: string
  /** 正在兑换，按钮先不让再点。 */
  busy: boolean
  error: string | null
  /** 兑换成了以后写的那句，例如“$20.00 已到账，当前余额 $148.50”。 */
  done: string | null
  onChange(code: string): void
  onSubmit(): void
  onUseAnother(): void
  onClose(): void
}

export function RechargeCodeDialog({ code, busy, error, done, onChange, onSubmit, onUseAnother, onClose }: RechargeCodeDialogProps) {
  return (
    <Dialog key={done === null ? 'enter' : 'done'} label="使用充值码" width={480} topPercent={30} className="redeem-dialog" onClose={busy ? undefined : onClose}>
      {done === null
        ? (
            <form onSubmit={(event) => { event.preventDefault(); if (!busy) onSubmit() }}>
              <h2>使用充值码</h2>
              <span className={classNames('redeem-field', error !== null && 'invalid')}>
                <Icon name="ticket" size={18} />
                <input data-autofocus aria-label="充值码" aria-invalid={error !== null} aria-describedby="redeem-error" autoComplete="off" spellCheck={false} maxLength={256} placeholder="粘贴充值码" value={code} readOnly={busy} onChange={(event) => onChange(event.target.value.trim())} />
              </span>
              <div className="redeem-error" id="redeem-error" role="alert">{error}</div>
              <div className="redeem-actions">
                <Button variant="quiet" disabled={busy} onClick={onClose}>取消</Button>
                <span className="xm-spacer" />
                <Button variant="primary" type="submit" disabled={busy}>{busy ? <Working label="正在使用" /> : '使用'}</Button>
              </div>
            </form>
          )
        : (
            <div className="redeem-done" role="status">
              <span className="pay-done"><Icon name="check" size={30} /></span>
              <b>充值码已使用</b>
              <p>{done}</p>
              <div><Button onClick={onUseAnother}>继续使用</Button><Button variant="primary" data-autofocus onClick={onClose}>完成</Button></div>
            </div>
          )}
    </Dialog>
  )
}
