import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { missingAiAssetMessages } from './ai-asset-missing'
import { AiAssetStore } from './ai-asset-store'
import { AiAudioAssetStore } from './ai-audio-asset-store'
import { AiAssetMetadataStore } from './ai-asset-metadata-store'
import { AiVideoAssetStore } from './ai-video-asset-store'
import { CanvasProjectAssetManager, createCanvasProjectAssetContext } from './canvas-project-asset-manager'
import { canvasProjectMediaMessages, createCanvasProjectMediaIntake } from './canvas-project-media-intake'
import { CanvasProjectStore } from './canvas-project-store'
import type { AiAssetsChangedEvent } from './ipc-contract'

const roots: string[] = []
const fixedNow = new Date('2026-12-11T08:00:00.000Z')
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const pngBytes = Buffer.from(png.slice(png.indexOf(',') + 1), 'base64')
const userId = 7

function now(): Date {
  return fixedNow
}

function temporaryRoot(label: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), label))
  roots.push(root)
  return root
}

function mp4(tag = 'video'): Buffer {
  return Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16), Buffer.from(`mdat${tag}`)])
}

function mp3(tag = 'audio'): Buffer {
  return Buffer.concat([
    Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'binary'),
    Buffer.from(`test ${tag} fixture`, 'ascii'),
  ])
}

function writeSourceFile(fileName: string, bytes: Buffer): string {
  const dir = temporaryRoot('xingmang-media-intake-src-')
  const filePath = path.join(dir, fileName)
  fs.writeFileSync(filePath, bytes)
  return filePath
}

let randomByte = 0
function context(outputRoot: string) {
  randomByte += 1
  const seed = randomByte
  let drawn = 0
  return createCanvasProjectAssetContext(
    new AiAssetStore({ outputRoot, now, randomBytes: (size) => { drawn += 1; return Buffer.alloc(size, seed * 16 + drawn) } }),
    new AiVideoAssetStore({ outputRoot, now }),
    new AiAudioAssetStore({ outputRoot, now }),
    new AiAssetMetadataStore({ outputRoot, now }),
    async () => undefined,
  )
}

function setup() {
  const projects = new CanvasProjectStore(temporaryRoot('xingmang-media-intake-projects-'))
  const global = context(temporaryRoot('xingmang-media-intake-global-'))
  const assets = new CanvasProjectAssetManager({ projects, global, create: context })
  const documents = temporaryRoot('xingmang-media-intake-documents-')
  const defaultRoot = path.join(documents, '星芒画布')
  const onSourceError = vi.fn()
  const changed: AiAssetsChangedEvent[] = []
  const onChanged = vi.fn((event: AiAssetsChangedEvent) => { changed.push(event) })
  const intake = createCanvasProjectMediaIntake({
    projects,
    assets,
    defaultProjectsDirectory: () => defaultRoot,
    onSourceError,
    onChanged,
  })
  return { projects, global, assets, defaultRoot, intake, onSourceError, onChanged, changed }
}

async function mediaOf(
  media: ReturnType<typeof context>['media'],
  mediaType: 'image' | 'video' | 'audio',
  view: 'all' | 'trash' = 'all',
) {
  return (await media.listOwnedPage(userId, { mediaType, view })).items
}

function filesUnder(directory: string): string[] {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => entry.name)
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('createCanvasProjectMediaIntake', () => {
  it('copies an owned image, video, or audio into the chosen project as imported material without duplicating main-window library rows', async () => {
    const { projects, global, assets, intake, onSourceError, changed } = setup()
    const picture = await global.images.storeBase64(userId, png)
    const videoBytes = mp4('clip-a')
    const video = await global.videos.storeMp4(userId, videoBytes, { taskId: 'video_media_intake' })
    const audioBytes = mp3('bgm-a')
    const audio = await global.audios.storeLocalFile(userId, writeSourceFile('bgm.mp3', audioBytes))
    const project = await projects.create(userId, '多模态合成', temporaryRoot('xingmang-media-intake-ws-'))

    const imageResult = await intake(userId, { mediaType: 'image', assetId: picture.assetId, projectId: project.project.id })
    const videoResult = await intake(userId, { mediaType: 'video', assetId: video.assetId, projectId: project.project.id })
    const audioResult = await intake(userId, { mediaType: 'audio', assetId: audio.assetId, projectId: project.project.id })

    expect(imageResult).toMatchObject({ projectId: project.project.id, projectName: '多模态合成', created: false, mediaType: 'image' })
    expect(videoResult).toMatchObject({ projectId: project.project.id, projectName: '多模态合成', created: false, mediaType: 'video' })
    expect(audioResult).toMatchObject({ projectId: project.project.id, projectName: '多模态合成', created: false, mediaType: 'audio' })

    const target = await assets.forProject(userId, project.project.id)
    const [copiedImage] = await mediaOf(target.media, 'image')
    const [copiedVideo] = await mediaOf(target.media, 'video')
    const [copiedAudio] = await mediaOf(target.media, 'audio')
    expect(copiedImage).toMatchObject({ assetId: imageResult.assetId, source: 'imported', mimeType: 'image/png' })
    expect(copiedVideo).toMatchObject({ assetId: videoResult.assetId, source: 'imported', mimeType: 'video/mp4' })
    expect(copiedAudio).toMatchObject({ assetId: audioResult.assetId, source: 'imported', mimeType: 'audio/mpeg' })

    expect((await target.images.readOwned(userId, copiedImage.assetId)).bytes.equals(pngBytes)).toBe(true)
    expect((await target.videos.readOwned(userId, copiedVideo.assetId)).bytes.equals(videoBytes)).toBe(true)
    expect((await target.audios.readOwned(userId, copiedAudio.assetId)).bytes.equals(audioBytes)).toBe(true)

    // Imported materials in a project folder stay out of the main window's account-wide works list.
    expect((await assets.listLibrary(userId, {})).total).toBe(2)
    expect(onSourceError).not.toHaveBeenCalled()
    expect(changed).toEqual([
      { mediaType: 'image', reason: 'imported', assetId: imageResult.assetId },
      { mediaType: 'video', reason: 'imported', assetId: videoResult.assetId },
      { mediaType: 'audio', reason: 'imported', assetId: audioResult.assetId },
    ])
  })

  it('deduplicates repeated imports of the same video or audio into the same project and restores trashed copies', async () => {
    const { projects, global, assets, intake, changed } = setup()
    const video = await global.videos.storeMp4(userId, mp4('dedup-clip'), { taskId: 'video_dedup' })
    const audio = await global.audios.storeLocalFile(userId, writeSourceFile('dedup.mp3', mp3('dedup-bgm')))
    const project = await projects.create(userId, '去重项目', temporaryRoot('xingmang-media-intake-ws-'))

    const firstVideo = await intake(userId, { mediaType: 'video', assetId: video.assetId, projectId: project.project.id })
    const secondVideo = await intake(userId, { mediaType: 'video', assetId: video.assetId, projectId: project.project.id })
    expect(secondVideo.assetId).toBe(firstVideo.assetId)

    const firstAudio = await intake(userId, { mediaType: 'audio', assetId: audio.assetId, projectId: project.project.id })
    const secondAudio = await intake(userId, { mediaType: 'audio', assetId: audio.assetId, projectId: project.project.id })
    expect(secondAudio.assetId).toBe(firstAudio.assetId)

    const target = await assets.forProject(userId, project.project.id)
    expect(await mediaOf(target.media, 'video')).toHaveLength(1)
    expect(await mediaOf(target.media, 'audio')).toHaveLength(1)

    await target.media.softDelete(userId, firstVideo.assetId)
    await target.media.softDelete(userId, firstAudio.assetId)
    expect(await mediaOf(target.media, 'video')).toHaveLength(0)
    expect(await mediaOf(target.media, 'audio')).toHaveLength(0)

    changed.length = 0
    await intake(userId, { mediaType: 'video', assetId: video.assetId, projectId: project.project.id })
    await intake(userId, { mediaType: 'audio', assetId: audio.assetId, projectId: project.project.id })

    expect((await mediaOf(target.media, 'video')).map((item) => item.assetId)).toEqual([firstVideo.assetId])
    expect((await mediaOf(target.media, 'audio')).map((item) => item.assetId)).toEqual([firstAudio.assetId])
    expect(await mediaOf(target.media, 'video', 'trash')).toHaveLength(0)
    expect(await mediaOf(target.media, 'audio', 'trash')).toHaveLength(0)
    expect(changed).toEqual([
      { mediaType: 'video', reason: 'imported', assetId: firstVideo.assetId },
      { mediaType: 'audio', reason: 'imported', assetId: firstAudio.assetId },
    ])
  })

  it('is idempotent when the target project already holds the same assetId and restores it if soft-deleted', async () => {
    const { projects, global, assets, intake, changed } = setup()
    const own = await projects.create(userId, '自带素材', temporaryRoot('xingmang-media-intake-ws-'))
    const madeVideo = await assets.storeMp4(userId, mp4('own-clip'), { taskId: 'own_vid', projectId: own.project.id })
    const ownContext = await assets.forProject(userId, own.project.id)
    await ownContext.media.softDelete(userId, madeVideo.assetId)

    const result = await intake(userId, { mediaType: 'video', assetId: madeVideo.assetId, projectId: own.project.id })
    expect(result).toEqual({
      projectId: own.project.id,
      projectName: '自带素材',
      created: false,
      assetId: madeVideo.assetId,
      mediaType: 'video',
    })
    const liveVideos = await mediaOf(ownContext.media, 'video')
    expect(liveVideos.map((entry) => [entry.assetId, entry.source])).toEqual([[madeVideo.assetId, 'generated']])
    expect(changed).toEqual([{ mediaType: 'video', reason: 'restored', assetId: madeVideo.assetId }])

    // Calling again when already live emits nothing and writes no extra copy.
    changed.length = 0
    await intake(userId, { mediaType: 'video', assetId: madeVideo.assetId, projectId: own.project.id })
    expect(changed).toEqual([])
    expect(await mediaOf(ownContext.media, 'video')).toHaveLength(1)

    // Legacy folderless project sharing global store keeps audio under the same assetId.
    const legacyId = '33333333-3333-3333-3333-333333333333'
    const legacyStore = { list: vi.fn(async () => [{ id: legacyId, name: '老项目' }] as never), create: vi.fn(), getUsableWorkspaceDirectory: vi.fn(async () => null) }
    const legacyAssets = new CanvasProjectAssetManager({ projects: legacyStore, global, create: context })
    const legacyIntake = createCanvasProjectMediaIntake({ projects: legacyStore, assets: legacyAssets, defaultProjectsDirectory: () => temporaryRoot('xingmang-media-intake-unused-') })
    const globalAudio = await global.audios.storeLocalFile(userId, writeSourceFile('legacy.mp3', mp3('legacy')))
    await global.media.softDelete(userId, globalAudio.assetId)

    await expect(legacyIntake(userId, { mediaType: 'audio', assetId: globalAudio.assetId, projectId: legacyId })).resolves.toEqual({
      projectId: legacyId,
      projectName: '老项目',
      created: false,
      assetId: globalAudio.assetId,
      mediaType: 'audio',
    })
    expect((await mediaOf(global.media, 'audio')).map((entry) => entry.assetId)).toEqual([globalAudio.assetId])
  })

  it('verifies account ownership, media type match, magic bytes, and file existence before touching any project', async () => {
    const { projects, global, assets, defaultRoot, intake } = setup()
    const project = await projects.create(userId, '安全校验', temporaryRoot('xingmang-media-intake-ws-'))
    const picture = await global.images.storeBase64(userId, png)
    const video = await global.videos.storeMp4(userId, mp4('sec-clip'), { taskId: 'sec_vid' })
    const audio = await global.audios.storeLocalFile(userId, writeSourceFile('sec.mp3', mp3('sec-bgm')))
    const before = await projects.list(userId)

    // Foreign user, mismatched mediaType, or unknown id are all rejected.
    const rejectedCases: ReadonlyArray<readonly [number, 'image' | 'video' | 'audio', string]> = [
      [8, 'image', picture.assetId],
      [8, 'video', video.assetId],
      [8, 'audio', audio.assetId],
      [userId, 'video', picture.assetId],
      [userId, 'audio', video.assetId],
      [userId, 'image', audio.assetId],
      [userId, 'video', 'z'.repeat(43)],
    ]
    for (const [account, mediaType, assetId] of rejectedCases) {
      await expect(intake(account, { mediaType, assetId, projectId: project.project.id })).rejects.toThrow()
      await expect(intake(account, { mediaType, assetId, newProjectName: '绝不创建' })).rejects.toThrow()
    }

    // Tampered magic bytes on a stored video fail verification via readOwnedRange before any copy happens.
    const videoPath = await global.videos.resolveOwnedFilePath(userId, video.assetId)
    fs.writeFileSync(videoPath, Buffer.from('not-an-mp4-anymore'))
    await expect(intake(userId, { mediaType: 'video', assetId: video.assetId, projectId: project.project.id })).rejects.toThrow()

    // Externally removed audio surfaces the store's missing-audio message.
    fs.rmSync(await global.audios.resolveOwnedFilePath(userId, audio.assetId))
    await expect(intake(userId, { mediaType: 'audio', assetId: audio.assetId, projectId: project.project.id })).rejects.toThrow(missingAiAssetMessages.audio)

    const target = await assets.forProject(userId, project.project.id)
    expect(await mediaOf(target.media, 'image')).toHaveLength(0)
    expect(await mediaOf(target.media, 'video')).toHaveLength(0)
    expect(await mediaOf(target.media, 'audio')).toHaveLength(0)
    expect(await projects.list(userId)).toEqual(before)
    expect(await projects.list(8)).toEqual([])
    expect(fs.existsSync(defaultRoot)).toBe(false)
  })

  it('rejects archived, foreign, missing, or unreachable projects without leaking filesystem paths', async () => {
    const { projects, global, intake } = setup()
    const video = await global.videos.storeMp4(userId, mp4('proj-check'), { taskId: 'proj_vid' })
    const archived = await projects.create(userId, '已归档', temporaryRoot('xingmang-media-intake-ws-'))
    await projects.setArchived(userId, archived.project.id, true)
    const foreign = await projects.create(8, '别人项目', temporaryRoot('xingmang-media-intake-ws-'))

    for (const projectId of [archived.project.id, foreign.project.id, '44444444-4444-4444-4444-444444444444']) {
      await expect(intake(userId, { mediaType: 'video', assetId: video.assetId, projectId })).rejects.toThrow(canvasProjectMediaMessages.projectGone)
    }

    const unreachableWorkspace = temporaryRoot('xingmang-media-intake-gone-')
    const unreachable = await projects.create(userId, '拔掉的盘', unreachableWorkspace)
    fs.rmSync(unreachableWorkspace, { recursive: true, force: true })

    const failure = await intake(userId, { mediaType: 'video', assetId: video.assetId, projectId: unreachable.project.id })
      .then(() => null, (error: Error) => error)
    expect(failure?.message).toBe(canvasProjectMediaMessages.folderUnreachable)
    expect(failure?.message).not.toContain(unreachableWorkspace)
  })

  it('creates a new project in the default folder for video/audio and rolls back atomically on registration failure', async () => {
    const { projects, global, assets, defaultRoot, intake } = setup()
    const video = await global.videos.storeMp4(userId, mp4('new-proj-vid'), { taskId: 'new_proj_vid' })
    const audio = await global.audios.storeLocalFile(userId, writeSourceFile('new-proj.mp3', mp3('new-proj-bgm')))

    const createdVideo = await intake(userId, { mediaType: 'video', assetId: video.assetId, newProjectName: '短片草稿' })
    expect(createdVideo).toMatchObject({ projectName: '短片草稿', created: true, mediaType: 'video' })
    expect(await projects.getWorkspaceDirectory(userId, createdVideo.projectId)).toBe(path.join(defaultRoot, '短片草稿'))
    expect((await mediaOf((await assets.forProject(userId, createdVideo.projectId)).media, 'video')).map((entry) => entry.source)).toEqual(['imported'])

    const createdAudio = await intake(userId, { mediaType: 'audio', assetId: audio.assetId, newProjectName: '短片草稿' })
    expect(createdAudio).toMatchObject({ projectName: '短片草稿', created: true, mediaType: 'audio' })
    expect(await projects.getWorkspaceDirectory(userId, createdAudio.projectId)).toBe(path.join(defaultRoot, '短片草稿 (2)'))
    expect((await mediaOf((await assets.forProject(userId, createdAudio.projectId)).media, 'audio')).map((entry) => entry.source)).toEqual(['imported'])

    // Atomic rollback when project creation throws: zero leftover media files or folders.
    const failingProjects = {
      list: projects.list.bind(projects),
      create: vi.fn(async () => { throw new Error('画布项目最多 100 个（不含已归档），请先归档部分不再使用的项目') }),
    }
    const rollingRoot = path.join(temporaryRoot('xingmang-media-intake-rollback-'), '星芒画布')
    const rollingIntake = createCanvasProjectMediaIntake({
      projects: failingProjects,
      assets,
      defaultProjectsDirectory: () => rollingRoot,
    })

    await expect(rollingIntake(userId, { mediaType: 'video', assetId: video.assetId, newProjectName: '必须回滚' })).rejects.toThrow('画布项目最多 100 个')
    expect(filesUnder(rollingRoot)).toEqual([])
    expect(fs.existsSync(path.join(rollingRoot, '必须回滚'))).toBe(false)

    // Blocked default folder reports a sanitized Chinese message with no filesystem path.
    const blocked = path.join(temporaryRoot('xingmang-media-intake-blocked-'), '星芒画布')
    fs.writeFileSync(blocked, '')
    const blockedIntake = createCanvasProjectMediaIntake({
      projects,
      assets,
      defaultProjectsDirectory: () => blocked,
    })
    const failure = await blockedIntake(userId, { mediaType: 'audio', assetId: audio.assetId, newProjectName: '建不出' })
      .then(() => null, (error: Error) => error)
    expect(failure?.message).toMatch(/^无法在「星芒画布」文件夹中新建项目（.+），音频未添加。请在画布中新建项目后重试。$/)
    expect(failure?.message).not.toContain(blocked)
  })
})
