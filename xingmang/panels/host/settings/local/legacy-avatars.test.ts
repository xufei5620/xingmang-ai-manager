import { describe, expect, it, vi } from 'vitest'
import { importLegacyAvatars } from './use-avatar'

function createStorage(initial: Record<string, string>) {
  const entries = new Map(Object.entries(initial))
  return {
    entries,
    get length() { return entries.size },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (name: string) => entries.get(name) ?? null,
    setItem: (name: string, value: string) => { entries.set(name, value) },
  }
}

const imported = { ok: true, data: { imported: 1, skipped: 0 } } as const

describe('importLegacyAvatars', () => {
  it('hands over the old avatars once and leaves the old copies alone', async () => {
    const storage = createStorage({ 'xingmang-v2-avatar:a:7': 'owl', other: 'x' })
    const service = { importLegacyAvatars: vi.fn(async () => imported) }
    await importLegacyAvatars(service, storage)
    await importLegacyAvatars(service, storage)
    expect(service.importLegacyAvatars.mock.calls).toEqual([[{ entries: [{ name: 'xingmang-v2-avatar:a:7', value: 'owl' }] }]])
    expect(storage.entries.get('xingmang-v2-avatar:a:7')).toBe('owl')
  })

  it('tries again next time when saving failed, and never throws', async () => {
    const storage = createStorage({ 'xingmang-v2-avatar:a:7': 'owl' })
    const service = { importLegacyAvatars: vi.fn(async (): Promise<never> => { throw new Error('gone') }) }
    await importLegacyAvatars(service, storage)
    const later = { importLegacyAvatars: vi.fn(async () => imported) }
    await importLegacyAvatars(later, storage)
    expect(later.importLegacyAvatars).toHaveBeenCalledOnce()
  })
})
