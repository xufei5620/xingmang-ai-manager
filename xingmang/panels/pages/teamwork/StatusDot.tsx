import { Icon, type IconName } from '../../ui/Icon'

export type DotTone = 'waiting' | 'running' | 'attention' | 'question' | 'error' | 'done'

const icons: Partial<Record<DotTone, IconName>> = { running: 'loader-circle', attention: 'hand', error: 'triangle-alert', done: 'check' }

/** 圆点：做完打勾，等客户是一只手，提问是问号，没轮到写第几个。 */
export function StatusDot({ tone, number, size }: { tone: DotTone; number?: number; size: number }) {
  const icon = icons[tone]
  return (
    <span className={`teamwork-dot ${tone}`} style={{ width: size, height: size }} aria-hidden="true">
      {icon ? <Icon name={icon} size={size * (tone === 'running' ? .66 : .6)} /> : tone === 'question' ? '?' : number}
    </span>
  )
}
