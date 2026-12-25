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

/** 平时往下开。下面放不下、上面更宽敞，才往上开。 */
export function placePopover({ root, anchor, boundaryRight, size }: PlacementInput): PopoverPlacement {
  const right = Math.min(boundaryRight ?? root.width - edge, root.width - edge)
  const left = Math.max(edge, Math.min(anchor.left - 4, right - size.width))
  const below = root.height - edge - (anchor.bottom + gap)
  const above = anchor.top - 8 - edge
  if (size.height > below && above > below) return { left, bottom: root.height - anchor.top + 8 }
  return { left, top: anchor.bottom + gap }
}
