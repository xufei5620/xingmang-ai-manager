import { describe, expect, it } from 'vitest'
import { v2EquivalentCapabilities } from '../host-capabilities'
import { fullCanvasCapabilityProfile } from '../host-capabilities.test-fixture'
import type { PersistedWorkflowSequence, WorkflowFile } from '../model'
import {
  maximumSequenceAudioClips,
  maximumSequenceClips,
  maximumSequenceSubtitles,
  maximumWorkflowSequences,
  parsePersistedWorkflowSequences,
} from './timeline-schema'
import { parseWorkflowFile, parseWorkflowFileDetailed, serializeWorkflow } from './workflow-serializer'

const validVideoAssetId = 'V'.repeat(43)
const validAudioAssetId = 'A'.repeat(43)
const validExportAssetId = 'E'.repeat(43)

function sampleSequence(overrides: Partial<PersistedWorkflowSequence> = {}): PersistedWorkflowSequence {
  return {
    id: 'seq-main',
    name: '主成片 (16:9)',
    aspectRatio: '16:9',
    fps: 24,
    clips: [
      {
        id: 'clip-1',
        sourceNodeId: 'video-node-1',
        takeId: 'take-2',
        assetId: validVideoAssetId,
        mediaKind: 'video',
        label: '镜头 1 · 雨夜橘猫',
        startSeconds: 0,
        durationSeconds: 5,
        sourceDurationSeconds: 6,
        trimInSeconds: 0.5,
        trimOutSeconds: 5.5,
        linkMode: 'slot-preserving',
        gain: 1,
        muted: false,
        borrowed: true,
        requestId: 'req-video-001',
        unconfirmed: false,
        unrecorded: false,
        transitionOut: { kind: 'dissolve', durationSeconds: 0.4 },
      },
    ],
    subtitles: [
      {
        id: 'sub-1',
        clipId: 'clip-1',
        text: '雨落下来的时候，整条街只剩暖黄的灯还在等它。',
        startSeconds: 0,
        durationSeconds: 5,
        position: 'bottom',
        size: 'md',
      },
    ],
    audioClips: [
      {
        id: 'aud-1',
        track: 'a2-music',
        assetId: validAudioAssetId,
        label: '雨夜钢琴',
        startSeconds: 0,
        durationSeconds: 5,
        trimInSeconds: 0,
        gain: 0.7,
        muted: false,
        fadeOutSeconds: 1.5,
      },
    ],
    exportedAssetId: validExportAssetId,
    ...overrides,
  }
}

function sampleWorkflow(overrides: Partial<WorkflowFile> = {}): WorkflowFile {
  return {
    schemaVersion: 2,
    name: '统一工坊工程',
    nodes: [
      {
        id: 'video-node-1',
        kind: 'video-generate',
        definitionVersion: 1,
        position: { x: 100, y: 120 },
        data: { prompt: '橘猫走过雨街', model: 'grok-imagine-video', seconds: '5', status: 'idle' },
      },
    ],
    edges: [],
    ...overrides,
  }
}

describe('timeline schema persistence (Contract 1)', () => {
  it('opens legacy v2 workflows without sequences completely unchanged', () => {
    const legacy = sampleWorkflow()
    const serialized = serializeWorkflow(legacy)
    const wire = JSON.parse(serialized) as Record<string, unknown>
    expect(wire).not.toHaveProperty('sequences')
    expect(wire).not.toHaveProperty('activeSequenceId')

    const parsed = parseWorkflowFileDetailed(serialized)
    expect(parsed?.warnings).toEqual([])
    expect(parsed?.workflow.sequences).toBeUndefined()
    expect(parsed?.workflow.activeSequenceId).toBeUndefined()
  })

  it('round-trips full sequences, clips, subtitles, audio clips, and activeSequenceId', () => {
    const seqMain = sampleSequence()
    const seqShort = sampleSequence({
      id: 'seq-short',
      name: '短视频预告 (9:16)',
      aspectRatio: '9:16',
      fps: 30,
      exportedAssetId: undefined,
    })
    const workflow = sampleWorkflow({
      sequences: [seqMain, seqShort],
      activeSequenceId: 'seq-short',
    })

    const serialized = serializeWorkflow(workflow, fullCanvasCapabilityProfile.project)
    const parsed = parseWorkflowFile(serialized)
    expect(parsed?.activeSequenceId).toBe('seq-short')
    expect(parsed?.sequences).toEqual([seqMain, seqShort])
    expect(serializeWorkflow(parsed!, fullCanvasCapabilityProfile.project)).toBe(serialized)
  })

  it('omits sequences when saving to a legacy v2 host store so older desktops never reject saves', () => {
    const workflow = sampleWorkflow({
      sequences: [sampleSequence()],
      activeSequenceId: 'seq-main',
    })
    const v2Saved = JSON.parse(serializeWorkflow(workflow, v2EquivalentCapabilities.project)) as Record<string, unknown>
    expect(v2Saved).not.toHaveProperty('sequences')
    expect(v2Saved).not.toHaveProperty('activeSequenceId')
  })

  it('rejects unknown keys, credential-like keys, absolute paths in IDs, bad assetIds, and out-of-range numbers', () => {
    expect(parsePersistedWorkflowSequences(undefined, 'seq-main')).toBeNull()
    expect(parsePersistedWorkflowSequences([sampleSequence()], 'missing-seq')).toBeNull()
    expect(parsePersistedWorkflowSequences([sampleSequence(), sampleSequence()], 'seq-main')).toBeNull()

    const withExtraKey = { ...sampleSequence(), apiKey: 'sk-leak' }
    expect(parsePersistedWorkflowSequences([withExtraKey], 'seq-main')).toBeNull()

    const withPathId = sampleSequence({ id: 'C:\\Windows\\system32' })
    expect(parsePersistedWorkflowSequences([withPathId], withPathId.id)).toBeNull()

    const withBadAssetId = sampleSequence({
      clips: [{ ...sampleSequence().clips[0], assetId: 'short-id' }],
    })
    expect(parsePersistedWorkflowSequences([withBadAssetId], 'seq-main')).toBeNull()

    const withZeroDuration = sampleSequence({
      clips: [{ ...sampleSequence().clips[0], durationSeconds: 0 }],
    })
    expect(parsePersistedWorkflowSequences([withZeroDuration], 'seq-main')).toBeNull()

    const withBadFps = sampleSequence({ fps: 120 })
    expect(parsePersistedWorkflowSequences([withBadFps], 'seq-main')).toBeNull()

    const withBadTransition = sampleSequence({
      clips: [{ ...sampleSequence().clips[0], transitionOut: { kind: 'dissolve', durationSeconds: 8 } }],
    })
    expect(parsePersistedWorkflowSequences([withBadTransition], 'seq-main')).toBeNull()

    const withBadGain = sampleSequence({
      audioClips: [{ ...sampleSequence().audioClips![0], gain: 3 }],
    })
    expect(parsePersistedWorkflowSequences([withBadGain], 'seq-main')).toBeNull()

    const withBadFade = sampleSequence({
      audioClips: [{ ...sampleSequence().audioClips![0], fadeOutSeconds: 12 }],
    })
    expect(parsePersistedWorkflowSequences([withBadFade], 'seq-main')).toBeNull()
  })

  it('enforces maximum collection bounds for sequences, clips, subtitles, and audio clips', () => {
    const tooManySeqs = Array.from({ length: maximumWorkflowSequences + 1 }, (_, i) => sampleSequence({ id: `seq-${i}` }))
    expect(parsePersistedWorkflowSequences(tooManySeqs, 'seq-0')).toBeNull()

    const tooManyClips = Array.from({ length: maximumSequenceClips + 1 }, (_, i) => ({
      ...sampleSequence().clips[0],
      id: `clip-${i}`,
    }))
    expect(parsePersistedWorkflowSequences([sampleSequence({ clips: tooManyClips })], 'seq-main')).toBeNull()

    const tooManySubs = Array.from({ length: maximumSequenceSubtitles + 1 }, (_, i) => ({
      id: `sub-${i}`,
      text: '字幕',
      startSeconds: i,
      durationSeconds: 1,
    }))
    expect(parsePersistedWorkflowSequences([sampleSequence({ subtitles: tooManySubs })], 'seq-main')).toBeNull()

    const tooManyAudio = Array.from({ length: maximumSequenceAudioClips + 1 }, (_, i) => ({
      ...sampleSequence().audioClips![0],
      id: `aud-${i}`,
    }))
    expect(parsePersistedWorkflowSequences([sampleSequence({ audioClips: tooManyAudio })], 'seq-main')).toBeNull()
  })
})
