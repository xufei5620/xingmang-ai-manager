import { SkillTile } from '../../ui/SkillTile'
import type { ExtensionArt } from './types'

export function ExtensionArtwork({ art, size = 46 }: { art: ExtensionArt; size?: number }) {
  if (art.kind === 'icon') return <SkillTile icon={art.icon} color={art.color} background={art.background} size={size} />
  if (!art.framed) return <img className="plugins-logo" src={art.url} alt="" style={{ width: size, height: size, borderRadius: size * .27 }} />
  return (
    <span className="plugins-logo framed" style={{ width: size, height: size, borderRadius: size * .28 }}>
      <img src={art.url} alt="" style={{ width: size * .56, height: size * .56 }} />
    </span>
  )
}
