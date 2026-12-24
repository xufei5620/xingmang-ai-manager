import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ArrowRight, ExternalLink } from 'lucide-react'
import type { AccountTopupInfo } from '../../../../electron/ipc-contract'
import { paymentMethodLabel } from '../../../../src/renderer-v2/features/account/payment-method-label'
import { describeTopupTier, isQuotableAmount } from '../../../../src/renderer-v2/features/account/topup-tier'
import { useLatestRequest } from '../../../../src/renderer-v2/latest-request'
import { reviewWalletQuote } from './checkout'
import { topupMethods, topupMinimum, topupValue, type WalletApi, type WalletQuote } from './state'
import { useWalletRead } from './use-wallet-read'

interface TopupProps {
  api: WalletApi
  scope: string
  account: string
  cancel?: () => void
  submit: (quote: WalletQuote) => void
}

export function Topup(props: TopupProps) {
  const { api, cancel } = props
  const info = useWalletRead(useCallback(() => api.getAccountTopupInfo(), [api]))
  return (
    <section className="xm-wallet-box xm-wallet-topup" aria-label="余额充值">
      {cancel && <div className="xm-wallet-row">
        <h3>余额充值</h3>
        <button type="button" className="xm-wallet-quiet" onClick={cancel}>取消</button>
      </div>}
      {info.loading && <p role="status">正在读取充值方式…</p>}
      {info.failed && <p role="alert">无法读取充值方式。<button type="button" onClick={info.reload}>重试</button></p>}
      {info.data && <TopupForm {...props} initial={info.data} reload={info.reload} />}
    </section>
  )
}

function TopupForm({ api, scope, account, initial, reload, cancel, submit }: TopupProps & { initial: AccountTopupInfo; reload: () => void }) {
  const [info, setInfo] = useState(initial)
  const [channel, setChannel] = useState('')
  const methods = topupMethods(info)
  const method = methods.find((entry) => entry.type === channel) ?? methods[0]
  const minimum = method ? topupMinimum(info, method) : 1
  const presets = [...new Set(info.amountOptions.filter((value) => isQuotableAmount(value, minimum)))]
  const [text, setText] = useState(() => String(presets.includes(10) ? 10 : presets[0] ?? ''))
  const [seen, setSeen] = useState<WalletQuote | null>(null)
  const [message, setMessage] = useState('')
  const [working, setWorking] = useState(false)
  const request = useLatestRequest()
  const busy = useRef(false)
  const reviewPanel = useRef<HTMLDListElement>(null)
  // 点取消到卸载 effect 之间也不能放行下单。键盘确认时先落到清单，避免长按回车自动下单。
  useLayoutEffect(() => request.invalidate, [request])
  useEffect(() => { if (seen) reviewPanel.current?.focus() }, [seen])
  const hintId = useId()
  const amount = topupValue(text, minimum)
  const historical = info.creditMultiplier !== undefined
  const unit = historical ? '¥' : '$'
  const invalid = Boolean(text && amount === null)
  const tier = amount !== null && method ? describeTopupTier({
    amount, quote: 'unavailable', discounts: info.discounts, creditMultiplier: info.creditMultiplier, provider: method.provider,
  }) : null

  function edit() {
    request.invalidate()
    setSeen(null)
    setMessage('')
  }

  async function review() {
    if (!method || amount === null || busy.current) return
    busy.current = true
    setWorking(true)
    setMessage('')
    const current = request.begin()
    try {
      const result = await reviewWalletQuote(api, scope, amount, method.type, seen, current)
      if (!current() || result.kind === 'cancelled') return
      if (result.kind === 'accountChanged') {
        setSeen(null)
        setMessage('当前账号已变化，未提交订单。请重新打开充值。')
        return
      }
      setInfo(result.info)
      if (result.kind === 'unavailable') {
        setSeen(null)
        setMessage('金额或付款方式已不可用，请重新选择。')
        return
      }
      if (result.kind === 'review') {
        if (seen) setMessage('价格或充值条件已变化，请核对最新金额。')
        setSeen(result.quote)
        return
      }
      submit(result.quote)
    } catch {
      if (!current()) return
      setSeen(null)
      setMessage('未能核对充值信息，尚未提交订单。请稍后重试。')
    } finally {
      busy.current = false
      if (current()) setWorking(false)
    }
  }

  if (!method) return (
    <p role="status">当前没有可用的充值渠道。<button type="button" onClick={reload}>重新获取</button></p>
  )
  return (
    <div onKeyDown={(event) => {
      if (event.key !== 'Escape' || working || (!seen && !cancel)) return
      event.stopPropagation()
      if (seen) edit()
      else cancel?.()
    }}>
      {message && <p role="alert" className="xm-wallet-warning">{message}</p>}
      {seen ? (
        <div className="xm-wallet-review">
          {!cancel && <h3>确认充值信息</h3>}
          <dl ref={reviewPanel} tabIndex={-1} aria-label="确认充值信息">
            <div><dt>充值账号</dt><dd>{account}</dd></div>
            <div><dt>支付方式</dt><dd>{seen.methodLabel}</dd></div>
            <div><dt>预计到账</dt><dd>{seen.credited}{seen.bonus && <small>（{seen.bonus}）</small>}</dd></div>
            <div><dt>预计实付</dt><dd>{seen.paid}</dd></div>
          </dl>
          <p>确认后将创建订单并打开独立支付窗口。实际支付金额以付款页为准。</p>
          <div className="xm-wallet-actions">
            <button type="button" className="xm-wallet-quiet" disabled={working} onClick={edit}>修改金额或渠道</button>
            <button type="button" className="xm-wallet-primary" disabled={working}
              onClick={(event) => { if (event.detail < 2) void review() }}>
              <ExternalLink size={15} aria-hidden="true" />{working ? '正在复核…' : `确认下单 ${seen.paid}`}
            </button>
          </div>
        </div>
      ) : (
        <form onSubmit={(event) => { event.preventDefault(); void review() }}>
          <fieldset disabled={working}>
            <legend>{historical ? '充值金额（人民币）' : '到账金额（美元）'}</legend>
            <div className="xm-wallet-options">
              {presets.map((value) => (
                <button key={value} type="button" aria-pressed={amount === value} onClick={() => { edit(); setText(String(value)) }}>
                  {unit}{value}
                </button>
              ))}
              <label className="xm-wallet-custom">
                <span aria-hidden="true">{unit}</span>
                <input autoFocus={!!cancel} aria-label={historical ? '充值金额（人民币）' : '到账金额（美元）'} inputMode="numeric" maxLength={16}
                  aria-describedby={hintId} aria-invalid={invalid} value={text} placeholder="自定义金额"
                  onChange={(event) => { edit(); setText(event.currentTarget.value) }} />
              </label>
            </div>
            <small id={hintId} className={invalid ? 'xm-wallet-warning' : undefined}>请输入不低于 {unit}{minimum} 的整数</small>
          </fieldset>
          <fieldset disabled={working}>
            <legend>支付方式</legend>
            <div className="xm-wallet-options">
              {methods.map((entry) => (
                <label className="xm-wallet-method" key={entry.type}>
                  <input type="radio" name={hintId} checked={entry.type === method.type}
                    onChange={() => { edit(); setChannel(entry.type) }} />
                  {paymentMethodLabel(entry)}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="xm-wallet-row xm-wallet-bottom">
            <span aria-live="polite">
              {tier && <>预计到账 <strong>{tier.credited}</strong>{tier.bonus && <small>（{tier.bonus}）</small>}</>}
            </span>
            <button className="xm-wallet-primary" type="submit" disabled={working || !amount}>
              {working ? '正在核对…' : '核对金额'}<ArrowRight size={15} aria-hidden="true" />
            </button>
          </div>
        </form>
      )}
    </div>
  )
}
