import fs from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { TimelineDock } from './TimelineDock'
import { TimelineMonitor } from './TimelineMonitor'
import {
  clampDockSplitHeightPercent,
  computeSequenceDuration,
  createLocalTimelinePlaybackController,
  detectClipGaps,
  dockModeFromHeightPx,
  formatCanvasDateTime,
  formatDurationShort,
  formatTimecode,
  isSafeCanvasPreviewUrl,
  nextTimelineDockMode,
  nextTransitionKind,
  resolveActiveClipAtTime,
  resolveActiveSubtitleAtTime,
  resolveDirectorPanelInset,
  resolveTimelineKeyboardAction,
  type PersistedWorkflowSequence,
  type TimelineTakeOption,
} from './timeline-dock-types'

const assetA = 'A'.repeat(43)
const assetB = 'B'.repeat(43)
const audioA = 'C'.repeat(43)

function sampleSequence(): PersistedWorkflowSequence {
  return {
    id: 'seq-main',
    name: '主成片序列',
    aspectRatio: '16:9',
    fps: 30,
    clips: [
      {
        id: 'clip-1',
        sourceNodeId: 'node-shot-1',
        takeId: 'take-2',
        assetId: assetA,
        mediaKind: 'video',
        label: '镜 1 · 咖啡开场',
        startSeconds: 0,
        durationSeconds: 5,
        sourceDurationSeconds: 3.5,
        trimInSeconds: 0,
        trimOutSeconds: 3.5,
        linkMode: 'slot-preserving',
        gain: 1,
        transitionOut: { kind: 'dissolve', durationSeconds: 0.5 },
      },
      {
        id: 'clip-2',
        sourceNodeId: 'node-shot-2',
        mediaKind: 'video',
        label: '镜 2 · 雨夜街头',
        startSeconds: 6,
        durationSeconds: 4,
        trimInSeconds: 0,
        trimOutSeconds: 4,
        linkMode: 'follow-duration',
        borrowed: true,
        transitionOut: { kind: 'cut', durationSeconds: 0 },
      },
    ],
    subtitles: [
      {
        id: 'sub-1',
        clipId: 'clip-1',
        text: '清晨的第一缕阳光洒进窗台',
        startSeconds: 0.5,
        durationSeconds: 3,
        position: 'bottom',
        size: 'md',
      },
    ],
    audioClips: [
      {
        id: 'aud-voice',
        track: 'a1-voice',
        assetId: audioA,
        label: '旁白配音',
        startSeconds: 0,
        durationSeconds: 4,
        gain: 1,
      },
      {
        id: 'aud-bgm',
        track: 'a2-music',
        assetId: audioA,
        label: '清晨钢琴配乐',
        startSeconds: 0,
        durationSeconds: 10,
        gain: 0.35,
        fadeOutSeconds: 2,
      },
    ],
    exportedAssetId: assetB,
  }
}

const sampleTakes: Readonly<Record<string, readonly TimelineTakeOption[]>> = {
  'clip-1': [
    { takeId: 'take-1', label: 'Take 1', assetId: assetA, durationSeconds: 5, createdAt: '2026-12-11T09:15:00.000Z' },
    { takeId: 'take-2', label: 'Take 2', assetId: assetA, durationSeconds: 3.5, createdAt: '2026-12-11T09:20:00.000Z', active: true },
  ],
}

describe('timeline dock pure helpers and keyboard routing', () => {
  it('formats timecodes, durations and 24-hour zh-CN timestamps without AM/PM', () => {
    expect(formatTimecode(0, 30)).toBe('00:00:00')
    expect(formatTimecode(65.5, 30)).toBe('01:05:15')
    expect(formatDurationShort(4.25)).toBe('4.3s')
    expect(formatDurationShort(75.5)).toBe('1m 15.5s')
    const formatted = formatCanvasDateTime('2026-12-11T15:30:45.000Z')
    expect(formatted).toBeTruthy()
    expect(formatted).not.toMatch(/AM|PM|上午|下午/)
    expect(formatCanvasDateTime('')).toBe('')
  })

  it('cycles dock modes, transitions and computes gaps for slot-preserving clips and inter-clip spaces', () => {
    expect(nextTimelineDockMode(0)).toBe(1)
    expect(nextTimelineDockMode(1)).toBe(2)
    expect(nextTimelineDockMode(2)).toBe(0)
    expect(dockModeFromHeightPx(48, 900)).toBe(0)
    expect(dockModeFromHeightPx(340, 900)).toBe(1)
    expect(dockModeFromHeightPx(700, 900)).toBe(2)
    expect(clampDockSplitHeightPercent(10)).toBe(22)
    expect(clampDockSplitHeightPercent(90)).toBe(64)
    expect(nextTransitionKind('cut')).toBe('dissolve')
    expect(nextTransitionKind('dissolve')).toBe('fade-black')
    expect(nextTransitionKind('fade-black')).toBe('cut')

    const seq = sampleSequence()
    expect(computeSequenceDuration(seq)).toBe(10)
    const gaps = detectClipGaps(seq.clips)
    // clip-1 has internal slot-preserving tail gap (5 - 3.5 = 1.5s) AND inter-clip gap [5, 6] (1s).
    expect(gaps).toEqual([
      { clipId: 'clip-1', positionSeconds: 3.5, gapSeconds: 1.5 },
      { clipId: 'clip-2', afterClipId: 'clip-1', positionSeconds: 5, gapSeconds: 1 },
    ])
    expect(resolveActiveClipAtTime(seq, 1.2)?.id).toBe('clip-1')
    expect(resolveActiveClipAtTime(seq, 6.5)?.id).toBe('clip-2')
    expect(resolveActiveSubtitleAtTime(seq, 1.2)?.id).toBe('sub-1')
    expect(resolveActiveSubtitleAtTime(seq, 8)).toBeNull()
  })

  // 桌面复查 C4-34：分镜模板面板原来上下固定在 56px / 62px，共屏和全屏时压住时间轴工具栏右边那排按钮。
  it('keeps the storyboard panel off the expanded dock toolbar', () => {
    expect(resolveDirectorPanelInset(0, 768, 720, 720)).toBeUndefined()
    // Split view at 1024×768: the panel ends 8px above the dock.
    expect(resolveDirectorPanelInset(1, 768, 463, 511)).toEqual({ bottom: 313 })
    // Split view dragged so high that less than 240px is left above it: start under the toolbar instead.
    expect(resolveDirectorPanelInset(1, 768, 304, 352)).toEqual({ bottom: 472 })
    expect(resolveDirectorPanelInset(1, 768, 303, 351)).toEqual({ top: 359, bottom: 14 })
    // Full view: start under the toolbar, wherever a wrapping toolbar ends.
    expect(resolveDirectorPanelInset(2, 768, 48, 96)).toEqual({ top: 104, bottom: 14 })
    expect(resolveDirectorPanelInset(2, 768, 48, 140.6)).toEqual({ top: 149, bottom: 14 })
  })

  it('routes all timeline keyboard shortcuts and ignores text input elements', () => {
    expect(resolveTimelineKeyboardAction({ key: ' ', code: 'Space' }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'toggle-play' })
    expect(resolveTimelineKeyboardAction({ key: 'j' }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'jkl', key: 'j' })
    expect(resolveTimelineKeyboardAction({ key: 'K' }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'jkl', key: 'k' })
    expect(resolveTimelineKeyboardAction({ key: 'l' }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'jkl', key: 'l' })
    expect(resolveTimelineKeyboardAction({ key: 'ArrowLeft' }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'step-frame', deltaFrames: -1 })
    expect(resolveTimelineKeyboardAction({ key: 'ArrowRight', shiftKey: true }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'step-frame', deltaFrames: 10 })
    expect(resolveTimelineKeyboardAction({ key: 'v' }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'set-tool', tool: 'select' })
    expect(resolveTimelineKeyboardAction({ key: 'c' }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'set-tool', tool: 'razor' })
    expect(resolveTimelineKeyboardAction({ key: 's' }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'set-tool', tool: 'slip' })
    expect(resolveTimelineKeyboardAction({ key: 'Tab' }, { hasSelection: false, dockMode: 0 })).toEqual({ type: 'cycle-dock-mode' })
    expect(resolveTimelineKeyboardAction({ key: 'Delete' }, { hasSelection: true, dockMode: 1 })).toEqual({ type: 'delete-selected' })
    expect(resolveTimelineKeyboardAction({ key: 'Delete' }, { hasSelection: true, dockMode: 0 })).toBeNull()
    expect(resolveTimelineKeyboardAction({ key: 'z', ctrlKey: true }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'undo' })
    expect(resolveTimelineKeyboardAction({ key: 'z', ctrlKey: true, shiftKey: true }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'redo' })
    expect(resolveTimelineKeyboardAction({ key: '?' }, { hasSelection: false, dockMode: 1 })).toEqual({ type: 'toggle-shortcuts-help' })

    // Never hijack typing inside inputs/textareas/contenteditable.
    expect(resolveTimelineKeyboardAction({ key: ' ', targetTagName: 'INPUT' }, { hasSelection: true, dockMode: 1 })).toBeNull()
    expect(resolveTimelineKeyboardAction({ key: 'Delete', targetTagName: 'TEXTAREA' }, { hasSelection: true, dockMode: 1 })).toBeNull()
    expect(resolveTimelineKeyboardAction({ key: 'v', targetIsContentEditable: true }, { hasSelection: true, dockMode: 1 })).toBeNull()
  })

  it('drives high-frequency playback subscriptions and J/K/L shuttle controls', () => {
    const controller = createLocalTimelinePlaybackController(() => 10)
    const times: number[] = []
    const unsub = controller.subscribeTime((t) => times.push(t))
    controller.seek(2.5)
    controller.stepFrame(3, 30)
    expect(controller.getTime()).toBeCloseTo(2.6, 2)
    expect(times).toEqual([2.5, 2.6])

    controller.handleJkl('l')
    expect(controller.getState()).toMatchObject({ playing: true, rate: 1 })
    controller.handleJkl('l')
    expect(controller.getState()).toMatchObject({ playing: true, rate: 2 })
    controller.handleJkl('k')
    expect(controller.getState()).toMatchObject({ playing: false, rate: 1 })
    controller.handleJkl('j')
    expect(controller.getState()).toMatchObject({ playing: true, rate: -1 })
    controller.toggleLoop()
    controller.toggleMute()
    expect(controller.getState()).toMatchObject({ looping: true, muted: true })
    unsub()
  })

  it('allows only safe local preview URLs in the monitor', () => {
    expect(isSafeCanvasPreviewUrl(`xingmang-asset://video/${assetA}`)).toBe(true)
    expect(isSafeCanvasPreviewUrl('blob:xingmang-canvas://123')).toBe(true)
    expect(isSafeCanvasPreviewUrl('https://evil.example.com/clip.mp4')).toBe(false)
    expect(isSafeCanvasPreviewUrl('file:///C:/secret.mp4')).toBe(false)
  })
})

describe('TimelineDock & TimelineMonitor three-state rendering', () => {
  it('renders mode 0 mini reel bar and draggable PiP monitor by default', () => {
    const html = renderToStaticMarkup(createElement(TimelineDock, {
      sequences: [sampleSequence()],
      activeSequenceId: 'seq-main',
      localComposeEnabled: true,
      resolveMediaUrl: (id) => `xingmang-asset://video/${id}`,
    }))
    expect(html).toContain('data-testid="timeline-dock"')
    expect(html).toContain('data-dock-mode="0"')
    expect(html).toContain('data-testid="timeline-mini-bar"')
    expect(html).toContain('data-testid="timeline-monitor-pip"')
    expect(html).toContain('data-testid="timeline-resize-handle"')
    expect(html).toContain('主成片序列')
    expect(html).toContain('镜 1 · 咖啡开场')
    expect(html).toContain('保存原片')
  })

  it('names the button 保存原片 whenever the host cannot compose, and greys it out beside the reason for an edited sequence', () => {
    const reason = '画布只能保存单段未剪辑的原片；剪辑后的成片请到创作页「视频」导出。'
    const exportButton = /<button[^>]*data-testid="timeline-export-btn"[^>]*>/
    for (const initialMode of [0, 1, 2] as const) {
      const html = renderToStaticMarkup(createElement(TimelineDock, {
        sequences: [sampleSequence()],
        activeSequenceId: 'seq-main',
        initialMode,
        localComposeEnabled: true,
        resolveMediaUrl: (id) => `xingmang-asset://video/${id}`,
      }))
      expect(html).not.toContain('导出成片')
      expect(html).toContain('保存原片')
      const button = html.match(exportButton)?.[0] ?? ''
      expect(button).toContain('disabled=""')
      expect(button).toContain(`title="${reason}"`)
      if (initialMode === 0) expect(html).not.toContain('data-testid="timeline-export-limit"')
      else expect(html).toContain(`data-testid="timeline-export-limit">${reason}</div>`)
    }

    const source = sampleSequence().clips[0]
    const original: PersistedWorkflowSequence = {
      ...sampleSequence(),
      clips: [{ ...source, durationSeconds: 3.5, sourceDurationSeconds: 3.5, transitionOut: { kind: 'cut', durationSeconds: 0 } }],
      subtitles: [],
      audioClips: [],
    }
    const saving = renderToStaticMarkup(createElement(TimelineDock, {
      sequences: [original],
      activeSequenceId: 'seq-main',
      initialMode: 1,
      localComposeEnabled: true,
      resolveMediaUrl: (id) => `xingmang-asset://video/${id}`,
    }))
    expect(saving.match(exportButton)?.[0]).not.toContain('disabled')
    expect(saving).not.toContain('data-testid="timeline-export-limit"')

    const composing = renderToStaticMarkup(createElement(TimelineDock, {
      sequences: [sampleSequence()],
      activeSequenceId: 'seq-main',
      initialMode: 1,
      localComposeEnabled: true,
      canRender: true,
      resolveMediaUrl: (id) => `xingmang-asset://video/${id}`,
    }))
    expect(composing).toContain('导出成片')
    expect(composing.match(exportButton)?.[0]).not.toContain('disabled')
    expect(composing).not.toContain('data-testid="timeline-export-limit"')
  })

  it('keeps the floating monitor closed by default while the sequence has no clips', () => {
    const html = renderToStaticMarkup(createElement(TimelineDock, {
      sequences: [{ ...sampleSequence(), clips: [] }],
      activeSequenceId: 'seq-main',
      localComposeEnabled: true,
      resolveMediaUrl: (id) => `xingmang-asset://video/${id}`,
    }))
    expect(html).toContain('data-testid="timeline-mini-bar"')
    expect(html).not.toContain('data-testid="timeline-monitor-pip"')
    expect(html).toContain('aria-label="显示悬浮监视器"')
  })

  it('renders mode 1 split editor with 4 tracks, playhead, Take menu trigger, transition pill and gap controls', () => {
    const html = renderToStaticMarkup(createElement(TimelineDock, {
      sequences: [sampleSequence()],
      activeSequenceId: 'seq-main',
      initialMode: 1,
      takesByClipId: sampleTakes,
      localComposeEnabled: true,
      onCloseGap: vi.fn(),
      onLocateNode: vi.fn(),
      resolveMediaUrl: (id) => `xingmang-asset://video/${id}`,
    }))
    expect(html).toContain('data-testid="timeline-split-view"')
    expect(html).toContain('data-testid="timeline-monitor-embedded"')
    expect(html).toContain('data-testid="timeline-playhead"')
    expect(html).toContain('字幕轨')
    expect(html).toContain('视频轨')
    expect(html).toContain('配音轨')
    expect(html).toContain('视频原声在片段属性中调整')
    expect(html).toContain('配乐轨')
    expect(html).toContain('镜次 ▾')
    expect(html).toContain('◇')
    expect(html).toContain('吸附补齐')
    expect(html).toContain('顺延')
    expect(html).toContain('清晨的第一缕阳光洒进窗台')
  })

  it('writes the frame rate as 每秒 N 帧 in the sequence picker, never fps', () => {
    for (const initialMode of [0, 1, 2] as const) {
      const html = renderToStaticMarkup(createElement(TimelineDock, {
        sequences: [sampleSequence()],
        activeSequenceId: 'seq-main',
        initialMode,
        takesByClipId: sampleTakes,
        localComposeEnabled: true,
        resolveMediaUrl: (id) => `xingmang-asset://video/${id}`,
      }))
      expect(html).not.toMatch(/fps/i)
    }
    const split = renderToStaticMarkup(createElement(TimelineDock, {
      sequences: [sampleSequence()],
      activeSequenceId: 'seq-main',
      initialMode: 1,
      localComposeEnabled: true,
    }))
    expect(split).toContain('· 每秒 30 帧')
  })

  it('renders mode 2 full editor with shot pool and scrubbable inspector', () => {
    const html = renderToStaticMarkup(createElement(TimelineDock, {
      sequences: [sampleSequence()],
      activeSequenceId: 'seq-main',
      initialMode: 2,
      poolItems: [
        { nodeId: 'node-shot-1', label: '镜 1 · 咖啡开场', mediaKind: 'video', assetId: assetA, durationSeconds: 5, takeCount: 2, updatedAt: '2026-12-11T10:00:00.000Z' },
      ],
      takesByClipId: sampleTakes,
      localComposeEnabled: true,
    }))
    expect(html).toContain('data-testid="timeline-full-view"')
    expect(html).toContain('data-testid="timeline-shot-pool"')
    expect(html).toContain('data-testid="timeline-inspector"')
    expect(html).toContain('镜头池（1）')
    expect(html).toContain('2 个镜次')
  })

  it('refuses remote URLs and shows Animatic fallback + subtitle overlay in TimelineMonitor', () => {
    const playback = createLocalTimelinePlaybackController(() => 10)
    playback.seek(6.5) // hits clip-2 (no assetId -> Animatic)
    const animaticHtml = renderToStaticMarkup(createElement(TimelineMonitor, {
      variant: 'embedded',
      sequence: sampleSequence(),
      playback,
      resolveMediaUrl: () => 'https://remote.example.com/leaked.mp4',
    }))
    expect(animaticHtml).toContain('data-testid="timeline-monitor-animatic"')
    expect(animaticHtml).toContain('动态分镜预演')
    expect(animaticHtml).not.toContain('https://remote.example.com')

    playback.seek(1.0) // hits clip-1 + sub-1, remote URL still blocked
    const blockedRemoteHtml = renderToStaticMarkup(createElement(TimelineMonitor, {
      variant: 'embedded',
      sequence: sampleSequence(),
      playback,
      resolveMediaUrl: () => 'https://remote.example.com/leaked.mp4',
    }))
    expect(blockedRemoteHtml).not.toContain('<video')
    expect(blockedRemoteHtml).not.toContain('https://remote.example.com')
    expect(blockedRemoteHtml).toContain('data-testid="timeline-monitor-subtitle"')
    expect(blockedRemoteHtml).toContain('清晨的第一缕阳光洒进窗台')
  })

  it('obeys network boundary (0 fetch/XHR/WS), zero type escape hatches and token-only CSS rules', () => {
    const dir = import.meta.dirname
    const tsFiles = [
      'timeline-dock-types.ts',
      'TimelineMonitor.tsx',
      'TimelineInspector.tsx',
      'AiDirectorBar.tsx',
      'TimelineDock.tsx',
    ]
    for (const file of tsFiles) {
      const source = fs.readFileSync(path.join(dir, file), 'utf8')
      expect(/\bfetch\s*\(|XMLHttpRequest|WebSocket|['"]\/api\//.test(source), `${file} violates network boundary`).toBe(false)
      expect(/\bas\s+any\b|@ts-ignore|eslint-disable/.test(source), `${file} contains forbidden escape hatch`).toBe(false)
    }

    const css = fs.readFileSync(path.join(dir, 'timeline-dock.css'), 'utf8')
    expect(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/.test(css), 'timeline-dock.css must use semantic tokens only').toBe(false)
    expect(/\*\s*\{[^}]*transition-(duration|delay|property)/.test(css), 'timeline-dock.css must not apply universal transition').toBe(false)
  })
})
