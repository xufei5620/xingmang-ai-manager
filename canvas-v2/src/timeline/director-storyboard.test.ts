import { describe, expect, it } from 'vitest'
import type { WorkflowFile } from '../model'
import { parseWorkflowFile, serializeWorkflow } from '../persistence/workflow-serializer'
import { videoRequestParameters } from '../lib/video-request-protocol'
import {
  DIRECTOR_SCRIPT_TEMPLATES,
  buildDirectorStoryboardPlan,
  formatStoryboardTimestamp,
} from './director-storyboard'

describe('buildDirectorStoryboardPlan (AI Director + Animatic + G1/G3)', () => {
  it('builds a grouped shot graph with start/end frame references and a free Animatic sequence from a one-sentence idea', () => {
    const plan = buildDirectorStoryboardPlan({
      idea: '雨夜里一只橘猫穿过霓虹老街。它躲在屋檐下甩干雨水。最后跑进亮灯的家门。',
      videoModel: 'minimax-h3-base',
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

    // Free Animatic timeline sequence matches every shot; only the three written sentences become subtitles.
    expect(plan.sequence.clips).toHaveLength(4)
    expect(plan.sequence.subtitles).toHaveLength(3)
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

  it('connects the previous keyframe as the start frame and this keyframe as the end frame', () => {
    const plan = buildDirectorStoryboardPlan({ idea: '', templateId: 'rainy-orange-cat', videoModel: 'minimax-h3-base' })
    const videos = plan.nodes.filter((node) => node.kind === 'video-generate')
    const frames = plan.nodes.filter((node) => node.kind === 'image-generate')
    videos.forEach((video, index) => {
      // The run engine and the preflight both take a video's pictures in connection order.
      const sources = plan.edges.filter((edge) => edge.target === video.id && edge.targetHandle === 'in:images').map((edge) => edge.source)
      expect(sources).toEqual(index === 0 ? [frames[0].id] : [frames[index - 1].id, frames[index].id])
    })
  })

  it('builds shots every template can run with the default video models', () => {
    for (const videoModel of ['minimax-h3-base', 'grok-imagine-video']) {
      for (const template of DIRECTOR_SCRIPT_TEMPLATES) {
        const plan = buildDirectorStoryboardPlan({ idea: '', templateId: template.id, videoModel })
        const videos = plan.nodes.filter((node) => node.kind === 'video-generate')
        expect(videos).toHaveLength(template.shots.length)
        for (const video of videos) {
          const imageCount = plan.edges.filter((edge) => edge.target === video.id && edge.targetHandle === 'in:images').length
          expect(() => videoRequestParameters({ model: videoModel, prompt: video.data.prompt, seconds: video.data.seconds, imageCount })).not.toThrow()
        }
        // The animatic slots keep the length the shots are generated at.
        expect(plan.sequence.clips.map((clip) => String(clip.durationSeconds))).toEqual(videos.map((video) => video.data.seconds))
      }
    }
    const grok = buildDirectorStoryboardPlan({ idea: '', templateId: 'rainy-orange-cat', videoModel: 'grok-imagine-video' })
    expect(grok.edges.filter((edge) => edge.id.includes('continuity'))).toHaveLength(0)
    const coffee = buildDirectorStoryboardPlan({ idea: '', templateId: 'artisan-coffee-ad', videoModel: 'grok-imagine-video' })
    expect(coffee.sequence.clips.map((clip) => clip.durationSeconds)).toEqual([4, 5, 4, 5])
  })

  it('keeps the filler for a short idea in the shot prompts only, never on screen as a subtitle', () => {
    const plan = buildDirectorStoryboardPlan({ idea: '纸船漂过晨雾里的小河。' })
    const shots = plan.nodes.filter((node) => node.kind === 'video-generate')
    expect(shots[1].data.prompt).toContain('近景刻画细节：纸船漂过晨雾里的小河')
    expect(plan.sequence.subtitles?.map((subtitle) => [subtitle.clipId, subtitle.text])).toEqual([[plan.sequence.clips[0].id, '纸船漂过晨雾里的小河']])
    expect(JSON.stringify(plan.sequence.subtitles)).not.toMatch(/近景刻画细节|情绪转折推进|温暖定格收尾/)
    const workflow: WorkflowFile = { schemaVersion: 2, name: plan.title, nodes: plan.nodes, edges: plan.edges, sequences: [plan.sequence] }
    expect(parseWorkflowFile(serializeWorkflow(workflow))?.sequences).toEqual([plan.sequence])
  })

  it('names the music slot as a silent placeholder, never as finished music', () => {
    const labels = [
      ...DIRECTOR_SCRIPT_TEMPLATES.map((template) => buildDirectorStoryboardPlan({ idea: '', templateId: template.id }).sequence.audioClips?.[0]?.label),
      buildDirectorStoryboardPlan({ idea: '一只纸船漂过晨雾里的小河' }).sequence.audioClips?.[0]?.label,
    ]
    expect(labels).toEqual([
      '配乐占位：雨夜钢琴轻吟（未选音频）',
      '配乐占位：慵懒爵士律动（未选音频）',
      '配乐占位：古筝箫声意境（未选音频）',
      '配乐占位：轻盈电影氛围（未选音频）',
    ])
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
