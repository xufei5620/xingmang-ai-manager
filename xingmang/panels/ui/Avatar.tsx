interface AvatarProps {
  name: string
  size: number
  imageUrl?: string
}

const fontSizes = [14, 16, 20, 24, 36, 58] as const

function nearestFontSize(size: number): number {
  const target = size * .4
  return fontSizes.reduce<number>((best, candidate) => Math.abs(candidate - target) < Math.abs(best - target) ? candidate : best, fontSizes[0])
}

export function Avatar({ name, size, imageUrl }: AvatarProps) {
  if (imageUrl) return <img className="xm-avatar" src={imageUrl} width={size} height={size} alt="" />
  const initial = [...name][0]?.toUpperCase() ?? ''
  return <span className="xm-avatar" style={{ width: size, height: size, fontSize: nearestFontSize(size) }}>{initial}</span>
}
