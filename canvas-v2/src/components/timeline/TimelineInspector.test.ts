import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { AiDirectorBar, aiDirectorScriptTemplates } from './AiDirectorBar'
import { clampScrubValue, computeScrubDelta, TimelineInspector } from './TimelineInspector'
import type { PersistedWorkflowSequence, TimelineTakeOption } from './timeline-dock-types'

const assetA = 'A'.repeat(43)

function fixtureSequence(): PersistedWorkflowSequence {
  return {
    id: 'seq-1',
    name: '测试序列',
    aspectRatio: '9:16',
    fps: 25,
    clips: [
      {
        id: 'clip-1',
        sourceNodeId: 'node-1',
        takeId: 'take-1',
        assetId: assetA,
        mediaKind: 'video',
        label: '开场远景',
        startSeconds: 0,
        durationSeconds: 5,
        trimInSeconds: 0.5,
        trimOutSeconds: 5.5,
        linkMode: 'slot-preserving',
        gain: 0.8,
        borrowed: true,
        unconfirmed: true,
        transitionOut: { kind: 'fade-black', durationSeconds: 0.6 },
      },
    ],
    subtitles: [
      {
        id: 'sub-1',
        text: '这一帧定格在黄昏',
        startSeconds: 1,
        durationSeconds: 2.5,
        position: 'top',
        size: 'lg',
      },
    ],
    audioClips: [
      {
        id: 'aud-1',
        track: 'a2-music',
        label: '日落原声配乐',
        startSeconds: 0,
        durationSeconds: 5,
        gain: 0.45,
        fadeOutSeconds: 1.5,
      },
    ],
  }
}

const takesByClip: Readonly<Record<string, readonly TimelineTakeOption[]>> = {
  'clip-1': [
    { takeId: 'take-1', label: 'Take 1', durationSeconds: 5, active: true },
    { takeId: 'take-2', label: 'Take 2', durationSeconds: 6 },
  ],
}

describe('TimelineInspector and ScrubbableNumberField', () => {
  it('computes scrubbed values with Shift precision and Alt acceleration within bounds', () => {
    expect(computeScrubDelta(40, 0.1, false, false)).toBeCloseTo(1.0, 4)
    expect(computeScrubDelta(40, 0.1, true, false)).toBeCloseTo(0.1, 4)
    expect(computeScrubDelta(40, 0.1, false, true)).toBeCloseTo(5.0, 4)
    expect(clampScrubValue(-5, 0, 100, 2)).toBe(0)
    expect(clampScrubValue(120, 0, 100, 2)).toBe(100)
    expect(clampScrubValue(12.346, 0, 100, 2)).toBe(12.35)
  })

  it('renders clip, subtitle, audio and global sequence inspector modes accurately', () => {
    const seq = fixtureSequence()

    const clipHtml = renderToStaticMarkup(createElement(TimelineInspector, {
      sequence: seq,
      selection: { kind: 'clip', id: 'clip-1' },
      takesByClipId: takesByClip,
      onLocateNode: vi.fn(),
      onDeleteClip: vi.fn(),
    }))
    expect(clipHtml).toContain('片段属性')
    expect(clipHtml).toContain('定位画布源节点')
    expect(clipHtml).toContain('复用豁免计费')
    expect(clipHtml).toContain('保留原视频订单记录')
    expect(clipHtml).toContain('Take 2')
    expect(clipHtml).toContain('data-testid="scrub-clip-start"')
    expect(clipHtml).toContain('data-testid="scrub-clip-gain"')
    expect(clipHtml).toContain('data-testid="scrub-transition-duration"')

    const subHtml = renderToStaticMarkup(createElement(TimelineInspector, {
      sequence: seq,
      selection: { kind: 'subtitle', id: 'sub-1' },
    }))
    expect(subHtml).toContain('字幕属性')
    expect(subHtml).toContain('这一帧定格在黄昏')

    const audioHtml = renderToStaticMarkup(createElement(TimelineInspector, {
      sequence: seq,
      selection: { kind: 'audio', id: 'aud-1' },
    }))
    expect(audioHtml).toContain('音轨属性')
    expect(audioHtml).toContain('日落原声配乐')

    const seqHtml = renderToStaticMarkup(createElement(TimelineInspector, {
      sequence: seq,
      selection: null,
      exportState: { status: 'succeeded', exportedAt: '2026-12-11T16:45:00.000Z' },
    }))
    expect(seqHtml).toContain('序列属性')
    expect(seqHtml).toContain('镜头数：1')
    expect(seqHtml).toContain('最近导出：')
    expect(seqHtml).not.toMatch(/AM|PM|上午|下午/)
  })
})

describe('AiDirectorBar', () => {
  it('renders nothing when collapsed', () => {
    const html = renderToStaticMarkup(createElement(AiDirectorBar, {
      open: false,
      onClose: vi.fn(),
      onConfirmPlan: vi.fn(),
    }))
    expect(html).toBe('')
  })

  it('renders script templates, preflight CTA, drama-gate block and planned Animatic shots', () => {
    const html = renderToStaticMarkup(createElement(AiDirectorBar, {
      open: true,
      dramaGateBlocked: true,
      dramaGateReason: '当前演示模式不可发起分镜扣费',
      plannedShots: [
        { id: 's1', title: '开场镜头', prompt: '清晨阳光照射咖啡杯', durationSeconds: 5, caption: '早安城市' },
      ],
      lastGeneratedAt: '2026-12-11T17:10:00.000Z',
      onClose: vi.fn(),
      onConfirmPlan: vi.fn(),
      onApplyToCanvas: vi.fn(),
    }))
    expect(html).toContain('data-testid="ai-director-bar"')
    expect(html).toContain('免费动态故事板预演')
    expect(html).toContain('data-testid="ai-director-gate-blocked"')
    expect(html).toContain('当前演示模式不可发起分镜扣费')
    for (const tpl of aiDirectorScriptTemplates) {
      expect(html).toContain(tpl.label)
    }
    expect(html).toContain('查看报价并生成分镜规划')
    expect(html).toContain('已规划 1 个分镜')
    expect(html).toContain('铺入画布并填入免费 Animatic 时间轴')
    expect(html).not.toMatch(/AM|PM|上午|下午/)
  })
})
