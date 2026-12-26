import { useId, useRef, useState, type FormEvent } from 'react'
import { Button } from '../../ui/controls'
import { Dialog } from '../../ui/Dialog'
import { Icon } from '../../ui/Icon'
import { accountMoneySign, balanceAfterTransfer, formatReward, readTransfer, wholeAmountText } from './reward'
import type { InviteSummary, TransferOutcome, TransferRequest } from './types'

interface TransferDialogProps {
  summary: Pick<InviteSummary, 'availableReward' | 'transferAllOnly'>
  balance: number | null
  initialText?: string
  initialError?: string
  onTransfer(request: TransferRequest): Promise<TransferOutcome>
  /** 请求抛错，没等到结果。钱可能已经转了，弹窗由外面关掉，不留着让客户再点一次。 */
  onLost(): void
  onClose(): void
}

export function TransferDialog({ summary, balance, initialText, initialError = '', onTransfer, onLost, onClose }: TransferDialogProps) {
  const whole = wholeAmountText(summary.availableReward)
  const [typed, setTyped] = useState(initialText ?? whole)
  const [error, setError] = useState(initialError)
  const [submitting, setSubmitting] = useState(false)
  /** 会动钱：连着按两下，第二下在界面变灰之前就到了，也只发一次。 */
  const inFlight = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const errorId = useId()
  // 只能全部转入时显示的就是当前可用返利，跟着重新读取走。
  const text = summary.transferAllOnly ? whole : typed

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (inFlight.current) return
    const request = readTransfer(text, summary)
    if (typeof request === 'string') {
      setError(request)
      input.current?.focus()
      return
    }
    inFlight.current = true
    setSubmitting(true)
    setError('')
    try {
      const outcome = await onTransfer(request)
      if (outcome.status === 'done') onClose()
      else setError(outcome.message)
    } catch {
      onLost()
    } finally {
      inFlight.current = false
      setSubmitting(false)
    }
  }

  return (
    <Dialog label="转入余额" width={440} topPercent={23.34} className="invite-transfer" onClose={submitting ? undefined : onClose} closeOnScrim={!submitting}>
      <button type="button" className="invite-close" title="关闭 Esc" aria-label="关闭" disabled={submitting} onClick={onClose}><Icon name="x" size={19} /></button>
      <form onSubmit={(event) => void submit(event)}>
        <h2>转入余额</h2>
        <label className="invite-input">
          <b>{accountMoneySign}</b>
          <input
            ref={input}
            data-autofocus
            inputMode="decimal"
            autoComplete="off"
            aria-label="转入金额"
            aria-invalid={error !== ''}
            aria-describedby={errorId}
            readOnly={summary.transferAllOnly || submitting}
            value={text}
            onChange={(event) => { setTyped(event.target.value); setError('') }}
          />
          {!summary.transferAllOnly && <Button variant="quiet" disabled={submitting} onClick={() => { setTyped(whole); setError(''); input.current?.focus() }}>全部</Button>}
        </label>
        <div id={errorId} className="invite-transfer-error" role="alert">{error}</div>
        <dl className="invite-transfer-sum">
          <div><dt>可用返利</dt><dd>{formatReward(summary.availableReward)}</dd></div>
          <div><dt>转入后余额</dt><dd>{balanceAfterTransfer(text, summary, balance)}</dd></div>
        </dl>
        <p>转入后不可转回。</p>
        <div className="xm-dialog-actions">
          <Button disabled={submitting} onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={submitting}>{submitting ? '正在转入' : '转入'}</Button>
        </div>
      </form>
    </Dialog>
  )
}
