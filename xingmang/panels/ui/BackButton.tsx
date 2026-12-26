import { Icon } from './Icon'

export interface BackTarget {
  /** 回到哪一页，例如“应用中心”。 */
  label: string
  /** 快捷键怎么写，Mac 和别的系统不一样。 */
  shortcut?: string
  onBack(): void
}

export function BackButton({ label, shortcut, onBack }: BackTarget) {
  const spoken = `返回${/^[A-Z]/.test(label) ? ' ' : ''}${label}`
  return (
    <button type="button" className="xm-back" title={shortcut ? `${spoken}  ${shortcut}` : spoken} aria-label={spoken} onClick={onBack}>
      <Icon name="chevron-left" size={17} /><span>{label}</span>
    </button>
  )
}
