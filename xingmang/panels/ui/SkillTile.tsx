import { Icon, type IconName } from './Icon'

interface SkillTileProps {
  icon: IconName
  color: string
  background: string
  size?: number
}

/** 技能图标：浅底深字，深色界面里自动反过来。 */
export function SkillTile({ icon, color, background, size = 46 }: SkillTileProps) {
  return (
    <span className="xm-skill-tile" style={{ width: size, height: size, borderRadius: size * .28, '--tile-background': background, '--tile-color': color }}>
      <Icon name={icon} size={size * .48} />
    </span>
  )
}
