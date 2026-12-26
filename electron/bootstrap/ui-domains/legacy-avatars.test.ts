import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readLegacyAvatars } from './legacy-avatars'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), removeHandler: vi.fn() } }))

function createPage(stored: Record<string, string>) {
  const localStorage = Object.create({ getItem: (name: string) => stored[name] ?? null }, Object.getOwnPropertyDescriptors(stored)) as object
  // 页面交回来的东西要过一次序列化，跟真的一样。
  return { executeJavaScript: async (code: string) => JSON.parse(JSON.stringify(runInNewContext(code, { localStorage }))) as unknown }
}

afterEach(() => { vi.useRealTimers() })

describe('legacy avatars', () => {
  it('takes only the avatars out of what the old interface stored', async () => {
    const page = createPage({ 'xingmang-v2-avatar:a:7': 'owl', 'other-setting': 'x' })
    await expect(readLegacyAvatars(page)).resolves.toEqual([{ name: 'xingmang-v2-avatar:a:7', value: 'owl' }])
  })

  it('refuses anything of another shape', async () => {
    for (const answer of [null, 'x', [{ name: 'a' }], [{ name: 'a', value: 1 }], [{ name: 'a', value: 'b', more: 1 }]]) {
      await expect(readLegacyAvatars({ executeJavaScript: async () => answer })).rejects.toThrow()
    }
  })

  it('does not wait for a page that never answers', async () => {
    vi.useFakeTimers()
    const reading = expect(readLegacyAvatars({ executeJavaScript: () => new Promise(() => undefined) })).rejects.toThrow('旧头像读取超时')
    await vi.advanceTimersByTimeAsync(3_000)
    await reading
    expect(vi.getTimerCount()).toBe(0)
  })
})
