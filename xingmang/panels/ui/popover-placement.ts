export interface PopoverPlacement {
  left: number
  top?: number
  bottom?: number
}

interface PlacementInput {
  root: { width: number; height: number }
  anchor: { left: number; top: number; bottom: number }
  boundaryRight?: number
  size: { width: number; height: number }
}

const gap = 10
const edge = 12
// 主面板距窗口顶边 8，拖动条和页面标题高 56。左下角的固定菜单也得给它们让位。
const titleBarBottom = 64

export function popoverMaxHeight({ top = 0, bottom }: PopoverPlacement): string {
  const reserved = bottom === undefined ? top + edge : titleBarBottom + bottom
  return `calc(100% - ${reserved}px)`
}

/** 平时往下开。下面放不下、上面更宽敞，才往上开。 */
export function placePopover({ root, anchor, boundaryRight, size }: PlacementInput): PopoverPlacement {
  const right = Math.min(boundaryRight ?? root.width - edge, root.width - edge)
  const left = Math.max(edge, Math.min(anchor.left - 4, right - size.width))
  const top = Math.max(titleBarBottom, anchor.bottom + gap)
  const bottom = Math.max(edge, root.height - anchor.top + 8)
  const below = root.height - edge - top
  const above = root.height - titleBarBottom - bottom
  if (size.height > below && above > below) return { left, bottom }
  return { left, top }
}
