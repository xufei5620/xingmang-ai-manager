import type { MessageBoxOptions } from 'electron'
import { describe, expect, it, vi } from 'vitest'
import { createDeepSeekGroupChoice } from './deepseek-group-choice'

function fixture(...replies: number[]) {
  const stop = new AbortController()
  const window = { isDestroyed: () => false, isVisible: () => true, isFocused: () => true }
  const show = vi.fn(async (_window: typeof window, _options: MessageBoxOptions) => ({ response: replies.shift() ?? 0 }))
  const select = createDeepSeekGroupChoice(() => window, show)
  const input = { groups: ['文字', '文字 Plus'], modelId: 'deepseek-flash', origin: 'home' as const, signal: stop.signal }
  return { select, input, show, window, stop }
}

describe('choosing a payer for a previous DeepSeek conversation', () => {
  it.each(['home', 'group', 'teamwork', 'automation'] as const)('confirms the exact group on %s and defaults to cancellation', async origin => {
    const { select, show, window, input } = fixture(2)
    expect(await select({ ...input, origin })).toBe('文字 Plus')
    expect(show).toHaveBeenCalledExactlyOnceWith(window, expect.objectContaining({
      cancelId: 0, defaultId: 0, buttons: ['取消', '选择 1', '选择 2'],
      detail: expect.stringContaining('2. 文字 Plus'), signal: expect.any(AbortSignal),
    }))
  })

  it('keeps long names distinct and uses the displayed number on the next page', async () => {
    const { select, show, input } = fixture(3, 1)
    const groups = ['星芒'.repeat(21) + '甲', '星芒'.repeat(21) + '乙', '另一个分组']
    expect(await select({ ...input, groups })).toBe(groups[2])
    expect(show.mock.calls[0][1].detail).toContain(groups[0])
    expect(show.mock.calls[0][1].detail).toContain(groups[1])
    expect(show.mock.calls[1][1].buttons).toEqual(['取消', '选择 3', '上一页'])
  })

  it('does not open a background prompt or choose on an invalid answer, cancellation, or a stopped request', async () => {
    const { select, show, input, window, stop } = fixture(0, 99)
    window.isFocused = () => false
    expect(await select(input)).toBeNull()
    window.isFocused = () => true
    expect(await select({ ...input, origin: 'remote' })).toBeNull()
    expect(await select({ ...input, groups: ['甲', '乙\n1. 甲'] })).toBeNull()
    expect(show).not.toHaveBeenCalled()
    expect(await select(input)).toBeNull()
    expect(await select(input)).toBeNull()
    show.mockImplementationOnce(async () => {
      stop.abort()
      return { response: 1 }
    })
    expect(await select(input)).toBeNull()
    expect(await select(input)).toBeNull()
    expect(show).toHaveBeenCalledTimes(3)
    expect(show.mock.calls[2][1].signal?.aborted).toBe(true)
  })

  it('does not reuse an answer between simultaneous conversations or after closing the parent', async () => {
    const { select, show, input, window } = fixture(1)
    const first = select(input)
    const second = select(input)
    window.isDestroyed = () => true
    expect(await Promise.all([first, second])).toEqual([null, null])
    expect(show).toHaveBeenCalledOnce()
  })
})
