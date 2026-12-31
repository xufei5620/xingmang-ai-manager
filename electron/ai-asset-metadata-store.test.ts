import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AiAssetMetadataStore, aiAssetMetadataShardOf, mergeAiAssetMetadataItems, parseTransferredAiAssetMetadataItems } from './ai-asset-metadata-store'

const roots: string[] = []
const assetId = 'a'.repeat(43)

function idFor(seed: string): string {
  return createHash('sha256').update(seed).digest('base64url')
}

/** An identifier other than `assetId` that lands in the same shard, so one shard holds both records. */
function idInShardOf(seed: string): string {
  const shard = aiAssetMetadataShardOf(assetId)
  for (let attempt = 0; ; attempt += 1) {
    const candidate = idFor(`${seed}-${attempt}`)
    if (candidate !== assetId && aiAssetMetadataShardOf(candidate) === shard) return candidate
  }
}

function shardPathOf(root: string, userId: number, id: string): string {
  return path.join(root, `user-${userId}`, 'asset-metadata', `shard-${aiAssetMetadataShardOf(id).toString(16)}.json`)
}

function busy(operation: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`EBUSY: resource busy or locked, ${operation}`), { code: 'EBUSY' })
}

/** Fails every open of one file the way an antivirus scan holding it does, until the returned function is called. */
function holdForScan(filePath: string): () => void {
  const open = fs.promises.open
  const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
    if (path.resolve(String(args[0])) === path.resolve(filePath)) throw busy('open')
    return open(...args)
  })
  return () => spy.mockRestore()
}

function shardFiles(accountRoot: string): string[] {
  const directory = path.join(accountRoot, 'asset-metadata')
  return fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => /^shard-[0-9a-f]\.json$/.test(name)).sort() : []
}

function readShards(accountRoot: string): { version: number; userId: number; shard: number; items: { assetId: string }[] }[] {
  return shardFiles(accountRoot).map((name) => JSON.parse(fs.readFileSync(path.join(accountRoot, 'asset-metadata', name), 'utf8')))
}

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-asset-metadata-'))
  roots.push(root)
  return {
    root,
    store: new AiAssetMetadataStore({
      outputRoot: root,
      now: () => new Date('2026-08-14T09:00:00.000Z'),
      randomUUID: () => 'metadata-backup-id',
    }),
  }
}

afterEach(() => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('AiAssetMetadataStore', () => {
  it('starts just the confirmed shard over, preserving the damaged bytes and the other recycle-bin marks', async () => {
    const { root, store } = fixture()
    const other = 'b'.repeat(43)
    await store.softDelete(7, other)
    await store.rename(7, assetId, '原名')
    const file = shardPathOf(root, 7, assetId)
    const broken = Buffer.from([0x7b, 0x22, 0xff, 0x22])
    fs.writeFileSync(file, broken)
    const listing = await store.getForLibrary(7, true)
    expect(listing.unavailable?.(assetId)).toBe(true)
    expect(listing.recoveryId).toMatch(/^[a-f0-9]{32}$/)
    expect((await store.getForLibrary(7, true)).recoveryId).toBe(listing.recoveryId)
    await expect(store.recoverMetadata(8, listing.recoveryId!, () => true)).resolves.toBe(false)
    await expect(store.recoverMetadata(7, listing.recoveryId!, () => false)).resolves.toBe(false)
    expect(fs.readFileSync(file)).toEqual(broken)
    expect(fs.readdirSync(path.dirname(file))).toHaveLength(2)
    const recover = () => store.recoverMetadata(7, listing.recoveryId!, () => true)
    await expect(Promise.all([recover(), recover()])).resolves.toEqual([true, false])
    const backups = fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.bak'))
    expect(backups).toHaveLength(1)
    expect(fs.readFileSync(path.join(path.dirname(file), backups[0]))).toEqual(broken)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 5, userId: 7, shard: aiAssetMetadataShardOf(assetId), items: [] })
    const sibling = idInShardOf('new')
    await store.setSource(7, sibling, 'generated', '新图')
    const next = await new AiAssetMetadataStore({ outputRoot: root }).getForLibrary(7, true)
    expect(next.unavailable).toBeUndefined()
    expect(next.recoveryId).toBeUndefined()
    expect(next.records[sibling].prompt).toBe('新图')
    expect(next.records[other].deletedAt).toBeDefined()
  })

  it.each([
    '{"version":5,"userId":7,"shard":',
    '{"version":5,"userId":7,"shard": \r\n',
  ])('offers recovery for a nonzero shard cut off before its number and waits for confirmation: %j', async (content) => {
    const { root, store } = fixture()
    expect(aiAssetMetadataShardOf(assetId)).not.toBe(0)
    await store.rename(7, assetId, '原名')
    const file = shardPathOf(root, 7, assetId)
    fs.writeFileSync(file, content)
    const listing = await store.getForLibrary(7, true)
    expect(listing.unavailable?.(assetId)).toBe(true)
    expect(listing.recoveryId).toBeDefined()
    expect(fs.readFileSync(file, 'utf8')).toBe(content)
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)])

    await expect(store.recoverMetadata(7, listing.recoveryId!, () => true)).resolves.toBe(true)
    const backup = fs.readdirSync(path.dirname(file)).find((name) => name.endsWith('.bak'))
    expect(fs.readFileSync(path.join(path.dirname(file), backup!), 'utf8')).toBe(content)
    expect((await store.getForLibrary(7, true)).unavailable).toBeUndefined()
  })

  it('only offers to start over for confirmed damage, not a busy, future, oversized or foreign file', async () => {
    const { root } = fixture()
    const store = new AiAssetMetadataStore({ outputRoot: root, maximumShardBytes: 256 })
    const file = shardPathOf(root, 7, assetId)
    await store.rename(7, assetId, '原名')
    const release = holdForScan(file)
    expect(await store.getForLibrary(7, true)).not.toHaveProperty('recoveryId')
    release()
    const shard = aiAssetMetadataShardOf(assetId)
    for (const content of [
      ' '.repeat(257),
      '{"version":6,"userId":7,"items":[',
      '{"version":6,"userId":7,"shard":',
      '{"version":5,"userId":8,"shard":',
      '{"version":5,"userId":7,"shard":0',
      `{"version":5,"userId":7,"shard":${shard},"shard":`,
      JSON.stringify({ version: 6, userId: 7, shard, items: [] }),
      JSON.stringify({ version: 5, userId: 8, shard, items: [] }),
      JSON.stringify({ version: 5, userId: 7, shard: (shard + 1) % 16, items: [] }),
    ]) {
      fs.writeFileSync(file, content)
      const listing = await store.getForLibrary(7, true)
      expect(listing.unavailable?.(assetId)).toBe(true)
      expect(listing.recoveryId).toBeUndefined()
      expect(fs.readFileSync(file, 'utf8')).toBe(content)
    }
    fs.writeFileSync(file, JSON.stringify({ version: 5, userId: 7, shard, items: [null] }))
    expect((await store.getForLibrary(7, true)).recoveryId).toBeDefined()
  })

  it('never applies a confirmation to a file changed while the warning was open', async () => {
    const { root, store } = fixture()
    const file = shardPathOf(root, 7, assetId)
    await store.rename(7, assetId, '客户修好的名字')
    const original = fs.readFileSync(file)
    fs.writeFileSync(file, '{bad')
    const { recoveryId } = await store.getForLibrary(7, true)
    expect(recoveryId).toBeDefined()
    fs.writeFileSync(file, '{new')
    await expect(store.recoverMetadata(7, recoveryId!, () => true)).resolves.toBe(false)
    const next = await store.getForLibrary(7, true)
    expect(next.recoveryId).not.toBe(recoveryId)
    fs.writeFileSync(file, original)
    await expect(store.recoverMetadata(7, next.recoveryId!, () => true)).resolves.toBe(false)
    expect(fs.readFileSync(file)).toEqual(original)
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)])
  })

  it('does not reset a future layout even if the name in it is not valid UTF-8', async () => {
    const { root, store } = fixture()
    const file = shardPathOf(root, 7, assetId)
    await store.rename(7, assetId, '名字')
    const bytes = Buffer.from(fs.readFileSync(file, 'utf8').replace('"version":5', '"version":6'))
    bytes[bytes.indexOf('名字')] = 0xff
    fs.writeFileSync(file, bytes)
    const listing = await store.getForLibrary(7, true)
    expect(listing.unavailable?.(assetId)).toBe(true)
    expect(listing.recoveryId).toBeUndefined()
    expect(fs.readFileSync(file)).toEqual(bytes)
  })

  it('preserves damage on a backup failure and rechecks the source after a slow backup', async () => {
    const { root, store } = fixture()
    await store.rename(7, assetId, '外面修好了')
    const file = shardPathOf(root, 7, assetId)
    const original = fs.readFileSync(file)
    fs.writeFileSync(file, '{broken')
    const { recoveryId } = await store.getForLibrary(7, true)
    const recover = () => store.recoverMetadata(7, recoveryId!, () => true)
    const rename = fs.promises.rename
    const write = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Object.assign(new Error('磁盘满了'), { code: 'ENOSPC' }))
    await expect(recover()).rejects.toThrow()
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken')
    expect(fs.readdirSync(path.dirname(file))).toEqual([path.basename(file)])
    write.mockImplementationOnce(async (from, to) => {
      await rename(from, to)
      await new Promise((resolve) => setTimeout(resolve, 150))
      fs.writeFileSync(file, original)
    })
    await expect(recover()).rejects.toThrow('变化')
    expect(fs.readFileSync(file)).toEqual(original)
    const backup = fs.readdirSync(path.dirname(file)).find((name) => name.endsWith('.bak'))
    expect(fs.readFileSync(path.join(path.dirname(file), backup!), 'utf8')).toBe('{broken')
  })

  it('requires separate confirmation for each damaged shard', async () => {
    const { root, store } = fixture()
    const other = 'b'.repeat(43)
    await store.rename(7, assetId, '甲')
    await store.rename(7, other, '乙')
    for (const id of [assetId, other]) fs.writeFileSync(shardPathOf(root, 7, id), '{broken')
    const first = await store.getForLibrary(7, true)
    await expect(store.recoverMetadata(7, first.recoveryId!, () => true)).resolves.toBe(true)
    const second = await store.getForLibrary(7, true)
    expect(second.unavailable?.(assetId)).not.toEqual(second.unavailable?.(other))
    expect(second.recoveryId).not.toBe(first.recoveryId)
    await expect(store.recoverMetadata(7, first.recoveryId!, () => true)).resolves.toBe(false)
    await expect(store.recoverMetadata(7, second.recoveryId!, () => true)).resolves.toBe(true)
    expect((await store.getForLibrary(7, true)).unavailable).toBeUndefined()
  })

  it('archives the confirmed broken legacy file without discarding existing shards', async () => {
    const { root, store } = fixture()
    await store.rename(7, assetId, '保留的名字')
    const directory = path.join(root, 'user-7')
    const file = path.join(directory, 'asset-metadata.json')
    fs.writeFileSync(file, '{broken')
    const { recoveryId, unavailable } = await store.getForLibrary(7, true)
    expect(unavailable?.(assetId)).toBe(true)
    expect(recoveryId).toBeDefined()
    await expect(store.recoverMetadata(7, recoveryId!, () => true)).resolves.toBe(true)
    expect(fs.existsSync(file)).toBe(false)
    const backup = fs.readdirSync(directory).find((name) => name.endsWith('.bak'))
    expect(fs.readFileSync(path.join(directory, backup!), 'utf8')).toBe('{broken')
    expect((await store.getAll(7))[assetId].displayName).toBe('保留的名字')
  })

  it('does not replace a broken shard or let an older name hide an unreadable recycle-bin mark', async () => {
    const { root, store } = fixture()
    const other = 'b'.repeat(43)
    const updatedAt = '2026-08-01T00:00:00.000Z'
    await store.softDelete(7, assetId)
    const file = shardPathOf(root, 7, assetId)
    const original = fs.readFileSync(file)
    fs.writeFileSync(file, '{broken')
    const legacy = path.join(root, 'user-7', 'asset-metadata.json')
    const old = JSON.stringify({ version: 4, userId: 7, items: [
      { assetId, displayName: '已放进回收站', updatedAt },
      { assetId: other, displayName: '另一天', tags: ['保留'], updatedAt },
    ] })
    fs.writeFileSync(legacy, old)

    await expect(store.getAll(7)).rejects.toThrow('回收站')
    await expect(store.getMany(7, [assetId])).rejects.toThrow('回收站')
    const partial = await store.getForLibrary(7)
    expect(partial.unavailable?.(assetId)).toBe(true)
    expect(partial.unavailable?.(other)).toBe(false)
    expect(partial.records).toEqual({ [other]: { displayName: '另一天', tags: ['保留'], updatedAt } })
    expect(shardFiles(path.dirname(legacy))).toEqual([path.basename(file)])
    await expect(store.updatePreferences(7, assetId, { tags: ['新标签'] })).rejects.toThrow('回收站')
    await expect(store.softDelete(7, idInShardOf('sibling'))).rejects.toThrow('回收站')
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken')
    expect(fs.readFileSync(legacy, 'utf8')).toBe(old)
    await expect(store.getMany(7, [other])).resolves.toMatchObject({ [other]: { displayName: '另一天', tags: ['保留'] } })
    fs.writeFileSync(file, original)
    await expect(store.getAll(7)).resolves.toMatchObject({
      [assetId]: { displayName: '已放进回收站', deletedAt: '2026-08-14T09:00:00.000Z' },
      [other]: { displayName: '另一天', tags: ['保留'] },
    })
  })

  it('moves assets to the recycle bin and back without touching any file', async () => {
    const { store } = fixture()
    await store.rename(7, assetId, '产品主视觉')
    await expect(store.softDelete(7, assetId)).resolves.toMatchObject({ deletedAt: '2026-08-14T09:00:00.000Z' })
    // The logical record survives the delete: restoring has to give the name
    // and tags back, not an anonymous file.
    await expect(store.getMany(7, [assetId])).resolves.toMatchObject({
      [assetId]: { displayName: '产品主视觉', deletedAt: '2026-08-14T09:00:00.000Z' },
    })
    await expect(store.restore(7, assetId)).resolves.toMatchObject({ displayName: '产品主视觉' })
    expect((await store.getMany(7, [assetId]))[assetId]?.deletedAt).toBeUndefined()
  })

  it('keeps the moment an asset was first thrown away', async () => {
    // Otherwise re-deleting would shuffle the bin, and a bin ordered by
    // anything other than when things went in is not a bin.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-asset-metadata-'))
    roots.push(root)
    let clock = new Date('2026-08-14T09:00:00.000Z')
    const store = new AiAssetMetadataStore({ outputRoot: root, now: () => clock })
    await store.softDelete(7, assetId)
    clock = new Date('2026-08-15T09:00:00.000Z')
    await expect(store.softDelete(7, assetId)).resolves.toMatchObject({ deletedAt: '2026-08-14T09:00:00.000Z' })
  })

  it('refuses to restore something that was never deleted', async () => {
    const { store } = fixture()
    await expect(store.restore(7, assetId)).rejects.toThrow('不在回收站')
    await store.rename(7, assetId, '产品主视觉')
    await expect(store.restore(7, assetId)).rejects.toThrow('不在回收站')
  })

  it('brings a recycled asset back with its name, tags and favorite when it is stored again (R28-7)', async () => {
    // The stores are content-addressed, so importing a file again returns the
    // id of the copy in the bin; recording its source is that second import.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-asset-metadata-'))
    roots.push(root)
    let clock = new Date('2026-08-14T09:00:00.000Z')
    const store = new AiAssetMetadataStore({ outputRoot: root, now: () => clock })
    await store.rename(7, assetId, '产品主视觉')
    await store.updatePreferences(7, assetId, { favorite: true, tags: ['角色'] })
    await store.setSource(7, assetId, 'generated', '一只猫')
    await store.softDelete(7, assetId)

    clock = new Date('2026-08-15T09:00:00.000Z')
    const stored = await store.setSource(7, assetId, 'imported')
    expect(stored).not.toHaveProperty('deletedAt')
    const expected = {
      displayName: '产品主视觉',
      favorite: true,
      tags: ['角色'],
      source: 'imported',
      prompt: '一只猫',
      updatedAt: '2026-08-15T09:00:00.000Z',
    }
    await expect(store.getMany(7, [assetId])).resolves.toEqual({ [assetId]: expected })
    await expect(new AiAssetMetadataStore({ outputRoot: root }).getMany(7, [assetId])).resolves.toEqual({ [assetId]: expected })
    await expect(store.restore(7, assetId)).rejects.toThrow('不在回收站')
  })

  it('forgets a record entirely so it cannot outlive its file', async () => {
    const { store } = fixture()
    await store.rename(7, assetId, '产品主视觉')
    await store.forget(7, assetId)
    await expect(store.getMany(7, [assetId])).resolves.toEqual({})
    // Idempotent: purging twice must not fail the second caller.
    await expect(store.forget(7, assetId)).resolves.toBeUndefined()
  })

  it('reads state written by version 2 and rejects a deletedAt it cannot parse', async () => {
    const { root, store } = fixture()
    const accountRoot = path.join(root, 'user-7')
    fs.mkdirSync(accountRoot, { recursive: true })
    fs.writeFileSync(path.join(accountRoot, 'asset-metadata.json'), JSON.stringify({
      version: 2,
      userId: 7,
      items: [{ assetId, displayName: '旧名称', updatedAt: '2026-08-01T00:00:00.000Z' }],
    }), 'utf8')
    await expect(store.getMany(7, [assetId])).resolves.toMatchObject({ [assetId]: { displayName: '旧名称' } })

    const otherRoot = path.join(root, 'user-8')
    fs.mkdirSync(otherRoot, { recursive: true })
    fs.writeFileSync(path.join(otherRoot, 'asset-metadata.json'), JSON.stringify({
      version: 3,
      userId: 8,
      items: [{ assetId, deletedAt: 'yesterday', updatedAt: '2026-08-01T00:00:00.000Z' }],
    }), 'utf8')
    // Unparseable state must keep blocking a fallback to an unnamed, visible asset.
    await expect(store.getMany(8, [assetId])).rejects.toThrow('回收站')
    expect(fs.readdirSync(otherRoot)).toEqual(['asset-metadata.json'])
    expect(fs.readFileSync(path.join(otherRoot, 'asset-metadata.json'), 'utf8')).toContain('yesterday')
  })

  it('records the generating prompt beside the source and keeps it out of user edits', async () => {
    const { root, store } = fixture()
    await store.setSource(7, assetId, 'generated', '  一只在雨里的橘猫\u0007，霓虹灯背景  ')
    // Control characters would corrupt the stored view and are never typed.
    await expect(store.getMany(7, [assetId])).resolves.toMatchObject({
      [assetId]: { source: 'generated', prompt: '一只在雨里的橘猫 ，霓虹灯背景' },
    })

    // Renaming, tagging and re-marking the source must not disturb the record
    // of how the asset came to exist.
    await store.rename(7, assetId, '橘猫海报')
    await store.updatePreferences(7, assetId, { favorite: true })
    await store.setSource(7, assetId, 'generated')
    const restarted = new AiAssetMetadataStore({ outputRoot: root })
    await expect(restarted.getMany(7, [assetId])).resolves.toMatchObject({
      [assetId]: { prompt: '一只在雨里的橘猫 ，霓虹灯背景', displayName: '橘猫海报', favorite: true },
    })

    await expect(store.setSource(7, assetId, 'generated', '   ')).rejects.toThrow('提示词格式错误')
    await expect(store.setSource(7, assetId, 'generated', 42 as unknown as string)).rejects.toThrow('提示词格式错误')
  })

  it('persists UTF-8 display names while isolating the same asset id by account', async () => {
    const { root, store } = fixture()
    await expect(store.rename(7, assetId, ' 产品主视觉 ')).resolves.toMatchObject({
      assetId,
      displayName: '产品主视觉',
      updatedAt: '2026-08-14T09:00:00.000Z',
    })
    await expect(store.getMany(8, [assetId])).resolves.toEqual({})
    await expect(store.getMany(7, [assetId])).resolves.toEqual({
      [assetId]: { displayName: '产品主视觉', updatedAt: '2026-08-14T09:00:00.000Z' },
    })

    const restarted = new AiAssetMetadataStore({ outputRoot: root })
    await expect(restarted.getMany(7, [assetId])).resolves.toMatchObject({
      [assetId]: { displayName: '产品主视觉' },
    })
  })

  it('persists favorites, bounded tags, source and recent usage independently from display names', async () => {
    const { root, store } = fixture()
    await expect(store.updatePreferences(7, assetId, { favorite: true, tags: ['角色', '主视觉'] })).resolves.toMatchObject({
      assetId,
      favorite: true,
      tags: ['角色', '主视觉'],
    })
    await store.setSource(7, assetId, 'imported')
    await store.markUsed(7, assetId)

    const restarted = new AiAssetMetadataStore({ outputRoot: root })
    await expect(restarted.getMany(7, [assetId])).resolves.toEqual({
      [assetId]: {
        favorite: true,
        tags: ['角色', '主视觉'],
        source: 'imported',
        lastUsedAt: '2026-08-14T09:00:00.000Z',
        updatedAt: '2026-08-14T09:00:00.000Z',
      },
    })
    await expect(store.updatePreferences(7, assetId, { favorite: false, tags: [] })).resolves.not.toHaveProperty('favorite')
    await expect(store.getMany(7, [assetId])).resolves.toMatchObject({ [assetId]: { source: 'imported' } })
  })

  it('appends a tag next to the user tags and leaves a duplicate or full list as it is', async () => {
    const { root, store } = fixture()
    await store.setSource(7, assetId, 'generated', '一只猫')
    await expect(store.addTag(7, assetId, '已停止，但已扣费')).resolves.toMatchObject({ tags: ['已停止，但已扣费'], source: 'generated' })
    await store.updatePreferences(7, assetId, { tags: ['已停止，但已扣费', '角色'] })
    await expect(store.addTag(7, assetId, '已停止，但已扣费')).resolves.toMatchObject({ tags: ['已停止，但已扣费', '角色'] })
    await expect(store.addTag(7, assetId, '主视觉')).resolves.toMatchObject({ tags: ['已停止，但已扣费', '角色', '主视觉'] })

    const full = Array.from({ length: 12 }, (_, index) => `标签${index}`)
    await store.updatePreferences(7, assetId, { tags: full })
    await expect(store.addTag(7, assetId, '再加一个')).resolves.toMatchObject({ tags: full })
    await expect(store.addTag(7, assetId, 'x'.repeat(33))).rejects.toThrow('标签格式错误')

    const restarted = new AiAssetMetadataStore({ outputRoot: root })
    await expect(restarted.getMany(7, [assetId])).resolves.toMatchObject({ [assetId]: { tags: full, prompt: '一只猫' } })
    await expect(restarted.getMany(8, [assetId])).resolves.toEqual({})
  })

  it('migrates version 1 metadata and rejects invalid or duplicate tags', async () => {
    const { root, store } = fixture()
    const accountRoot = path.join(root, 'user-7')
    fs.mkdirSync(accountRoot, { recursive: true })
    fs.writeFileSync(path.join(accountRoot, 'asset-metadata.json'), JSON.stringify({
      version: 1,
      userId: 7,
      items: [{ assetId, displayName: '旧名称', updatedAt: '2026-08-14T08:00:00.000Z' }],
    }), 'utf8')
    await expect(store.getMany(7, [assetId])).resolves.toMatchObject({ [assetId]: { displayName: '旧名称' } })
    await store.markUsed(7, assetId)
    expect(readShards(accountRoot)).toEqual([expect.objectContaining({
      version: 5,
      userId: 7,
      items: [expect.objectContaining({ assetId, displayName: '旧名称', lastUsedAt: '2026-08-14T09:00:00.000Z' })],
    })])
    expect(fs.existsSync(path.join(accountRoot, 'asset-metadata.json'))).toBe(false)

    await expect(store.updatePreferences(7, assetId, { tags: ['重复', '重复'] })).rejects.toThrow('不能重复')
    await expect(store.updatePreferences(7, assetId, { tags: ['x'.repeat(33)] })).rejects.toThrow('标签格式错误')
    await expect(store.updatePreferences(7, assetId, { tags: Array.from({ length: 13 }, (_, index) => String(index)) })).rejects.toThrow('标签格式错误')
  })

  it('accepts 1-120 characters and rejects empty, oversized or path-like names', async () => {
    const { store } = fixture()
    await expect(store.rename(7, assetId, '名')).resolves.toMatchObject({ displayName: '名' })
    await expect(store.rename(7, assetId, 'x'.repeat(120))).resolves.toMatchObject({ displayName: 'x'.repeat(120) })
    for (const name of ['', '   ', 'x'.repeat(121), 'bad\0name', 'folder/name', 'folder\\name']) {
      await expect(store.rename(7, assetId, name)).rejects.toThrow('显示名称格式错误')
    }
  })

  it('leaves malformed single-file state intact and resumes only after it can be read', async () => {
    const { root, store } = fixture()
    const accountRoot = path.join(root, 'user-7')
    fs.mkdirSync(accountRoot, { recursive: true })
    fs.writeFileSync(path.join(accountRoot, 'asset-metadata.json'), '{broken', 'utf8')

    await expect(store.getMany(7, [assetId])).rejects.toThrow('回收站')
    await expect(store.rename(7, assetId, '不能覆盖')).rejects.toThrow('回收站')
    expect((await store.getForLibrary(7)).unavailable?.(assetId)).toBe(true)
    expect(fs.readdirSync(accountRoot)).toEqual(['asset-metadata.json'])
    expect(fs.readFileSync(path.join(accountRoot, 'asset-metadata.json'), 'utf8')).toBe('{broken')
    fs.writeFileSync(path.join(accountRoot, 'asset-metadata.json'), JSON.stringify({ version: 4, userId: 7, items: [] }))
    await store.rename(7, assetId, '恢复后的名称')
    expect(readShards(accountRoot)).toEqual([{
      version: 5,
      userId: 7,
      shard: aiAssetMetadataShardOf(assetId),
      items: [{ assetId, displayName: '恢复后的名称', updatedAt: '2026-08-14T09:00:00.000Z' }],
    }])
    // The new layout never writes the single file again.
    expect(fs.existsSync(path.join(accountRoot, 'asset-metadata.json'))).toBe(false)
  })

  it('refuses a shard holding a record that belongs to another shard and leaves it in place', async () => {
    const { root, store } = fixture()
    const shardDirectory = path.join(root, 'user-7', 'asset-metadata')
    fs.mkdirSync(shardDirectory, { recursive: true })
    const wrong = (aiAssetMetadataShardOf(assetId) + 1) % 16
    const misplaced = path.join(shardDirectory, `shard-${wrong.toString(16)}.json`)
    fs.writeFileSync(misplaced, JSON.stringify({
      version: 5,
      userId: 7,
      shard: wrong,
      items: [{ assetId, displayName: '放错了', updatedAt: '2026-08-01T00:00:00.000Z' }],
    }), 'utf8')

    await expect(store.getAll(7)).rejects.toThrow('回收站')
    expect(fs.existsSync(misplaced)).toBe(true)
    expect(fs.readdirSync(shardDirectory)).toEqual([path.basename(misplaced)])
    expect(fs.readFileSync(misplaced, 'utf8')).toContain('放错了')
  })

  it('leaves a shard it cannot read right now as it is and saves nothing over it', async () => {
    const { root, store } = fixture()
    const sibling = idInShardOf('sibling')
    await store.rename(7, assetId, '产品主视觉')
    await store.updatePreferences(7, assetId, { favorite: true, tags: ['海报'] })
    await store.softDelete(7, sibling)
    const shardPath = shardPathOf(root, 7, assetId)
    const before = fs.readFileSync(shardPath, 'utf8')
    const release = holdForScan(shardPath)

    // Read as empty, the next save would write one record over the name, the
    // tags, the favorite and the recycle-bin mark beside it (R28-5).
    await expect(store.getAll(7)).rejects.toThrow('EBUSY')
    await expect(store.getMany(7, [assetId])).rejects.toThrow('EBUSY')
    await expect(store.updatePreferences(7, sibling, { favorite: true })).rejects.toThrow('EBUSY')
    await expect(store.markUsed(7, assetId)).rejects.toThrow('EBUSY')
    expect(fs.readFileSync(shardPath, 'utf8')).toBe(before)
    expect(fs.readdirSync(path.dirname(shardPath)).filter((name) => name.endsWith('.bak'))).toEqual([])

    release()
    await store.updatePreferences(7, sibling, { favorite: true })
    await expect(store.getAll(7)).resolves.toEqual({
      [assetId]: { displayName: '产品主视觉', favorite: true, tags: ['海报'], updatedAt: '2026-08-14T09:00:00.000Z' },
      [sibling]: { favorite: true, deletedAt: '2026-08-14T09:00:00.000Z', updatedAt: '2026-08-14T09:00:00.000Z' },
    })
  })

  it('never renames a broken shard, even when a rename would succeed', async () => {
    const { root, store } = fixture()
    const shardPath = shardPathOf(root, 7, assetId)
    fs.mkdirSync(path.dirname(shardPath), { recursive: true })
    fs.writeFileSync(shardPath, '{broken', 'utf8')
    const rename = vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(busy('rename'))

    await expect(store.rename(7, assetId, '新名字')).rejects.toThrow('回收站')
    expect(rename).not.toHaveBeenCalled()
    expect(fs.readFileSync(shardPath, 'utf8')).toBe('{broken')
    rename.mockRestore()

    await expect(store.rename(7, assetId, '新名字')).rejects.toThrow('回收站')
    expect(fs.readFileSync(shardPath, 'utf8')).toBe('{broken')
    expect(fs.readdirSync(path.dirname(shardPath))).toEqual([path.basename(shardPath)])
  })

  it('preserves unknown versions with random inputs even when the records look valid', async () => {
    const { root, store } = fixture()
    const file = shardPathOf(root, 7, assetId)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const updatedAt = '2026-08-01T00:00:00.000Z'
    await fc.assert(fc.asyncProperty(fc.integer({ min: 6 }), fc.boolean(), async (version, deleted) => {
      const items = [{ assetId, updatedAt, ...(deleted ? { deletedAt: updatedAt } : {}) }]
      const bytes = JSON.stringify({ version, userId: 7, shard: aiAssetMetadataShardOf(assetId), items })
      fs.writeFileSync(file, bytes)
      await expect(store.getMany(7, [assetId])).rejects.toThrow('回收站')
      await expect(store.forget(7, assetId)).rejects.toThrow('回收站')
      expect(fs.readFileSync(file, 'utf8')).toBe(bytes)
    }), { numRuns: 16 })
  })

  it('refuses to silently replace a damaged UTF-8 name on the next write', async () => {
    const { root, store } = fixture()
    await store.rename(7, assetId, '作品名字')
    const file = shardPathOf(root, 7, assetId)
    const bytes = fs.readFileSync(file)
    bytes[bytes.indexOf('作品名字')] = 0xff
    fs.writeFileSync(file, bytes)
    await expect(store.markUsed(7, assetId)).rejects.toThrow('回收站')
    expect((await store.getForLibrary(7)).unavailable?.(assetId)).toBe(true)
    expect(fs.readFileSync(file)).toEqual(bytes)
  })

  it('keeps an oversized shard in place until a reader can handle it', async () => {
    const { root, store } = fixture()
    await store.setSource(7, assetId, 'generated', '猫'.repeat(2_000))
    const shardPath = shardPathOf(root, 7, assetId)
    const size = fs.statSync(shardPath).size
    const smaller = new AiAssetMetadataStore({
      outputRoot: root,
      now: () => new Date('2026-08-14T09:00:00.000Z'),
      randomUUID: () => 'metadata-backup-id',
      maximumShardBytes: size - 1,
    })

    await expect(smaller.getAll(7)).rejects.toThrow('回收站')
    await expect(smaller.markUsed(7, assetId)).rejects.toThrow('回收站')
    expect(fs.statSync(shardPath).size).toBe(size)
    expect(fs.readdirSync(path.dirname(shardPath))).toEqual([path.basename(shardPath)])
    expect((await store.getAll(7))[assetId].prompt).toBe('猫'.repeat(2_000))
  })

  it('merges legacy records without dropping either side and is idempotent', async () => {
    const { store } = fixture()
    const other = 'b'.repeat(43)
    await store.updatePreferences(7, assetId, { favorite: true })
    const legacy = JSON.stringify({
      version: 4,
      userId: 7,
      items: [
        { assetId: other, tags: ['旧'], deletedAt: '2026-08-01T09:00:00.000Z', updatedAt: '2026-08-01T09:00:00.000Z' },
        { assetId, prompt: '一只猫', favorite: true, updatedAt: '2026-08-01T09:00:00.000Z' },
      ],
    })

    await store.mergeLegacy(7, legacy)
    const once = await store.getAll(7)
    await store.mergeLegacy(7, legacy)

    expect(once).toEqual({
      [assetId]: { favorite: true, prompt: '一只猫', updatedAt: '2026-08-14T09:00:00.000Z' },
      [other]: { tags: ['旧'], deletedAt: '2026-08-01T09:00:00.000Z', updatedAt: '2026-08-01T09:00:00.000Z' },
    })
    await expect(store.getAll(7)).resolves.toEqual(once)
  })

  it('keeps every prompt and still deletes long after the old single file would have filled up', async () => {
    // Before 0.2.24 one file held at most 2 MB and 5,000 records: with prompts
    // of about 300 characters it filled before 2,000 works, then new prompts
    // were dropped silently and, a little later, deleting failed too (M-1).
    const { root, store } = fixture()
    const prompt = '雨夜里的橘猫，霓虹灯倒影'.repeat(25)
    const items = Array.from({ length: 6_000 }, (_, index) => ({
      assetId: idFor(`asset-${index}`),
      source: 'generated',
      prompt,
      updatedAt: '2026-08-01T00:00:00.000Z',
    }))
    await store.mergeLegacy(7, JSON.stringify({ version: 4, userId: 7, items }))

    const accountRoot = path.join(root, 'user-7')
    const bytes = shardFiles(accountRoot)
      .reduce((total, name) => total + fs.statSync(path.join(accountRoot, 'asset-metadata', name)).size, 0)
    // Well past both old ceilings: 2 MB and 5,000 records.
    expect(bytes).toBeGreaterThan(2 * 2 * 1024 * 1024)

    const latest = idFor('asset-latest')
    await expect(store.setSource(7, latest, 'generated', prompt)).resolves.toMatchObject({ prompt })
    await expect(store.rename(7, latest, '最新一张')).resolves.toMatchObject({ displayName: '最新一张' })
    await expect(store.softDelete(7, items[0].assetId)).resolves.toMatchObject({ deletedAt: '2026-08-14T09:00:00.000Z' })
    await expect(store.restore(7, items[0].assetId)).resolves.not.toHaveProperty('deletedAt')
    await store.forget(7, items[1].assetId)

    const restarted = new AiAssetMetadataStore({ outputRoot: root })
    const all = await restarted.getAll(7)
    expect(Object.keys(all)).toHaveLength(6_000)
    expect(all[latest]).toMatchObject({ prompt, displayName: '最新一张' })
    expect(all[items[1].assetId]).toBeUndefined()
    expect(Object.values(all).every((record) => record.prompt === prompt)).toBe(true)
  })

  it('moves the single file into shards once and keeps it byte for byte as a backup', async () => {
    const { root, store } = fixture()
    const accountRoot = path.join(root, 'user-7')
    fs.mkdirSync(accountRoot, { recursive: true })
    const items = Array.from({ length: 40 }, (_, index) => ({
      assetId: idFor(`legacy-${index}`),
      displayName: `作品 ${index}`,
      ...(index % 3 === 0 ? { favorite: true } : {}),
      ...(index % 4 === 0 ? { tags: ['海报'] } : {}),
      ...(index % 5 === 0 ? { deletedAt: '2026-08-02T00:00:00.000Z' } : {}),
      source: 'generated',
      prompt: `第 ${index} 张的提示词`,
      updatedAt: '2026-08-01T00:00:00.000Z',
    }))
    const original = `${JSON.stringify({ version: 4, userId: 7, items }, null, 2)}\n`
    fs.writeFileSync(path.join(accountRoot, 'asset-metadata.json'), original, 'utf8')

    const migrated = await store.getAll(7)
    expect(migrated).toEqual(Object.fromEntries(items.map(({ assetId: id, ...metadata }) => [id, metadata])))
    expect(fs.readdirSync(accountRoot)).toEqual(['asset-metadata.json'])
    expect(fs.readFileSync(path.join(accountRoot, 'asset-metadata.json'), 'utf8')).toBe(original)
    await store.markUsed(7, items[1].assetId)
    expect(fs.existsSync(path.join(accountRoot, 'asset-metadata.json'))).toBe(false)
    expect(fs.readFileSync(path.join(accountRoot, 'asset-metadata.json.migrated-1786698000000-metadata-backup-id.bak'), 'utf8')).toBe(original)
    expect(readShards(accountRoot).flatMap((shard) => shard.items)).toHaveLength(40)

    // The backup is never merged again: something forgotten stays forgotten.
    await store.forget(7, items[0].assetId)
    const restarted = new AiAssetMetadataStore({ outputRoot: root })
    const after = await restarted.getAll(7)
    expect(after[items[0].assetId]).toBeUndefined()
    expect(Object.keys(after)).toHaveLength(39)
  })

  it('leaves a single file it cannot read where it is and adopts it once it can', async () => {
    const { root, store } = fixture()
    const accountRoot = path.join(root, 'user-7')
    fs.mkdirSync(accountRoot, { recursive: true })
    const legacyPath = path.join(accountRoot, 'asset-metadata.json')
    const content = JSON.stringify({ version: 4, userId: 7, items: [{ assetId, displayName: '旧名称', updatedAt: '2026-08-01T00:00:00.000Z' }] })
    fs.writeFileSync(legacyPath, content, 'utf8')
    // A second link makes the safe reader refuse the file, as an antivirus
    // lock would: it must not be taken for a broken file and set aside.
    const extraLink = path.join(root, 'extra-link.json')
    fs.linkSync(legacyPath, extraLink)
    const other = 'b'.repeat(43)

    await expect(store.getAll(7)).rejects.toThrow('单链接')
    await expect(store.rename(7, other, '升级后改的名')).rejects.toThrow('单链接')
    expect((await store.getForLibrary(7)).unavailable?.(assetId)).toBe(true)
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(content)
    expect(fs.readdirSync(accountRoot).filter((name) => name.endsWith('.bak'))).toEqual([])

    fs.rmSync(extraLink)
    await store.rename(7, other, '升级后改的名')
    await expect(store.getAll(7)).resolves.toMatchObject({
      [assetId]: { displayName: '旧名称' },
      [other]: { displayName: '升级后改的名' },
    })
    expect(fs.existsSync(legacyPath)).toBe(false)
  })

  it('keeps the single file and still shows its records while no shard can be written', async () => {
    const { root, store } = fixture()
    const accountRoot = path.join(root, 'user-7')
    fs.mkdirSync(accountRoot, { recursive: true })
    const legacyPath = path.join(accountRoot, 'asset-metadata.json')
    const content = JSON.stringify({ version: 4, userId: 7, items: [{ assetId, prompt: '一只猫', deletedAt: '2026-08-02T00:00:00.000Z', updatedAt: '2026-08-02T00:00:00.000Z' }] })
    fs.writeFileSync(legacyPath, content, 'utf8')
    // A plain file where the shard folder belongs: every shard write fails.
    const blocker = path.join(accountRoot, 'asset-metadata')
    fs.writeFileSync(blocker, '', 'utf8')

    await expect(store.getAll(7)).resolves.toEqual({
      [assetId]: { prompt: '一只猫', deletedAt: '2026-08-02T00:00:00.000Z', updatedAt: '2026-08-02T00:00:00.000Z' },
    })
    await expect(store.getMany(7, [assetId])).resolves.toMatchObject({ [assetId]: { prompt: '一只猫' } })
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(content)

    fs.rmSync(blocker)
    await expect(store.getAll(7)).resolves.toMatchObject({ [assetId]: { prompt: '一只猫' } })
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(content)
    await store.markUsed(7, assetId)
    expect(fs.existsSync(legacyPath)).toBe(false)
    expect(readShards(accountRoot).flatMap((shard) => shard.items)).toHaveLength(1)
  })

  it('lets the recycle bin empty a shard that is too full to take anything new', async () => {
    const { root, store } = fixture()
    await store.setSource(7, assetId, 'generated', '猫'.repeat(2_000))
    const accountRoot = path.join(root, 'user-7')
    const [name] = shardFiles(accountRoot)
    const size = fs.statSync(path.join(accountRoot, 'asset-metadata', name)).size
    // The ceiling sits just above this shard, so the reserve kept for the
    // recycle bin is all the room that is left.
    const full = new AiAssetMetadataStore({
      outputRoot: root,
      now: () => new Date('2026-08-14T09:00:00.000Z'),
      maximumShardBytes: size + 200,
    })

    await expect(full.rename(7, assetId, '新名字')).rejects.toThrow('安全上限')
    await expect(full.softDelete(7, assetId)).resolves.toMatchObject({ deletedAt: '2026-08-14T09:00:00.000Z' })
    await expect(full.restore(7, assetId)).resolves.not.toHaveProperty('deletedAt')
    await full.softDelete(7, assetId)
    await expect(full.forget(7, assetId)).resolves.toBeUndefined()
    await expect(full.getAll(7)).resolves.toEqual({})
  })

  it('merges a shard carried over from another folder and refuses one filed under the wrong shard', async () => {
    const { store } = fixture()
    const shard = aiAssetMetadataShardOf(assetId)
    const record = { assetId, favorite: true, updatedAt: '2026-08-01T00:00:00.000Z' }
    await store.mergeLegacy(7, JSON.stringify({ version: 5, userId: 7, shard, items: [record] }))
    await expect(store.getAll(7)).resolves.toEqual({ [assetId]: { favorite: true, updatedAt: '2026-08-01T00:00:00.000Z' } })

    await expect(store.mergeLegacy(7, JSON.stringify({ version: 5, userId: 7, shard: (shard + 1) % 16, items: [record] }))).rejects.toThrow()
    await expect(store.mergeLegacy(7, JSON.stringify({ version: 5, userId: 8, shard, items: [record] }))).rejects.toThrow()
    await expect(store.mergeLegacy(7, JSON.stringify({ version: 5, userId: 7, shard: 16, items: [] }))).rejects.toThrow()
  })

  it('refuses a legacy file for another account or one it cannot parse', async () => {
    const { store } = fixture()
    await expect(store.mergeLegacy(7, JSON.stringify({ version: 4, userId: 8, items: [] }))).rejects.toThrow()
    await expect(store.mergeLegacy(7, '{')).rejects.toThrow()
  })
})

describe('AiAssetMetadataStore.importMissing', () => {
  it('adds records this account does not have and leaves every local record as it is', async () => {
    const { store } = fixture()
    const other = idFor('imported-work')
    await store.rename(7, assetId, '本机的名字')
    await expect(store.importMissing(7, [
      { assetId, displayName: '另一台电脑的名字', favorite: true, updatedAt: '2026-11-01T00:00:00.000Z' },
      { assetId: other, displayName: '海报', tags: ['产品'], prompt: '猫', source: 'generated', updatedAt: '2026-11-01T00:00:00.000Z' },
    ])).resolves.toBe(1)
    const stored = await store.getMany(7, [assetId, other])
    expect(stored[assetId]).toMatchObject({ displayName: '本机的名字' })
    expect(stored[assetId]?.favorite).toBeUndefined()
    expect(stored[other]).toMatchObject({ displayName: '海报', tags: ['产品'], prompt: '猫', source: 'generated' })
  })

  it('adds nothing on a second import of the same records', async () => {
    const { store } = fixture()
    const record = { assetId, displayName: '海报', updatedAt: '2026-11-01T00:00:00.000Z' }
    await expect(store.importMissing(7, [record])).resolves.toBe(1)
    await expect(store.importMissing(7, [record])).resolves.toBe(0)
  })
})

describe('parseTransferredAiAssetMetadataItems', () => {
  it('drops the recycle-bin mark and refuses records the store would not accept', () => {
    expect(parseTransferredAiAssetMetadataItems([
      { assetId, displayName: '海报', deletedAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z' },
    ])).toEqual([{ assetId, displayName: '海报', updatedAt: '2026-11-01T00:00:00.000Z' }])
    expect(() => parseTransferredAiAssetMetadataItems({})).toThrow()
    expect(() => parseTransferredAiAssetMetadataItems([{ assetId: '../escape', updatedAt: '2026-11-01T00:00:00.000Z' }])).toThrow()
  })
})

describe('aiAssetMetadataShardOf', () => {
  it('spreads identifiers over all sixteen shards', () => {
    const counts = new Array<number>(16).fill(0)
    for (let index = 0; index < 1_600; index += 1) counts[aiAssetMetadataShardOf(idFor(String(index)))] += 1
    expect(counts.every((count) => count > 60 && count < 140)).toBe(true)
    expect(aiAssetMetadataShardOf(assetId)).toBe(aiAssetMetadataShardOf('a'.repeat(43)))
  })
})

describe('mergeAiAssetMetadataItems', () => {
  it('lets the newer record decide toggles and fills in write-once fields from the older one', () => {
    const merged = mergeAiAssetMetadataItems(
      [{ assetId, favorite: true, updatedAt: '2026-09-01T00:00:00.000Z', lastUsedAt: '2026-09-01T00:00:00.000Z' }],
      [{ assetId, displayName: '海报', source: 'generated', prompt: '猫', deletedAt: '2026-09-02T00:00:00.000Z', lastUsedAt: '2026-08-30T00:00:00.000Z', updatedAt: '2026-09-02T00:00:00.000Z' }],
    )
    expect(merged).toEqual([{
      assetId,
      displayName: '海报',
      source: 'generated',
      prompt: '猫',
      deletedAt: '2026-09-02T00:00:00.000Z',
      lastUsedAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-02T00:00:00.000Z',
    }])
  })
})
