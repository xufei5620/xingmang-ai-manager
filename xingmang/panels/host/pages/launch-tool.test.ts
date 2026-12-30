import { describe, expect, it, vi } from 'vitest'
import type { AgentsDomainEvent } from '../../../core/agents-contract'
import { launchTool } from './launch-tool'

function fixture() {
  const listeners = new Set<(event: AgentsDomainEvent) => void>()
  const agents = {
    launch: vi.fn(async () => ({ ok: true, data: { accepted: true } } as const)),
    subscribe(listener: (event: AgentsDomainEvent) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return { agents, emit(event: AgentsDomainEvent) { for (const listener of [...listeners]) listener(event) }, listeners }
}

const stillOpening = { text: '正在打开，请稍候。第一次打开会慢一些。', until: expect.any(Function) }

describe('native launch notices', () => {
  it('says it is still opening once nothing has happened for a while, and stays quiet when it was quick', async () => {
    vi.useFakeTimers()
    try {
      const { agents, emit } = fixture()
      const result = { toolId: 'codex-desktop', sessionRevision: 1, type: 'notice', action: 'launch', message: '已打开', tone: 'success' } as const
      const quick = vi.fn()
      await launchTool(agents, 'codex-desktop', quick)
      emit(result)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(quick.mock.calls.map(([{ text }]) => text)).toEqual(['已打开'])
      const slow = vi.fn()
      await launchTool(agents, 'codex-desktop', slow)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(slow).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(slow).toHaveBeenCalledExactlyOnceWith(stillOpening)
      emit(result)
      expect(slow).toHaveBeenLastCalledWith(expect.objectContaining({ text: '已打开' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { tone: 'success', warning: undefined, important: false },
    { tone: 'success', warning: true, important: true },
    { tone: 'problem', warning: undefined, important: true },
  ] as const)('reserves the important queue for failures and warnings ($tone, $warning)', async ({ tone, warning, important }) => {
    const { agents, emit, listeners } = fixture()
    const toast = vi.fn()
    await launchTool(agents, 'claude', toast)
    const result = { toolId: 'claude', sessionRevision: 1, type: 'notice', action: 'launch', message: '打开结果', tone, warning } as const
    emit(result)
    expect(toast).toHaveBeenCalledExactlyOnceWith({ text: result.message, important, until: expect.any(Function) })
    expect(listeners.size).toBe(0)
  })

  it('matches both the tool and conversation, including cancellation and duplicate clicks', async () => {
    const { agents, emit, listeners } = fixture()
    const first = vi.fn()
    const second = vi.fn()
    const again = vi.fn()
    await launchTool(agents, 'codex-desktop', first, 'talk-1')
    await launchTool(agents, 'codex-desktop', again, 'talk-1')
    expect(again).toHaveBeenCalledExactlyOnceWith(stillOpening)
    await launchTool(agents, 'codex-desktop', second, 'talk-2')
    expect(agents.launch.mock.calls).toEqual([
      [{ toolId: 'codex-desktop', conversationId: 'talk-1' }],
      [{ toolId: 'codex-desktop', conversationId: 'talk-2' }],
    ])
    const origin = { toolId: 'codex-desktop', sessionRevision: 1 } as const
    emit({ ...origin, type: 'launch-cancelled', conversationId: 'talk-2' })
    emit({ ...origin, type: 'notice', action: 'launch', tone: 'success', message: '普通打开' })
    expect(first).not.toHaveBeenCalled()
    emit({ ...origin, type: 'notice', action: 'launch', tone: 'success', message: '已打开', conversationId: 'talk-1' })
    expect(first).toHaveBeenCalledWith(expect.objectContaining({ text: '已打开' }))
    expect(second).not.toHaveBeenCalled()
    expect(listeners.size).toBe(0)
  })

  it('preserves ordinary launches and ignores the result for an open conversation', async () => {
    const { agents, emit, listeners } = fixture()
    const toast = vi.fn()
    await launchTool(agents, 'claude', toast)
    expect(agents.launch).toHaveBeenCalledWith({ toolId: 'claude' })
    const notice = { toolId: 'claude', sessionRevision: 1, type: 'notice', action: 'launch', tone: 'problem' } as const
    emit({ ...notice, message: '项目不可用', conversationId: 'talk-1' })
    expect(toast).not.toHaveBeenCalled()
    emit({ ...notice, message: '打开失败' })
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ text: '打开失败' }))
    expect(listeners.size).toBe(0)
  })
})
