import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { buildDirectorStoryboardPlan, DIRECTOR_SCRIPT_TEMPLATES } from '../../timeline/director-storyboard'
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
    expect(clipHtml).toContain('复用素材，不另扣费')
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
    expect(seqHtml).toContain('>每秒 25 帧</option>')
    expect(seqHtml).not.toMatch(/fps/i)
  })
})

describe('AiDirectorBar', () => {
  it('offers exactly the templates the storyboard builder knows, so picking one really uses it', () => {
    expect(aiDirectorScriptTemplates.map((tpl) => tpl.id)).toEqual(DIRECTOR_SCRIPT_TEMPLATES.map((tpl) => tpl.id))
    for (const tpl of aiDirectorScriptTemplates) {
      const source = DIRECTOR_SCRIPT_TEMPLATES.find((entry) => entry.id === tpl.id)
      const plan = buildDirectorStoryboardPlan({ idea: tpl.idea, templateId: tpl.id, aspectRatio: tpl.aspectRatio })
      expect(plan.title).toBe(source?.title)
      expect(plan.sequence.clips).toHaveLength(4)
      expect(plan.sequence.subtitles).toHaveLength(4)
    }
  })

  it('takes the offsets the dock measured and otherwise keeps its stylesheet place', () => {
    const placed = renderToStaticMarkup(createElement(AiDirectorBar, { open: true, inset: { top: 104, bottom: 14 }, onClose: vi.fn(), onConfirmPlan: vi.fn() }))
    expect(placed).toContain('style="top:104px;bottom:14px"')
    const split = renderToStaticMarkup(createElement(AiDirectorBar, { open: true, inset: { bottom: 313 }, onClose: vi.fn(), onConfirmPlan: vi.fn() }))
    expect(split).toContain('style="bottom:313px"')
    const plain = renderToStaticMarkup(createElement(AiDirectorBar, { open: true, onClose: vi.fn(), onConfirmPlan: vi.fn() }))
    expect(plain).not.toContain('style=')
  })

  it('renders nothing when collapsed', () => {
    const html = renderToStaticMarkup(createElement(AiDirectorBar, {
      open: false,
      onClose: vi.fn(),
      onConfirmPlan: vi.fn(),
    }))
    expect(html).toBe('')
  })

  it('renders the storyboard templates, the generate button, the drama-gate block and planned shots without any price step', () => {
    const html = renderToStaticMarkup(createElement(AiDirectorBar, {
      open: true,
      dramaGateBlocked: true,
      dramaGateReason: '当前演示模式不可生成分镜',
      plannedShots: [
        { id: 's1', title: '开场镜头', prompt: '清晨阳光照射咖啡杯', durationSeconds: 5, caption: '早安城市' },
      ],
      lastGeneratedAt: '2026-12-11T17:10:00.000Z',
      onClose: vi.fn(),
      onConfirmPlan: vi.fn(),
      onApplyToCanvas: vi.fn(),
    }))
    expect(html).toContain('data-testid="ai-director-bar"')
    expect(html).toContain('<strong>分镜模板</strong>')
    expect(html).not.toContain('AI 导演')
    expect(html).toContain('data-testid="ai-director-gate-blocked"')
    expect(html).toContain('当前演示模式不可生成分镜')
    for (const tpl of aiDirectorScriptTemplates) {
      expect(html).toContain(tpl.label)
    }
    expect(html).toContain('data-testid="ai-director-generate-btn"')
    expect(html).toContain('生成分镜')
    expect(html).toContain('按模板生成 4 个镜头，含字幕。不调用模型，不扣费。')
    expect(html).not.toMatch(/报价|扣费确认|镜头数量|单镜时长/)
    expect(html).toContain('已规划 1 个分镜')
    expect(html).toContain('铺入画布和时间轴')
    expect(html).not.toMatch(/AM|PM|上午|下午/)
  })
})
