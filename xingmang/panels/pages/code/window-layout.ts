export type Box = {
  left: number
  top: number
  width: number
  height: number
}

export interface WindowLayoutInput {
  /** 能摆窗口的那一块，不含四周留白。 */
  width: number
  height: number
  /** 按先后排，第一个是主窗口。 */
  windowIds: ReadonlyArray<string>
  maximizedId?: string
  panel?: { full: boolean; width?: number }
}

export interface WindowLayout {
  /** 摆出来的，按位置先后。 */
  visibleIds: ReadonlyArray<string>
  /** 放不下，缩成底下一条的。 */
  foldedIds: ReadonlyArray<string>
  boxes: Readonly<Record<string, Box>>
  /** 窗口那一块的宽，没有窗口时提示画在这里。 */
  windowArea: Box
  panel?: Box
  /** 右边那一块盖满了，窗口都不画。 */
  panelCovers: boolean
  divider?: Box
}

const gap = 10
const foldedHeight = 40
const foldedStrip = 50
const minimumWindows = 400
const minimumPanel = 360
const usualPanel = 430
/** 比这窄就只排一列。 */
const twoColumns = 780
/** 比这矮就只排一行，不然输入框占掉大半格，看不见内容。 */
const twoRows = 500

/** 拖分隔条时，右边那一块最宽、最窄到哪。 */
export function clampPanelWidth(width: number, areaWidth: number): number {
  return Math.round(Math.min(areaWidth - gap - minimumWindows, Math.max(minimumPanel, width)))
}

/** 一屏能摆几个窗口。 */
export function countVisibleSlots(width: number, height: number): number {
  return (width >= twoColumns ? 2 : 1) * (height >= twoRows ? 2 : 1)
}

function placeWindows(count: number, width: number, height: number): Box[] {
  const halfWidth = (width - gap) / 2
  const halfHeight = (height - gap) / 2
  if (count === 1) return [{ left: 0, top: 0, width, height }]
  if (width < twoColumns) return [0, 1].slice(0, count).map((row) => ({ left: 0, top: row * (halfHeight + gap), width, height: halfHeight }))
  if (count === 2) return [0, 1].map((column) => ({ left: column * (halfWidth + gap), top: 0, width: halfWidth, height }))
  const right = halfWidth + gap
  if (count === 3) {
    return [
      { left: 0, top: 0, width: halfWidth, height },
      { left: right, top: 0, width: halfWidth, height: halfHeight },
      { left: right, top: halfHeight + gap, width: halfWidth, height: halfHeight },
    ]
  }
  return [0, 1, 2, 3].map((index) => ({ left: index % 2 * right, top: index > 1 ? halfHeight + gap : 0, width: halfWidth, height: halfHeight }))
}

/** 一个占满，两个对半，三个左边一大右边两小，四个四等分；多出来的缩成底下一条。 */
export function layoutWindows({ width, height, windowIds, maximizedId, panel }: WindowLayoutInput): WindowLayout {
  const panelCovers = Boolean(panel && (panel.full || width < minimumPanel + gap + minimumWindows))
  const panelWidth = panel && !panelCovers ? clampPanelWidth(panel.width ?? usualPanel, width) : width
  const windowWidth = panel && !panelCovers ? width - panelWidth - gap : width
  const maximized = maximizedId !== undefined && windowIds.includes(maximizedId) ? maximizedId : undefined
  const visibleIds = maximized ? [maximized] : windowIds.slice(0, countVisibleSlots(windowWidth, height))
  const foldedIds = windowIds.filter((id) => !visibleIds.includes(id))
  const windowHeight = height - (foldedIds.length > 0 ? foldedStrip : 0)
  const boxes: Record<string, Box> = {}
  placeWindows(visibleIds.length, windowWidth, windowHeight).slice(0, visibleIds.length).forEach((box, index) => { boxes[visibleIds[index]] = box })
  const foldedWidth = Math.min(170, (windowWidth - (foldedIds.length - 1) * 8) / foldedIds.length)
  foldedIds.forEach((id, index) => { boxes[id] = { left: index * (foldedWidth + 8), top: height - foldedHeight, width: foldedWidth, height: foldedHeight } })
  return {
    visibleIds,
    foldedIds,
    boxes,
    windowArea: { left: 0, top: 0, width: windowWidth, height: windowHeight },
    panel: panel && { left: panelCovers ? 0 : windowWidth + gap, top: 0, width: panelWidth, height },
    panelCovers,
    divider: panel && !panelCovers ? { left: windowWidth, top: 0, width: gap, height } : undefined,
  }
}
