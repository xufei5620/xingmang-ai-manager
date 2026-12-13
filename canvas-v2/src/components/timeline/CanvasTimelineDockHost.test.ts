import fs from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { PersistedWorkflowSequence, WorkflowNodeData } from '../../model'
import { createPlaybackStore } from '../../timeline/playback-store'
import { CanvasTimelineDockHost } from './CanvasTimelineDockHost'
import { adaptPlaybackStoreToController, timelineEncodingNotice } from './timeline-dock-types'

const assetA = 'A'.repeat(43)

function sampleSequence(): PersistedWorkflowSequence {
  return {
    id: 'seq-host-1',
    name: '统一工坊主序列',
    aspectRatio: '16:9',
    fps: 24,
    clips: [
      {
        id: 'clip-host-1',
        sourceNodeId: 'node-v1',
        assetId: assetA,
        mediaKind: 'video',
        label: '镜头一 · 晨雾山谷',
        startSeconds: 0,
        durationSeconds: 5,
        trimInSeconds: 0,
        trimOutSeconds: 5,
        linkMode: 'slot-preserving',
      },
    ],
  }
}

function sampleNodeData(): WorkflowNodeData {
  return {
    prompt: '晨雾山谷慢推镜头',
    model: 'grok-video',
    status: 'succeeded',
    result: { kind: 'video', assetId: assetA, localUrl: `xingmang-asset://video/${assetA}`, durationSeconds: 5 },
  }
}

describe('CanvasTimelineDockHost and PlaybackStore adapter', () => {
  it('adapts 4A PlaybackStore to TimelinePlaybackController with 60fps time isolation and J/K/L', () => {
    const store = createPlaybackStore({ durationSeconds: 12 })
    const controller = adaptPlaybackStoreToController(store)
    const times: number[] = []
    const states: Array<{ playing: boolean; rate: number; looping: boolean; muted: boolean }> = []
    const unsubTime = controller.subscribeTime((t) => times.push(t))
    const unsubState = controller.subscribeState((s) => states.push(s))

    controller.seek(3)
    controller.stepFrame(1, 24)
    expect(controller.getTime()).toBeCloseTo(3 + 1 / 24, 2)
    expect(times.length).toBeGreaterThanOrEqual(2)

    controller.handleJkl('l')
    expect(controller.getState().playing).toBe(true)
    expect(controller.getState().rate).toBe(1)
    controller.handleJkl('k')
    expect(controller.getState().playing).toBe(false)
    controller.handleJkl('j')
    expect(controller.getState().playing).toBe(true)
    expect(controller.getState().rate).toBe(-1)
    controller.toggleLoop()
    controller.toggleMute()
    expect(controller.getState()).toMatchObject({ looping: true, muted: true })
    expect(states.length).toBeGreaterThanOrEqual(4)

    unsubTime()
    unsubState()
    store.dispose()
  })

  it('mounts TimelineDock in mode 0 by default, hydrates sequences and surfaces selected canvas nodes', () => {
    const html = renderToStaticMarkup(createElement(CanvasTimelineDockHost, {
      projectKey: 'proj-1',
      persisted: { sequences: [sampleSequence()], activeSequenceId: 'seq-host-1' },
      hydrationRevision: 1,
      nodes: [{ id: 'node-v1', type: 'video-generate', data: sampleNodeData() }],
      selectedNodeIds: ['node-v1'],
      onPersistedChange: vi.fn(),
      onLocateNode: vi.fn(),
      onAppendDirectorGraph: vi.fn(),
    }))
    expect(html).toContain('data-testid="timeline-dock"')
    expect(html).toContain('data-dock-mode="0"')
    expect(html).toContain('统一工坊主序列')
    expect(html).toContain('镜头一 · 晨雾山谷')
    expect(html).toContain('data-testid="timeline-add-selected-btn"')
    expect(html).toContain('加入时间轴（1）')
  })

  it('keeps CanvasTimelineDockHost free of network primitives and type escape hatches', () => {
    const source = fs.readFileSync(path.join(import.meta.dirname, 'CanvasTimelineDockHost.tsx'), 'utf8')
    expect(/\bfetch\s*\(|XMLHttpRequest|WebSocket|['"]\/api\//.test(source)).toBe(false)
    expect(/\bas\s+any\b|@ts-ignore|eslint-disable/.test(source)).toBe(false)
  })
})

it('shows no codec names and warns only for combinations with limited playback support', () => {
  expect(timelineEncodingNotice({ video: 'avc', audio: 'aac' })).toBeUndefined()
  expect(timelineEncodingNotice({ video: 'avc', audio: null })).toBeUndefined()
  for (const encoding of [{ video: 'avc', audio: 'opus' }, { video: 'vp9', audio: null }, { video: 'av1', audio: 'aac' }] as const) {
    const notice = timelineEncodingNotice(encoding)
    expect(notice).toMatch(/部分播放器或平台可能无法播放/)
    expect(notice).not.toMatch(/H\.264|VP9|AV1|AAC|Opus|MP4/)
  }
})
