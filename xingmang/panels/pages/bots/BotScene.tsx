import type { CompanionAvatar } from '../../../core/companion-contract'
import branch from '../../assets/bots/yz_branch.webp'
import { classNames } from '../../ui/class-names'
import { birdImages } from './bird-images'
import type { BirdPose, BotTone } from './bot-state'

export interface PerchedBird {
  readonly id: string
  readonly avatar: CompanionAvatar
  readonly pose: BirdPose
  readonly name: string
  readonly tone: BotTone
  readonly statusLabel: string
  readonly isNew?: boolean
  onOpen?(): void
}

interface BotSceneProps {
  birds: ReadonlyArray<PerchedBird>
  /** 主面板 1164 宽时的高度、树枝离顶上多远、鸟放大多少；别的宽度等比缩小。 */
  height: number
  branchTop: number
  birdScale: number | ((avatar: CompanionAvatar) => number)
  showNames?: boolean
}

function relative(pixels: number): string {
  return `calc(var(--bots-branch) * ${pixels} / 1116)`
}

/** Bot 都站在同一根树枝上，在干活的那只飞着。 */
export function BotScene({ birds, height, branchTop, birdScale, showNames }: BotSceneProps) {
  const scaleFor = (avatar: CompanionAvatar) => typeof birdScale === 'number' ? birdScale : birdScale(avatar)
  // 总览的树枝和鸟随窗口等比缩小，顶部按钮和飞起距离却是固定的。
  const tallestFlight = Math.max(0, ...birds.filter((bird) => bird.pose === 'fly').map(({ avatar }) => Math.round(birdImages[avatar].fly.height * scaleFor(avatar))))
  const clearance = showNames && tallestFlight ? relative(branchTop + 4 - tallestFlight) : undefined
  return (
    <div className="bots-scene-stage" style={{ height: relative(height), '--bots-flight-top': clearance }}>
      <img className="bots-branch" src={branch} alt="" draggable={false} style={{ bottom: relative(height - branchTop - 63) }} />
      {birds.map(({ id, avatar, pose, name, tone, statusLabel, isNew, onOpen }, index) => {
        const image = birdImages[avatar][pose]
        const scale = scaleFor(avatar)
        const left = `${(index + .5) / birds.length * 100}%`
        const bird = <img className={classNames('bots-bird', pose)} src={image.url} alt="" draggable={false} style={{ width: relative(Math.round(image.width * scale)), height: relative(Math.round(image.height * scale)) }} />
        const style = { left, bottom: relative(height - branchTop - 4), '--bots-delay': `${index * .4}s` }
        const className = classNames('bots-perch', pose, isNew && 'arriving')
        return (
          <div key={id}>
            {onOpen
              ? <button type="button" className={className} style={style} tabIndex={showNames ? -1 : 0} aria-hidden={showNames} aria-label={`${name}，${statusLabel}`} onClick={onOpen}>{bird}</button>
              : <span className={className} style={style}>{bird}</span>}
            {showNames && (
              <button type="button" className="bots-perch-name" style={{ left, top: relative(branchTop + 38) }} aria-label={`${name}，${statusLabel}`} onClick={onOpen}>
                <b>{name}</b>
                {tone === 'running' && <span>{statusLabel}</span>}
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}
