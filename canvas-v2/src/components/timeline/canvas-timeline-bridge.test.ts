import { describe, expect, it } from 'vitest'
import type { WorkflowNodeData } from '../../model'
import {
  buildTimelineClipFromPoolItem,
  collectDramaGateBlockFromNodes,
  collectSelectedTimelinePoolItems,
  projectNodesToTimelinePool,
  projectNodeTakesForSequence,
  type CanvasTimelineNodeLike,
} from './canvas-timeline-bridge'
import type { PersistedWorkflowSequence } from './timeline-dock-types'

const assetA = 'A'.repeat(43)
const assetB = 'B'.repeat(43)

function baseData(overrides: Partial<WorkflowNodeData> = {}): WorkflowNodeData {
  return {
    prompt: '日落海面航拍',
    model: 'grok-video',
    status: 'succeeded',
    ...overrides,
  }
}

describe('canvas timeline bridge projections', () => {
  it('projects eligible video/image/drama-shot nodes into pool items and filters selections', () => {
    const nodes: CanvasTimelineNodeLike[] = [
      {
        id: 'n-text',
        type: 'prompt',
        data: baseData({ prompt: '纯文本节点' }),
      },
      {
        id: 'n-video',
        type: 'video-generate',
        data: baseData({
          settings: { title: '开场海浪' },
          seconds: '6',
          result: { kind: 'video', assetId: assetA, localUrl: `xingmang-asset://video/${assetA}`, durationSeconds: 5.5 },
          candidates: [
            { candidateId: 'cand-1', attemptId: 'att-1', createdAt: '2026-12-11T10:00:00.000Z', asset: { kind: 'video', assetId: assetA, localUrl: `xingmang-asset://video/${assetA}`, durationSeconds: 5.5 } },
            { candidateId: 'cand-2', attemptId: 'att-2', createdAt: '2026-12-11T10:05:00.000Z', asset: { kind: 'video', assetId: assetB, localUrl: `xingmang-asset://video/${assetB}`, durationSeconds: 4.0 } },
          ],
          adoptedCandidateId: 'cand-1',
        }),
      },
      {
        id: 'n-shot',
        type: 'drama-shot',
        data: baseData({ prompt: '雨夜书店特写镜头' }),
      },
    ]

    const pool = projectNodesToTimelinePool(nodes)
    expect(pool).toHaveLength(2)
    expect(pool[0]).toMatchObject({
      nodeId: 'n-video',
      label: '开场海浪',
      mediaKind: 'video',
      assetId: assetA,
      durationSeconds: 5.5,
      takeCount: 2,
    })
    expect(pool[1]).toMatchObject({
      nodeId: 'n-shot',
      label: '雨夜书店特写镜头',
      mediaKind: 'image',
      durationSeconds: 3,
    })

    const selected = collectSelectedTimelinePoolItems(nodes, ['n-text', 'n-video'])
    expect(selected.map((item) => item.nodeId)).toEqual(['n-video'])

    const clip = buildTimelineClipFromPoolItem(pool[0], 2.5, 'clip-99', nodes[1])
    expect(clip).toMatchObject({
      id: 'clip-99',
      sourceNodeId: 'n-video',
      takeId: 'cand-1',
      assetId: assetA,
      startSeconds: 2.5,
      durationSeconds: 5.5,
      linkMode: 'slot-preserving',
    })

    const sequence: PersistedWorkflowSequence = {
      id: 'seq-1',
      name: '主序列',
      aspectRatio: '16:9',
      fps: 30,
      clips: [clip],
    }
    const takes = projectNodeTakesForSequence(sequence, nodes)
    expect(takes['clip-99']).toHaveLength(2)
    expect(takes['clip-99'][0]).toMatchObject({ takeId: 'cand-1', active: true })
    expect(takes['clip-99'][1]).toMatchObject({ takeId: 'cand-2', durationSeconds: 4 })
  })

  it('respects drama-gate G3 when unlocked drama character/scene/prop assets exist', () => {
    expect(collectDramaGateBlockFromNodes([])).toEqual({ blocked: false })

    const unlocked = collectDramaGateBlockFromNodes([
      { id: 'c1', type: 'drama-character', data: baseData({ settings: { name: '主角小橘', locked: false } }) },
    ])
    expect(unlocked.blocked).toBe(true)
    expect(unlocked.reason).toContain('主角小橘')

    const locked = collectDramaGateBlockFromNodes([
      { id: 'c1', type: 'drama-character', data: baseData({ settings: { name: '主角小橘', locked: true } }) },
    ])
    expect(locked).toEqual({ blocked: false })
  })
})
