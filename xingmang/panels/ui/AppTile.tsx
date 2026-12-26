import { Icon, type IconName } from './Icon'

interface AppTileProps {
  icon: IconName
  background: string
  /** 图标的颜色，不给是白色。底色浅的要给深色，不然看不清。 */
  color?: string
  size: number
}

export function AppTile({ icon, background, color, size }: AppTileProps) {
  return (
    <span className="xm-app-tile" style={{ width: size, height: size, borderRadius: size * .3, background, color }}>
      <Icon name={icon} size={size * .55} />
    </span>
  )
}
