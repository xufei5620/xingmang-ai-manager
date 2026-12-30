import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AiAssetMetadataStore, aiAssetMetadataShardOf } from './ai-asset-metadata-store'
import { createAiMediaAssetService, pageAiMediaLibraryRows, type AiMediaLibraryRow } from './ai-media-asset-service'
import { missingAiAssetMessages } from './ai-asset-missing'
import { recoveryVideoId } from './recovery-video-id'

function metadataStore(overrides: Record<string, unknown> = {}) {
  const metadata = {
    getAll: vi.fn(async () => ({})),
    rename: vi.fn(),
    updatePreferences: vi.fn(),
    markUsed: vi.fn(),
    setSource: vi.fn(),
    softDelete: vi.fn(),
    restore: vi.fn(),
    forget: vi.fn(),
    ...overrides,
  }
  return {
    ...metadata,
    getForLibrary: vi.fn(async () => ({ records: await metadata.getAll() })),
    getMany: vi.fn(async () => metadata.getAll()),
  }
}

const trashItem = vi.fn(async () => undefined)

function indexEntry(assetId: string, fileName: string, createdAt: string, mediaType: 'image' | 'video' | 'audio') {
  return { assetId, fileName, extension: fileName.split('.').pop() as string, createdAt, mediaType }
}

function emptyVideos() {
  return {
    listOwnedIndex: vi.fn(async () => []),
    readOwned: vi.fn(async () => { throw new Error(missingAiAssetMessages.video) }),
    saveAs: vi.fn(), contextMenu: vi.fn(),
  }
}

describe('createAiMediaAssetService', () => {
  it('reads recovered video details directly and blocks metadata changes and trash operations before lookup', async () => {
    const id = recoveryVideoId('12345678-9abc-4def-ab12-000000000000')
    const asset = {
      assetId: id, localUrl: `xingmang-asset://video/${id}`, fileName: 'asset.mp4', mimeType: 'video/mp4' as const,
      createdAt: '2026-12-19T12:34:56.000Z', durationSeconds: 12,
    }
    const videos = {
      ...emptyVideos(), resolveOwnedFilePath: vi.fn(), readOwnedMetadata: vi.fn(async () => asset),
      readOwned: vi.fn(async () => ({ asset, bytes: Buffer.from('recovered') })), saveAs: vi.fn(async () => true),
    }
    const images = { readOwned: vi.fn(), listOwnedIndex: vi.fn() }
    const metadata = metadataStore()
    const trash = vi.fn()
    const service = createAiMediaAssetService({ images: images as never, videos, metadata, trashItem: trash })
    for (const operation of [
      () => service.rename(7, id, '我的视频'), () => service.markUsed(7, id), () => service.setSource(7, id, 'imported'),
      () => service.updateMetadata(7, id, { favorite: true }), () => service.softDelete(7, id),
      () => service.restore(7, id), () => service.purge(7, id),
    ]) await expect(operation()).rejects.toThrow('只读')
    expect(trash).not.toHaveBeenCalled()
    expect(videos.resolveOwnedFilePath).not.toHaveBeenCalled()
    expect(videos.readOwnedMetadata).not.toHaveBeenCalled()
    await expect(service.readOwnedDetail(7, id)).resolves.toMatchObject({
      ...asset, mediaType: 'video', thumbnailUrl: expect.stringContaining(id), tags: [], favorite: false,
    })
    await expect(service.readOwned(7, id)).resolves.toMatchObject({ asset, bytes: Buffer.from('recovered') })
    await expect(service.saveAs(7, id)).resolves.toBe(true)
    await service.contextMenu(7, id)
    expect(videos.contextMenu).toHaveBeenCalledOnce()
    expect(videos.listOwnedIndex).not.toHaveBeenCalled()
    expect(images.listOwnedIndex).not.toHaveBeenCalled()
    expect(images.readOwned).not.toHaveBeenCalled()
    for (const action of Object.values(metadata)) expect(action).not.toHaveBeenCalled()
  })

  it('uses verified metadata for listing and tagging audio and video, and fetches bytes only on request', async () => {
    const videoId = 'v'.repeat(43)
    const audioId = 'a'.repeat(43)
    function store(kind: 'video' | 'audio', assetId: string, fileName: string) {
      const asset = { assetId, localUrl: `xingmang-asset://${kind}/${assetId}`, fileName, mimeType: kind === 'audio' ? 'audio/wav' : 'video/mp4', durationSeconds: 42 }
      return {
        listOwnedIndex: async () => [indexEntry(assetId, fileName, '2026-08-14T00:00:00.000Z', kind)],
        readOwned: vi.fn(async () => ({ asset, bytes: Buffer.from('media') })),
        readOwnedMetadata: vi.fn(async () => asset),
      }
    }
    const videos = store('video', videoId, 'movie.mp4')
    const audios = store('audio', audioId, 'sound.wav')
    const images = { listOwnedIndex: async () => [], readOwned: async () => { throw new Error(missingAiAssetMessages.image) } }
    const metadata = metadataStore({ setSource: vi.fn(async (_userId, assetId, source) => ({ assetId, source })) })
    const service = createAiMediaAssetService({ images: images as never, videos: videos as never, audios: audios as never, metadata, trashItem })
    expect((await service.listOwnedPage(7)).items).toMatchObject([{ durationSeconds: 42 }, { durationSeconds: 42 }])
    for (const [id, files] of [[videoId, videos], [audioId, audios]] as const) {
      await service.setSource(7, id, 'imported')
      expect(files.readOwnedMetadata).toHaveBeenCalledTimes(2)
      expect(files.readOwned).not.toHaveBeenCalled()
      await expect(service.readOwned(7, id)).resolves.toMatchObject({ bytes: Buffer.from('media') })
      expect(files.readOwned).toHaveBeenCalledExactlyOnceWith(7, id)
    }
    videos.readOwnedMetadata.mockRejectedValueOnce(new Error('文件损坏'))
    await expect(service.readOwnedDetail(7, videoId)).rejects.toThrow('AI 素材不存在或无权访问')
    expect(videos.readOwned).toHaveBeenCalledTimes(1)
  })

  it('combines images, videos and audio while preserving media filters and ownership resolution', async () => {
    const imageId = 'a'.repeat(43)
    const videoId = 'b'.repeat(43)
    const audioId = 'c'.repeat(43)
    const images = {
      listOwnedIndex: vi.fn(async () => [indexEntry(imageId, 'image.png', '2026-08-14T00:00:00.000Z', 'image' as const)]),
      readOwned: vi.fn(async (_userId: number, assetId: string) => {
        // The real store resolves by identifier, so the double must too:
        // `readOwned` without a kind hint probes images before video and audio.
        if (assetId !== imageId) throw new Error(missingAiAssetMessages.image)
        return {
          asset: { assetId: imageId, localUrl: `xingmang-asset://image/${imageId}`, mimeType: 'image/png' as const, fileName: 'image.png' },
          bytes: Buffer.from('image'),
        }
      }),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const videos = {
      listOwnedIndex: vi.fn(async () => [indexEntry(videoId, 'video.mp4', '2026-08-14T00:01:00.000Z', 'video' as const)]),
      readOwned: vi.fn(async () => ({
        asset: {
          assetId: videoId, localUrl: `xingmang-asset://video/${videoId}`, mimeType: 'video/mp4' as const,
          fileName: 'video.mp4', width: 1920, height: 1080, durationSeconds: 5.25,
        },
        bytes: Buffer.from('video'),
      })),
      saveAs: vi.fn(async () => true), contextMenu: vi.fn(async () => undefined),
    }
    const audios = {
      listOwnedIndex: vi.fn(async () => [indexEntry(audioId, 'audio.wav', '2026-08-14T00:02:00.000Z', 'audio' as const)]),
      readOwned: vi.fn(async () => ({
        asset: {
          assetId: audioId, localUrl: `xingmang-asset://audio/${audioId}`, mimeType: 'audio/wav' as const,
          fileName: 'audio.wav', durationSeconds: 1,
        },
        bytes: Buffer.from('audio'),
      })),
      saveAs: vi.fn(async () => true), contextMenu: vi.fn(async () => undefined),
    }
    const metadata = metadataStore()
    const service = createAiMediaAssetService({ images: images as never, videos: videos as never, audios: audios as never, metadata, trashItem })
    const page = await service.listOwnedPage(7)
    expect(page.items.map(({ mediaType }) => mediaType)).toEqual(['audio', 'video', 'image'])
    expect(page.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ mediaType: 'video', width: 1920, height: 1080, durationSeconds: 5.25 }),
      expect.objectContaining({ mediaType: 'audio', durationSeconds: 1 }),
    ]))
    expect(page.items.map(({ createdAt }) => createdAt)).toEqual([
      '2026-08-14T00:02:00.000Z', '2026-08-14T00:01:00.000Z', '2026-08-14T00:00:00.000Z',
    ])
    await expect(service.listOwnedPage(7, { mediaType: 'video' })).resolves.toMatchObject({ total: 1 })
    await expect(service.listOwnedPage(7, { mediaType: 'audio' })).resolves.toMatchObject({ total: 1 })
    await expect(service.readOwned(7, videoId)).resolves.toMatchObject({ bytes: Buffer.from('video') })
    await expect(service.readOwned(7, audioId, 'audio')).resolves.toMatchObject({ bytes: Buffer.from('audio') })
  })

  it('reads one asset as a library page lists it, from the bin too, reading a video once', async () => {
    const imageId = 'a'.repeat(43)
    const videoId = 'b'.repeat(43)
    const images = {
      listOwnedIndex: vi.fn(async () => [indexEntry(imageId, 'image.png', '2026-08-14T00:00:00.000Z', 'image' as const)]),
      readOwned: vi.fn(async () => ({
        asset: { assetId: imageId, localUrl: `xingmang-asset://image/${imageId}`, mimeType: 'image/png' as const, fileName: 'image.png', width: 64, height: 32 },
        bytes: Buffer.from('image'),
      })),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const videos = {
      listOwnedIndex: vi.fn(async () => [indexEntry(videoId, 'video.mp4', '2026-08-14T00:01:00.000Z', 'video' as const)]),
      readOwned: vi.fn(async () => ({
        asset: { assetId: videoId, localUrl: `xingmang-asset://video/${videoId}`, mimeType: 'video/mp4' as const, fileName: 'video.mp4', width: 320, height: 180, durationSeconds: 4 },
        bytes: Buffer.from('video'),
      })),
      saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const metadata = metadataStore({ getAll: vi.fn(async () => ({
      [imageId]: { displayName: '回收的图', favorite: true, tags: ['猫'], source: 'imported', deletedAt: '2026-08-15T00:00:00.000Z' },
      [videoId]: { displayName: '片段', source: 'generated', prompt: '海边' },
    })) })
    const service = createAiMediaAssetService({ images: images as never, videos: videos as never, metadata, trashItem })

    await expect(service.readOwnedDetail(7, imageId)).resolves.toEqual({
      assetId: imageId, localUrl: `xingmang-asset://image/${imageId}`, mimeType: 'image/png', fileName: 'image.png', width: 64, height: 32,
      createdAt: '2026-08-14T00:00:00.000Z', mediaType: 'image', thumbnailUrl: expect.stringContaining(imageId),
      displayName: '回收的图', favorite: true, tags: ['猫'], source: 'imported', deletedAt: '2026-08-15T00:00:00.000Z',
    })
    // The page lists the same picture only in the bin view.
    expect((await service.listOwnedPage(7)).items.map((item) => item.assetId)).toEqual([videoId])
    const video = await service.readOwnedDetail(7, videoId)
    expect(video).toMatchObject({ mediaType: 'video', displayName: '片段', source: 'generated', prompt: '海边', durationSeconds: 4 })
    expect(video).not.toHaveProperty('deletedAt')
    expect(videos.readOwned).toHaveBeenCalledTimes(2)
    videos.readOwned.mockClear()
    images.listOwnedIndex.mockClear()
    await service.readOwnedDetail(7, videoId)
    expect(videos.readOwned).toHaveBeenCalledTimes(1)
    expect(images.readOwned).toHaveBeenCalledTimes(1)
    // A known video is looked up in the video index alone.
    expect(images.listOwnedIndex).not.toHaveBeenCalled()

    await expect(service.readOwnedDetail(7, 'c'.repeat(43))).rejects.toThrow('AI 素材不存在或无权访问')
    // Indexed but no longer readable: refused, like a page leaves it out.
    videos.readOwned.mockRejectedValueOnce(new Error('文件损坏'))
    await expect(service.readOwnedDetail(7, videoId)).rejects.toThrow('AI 素材不存在或无权访问')
  })

  it('searches, sorts and counts across the whole library instead of an arbitrary prefix', async () => {
    // The library used to be truncated to 500 fully decoded assets before any
    // filter ran, so a match past that point was invisible and `total` reported
    // the size of the truncated slice as if it were the real count.
    const total = 640
    const entries = Array.from({ length: total }, (_, position) => {
      const assetId = `${String(position).padStart(3, '0')}${'z'.repeat(40)}`
      const minute = String(position % 60).padStart(2, '0')
      const hour = String(Math.floor(position / 60)).padStart(2, '0')
      return indexEntry(assetId, `asset-${position}.png`, `2026-08-14T${hour}:${minute}:00.000Z`, 'image' as const)
    })
    const needle = entries[600]
    const images = {
      listOwnedIndex: vi.fn(async () => entries),
      readOwned: vi.fn(async (_userId: number, assetId: string) => ({
        asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png' as const, fileName: `xingmang-${assetId}.png` },
        bytes: Buffer.from('image'),
      })),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const metadata = metadataStore({
      getAll: vi.fn(async () => ({ [needle.assetId]: { displayName: '罕见的锦鲤海报', updatedAt: '2026-08-14T02:00:00.000Z' } })),
    })
    const service = createAiMediaAssetService({ images: images as never, videos: emptyVideos() as never, metadata, trashItem })

    await expect(service.listOwnedPage(7)).resolves.toMatchObject({ total })
    await expect(service.listOwnedPage(7, { search: '锦鲤' })).resolves.toMatchObject({
      total: 1,
      hasMore: false,
      items: [{ assetId: needle.assetId, displayName: '罕见的锦鲤海报' }],
    })
    // Only the requested page is decoded; indexing itself reads no media.
    expect(images.readOwned).toHaveBeenCalledTimes(24 + 1)

    const deepPage = await service.listOwnedPage(7, { offset: 600, limit: 24, sort: 'created-asc' })
    expect(deepPage).toMatchObject({ total, offset: 600, hasMore: true })
    expect(deepPage.items).toHaveLength(24)
    expect(deepPage.items[0]?.assetId).toBe(entries[600]?.assetId)
  })

  it('merges logical names, searches them and renames without changing physical asset identity', async () => {
    const id = 'a'.repeat(43)
    const physical = {
      assetId: id,
      localUrl: `xingmang-asset://image/${id}`,
      mimeType: 'image/png' as const,
      fileName: `xingmang-${id}.png`,
    }
    const images = {
      listOwnedIndex: vi.fn(async () => [indexEntry(id, physical.fileName, '2026-08-14T00:00:00.000Z', 'image' as const)]),
      readOwned: vi.fn(async () => ({ asset: physical, bytes: Buffer.from('image') })),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const metadata = metadataStore({
      getAll: vi.fn(async () => ({ [id]: { displayName: '夏季新品主视觉', updatedAt: '2026-08-14T01:00:00.000Z' } })),
      rename: vi.fn(async (_userId: number, assetId: string, displayName: string) => ({
        assetId, displayName, updatedAt: '2026-08-14T02:00:00.000Z',
      })),
    })
    const service = createAiMediaAssetService({ images: images as never, videos: emptyVideos() as never, metadata, trashItem })

    await expect(service.listOwnedPage(7, { search: '新品' })).resolves.toMatchObject({
      total: 1,
      items: [{
        assetId: id,
        displayName: '夏季新品主视觉',
        fileName: physical.fileName,
        localUrl: physical.localUrl,
      }],
    })
    await expect(service.rename(7, id, '秋季主视觉')).resolves.toEqual({ assetId: id, displayName: '秋季主视觉' })
    expect(images.readOwned).toHaveBeenCalledWith(7, id)
    expect(metadata.rename).toHaveBeenCalledWith(7, id, '秋季主视觉')
    expect(physical).toMatchObject({ assetId: id, fileName: `xingmang-${id}.png`, localUrl: `xingmang-asset://image/${id}` })
  })

  it('falls back to the physical file name, drops unreadable files and refuses to rename a missing asset', async () => {
    const id = 'a'.repeat(43)
    const images = {
      listOwnedIndex: vi.fn(async () => [indexEntry(id, 'physical.png', '2026-08-14T00:00:00.000Z', 'image' as const)]),
      readOwned: vi.fn(async () => ({
        asset: { assetId: id, localUrl: `xingmang-asset://image/${id}`, mimeType: 'image/png' as const, fileName: 'physical.png' },
        bytes: Buffer.from('image'),
      })),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const metadata = metadataStore()
    const service = createAiMediaAssetService({ images: images as never, videos: emptyVideos() as never, metadata, trashItem })

    await expect(service.listOwnedPage(7)).resolves.toMatchObject({ items: [{ displayName: 'physical.png' }] })

    // A file removed between indexing and hydration leaves the page rather than
    // failing it, but it is still counted by the index that produced the page.
    images.readOwned.mockRejectedValueOnce(new Error(missingAiAssetMessages.image))
    await expect(service.listOwnedPage(7)).resolves.toMatchObject({ total: 1, items: [] })

    images.readOwned.mockRejectedValue(new Error(missingAiAssetMessages.image))
    await expect(service.rename(7, id, '不存在')).rejects.toThrow(missingAiAssetMessages.image)
    expect(metadata.rename).not.toHaveBeenCalled()
  })

  it('filters and stably sorts organization metadata while validating ownership before mutations', async () => {
    const firstId = 'a'.repeat(43)
    const secondId = 'b'.repeat(43)
    const physical = (assetId: string) => ({
      assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png' as const,
      fileName: `${assetId}.png`,
    })
    const images = {
      listOwnedIndex: vi.fn(async () => [
        indexEntry(firstId, `${firstId}.png`, '2026-08-14T00:00:00.000Z', 'image' as const),
        indexEntry(secondId, `${secondId}.png`, '2026-08-14T00:00:00.000Z', 'image' as const),
      ]),
      readOwned: vi.fn(async (_userId: number, assetId: string) => ({ asset: physical(assetId), bytes: Buffer.from('image') })),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const metadata = metadataStore({
      getAll: vi.fn(async () => ({
        [firstId]: { displayName: '同名', favorite: true, tags: ['角色'], source: 'imported', lastUsedAt: '2026-08-14T02:00:00.000Z', updatedAt: '2026-08-14T02:00:00.000Z' },
        [secondId]: { displayName: '同名', favorite: true, tags: ['场景'], source: 'generated', lastUsedAt: '2026-08-14T01:00:00.000Z', updatedAt: '2026-08-14T01:00:00.000Z' },
      })),
      updatePreferences: vi.fn(async (_userId: number, assetId: string, input: { favorite?: boolean; tags?: string[] }) => ({ assetId, ...input, updatedAt: '2026-08-14T03:00:00.000Z' })),
      markUsed: vi.fn(async (_userId: number, assetId: string) => ({ assetId, lastUsedAt: '2026-08-14T03:00:00.000Z', updatedAt: '2026-08-14T03:00:00.000Z' })),
      setSource: vi.fn(async (_userId: number, assetId: string, source: string) => ({ assetId, source, updatedAt: '2026-08-14T03:00:00.000Z' })),
    })
    const service = createAiMediaAssetService({
      images: images as never,
      videos: emptyVideos() as never,
      metadata: metadata as never,
      trashItem,
    })

    await expect(service.listOwnedPage(7, { view: 'favorites', source: 'imported', tag: '角色' })).resolves.toMatchObject({
      total: 1, items: [{ assetId: firstId, favorite: true, tags: ['角色'], source: 'imported' }],
    })
    await expect(service.listOwnedPage(7, { view: 'recent' })).resolves.toMatchObject({
      items: [{ assetId: firstId }, { assetId: secondId }],
    })
    await expect(service.listOwnedPage(7, { sort: 'name-asc' })).resolves.toMatchObject({
      items: [{ assetId: secondId }, { assetId: firstId }],
    })
    await expect(service.updateMetadata(7, firstId, { favorite: false, tags: [] })).resolves.toEqual({ assetId: firstId, favorite: false, tags: [] })
    await expect(service.markUsed(7, firstId)).resolves.toEqual({ assetId: firstId, lastUsedAt: '2026-08-14T03:00:00.000Z' })
    await expect(service.setSource(7, firstId, 'generated')).resolves.toEqual({ assetId: firstId, source: 'generated' })
    expect(images.readOwned).toHaveBeenCalledBefore(metadata.updatePreferences)
    expect(images.readOwned).toHaveBeenCalledBefore(metadata.markUsed)
    expect(images.readOwned).toHaveBeenCalledBefore(metadata.setSource)

    images.readOwned.mockRejectedValueOnce(new Error(missingAiAssetMessages.image))
    await expect(service.updateMetadata(7, firstId, { favorite: true })).rejects.toThrow(missingAiAssetMessages.image)
    expect(metadata.updatePreferences).toHaveBeenCalledTimes(1)
  })

  it('counts tag facets over the whole library rather than the current page', async () => {
    // The tray derived its tag chips from page.items, so the filter panel
    // changed every time the user turned a page.
    const ids = ['a', 'b', 'c'].map((letter) => letter.repeat(43))
    const images = {
      listOwnedIndex: vi.fn(async () => ids.map((assetId, position) => (
        indexEntry(assetId, `${assetId}.png`, `2026-08-14T00:0${position}:00.000Z`, 'image' as const)
      ))),
      readOwned: vi.fn(async (_userId: number, assetId: string) => ({
        asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png' as const, fileName: `${assetId}.png` },
        bytes: Buffer.from('image'),
      })),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const metadata = metadataStore({
      getAll: vi.fn(async () => ({
        [ids[0] as string]: { tags: ['角色', '海报'], updatedAt: '2026-08-14T02:00:00.000Z' },
        [ids[1] as string]: { tags: ['角色'], updatedAt: '2026-08-14T02:00:00.000Z' },
        [ids[2] as string]: { tags: ['场景'], updatedAt: '2026-08-14T02:00:00.000Z' },
      })),
    })
    const service = createAiMediaAssetService({ images: images as never, videos: emptyVideos() as never, metadata, trashItem })

    const firstPage = await service.listOwnedPage(7, { limit: 1 })
    expect(firstPage.items).toHaveLength(1)
    expect(firstPage.facets.tags).toEqual([
      { tag: '角色', count: 2 }, { tag: '场景', count: 1 }, { tag: '海报', count: 1 },
    ])
    const secondPage = await service.listOwnedPage(7, { limit: 1, offset: 1 })
    expect(secondPage.facets.tags).toEqual(firstPage.facets.tags)

    // Selecting a tag must not erase its siblings from the panel.
    const filtered = await service.listOwnedPage(7, { tag: '角色' })
    expect(filtered.total).toBe(2)
    expect(filtered.facets.tags).toEqual(firstPage.facets.tags)

    // Other filters do narrow the facet counts, so the panel stays truthful.
    const searched = await service.listOwnedPage(7, { search: ids[2] as string })
    expect(searched.facets.tags).toEqual([{ tag: '场景', count: 1 }])
  })

  it('rejects paging positions beyond the indexed ceiling', async () => {
    const service = createAiMediaAssetService({
      images: { listOwnedIndex: vi.fn(async () => []), readOwned: vi.fn(), copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn() } as never,
      videos: emptyVideos() as never,
      metadata: metadataStore() as never,
      trashItem,
    })
    await expect(service.listOwnedPage(7, { offset: 20_001 })).rejects.toThrow('AI 素材分页位置无效')
    await expect(service.listOwnedPage(7, { offset: 20_000 })).resolves.toMatchObject({ total: 0 })
  })

  it('finds work again by its prompt and by an identifier set resolved elsewhere', async () => {
    const ids = ['a', 'b', 'c'].map((letter) => letter.repeat(43))
    const prompt = '一只在雨里的橘猫，霓虹灯背景'
    const images = {
      listOwnedIndex: vi.fn(async () => ids.map((assetId, position) => (
        indexEntry(assetId, `${assetId}.png`, `2026-08-14T00:0${position}:00.000Z`, 'image' as const)
      ))),
      readOwned: vi.fn(async (_userId: number, assetId: string) => ({
        asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png' as const, fileName: `${assetId}.png` },
        bytes: Buffer.from('image'),
      })),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const metadata = metadataStore({
      getAll: vi.fn(async () => ({
        [ids[0] as string]: { prompt, updatedAt: '2026-08-14T02:00:00.000Z' },
        [ids[1] as string]: { prompt: `${prompt}，胶片颗粒感`, updatedAt: '2026-08-14T02:00:00.000Z' },
      })),
    })
    const service = createAiMediaAssetService({ images: images as never, videos: emptyVideos() as never, metadata, trashItem })

    // Free text search reaches the prompt, because that is what a person
    // remembers about an image they generated weeks ago.
    await expect(service.listOwnedPage(7, { search: '霓虹灯' })).resolves.toMatchObject({ total: 2 })
    // "Find similar" is exact, so a longer prompt that merely contains it is a
    // different piece of work.
    const same = await service.listOwnedPage(7, { prompt })
    expect(same.total).toBe(1)
    expect(same.items[0]).toMatchObject({ assetId: ids[0], prompt })
    // A run or source node is resolved to identifiers outside the service; the
    // restriction runs before paging so the total describes the whole set.
    await expect(service.listOwnedPage(7, { assetIds: [ids[1] as string, ids[2] as string], limit: 1 })).resolves.toMatchObject({
      total: 2, hasMore: true,
    })
    await expect(service.listOwnedPage(7, { assetIds: [] })).resolves.toMatchObject({ total: 0 })
  })

  it('moves assets to the recycle bin, restores them and only purges unreferenced files', async () => {
    const assetId = 'd'.repeat(43)
    const entry = indexEntry(assetId, 'image.png', '2026-08-14T00:00:00.000Z', 'image' as const)
    const images = {
      listOwnedIndex: vi.fn(async () => [entry]),
      readOwned: vi.fn(async (_userId: number, id: string) => ({
        asset: { assetId: id, localUrl: `xingmang-asset://image/${id}`, mimeType: 'image/png' as const, fileName: 'image.png' },
        bytes: Buffer.from('image'),
      })),
      resolveOwnedFilePath: vi.fn(async () => 'C:/store/image.png'),
      forgetOwned: vi.fn(),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const metadata = metadataStore({
      getAll: vi.fn(async () => ({})),
      softDelete: vi.fn(async (_userId: number, id: string) => ({ assetId: id, deletedAt: '2026-08-14T04:00:00.000Z', updatedAt: '2026-08-14T04:00:00.000Z' })),
      restore: vi.fn(async (_userId: number, id: string) => ({ assetId: id, updatedAt: '2026-08-14T05:00:00.000Z' })),
      forget: vi.fn(),
    })
    const trash = vi.fn(async () => undefined)
    const service = createAiMediaAssetService({ images: images as never, videos: emptyVideos() as never, metadata: metadata as never, trashItem: trash })

    await expect(service.softDelete(7, assetId)).resolves.toEqual({ assetId, deletedAt: '2026-08-14T04:00:00.000Z' })
    // Ownership is proven by reading the asset before any metadata is written.
    expect(images.readOwned).toHaveBeenCalledBefore(metadata.softDelete)
    await expect(service.restore(7, assetId)).resolves.toEqual({ assetId })

    // Purging is the only destructive step, so it hands the file to the OS
    // recycle bin rather than unlinking it, and forgets the metadata after.
    await expect(service.purge(7, assetId)).resolves.toEqual({ assetId })
    expect(trash).toHaveBeenCalledWith('C:/store/image.png')
    expect(metadata.forget).toHaveBeenCalledWith(7, assetId)

    images.readOwned.mockRejectedValueOnce(new Error(missingAiAssetMessages.image))
    await expect(service.purge(7, assetId)).rejects.toThrow('不存在或无权访问')
  })

  it('asks the store the library index named first when an action arrives with an id only', async () => {
    const imageId = 'e'.repeat(43)
    const videoId = 'f'.repeat(43)
    const images = {
      listOwnedIndex: vi.fn(async () => [indexEntry(imageId, 'image.png', '2026-08-14T00:00:00.000Z', 'image' as const)]),
      readOwned: vi.fn(async (_userId: number, assetId: string) => {
        if (assetId !== imageId) throw new Error(missingAiAssetMessages.image)
        return { asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png' as const, fileName: 'image.png' }, bytes: Buffer.from('image') }
      }),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const videos = {
      listOwnedIndex: vi.fn(async () => [indexEntry(videoId, 'video.mp4', '2026-08-14T00:01:00.000Z', 'video' as const)]),
      readOwned: vi.fn(async (_userId: number, assetId: string) => {
        if (assetId !== videoId) throw new Error(missingAiAssetMessages.video)
        return { asset: { assetId, localUrl: `xingmang-asset://video/${assetId}`, mimeType: 'video/mp4' as const, fileName: 'video.mp4' }, bytes: Buffer.from('video') }
      }),
      saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const metadata = metadataStore({
      markUsed: vi.fn(async (_userId: number, assetId: string) => ({ assetId, lastUsedAt: '2026-08-14T03:00:00.000Z', updatedAt: '2026-08-14T03:00:00.000Z' })),
    })
    const service = createAiMediaAssetService({ images: images as never, videos: videos as never, metadata: metadata as never, trashItem })

    // Before the library has been listed, the old order still applies.
    await service.markUsed(7, videoId)
    expect(images.readOwned).toHaveBeenCalledWith(7, videoId)
    images.readOwned.mockClear()
    videos.readOwned.mockClear()

    await service.listOwnedPage(7)
    images.readOwned.mockClear()
    videos.readOwned.mockClear()
    await expect(service.markUsed(7, videoId)).resolves.toMatchObject({ assetId: videoId })
    await expect(service.markUsed(7, imageId)).resolves.toMatchObject({ assetId: imageId })
    expect(images.readOwned).toHaveBeenCalledTimes(1)
    expect(images.readOwned).toHaveBeenCalledWith(7, imageId)
    expect(videos.readOwned).toHaveBeenCalledTimes(1)
    expect(videos.readOwned).toHaveBeenCalledWith(7, videoId)

    // Another account gets no hint from this one.
    images.readOwned.mockClear()
    await expect(service.markUsed(8, videoId)).resolves.toMatchObject({ assetId: videoId })
    expect(images.readOwned).toHaveBeenCalledWith(8, videoId)

    // A hint that went stale falls back to asking every store in turn, and a
    // file gone from all of them is named by the kind the index listed.
    videos.readOwned.mockRejectedValueOnce(new Error(missingAiAssetMessages.video))
    await expect(service.markUsed(7, videoId)).rejects.toThrow(missingAiAssetMessages.video)
    expect(metadata.markUsed).toHaveBeenCalledTimes(4)
  })

  it('names the kind the library listed when a file was removed outside the app, not the last store asked (D37)', async () => {
    const imageId = 'g'.repeat(43)
    const images = {
      listOwnedIndex: vi.fn(async () => [indexEntry(imageId, 'image.png', '2026-08-14T00:00:00.000Z', 'image' as const)]),
      readOwned: vi.fn(async (_userId: number, assetId: string) => ({ asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png' as const, fileName: 'image.png' }, bytes: Buffer.from('image') })),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const videos = { listOwnedIndex: vi.fn(async () => []), readOwned: vi.fn(async () => { throw new Error(missingAiAssetMessages.video) }), saveAs: vi.fn(), contextMenu: vi.fn() }
    const audios = { listOwnedIndex: vi.fn(async () => []), readOwned: vi.fn(async () => { throw new Error(missingAiAssetMessages.audio) }), saveAs: vi.fn(), contextMenu: vi.fn() }
    const service = createAiMediaAssetService({ images: images as never, videos: videos as never, audios: audios as never, metadata: metadataStore() as never, trashItem })
    await service.listOwnedPage(7)

    // The picture was deleted in Explorer: every store now says it has nothing.
    // The audio store is asked last, and its sentence used to be the one shown.
    images.readOwned.mockRejectedValue(new Error(missingAiAssetMessages.image))
    await expect(service.saveAs(7, imageId)).rejects.toThrow(missingAiAssetMessages.image)
    await expect(service.copy(7, imageId)).rejects.toThrow(missingAiAssetMessages.image)
    // Asking again still names the picture rather than whichever store came last.
    await expect(service.contextMenu(7, imageId)).rejects.toThrow(missingAiAssetMessages.image)
    expect(images.saveAs).not.toHaveBeenCalled()
    expect(images.copy).not.toHaveBeenCalled()
    expect(images.contextMenu).not.toHaveBeenCalled()

    // A store that found the file but refused it gives the real reason, whatever the others said.
    images.readOwned.mockRejectedValueOnce(new Error('AI 图片资产文件在读取前发生变化'))
    await expect(service.saveAs(7, imageId)).rejects.toThrow('AI 图片资产文件在读取前发生变化')

    // An identifier the library never listed has no known kind: no store's word is guessed at.
    const unknownId = 'h'.repeat(43)
    await expect(service.saveAs(7, unknownId)).rejects.toThrow('AI 素材不存在或无权访问')
  })

  it('emits sanitized onChanged events for rename, metadata update, setSource, softDelete, restore, and purge', async () => {
    const videoId = 'v'.repeat(43)
    const events: unknown[] = []
    const images = {
      listOwnedIndex: vi.fn(async () => []),
      readOwned: vi.fn(async () => { throw new Error(missingAiAssetMessages.image) }),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), resolveOwnedFilePath: vi.fn(), forgetOwned: vi.fn(),
    }
    const videos = {
      listOwnedIndex: vi.fn(async () => [indexEntry(videoId, 'clip.mp4', '2026-12-11T00:00:00.000Z', 'video' as const)]),
      readOwned: vi.fn(async () => ({ asset: { assetId: videoId, localUrl: `xingmang-asset://video/${videoId}`, mimeType: 'video/mp4' as const, fileName: 'clip.mp4' }, bytes: Buffer.from('mp4') })),
      saveAs: vi.fn(), contextMenu: vi.fn(), resolveOwnedFilePath: vi.fn(async () => 'C:\\vault\\clip.mp4'),
    }
    const metadata = metadataStore({
      rename: vi.fn(async (_u: number, assetId: string, displayName: string) => ({ assetId, displayName })),
      updatePreferences: vi.fn(async (_u: number, assetId: string) => ({ assetId, favorite: true, tags: ['精选'] })),
      setSource: vi.fn(async (_u: number, assetId: string, source: string) => ({ assetId, source })),
      softDelete: vi.fn(async (_u: number, assetId: string) => ({ assetId, deletedAt: '2026-12-11T01:00:00.000Z' })),
      restore: vi.fn(async (_u: number, assetId: string) => ({ assetId })),
      forget: vi.fn(async () => undefined),
    })
    const service = createAiMediaAssetService({
      images: images as never,
      videos: videos as never,
      metadata,
      trashItem: vi.fn(async () => undefined),
      onChanged: (event) => { events.push(event) },
    })

    await service.rename(7, videoId, '成片 1')
    await service.updateMetadata(7, videoId, { favorite: true, tags: ['精选'] })
    await service.setSource(7, videoId, 'imported')
    await service.setSource(7, videoId, 'generated', 'prompt', { notify: false })
    await service.softDelete(7, videoId)
    await service.restore(7, videoId)
    await service.purge(7, videoId)

    expect(events).toEqual([
      { mediaType: 'video', reason: 'updated', assetId: videoId },
      { mediaType: 'video', reason: 'updated', assetId: videoId },
      { mediaType: 'video', reason: 'imported', assetId: videoId },
      { mediaType: 'video', reason: 'deleted', assetId: videoId },
      { mediaType: 'video', reason: 'restored', assetId: videoId },
      { mediaType: 'video', reason: 'purged', assetId: videoId },
    ])
  })
})

describe('listOwnedLibrary', () => {
  const pictureA = 'a'.repeat(43)
  const pictureB = 'b'.repeat(43)
  const clip = 'c'.repeat(43)
  const film = 'd'.repeat(43)
  const song = 'e'.repeat(43)
  const binned = 'f'.repeat(43)

  function storedLibrary(outputRoot: string) {
    const metadata = new AiAssetMetadataStore({ outputRoot, maximumShardBytes: 1024 })
    const images = {
      listOwnedIndex: async () => [
        indexEntry(binned, 'binned.png', '2026-11-21T05:00:00.000Z', 'image'),
        indexEntry(pictureA, 'a.png', '2026-11-20T01:00:00.000Z', 'image'),
        indexEntry(pictureB, 'b.png', '2026-11-19T01:00:00.000Z', 'image'),
      ],
      readOwned: vi.fn(async (_userId: number, id: string) => ({
        asset: { assetId: id, localUrl: `xingmang-asset://image/${id}`, mimeType: 'image/png' as const, fileName: 'image.png' },
        bytes: Buffer.from('image'),
      })),
      resolveOwnedFilePath: vi.fn(), forgetOwned: vi.fn(), copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const trash = vi.fn()
    const service = createAiMediaAssetService({ images, videos: { ...emptyVideos(), resolveOwnedFilePath: vi.fn() }, metadata, trashItem: trash })
    return { service, metadata, trash }
  }

  it.each([
    ['broken', '{broken'],
    ['oversized', ' '.repeat(1025)],
    ['newer', JSON.stringify({ version: 6, userId: 7, shard: aiAssetMetadataShardOf(binned), items: [] })],
  ])('keeps binned works out of a partial listing when a shard is %s and keeps other dates usable', async (_, damaged) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-partial-library-'))
    try {
      const { service, metadata, trash } = storedLibrary(root)
      await metadata.rename(7, pictureA, '橘猫')
      await metadata.updatePreferences(7, pictureA, { tags: ['海报'] })
      await metadata.softDelete(7, binned)
      const shard = path.join(root, 'user-7', 'asset-metadata', `shard-${aiAssetMetadataShardOf(binned).toString(16)}.json`)
      const before = fs.readFileSync(shard)
      fs.writeFileSync(shard, damaged)

      const page = await service.listOwnedLibrary(7, { limit: 1 })
      expect(page.items.map((item) => item.assetId)).toEqual([pictureA])
      expect(page).toMatchObject({ metadataUnavailable: true, total: 2, hasMore: true, counts: { image: 2 } })
      expect((await service.listOwnedLibrary(7, { search: '海报' })).items).toMatchObject([{ assetId: pictureA, name: '橘猫' }])
      expect((await service.listOwnedLibraryRows(7)).map((item) => item.assetId)).toEqual([pictureA, pictureB])
      expect((await storedLibrary(root).service.listOwnedPage(7)).items.map((item) => item.assetId)).toEqual([pictureA, pictureB])
      await expect(service.readOwnedDetail(7, pictureA)).resolves.toMatchObject({ displayName: '橘猫' })
      await expect(service.readOwnedDetail(7, binned)).rejects.toThrow('回收站')
      await expect(service.purge(7, binned)).rejects.toThrow()
      expect(trash).not.toHaveBeenCalled()
      expect(fs.readFileSync(shard, 'utf8')).toBe(damaged)
      expect(fs.readdirSync(path.dirname(shard)).filter((name) => name.includes('.bak'))).toEqual([])

      fs.writeFileSync(shard, before)
      expect(await service.listOwnedLibrary(7)).not.toHaveProperty('metadataUnavailable')
      expect((await service.listOwnedPage(7, { view: 'trash' })).items.map((item) => item.assetId)).toEqual([binned])
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('offers recovery only to My Works and shows hidden items again only after confirmation', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-recover-metadata-'))
    try {
      const { service, metadata, trash } = storedLibrary(root)
      await metadata.softDelete(7, binned)
      const file = path.join(root, 'user-7', 'asset-metadata', `shard-${aiAssetMetadataShardOf(binned).toString(16)}.json`)
      fs.writeFileSync(file, '{broken')
      const page = await service.listOwnedLibrary(7, {}, { includeMetadataRecovery: true })
      expect(page.items.map((item) => item.assetId)).toEqual([pictureA, pictureB])
      expect(page.metadataRecoveryId).toBeDefined()
      expect(await service.listOwnedLibrary(7)).not.toHaveProperty('metadataRecoveryId')
      expect(fs.readFileSync(file, 'utf8')).toBe('{broken')
      await expect(service.recoverMetadata(7, page.metadataRecoveryId!, () => true)).resolves.toBe(true)
      const next = await service.listOwnedLibrary(7, {}, { includeMetadataRecovery: true })
      expect(next.items.map((item) => item.assetId)).toEqual([binned, pictureA, pictureB])
      expect(next.metadataUnavailable).toBeUndefined()
      expect(next.metadataRecoveryId).toBeUndefined()
      expect(trash).not.toHaveBeenCalled()
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('browses a legacy library without migrating or renaming its metadata', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xm-legacy-library-'))
    try {
      const { service } = storedLibrary(root)
      const folder = path.join(root, 'user-7')
      fs.mkdirSync(folder)
      const file = path.join(folder, 'asset-metadata.json')
      const updatedAt = '2026-11-21T05:00:00.000Z'
      const original = JSON.stringify({ version: 4, userId: 7, items: [
        { assetId: binned, deletedAt: updatedAt, updatedAt },
        { assetId: pictureA, displayName: '旧名字', tags: ['旧标签'], updatedAt },
      ] })
      fs.writeFileSync(file, original)
      expect((await service.listOwnedLibrary(7)).items.map((item) => item.assetId)).toEqual([pictureA, pictureB])
      expect((await service.listOwnedLibrary(7, { search: '旧标签' })).items).toMatchObject([{ assetId: pictureA, name: '旧名字' }])
      expect(fs.readdirSync(folder)).toEqual(['asset-metadata.json'])
      expect(fs.readFileSync(file, 'utf8')).toBe(original)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  function library(logical: Record<string, unknown> = {}) {
    const images = {
      listOwnedIndex: vi.fn(async () => [
        indexEntry(pictureA, `xingmang-${pictureA}.png`, '2026-11-20T01:00:00.000Z', 'image' as const),
        indexEntry(pictureB, `xingmang-${pictureB}.jpg`, '2026-11-20T03:00:00.000Z', 'image' as const),
        indexEntry(binned, `xingmang-${binned}.webp`, '2026-11-20T05:00:00.000Z', 'image' as const),
      ]),
      readOwned: vi.fn(async () => { throw new Error('the library must not read media') }),
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const videos = {
      listOwnedIndex: vi.fn(async () => [
        indexEntry(clip, `xingmang-${clip}.mp4`, '2026-11-20T02:00:00.000Z', 'video' as const),
        indexEntry(film, `xingmang-${film}.mp4`, '2026-11-20T04:00:00.000Z', 'video' as const),
      ]),
      readOwned: vi.fn(async () => { throw new Error('the library must not read media') }),
      saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const audios = {
      listOwnedIndex: vi.fn(async () => [indexEntry(song, `xingmang-${song}.mp3`, '2026-11-20T06:00:00.000Z', 'audio' as const)]),
      readOwned: vi.fn(async () => { throw new Error('the library must not read media') }),
      saveAs: vi.fn(), contextMenu: vi.fn(),
    }
    const metadata = metadataStore({
      getAll: vi.fn(async () => ({ [binned]: { deletedAt: '2026-11-20T07:00:00.000Z', updatedAt: '2026-11-20T07:00:00.000Z' }, ...logical })),
    })
    const service = createAiMediaAssetService({ images: images as never, videos: videos as never, audios: audios as never, metadata, trashItem })
    return { service, images, videos, audios }
  }

  it('lists pictures and videos newest first without reading any media, and leaves out audio and the bin', async () => {
    const { service, images, videos, audios } = library()
    const page = await service.listOwnedLibrary(7, { filmAssetIds: [film] })
    expect(page.items.map((item) => item.assetId)).toEqual([film, pictureB, clip, pictureA])
    expect(page.items[0]).toEqual({ assetId: film, mediaType: 'video', createdAt: '2026-11-20T04:00:00.000Z', fileName: `xingmang-${film}.mp4` })
    expect(page.items[1]).toEqual({ assetId: pictureB, mediaType: 'image', createdAt: '2026-11-20T03:00:00.000Z', mimeType: 'image/jpeg', fileName: `xingmang-${pictureB}.jpg` })
    expect(page).toMatchObject({ offset: 0, limit: 24, total: 4, hasMore: false, counts: { image: 2, video: 2, film: 1 } })
    expect(images.readOwned).not.toHaveBeenCalled()
    expect(videos.readOwned).not.toHaveBeenCalled()
    expect(audios.listOwnedIndex).not.toHaveBeenCalled()
  })

  it('filters by kind, and counts a film only when it names one of this account\'s videos', async () => {
    const { service } = library()
    expect((await service.listOwnedLibrary(7, { kind: 'image' })).items.map((item) => item.assetId)).toEqual([pictureB, pictureA])
    expect((await service.listOwnedLibrary(7, { kind: 'video' })).items.map((item) => item.assetId)).toEqual([film, clip])
    // A picture's id, an id in the bin and an id nobody owns are not films.
    const films = await service.listOwnedLibrary(7, { kind: 'film', filmAssetIds: [film, pictureA, binned, 'z'.repeat(43)] })
    expect(films.items.map((item) => item.assetId)).toEqual([film])
    expect(films.counts.film).toBe(1)
    expect((await service.listOwnedLibrary(7, { kind: 'film' })).total).toBe(0)
    // A clip is a video nobody named as a film, so the three kinds never overlap.
    expect((await service.listOwnedLibrary(7, { kind: 'clip', filmAssetIds: [film] })).items.map((item) => item.assetId)).toEqual([clip])
    expect((await service.listOwnedLibrary(7, { kind: 'clip' })).items.map((item) => item.assetId)).toEqual([film, clip])
  })

  it('searches the given name, the prompt and the tags, and widens the search with ids the caller matched', async () => {
    const { service } = library({
      [pictureA]: { displayName: '橘猫回家', updatedAt: '2026-11-20T01:00:00.000Z' },
      [clip]: { source: 'generated', prompt: '海边日落，镜头慢慢拉远', updatedAt: '2026-11-20T02:00:00.000Z' },
    })
    const named = await service.listOwnedLibrary(7, { search: '橘猫' })
    expect(named.items).toEqual([expect.objectContaining({ assetId: pictureA, name: '橘猫回家' })])
    expect((await service.listOwnedLibrary(7, { search: '日落' })).items).toEqual([expect.objectContaining({ assetId: clip, prompt: '海边日落，镜头慢慢拉远' })])
    // Every stored file starts with the same prefix: it must not match the whole library.
    expect((await service.listOwnedLibrary(7, { search: 'xingmang' })).total).toBe(0)
    const widened = await service.listOwnedLibrary(7, { search: '橘猫', matchedAssetIds: [pictureB, binned, 'z'.repeat(43)] })
    expect(widened.items.map((item) => item.assetId)).toEqual([pictureB, pictureA])
    // The counts describe the whole library, not the search.
    expect(widened.counts).toEqual({ image: 2, video: 2, film: 0 })
    // Without a search the matched ids select nothing on their own.
    expect((await service.listOwnedLibrary(7, { matchedAssetIds: [pictureB] })).total).toBe(4)
  })

  it('pages through the listing', async () => {
    const { service } = library()
    const first = await service.listOwnedLibrary(7, { limit: 3 })
    expect(first.items.map((item) => item.assetId)).toEqual([film, pictureB, clip])
    expect(first).toMatchObject({ total: 4, hasMore: true })
    const second = await service.listOwnedLibrary(7, { offset: 3, limit: 3 })
    expect(second.items.map((item) => item.assetId)).toEqual([pictureA])
    expect(second.hasMore).toBe(false)
  })

  it('rejects malformed queries', async () => {
    const { service } = library()
    await expect(service.listOwnedLibrary(7, { offset: -1 })).rejects.toThrow('AI 素材分页位置无效')
    await expect(service.listOwnedLibrary(7, { limit: 61 })).rejects.toThrow('AI 素材分页数量无效')
    await expect(service.listOwnedLibrary(7, { kind: 'audio' as never })).rejects.toThrow('AI 素材媒体类型无效')
    await expect(service.listOwnedLibrary(7, { search: 'a\u0000b' })).rejects.toThrow('AI 素材搜索内容无效')
    await expect(service.listOwnedLibrary(7, { filmAssetIds: Array.from({ length: 201 }, () => film) })).rejects.toThrow('AI 素材筛选集合过大')
    await expect(service.listOwnedLibrary(7, { matchedAssetIds: Array.from({ length: 2001 }, () => film) })).rejects.toThrow('AI 素材筛选集合过大')
  })

  it('hands out its rows before paging, with the tags and the source the account-wide library filters on', async () => {
    const { service, images, videos } = library({
      [pictureA]: { displayName: '橘猫回家', tags: ['猫'], source: 'imported', updatedAt: '2026-11-20T01:00:00.000Z' },
      [clip]: { source: 'generated', prompt: '海边日落', updatedAt: '2026-11-20T02:00:00.000Z' },
    })
    const rows = await service.listOwnedLibraryRows(7)
    expect(rows.map((row) => row.assetId).sort()).toEqual([pictureA, pictureB, clip, film].sort())
    expect(rows.find((row) => row.assetId === pictureA)).toEqual({
      assetId: pictureA, mediaType: 'image', createdAt: '2026-11-20T01:00:00.000Z', extension: 'png', fileName: `xingmang-${pictureA}.png`,
      name: '橘猫回家', tags: ['猫'], source: 'imported',
    })
    expect(rows.find((row) => row.assetId === clip)).toMatchObject({ mediaType: 'video', prompt: '海边日落', source: 'generated', tags: [] })
    expect(rows.find((row) => row.assetId === pictureB)).toMatchObject({ source: 'legacy' })
    expect(images.readOwned).not.toHaveBeenCalled()
    expect(videos.readOwned).not.toHaveBeenCalled()
  })
})

describe('pageAiMediaLibraryRows', () => {
  const id = (letter: string) => letter.repeat(43)
  function row(letter: string, hour: number, extra: Partial<AiMediaLibraryRow> = {}): AiMediaLibraryRow {
    return {
      assetId: id(letter), mediaType: 'image', createdAt: `2026-11-20T0${hour}:00:00.000Z`, extension: 'png', fileName: `xingmang-${id(letter)}.png`,
      tags: [], source: 'generated', ...extra,
    }
  }

  it('pages rows merged from several folders newest first and passes the canvas project through', () => {
    const page = pageAiMediaLibraryRows([
      row('a', 1),
      row('b', 3, { canvas: { projectId: '11111111-1111-4111-8111-111111111111', projectName: '双十一主图' } }),
      row('c', 2, { mediaType: 'video', extension: 'mp4', canvas: { projectId: '11111111-1111-4111-8111-111111111111', projectName: '双十一主图', used: true } }),
    ])
    expect(page.items).toEqual([
      { assetId: id('b'), mediaType: 'image', createdAt: '2026-11-20T03:00:00.000Z', mimeType: 'image/png', fileName: `xingmang-${id('b')}.png`, canvas: { projectId: '11111111-1111-4111-8111-111111111111', projectName: '双十一主图' } },
      { assetId: id('c'), mediaType: 'video', createdAt: '2026-11-20T02:00:00.000Z', fileName: `xingmang-${id('c')}.png`, canvas: { projectId: '11111111-1111-4111-8111-111111111111', projectName: '双十一主图', used: true } },
      { assetId: id('a'), mediaType: 'image', createdAt: '2026-11-20T01:00:00.000Z', mimeType: 'image/png', fileName: `xingmang-${id('a')}.png` },
    ])
    expect(page).toMatchObject({ offset: 0, limit: 24, total: 3, hasMore: false, counts: { image: 2, video: 1, film: 0 } })
    // Neither the tags nor the source are part of what the page gets.
    expect(JSON.stringify(page)).not.toContain('generated')
  })

  it('finds the works of a canvas project by the project name', () => {
    const rows = [row('a', 1), row('b', 2, { canvas: { projectId: '11111111-1111-4111-8111-111111111111', projectName: '双十一主图' } })]
    expect(pageAiMediaLibraryRows(rows, { search: '双十一' }).items.map((item) => item.assetId)).toEqual([id('b')])
    expect(pageAiMediaLibraryRows(rows, { search: '主图 ' }).total).toBe(1)
    expect(pageAiMediaLibraryRows(rows, { search: '11111111' }).total).toBe(0)
  })

  it('refuses a malformed query before looking at the rows', () => {
    expect(() => pageAiMediaLibraryRows([], { limit: 61 })).toThrow('AI 素材分页数量无效')
    expect(() => pageAiMediaLibraryRows([], { search: 'a\u0000b' })).toThrow('AI 素材搜索内容无效')
  })
})
