import { describe, expect, it } from 'vitest'
import { teamworkSamples } from '../../fixtures/teamwork'
import { buildGraphLayout, findFlights, type Box } from './graph-layout'
import { groupByStage } from './task-state'
import type { TeamworkTask } from './types'

const area = { width: 580, height: 742 }

function overlaps(first: Box, second: Box): boolean {
  return first.x < second.x + second.width && second.x < first.x + first.width && first.y < second.y + second.height && second.y < first.y + first.height
}

function makeTasks(counts: ReadonlyArray<number>): ReadonlyArray<TeamworkTask> {
  const [template] = teamworkSamples.planned.tasks
  if (!template) throw new Error('missing sample task')
  return counts.flatMap((count, stage) => Array.from({ length: count }, (_, index) => ({ ...template, id: `${stage}-${index}`, stage: stage + 1 })))
}

describe('teamwork graph layout', () => {
  it('puts the weekly report where the design has it', () => {
    const layout = buildGraphLayout(groupByStage(teamworkSamples.running.tasks), area)
    expect(layout.coordinator).toMatchObject({ x: 186, width: 208, height: 56 })
    expect(layout.tasks['orders']).toMatchObject({ x: 15, width: 176, height: 158 })
    expect(layout.tasks['report']).toMatchObject({ x: 150, width: 280 })
    expect(layout.result).toMatchObject({ x: 140, width: 300, height: 64 })
  })

  it.each([[[1]], [[8]], [[3, 1]], [[1, 1, 1, 1, 1, 1, 1, 1]], [[4, 3, 1]], [[2, 5, 1]]])('keeps every card inside the panel and apart from the others for %j', (counts) => {
    for (const width of [412, 580, 900]) {
      const tasks = makeTasks(counts)
      const layout = buildGraphLayout(groupByStage(tasks), { width, height: 400 })
      const boxes = [layout.coordinator, ...tasks.map(({ id }) => layout.tasks[id]), layout.result]
      boxes.forEach((box, index) => {
        if (!box) throw new Error('missing box')
        expect(box.x).toBeGreaterThanOrEqual(0)
        expect(box.x + box.width).toBeLessThanOrEqual(width)
        expect(box.y + box.height).toBeLessThanOrEqual(layout.height)
        for (const other of boxes.slice(index + 1)) if (other) expect(overlaps(box, other)).toBe(false)
      })
    }
  })

  it('lights a line only after the work before it is done', () => {
    const active = buildGraphLayout(groupByStage(teamworkSamples.interrupted.tasks), area).edges.filter((edge) => edge.active).map(({ id }) => id)
    expect(active).toEqual(['coordinator-orders', 'coordinator-reviews', 'coordinator-prices', 'orders-report'])
  })

  it('flies a plane when work is handed out, sent back, passed on, or delivered', () => {
    const { assigning, running, returned, handingOver, finished } = teamworkSamples
    expect(findFlights(assigning.tasks, groupByStage(running.tasks))).toEqual(['coordinator-orders', 'coordinator-prices'])
    expect(findFlights(running.tasks, groupByStage(returned.tasks))).toEqual(['coordinator-prices'])
    const reporting = handingOver.tasks.map((task) => task.id === 'report' ? { ...task, status: 'running' as const } : task)
    expect(findFlights(handingOver.tasks, groupByStage(reporting))).toEqual(['orders-report', 'reviews-report', 'prices-report'])
    expect(findFlights(reporting, groupByStage(finished.tasks))).toEqual(['report-result'])
  })

  it('does not replay flights when a finished teamwork is opened', () => {
    const { finished } = teamworkSamples
    expect(findFlights(finished.tasks, groupByStage(finished.tasks))).toEqual([])
    expect(findFlights([], groupByStage(finished.tasks))).toEqual([])
  })
})
