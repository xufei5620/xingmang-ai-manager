import { describe, expect, it, vi } from 'vitest'
import { newsBot } from '../../fixtures/bots'
import { createToastQueue, type ToastMessage } from '../../ui/Toast'
import { createMemoryUndo, type MemoryApi } from './memory-undo'

describe('news memory undo across page visits', () => {
  it.each([false, true])('retires a re-marked news undo even while the old notice stays open (grouped: %s)', async grouped => {
    vi.useFakeTimers()
    const scope = new AbortController()
    const { companionId, name: companionName } = newsBot
    const original = { memoryId: 'preference', text: '减少此类内容：手机' }
    const manual = { ...original, memoryId: 'manual' }
    const empty = { ...newsBot, memories: [] }
    const saved: string[] = []
    const api: MemoryApi = {
      async getCompanion() { return { ok: true, data: empty } },
      async removeMemory() { return { ok: true, data: empty } },
      async saveMemory(input) {
        saved.push(input.restoreId!)
        return { ok: true, data: { ...newsBot, memories: [manual] } }
      },
    }
    let shown: ToastMessage | undefined
    const queue = createToastQueue(message => { shown = message })
    const undo = createMemoryUndo(scope.signal, () => api, queue.show)
    const remove = (item: typeof original) => undo.remove({ companionId, companionName, ...item }, (_, write) => write())
    try {
      await remove(original)
      if (grouped) await remove(manual)
      const old = shown
      expect(old?.actionLabel).toBe('撤销')
      await vi.advanceTimersByTimeAsync(5000)
      undo.observe({ ...newsBot, memories: [original] })
      undo.observe(empty)
      expect.soft(shown?.actionLabel).toBe(grouped ? '撤销' : undefined)
      old?.onAction?.()
      expect.soft(saved).toEqual([])
      shown?.onAction?.()
      expect(saved).toEqual(grouped ? [manual.memoryId] : [])
    } finally {
      scope.abort()
      queue.dispose()
      vi.useRealTimers()
    }
  })

  it.each([false, true])('restores only the last deletion when the first reply arrives late (already undone: %s)', async (alreadyUndone) => {
    const scope = new AbortController()
    const toasts: ToastMessage[] = []
    const { companionId, name: companionName } = newsBot
    const original = { memoryId: 'preference', text: '减少此类内容：手机' }
    const edited = { ...original, text: '只减少重复的手机广告' }
    const empty = { ...newsBot, memories: [] }
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let first = true
    const saved: Parameters<MemoryApi['saveMemory']>[0][] = []
    const api: MemoryApi = {
      async getCompanion() { return { ok: true, data: empty } },
      async removeMemory() {
        if (first) {
          first = false
          await held
        }
        return { ok: true, data: empty }
      },
      async saveMemory(input) {
        saved.push(input)
        return { ok: true, data: { ...newsBot, memories: [edited] } }
      },
    }
    const undo = createMemoryUndo(scope.signal, () => api, (toast) => { toasts.push(toast) })
    // 重新进页后，同一个 Bot 用新页面自己的队列，第一笔的回信还没到。
    const remove = (item: typeof original) => undo.remove({ companionId, companionName, ...item }, (_, write) => write())
    try {
      const pending = remove(original)
      undo.observe(empty)
      undo.observe({ ...newsBot, memories: [original] })
      undo.observe({ ...newsBot, memories: [edited] })
      await remove(edited)
      if (alreadyUndone) toasts.at(-1)!.onAction!()
      release()
      await pending
      toasts.at(-1)!.onAction!()
      expect(saved).toEqual([{ companionId, restoreId: edited.memoryId, text: edited.text }])
    } finally {
      scope.abort()
      release()
    }
  })
})
