import { describe, expect, it } from 'vitest'
import type { WorkflowFile } from '../model'
import { parseWorkflowFile, serializeWorkflow } from '../persistence/workflow-serializer'
import {
  DIRECTOR_SCRIPT_TEMPLATES,
  buildDirectorStoryboardPlan,
  formatStoryboardTimestamp,
} from './director-storyboard'

describe('buildDirectorStoryboardPlan (AI Director + Animatic + G1/G3)', () => {
  it('builds a grouped shot graph with start/end frame references and a free Animatic sequence from a one-sentence idea', () => {
    const plan = buildDirectorStoryboardPlan({
      idea: '雨夜里一只橘猫穿过霓虹老街。它躲在屋檐下甩干雨水。最后跑进亮灯的家门。',
      createdAt: new Date(2026, 11, 11, 18, 30, 5),
    })

    expect(plan.nodes.filter((node) => node.kind === 'group').length).toBeGreaterThanOrEqual(2)
    expect(plan.nodes.filter((node) => node.kind === 'drama-character')).toHaveLength(1)
    expect(plan.nodes.filter((node) => node.kind === 'drama-scene')).toHaveLength(1)
    expect(plan.nodes.filter((node) => node.kind === 'drama-shot')).toHaveLength(4)
    expect(plan.nodes.filter((node) => node.kind === 'image-generate')).toHaveLength(4)
    expect(plan.nodes.filter((node) => node.kind === 'video-generate')).toHaveLength(4)

    // Continuity edges link prior shot frames to subsequent video nodes.
    const continuityEdges = plan.edges.filter((edge) => edge.id.includes('continuity'))
    expect(continuityEdges).toHaveLength(3)

    // Free Animatic timeline sequence matches every shot and includes subtitles + BGM.
    expect(plan.sequence.clips).toHaveLength(4)
    expect(plan.sequence.subtitles).toHaveLength(4)
    expect(plan.sequence.audioClips).toHaveLength(1)
    expect(plan.sequence.clips.every((clip) => clip.sourceNodeId && clip.takeId === 'animatic')).toBe(true)

    // G3 drama-gate: newly created look-lock assets start unsealed, blocking downstream paid shots until confirmed.
    expect(plan.preflightSummary.requiresDramaSeal).toBe(true)
    expect(plan.preflightSummary.dramaBlockedNodeIds.length).toBeGreaterThan(0)
    expect(plan.preflightSummary.paidNodeIds).toHaveLength(8)
    expect(plan.preflightSummary.imageNodeCount).toBe(4)
    expect(plan.preflightSummary.videoNodeCount).toBe(4)
    expect(plan.preflightSummary.createdAtLabel).toBe(formatStoryboardTimestamp(new Date(2026, 11, 11, 18, 30, 5)))
    expect(plan.preflightSummary.createdAtLabel).toMatch(/2026\/12\/11\s+18:30:05/)
  })

  it('clears G3 drama blocks when preSealed is explicitly set and round-trips cleanly through workflow persistence', () => {
    const template = DIRECTOR_SCRIPT_TEMPLATES[2]
    const plan = buildDirectorStoryboardPlan({
      idea: '',
      templateId: template.id,
      preSealed: true,
    })

    expect(plan.title).toBe(template.title)
    expect(plan.sequence.aspectRatio).toBe('9:16')
    expect(plan.sequence.subtitles?.[0].position).toBe('center')
    expect(plan.preflightSummary.requiresDramaSeal).toBe(false)
    expect(plan.preflightSummary.dramaBlockedNodeIds).toEqual([])

    const workflow: WorkflowFile = {
      schemaVersion: 2,
      name: plan.title,
      nodes: plan.nodes,
      edges: plan.edges,
      sequences: [plan.sequence],
      activeSequenceId: plan.sequence.id,
    }
    const serialized = serializeWorkflow(workflow)
    const parsed = parseWorkflowFile(serialized)
    expect(parsed).not.toBeNull()
    expect(parsed?.nodes).toHaveLength(plan.nodes.length)
    expect(parsed?.sequences).toEqual([plan.sequence])
    expect(parsed?.activeSequenceId).toBe(plan.sequence.id)
  })

  it('avoids node ID collisions when appending into an existing canvas workflow', () => {
    const first = buildDirectorStoryboardPlan({ idea: '第一段故事', templateId: 'rainy-orange-cat' })
    const second = buildDirectorStoryboardPlan({
      idea: '第二段故事',
      templateId: 'artisan-coffee-ad',
      existingNodeIds: first.nodes.map((node) => node.id),
    })
    const firstIds = new Set(first.nodes.map((node) => node.id))
    for (const node of second.nodes) {
      expect(firstIds.has(node.id), node.id).toBe(false)
    }
  })
})
