import type { InstallView } from './types'

/** calm 是正在装，upset 是出错时缩下去一截，cheer 是装好了一起跳一下再走。 */
export type BirdMood = 'calm' | 'upset' | 'cheer'

export interface BirdPose {
  /** 眼睛往哪看，-1 到 1。 */
  x: number
  y: number
  lean: number
  /** 往下藏了多少像素。 */
  offset: number
}

interface Point {
  x: number
  y: number
}

const hiddenOffset = 88

export function hiddenBird(): BirdPose {
  return { x: 0, y: 0, lean: 0, offset: hiddenOffset }
}

export function resolveBirdMood(view: InstallView): BirdMood {
  if (view.status === 'ready') return 'cheer'
  return view.status === 'failed' ? 'upset' : 'calm'
}

export function resolveBirdOffset(visible: boolean, mood: BirdMood): number {
  if (!visible) return hiddenOffset
  return mood === 'upset' ? 16 : 0
}

export function aimBird(bird: Point, target: Point, mood: BirdMood): Omit<BirdPose, 'offset'> {
  const horizontal = target.x - bird.x
  const vertical = target.y - bird.y
  const distance = Math.hypot(horizontal, vertical) || 1
  const strength = Math.min(1, distance / 200)
  const x = horizontal / distance * strength
  return { x, y: mood === 'upset' ? 0.7 : vertical / distance * strength, lean: x * 0.7 }
}

function approach(from: number, to: number, factor: number): number {
  return from + (to - from) * factor
}

export function advanceBird(pose: BirdPose, aim: BirdPose, visible: boolean, still: boolean): BirdPose {
  const look = still ? 1 : 0.12
  return {
    x: approach(pose.x, aim.x, look),
    y: approach(pose.y, aim.y, look),
    lean: approach(pose.lean, aim.lean, look),
    offset: approach(pose.offset, aim.offset, still ? 1 : visible ? 0.1 : 0.16),
  }
}

export function jumpHeight(mood: BirdMood, seconds: number, index: number): number {
  return mood === 'cheer' && seconds < 1.1 ? Math.abs(Math.sin((seconds * 1.8 - index * 0.1) * Math.PI)) * 16 : 0
}
