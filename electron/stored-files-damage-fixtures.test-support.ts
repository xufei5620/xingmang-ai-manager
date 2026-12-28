import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import type { SafeStorageLike } from './account-session-store'
import { isRecord } from './input-guards'

const damageKinds = ['empty', 'truncated', 'garbled', 'unknown', 'future'] as const
export type Damage = typeof damageKinds[number]

// Only the test envelope is reversible here. No operating system credentials
// or real account directories are used, even for the encrypted stores.
export const fakeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (text: string) => Buffer.from(text),
  decryptString: (bytes: Buffer) => bytes.toString('utf8'),
} satisfies SafeStorageLike

async function withStore<T>(run: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), 'xm-damage-'))
  try {
    return await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

export function damageSuite(name: string, check: (root: string, kind: Damage) => Promise<void>): void {
  describe(name, () => {
    it.each(damageKinds)('checks %s input in isolation', kind => withStore(root => check(root, kind)))
  })
}

interface DamageOptions {
  base64?: boolean
  // null means that this format has no version. In that case version is
  // simply an extra field, not evidence of downgrade protection.
  versionKey?: 'version' | 'formatVersion' | 'schemaVersion' | null
  newer?: number
}

function changedBytes(original: Buffer, kind: Damage, options: DamageOptions): Buffer {
  if (kind === 'empty') return Buffer.alloc(0)
  if (kind === 'truncated') return original.subarray(0, Math.floor(original.length / 2))
  if (kind === 'garbled') return Buffer.from([0xff, 0xfe, 0x80, 0x00, 0xc0, 0xaf])

  const text = options.base64 ? Buffer.from(original.toString(), 'base64').toString() : original.toString()
  const value: unknown = JSON.parse(text)
  if (!isRecord(value)) throw new Error('Expected a stored JSON object')
  if (kind === 'unknown') {
    value.futureOption = 'keep'
  } else {
    const key = options.versionKey ?? 'version'
    const newer = options.newer ?? 999
    if (options.versionKey !== null) {
      const current = value[key]
      if (typeof current !== 'number' || current >= newer) throw new Error('Expected an earlier numeric ' + key)
    }
    value[key] = newer
  }
  // Keep the writer's layout for stores that validate the serialized form.
  const indent = /^\{\n([ \t]+)"/.exec(text)?.[1]
  const updated = JSON.stringify(value, null, indent) + (text.endsWith('\n') ? '\n' : '')
  return options.base64 ? Buffer.from(Buffer.from(updated).toString('base64')) : Buffer.from(updated)
}

export async function damageFile(file: string, kind: Damage, options: DamageOptions = {}): Promise<Buffer> {
  const original = await readFile(file)
  const damaged = changedBytes(original, kind, options)
  expect(original.length).toBeGreaterThan(1)
  expect(damaged.equals(original)).toBe(false)
  await writeFile(file, damaged)
  return damaged
}

// X-29 只查不修。已复现的覆盖单列，准备、读写、清理出错仍让整套失败。
// 修复后把最后的断言转为普通用例，保留同一份复现。
export function knownOverwrite(name: string, probe: (root: string) => Promise<boolean>): void {
  describe(name, () => {
    let preserved: boolean
    beforeAll(async () => {
      preserved = await withStore(probe)
      expect(typeof preserved).toBe('boolean')
    })
    it.fails('preserves the newer file byte for byte (known loss, X-29)', () => {
      expect(preserved).toBe(true)
    })
  })
}
