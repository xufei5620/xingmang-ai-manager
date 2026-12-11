import { describe, expect, it } from 'vitest'
import {
  initialVideoStudioSessionState,
  mountBackgroundVideoStudioSessions,
  openVideoStudioSession,
  removeVideoStudioSession,
  setVideoStudioSessionBusy,
} from './useVideoStudioLibrary'

describe('useVideoStudioSession per-project concurrency state machine', () => {
  it('allows switching to another film or starting a new one while an active film stays busy in the background', () => {
    let state = openVideoStudioSession(initialVideoStudioSessionState, 'film-a')
    expect(state.openId).toBe('film-a')
    expect(state.mountedIds).toEqual(['film-a'])

    state = setVideoStudioSessionBusy(state, 'film-a', true)
    // A 在出片时切到 B：不阻塞，A 保留在 mountedIds 后台保活。
    state = openVideoStudioSession(state, 'film-b')
    expect(state.openId).toBe('film-b')
    expect(state.mountedIds).toEqual(['film-a', 'film-b'])
    expect([...state.busyIds]).toEqual(['film-a'])

    // B 空闲、新建 C：B 自动卸载释放内存，仍在忙的 A 继续保活在 mountedIds 前排且顺序不漂移。
    state = openVideoStudioSession(state, 'film-c')
    expect(state.openId).toBe('film-c')
    expect(state.mountedIds).toEqual(['film-a', 'film-c'])

    // 多个项目同时忙碌：C 也进入忙碌态后，切回 B，A 和 C 一起留在后台保活。
    state = setVideoStudioSessionBusy(state, 'film-c', true)
    state = openVideoStudioSession(state, 'film-b')
    expect(state.openId).toBe('film-b')
    expect(state.mountedIds).toEqual(['film-a', 'film-c', 'film-b'])
    expect([...state.busyIds]).toEqual(['film-a', 'film-c'])

    // 切回仍在忙的 A：位置保持原样不重挂，忙碌中的 C 照旧保活，空闲的 B 卸载。
    state = openVideoStudioSession(state, 'film-a')
    expect(state.openId).toBe('film-a')
    expect(state.mountedIds).toEqual(['film-a', 'film-c'])
  })

  it('locks removal only for busy project ids while allowing idle projects to be removed freely', () => {
    let state = openVideoStudioSession(initialVideoStudioSessionState, 'film-a')
    state = setVideoStudioSessionBusy(state, 'film-a', true)
    state = openVideoStudioSession(state, 'film-b')

    // 正在后台运行的 A 拒绝删除，但当前打开且空闲的 B 可直接删除且 A 照旧保活。
    expect(removeVideoStudioSession(state, 'film-a')).toBeNull()
    const removedB = removeVideoStudioSession(state, 'film-b')
    expect(removedB).not.toBeNull()
    expect(removedB?.openId).toBeNull()
    expect(removedB?.mountedIds).toEqual(['film-a'])
    expect([...(removedB?.busyIds ?? [])]).toEqual(['film-a'])

    // A 忙完后即可正常删除。
    const settledA = setVideoStudioSessionBusy(removedB!, 'film-a', false)
    const removedA = removeVideoStudioSession(settledA, 'film-a')
    expect(removedA).not.toBeNull()
    expect(removedA?.mountedIds).toEqual([])
  })

  it('mounts multiple interrupted films in the background on startup without hijacking openId', () => {
    let state = mountBackgroundVideoStudioSessions(initialVideoStudioSessionState, ['film-a', 'film-b'])
    expect(state.openId).toBeNull()
    expect(state.mountedIds).toEqual(['film-a', 'film-b'])
    // 重复挂载幂等。
    expect(mountBackgroundVideoStudioSessions(state, ['film-a', 'film-b'])).toBe(state)
    state = setVideoStudioSessionBusy(state, 'film-a', true)
    state = setVideoStudioSessionBusy(state, 'film-b', true)
    // 打开 C 时，后台恢复中的 A、B 全部保留。
    state = openVideoStudioSession(state, 'film-c')
    expect(state.openId).toBe('film-c')
    expect(state.mountedIds).toEqual(['film-a', 'film-b', 'film-c'])
  })
})
