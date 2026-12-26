import type { TeamworkTask } from './types'

export interface Box {
  x: number
  y: number
  width: number
  height: number
}

export interface GraphEdge {
  id: string
  path: string
  active: boolean
}

export interface GraphLayout {
  coordinator: Box
  tasks: Readonly<Record<string, Box>>
  result: Box
  edges: ReadonlyArray<GraphEdge>
  height: number
}

const maximumPerRow = 3
const cardWidths = [280, 240, 176] as const
const sideMargin = 15
const coordinatorSize = { width: 208, height: 56 }
const resultSize = { width: 300, height: 64 }

function drawEdge(from: Box, to: Box): string {
  const startX = from.x + from.width / 2
  const startY = from.y + from.height
  const endX = to.x + to.width / 2
  const bend = (to.y - startY) * .62
  return `M${startX} ${startY}C${startX} ${startY + bend} ${endX} ${to.y - bend} ${endX} ${to.y}`
}

function splitRows<TItem>(items: ReadonlyArray<TItem>): ReadonlyArray<ReadonlyArray<TItem>> {
  return Array.from({ length: Math.ceil(items.length / maximumPerRow) }, (_, index) => items.slice(index * maximumPerRow, (index + 1) * maximumPerRow))
}

function placeRow(count: number, available: number): { left: number; width: number; gap: number } {
  const gap = count > 2 ? 11 : 20
  const width = Math.min(cardWidths[count - 1] ?? cardWidths[2], (available - gap * (count - 1)) / count)
  return { left: (available - width * count - gap * (count - 1)) / 2, width, gap }
}

/** 主 AI 在上，任务一步一排在中间，成果在下。一步超过三项就折成几排，高度不够时上下留白收紧，再放不下就滚动。 */
export function buildGraphLayout(stages: ReadonlyArray<ReadonlyArray<TeamworkTask>>, area: { width: number; height: number }): GraphLayout {
  const compact = stages.length > 2 || stages.some((stage) => stage.length > maximumPerRow)
  const cardHeight = compact ? 146 : 158
  const gap = compact ? 36 : 66
  const rowGap = 14
  const rows = stages.map(splitRows)
  const stageHeights = rows.map((stage) => stage.length * cardHeight + (stage.length - 1) * rowGap)
  const total = coordinatorSize.height + gap + stageHeights.reduce((sum, height) => sum + height + gap, 0) + resultSize.height
  let y = Math.max(16, (area.height - 12 - total) / 2 - 6)
  const coordinator: Box = { x: area.width / 2 - coordinatorSize.width / 2, y, ...coordinatorSize }
  const tasks: Record<string, Box> = {}
  y += coordinatorSize.height + gap
  rows.forEach((stage, stageIndex) => {
    stage.forEach((row, rowIndex) => {
      const { left, width, gap: columnGap } = placeRow(row.length, area.width - sideMargin * 2)
      row.forEach((task, index) => {
        tasks[task.id] = { x: sideMargin + left + index * (width + columnGap), y: y + rowIndex * (cardHeight + rowGap), width, height: cardHeight }
      })
    })
    y += (stageHeights[stageIndex] ?? 0) + gap
  })
  const resultWidth = Math.min(resultSize.width, area.width - sideMargin * 2)
  const result: Box = { x: area.width / 2 - resultWidth / 2, y, width: resultWidth, height: resultSize.height }

  const edges: GraphEdge[] = []
  function connect(fromId: string, from: Box | undefined, toId: string, to: Box | undefined, active: boolean) {
    if (from && to) edges.push({ id: `${fromId}-${toId}`, path: drawEdge(from, to), active })
  }
  for (const task of stages[0] ?? []) connect('coordinator', coordinator, task.id, tasks[task.id], task.status !== 'waiting')
  stages.forEach((stage, index) => {
    for (const task of stage) {
      const next = stages[index + 1]
      const done = task.status === 'completed'
      if (!next) connect(task.id, tasks[task.id], 'result', result, done)
      for (const later of next ?? []) connect(task.id, tasks[task.id], later.id, tasks[later.id], done)
    }
  })
  return { coordinator, tasks, result, edges, height: y + resultSize.height + 16 }
}

/** 哪几条线上要飞一只纸飞机：刚派出去、刚退回、刚交给下一步。打开页面时已经是这样的不补飞。 */
export function findFlights(previous: ReadonlyArray<TeamworkTask>, stages: ReadonlyArray<ReadonlyArray<TeamworkTask>>): ReadonlyArray<string> {
  const before = new Map(previous.map(({ id, status }) => [id, status]))
  return stages.flatMap((stage, index) => stage.flatMap((task) => {
    const last = before.get(task.id)
    if (last === undefined || last === task.status) return []
    const started = last === 'waiting' && task.status === 'running'
    if (index === 0 && (started || task.status === 'reworking')) return [`coordinator-${task.id}`]
    if (started) return (stages[index - 1] ?? []).map(({ id }) => `${id}-${task.id}`)
    if (task.status === 'completed' && index === stages.length - 1) return [`${task.id}-result`]
    return []
  }))
}
