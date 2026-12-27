import emptyBird from '../../assets/illustrations/empty-bird.png'
import { classNames } from '../../ui/class-names'
import { Button } from '../../ui/controls'
import { Icon } from '../../ui/Icon'

export const unavailableAdvice = '请重新打开星芒，还不行请联系客服'

export interface FeatureUnavailableProps {
  /** 客户在入口上看到的名字。 */
  readonly name: string
  /** 放在设置里右边那一块，不占满整个面板。 */
  readonly inSettings?: boolean
  onRestart(): void
  onSupport(): void
  /** 充值这一块没起来，也要让客户付得了钱。 */
  onOpenWebsite?(): void
}

/** 这一块在这次打开时没起来：入口照旧在，点进来说清楚怎么办，不悄悄少一个。 */
export function FeatureUnavailable({ name, inSettings = false, onRestart, onSupport, onOpenWebsite }: FeatureUnavailableProps) {
  return (
    <div className={classNames('xm-page-error', inSettings && 'in-settings')}>
      <img src={emptyBird} alt="" />
      <h1>{/[A-Za-z]$/.test(name) ? `${name} ` : name}暂时打不开</h1>
      <p>{unavailableAdvice}</p>
      <div>
        <Button variant="primary" onClick={onRestart}><Icon name="refresh-cw" size={16} />重新打开星芒</Button>
        {onOpenWebsite && <Button onClick={onOpenWebsite}>去官网充值</Button>}
        <Button variant="quiet" onClick={onSupport}>联系客服</Button>
      </div>
    </div>
  )
}
