import { Icon, type IconName } from './Icon'

export function AppTile({ icon, background, size }: { icon: IconName; background: string; size: number }) {
  return (
    <span className="xm-app-tile" style={{ width: size, height: size, borderRadius: size * .3, background }}>
      <Icon name={icon} size={size * .55} />
    </span>
  )
}
