import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ManagedCliKeyStore } from './managed-cli-key-store'
import * as localData from './safe-local-data'

function fixture() {
  let file: string | null = null
  const readFile = vi.spyOn(localData, 'readSafeUtf8File').mockImplementation(async () => file)
  vi.spyOn(localData, 'ensureSafeDataDirectory').mockImplementation(() => {})
  vi.spyOn(localData, 'writeAtomicSafeUtf8File').mockImplementation(async (_, content) => {
    file = content
  })
  const store = new ManagedCliKeyStore('mock-cache.dat', {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(plain),
    decryptString: (bytes) => bytes.toString(),
  })
  return { store, readFile }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ManagedCliKeyStore read and write queue', () => {
  it.each(['read', 'readOtherAccounts', 'readGroupCheck', 'readSkillKeys'] as const)(
    'does not let a late %s snapshot invalidate the next guarded save',
    async (method) => {
      const { store, readFile } = fixture()
      const started = new Promise<void>((resolve) => {
        readFile.mockImplementationOnce(async () => {
          resolve()
          // 文件尚不存在时取到的快照下一轮才交回。内存里的写入若能插队，本轮就能完成。
          await setImmediate()
          return null
        })
      })
      const pending = store[method](1)
      await started
      const [, saved] = await Promise.all([pending, store.save(1, [])])
      expect(saved).toBe(true)

      const revision = store.captureRevision()
      await expect(store.save(2, [], revision)).resolves.toBe(true)
      await expect(store.readOtherAccounts(2)).resolves.toEqual([{ userId: 1, keys: [] }])
    },
  )

  it('keeps accepting writes after a failed read', async () => {
    const { store, readFile } = fixture()
    readFile.mockRejectedValueOnce(new Error('busy'))
    await expect(store.read(1)).rejects.toThrow('busy')
    await expect(store.save(1, [])).resolves.toBe(true)
    await expect(store.readOtherAccounts(2)).resolves.toEqual([{ userId: 1, keys: [] }])
  })
})
