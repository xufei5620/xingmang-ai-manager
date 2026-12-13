import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseCanvasProjectWorkflow } from './canvas-project-package'
import { CanvasProjectStore } from './canvas-project-store'
import {
  convertVideoStudioProjectToCanvasWorkflow,
  createVideoStudioToCanvasOpener,
  parseOpenVideoProjectInCanvasInput,
  videoStudioMigrationMessages,
} from './video-studio-to-canvas-migration'

const roots: string[] = []
const userId = 7
const imgId = 'I'.repeat(43)
const vidId1 = 'V'.repeat(43)
const vidId2 = 'W'.repeat(43)
const musicId = 'M'.repeat(43)
const exportedId = 'E'.repeat(43)

function temporaryRoot(prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  roots.push(root)
  return root
}

function sampleV1Project() {
  return {
    version: 1,
    title: '咖啡馆清晨短片',
    settings: {
      idea: '一只橘猫在咖啡馆窗台看雨',
      shotCount: 2,
      secondsPerShot: 6,
      aspect: '16:9',
      captions: true,
      textModel: 'gpt-5',
      textGroup: '默认分组',
      videoModel: 'minimax-h3-base',
      videoGroup: '图片分组',
      imageModel: 'gpt-image-2',
      imageGroup: '图片分组',
      resolution: 720,
      fit: 'cover',
      transition: 'fade',
      fadeOut: true,
      captionSize: 'large',
      captionPosition: 'middle',
    },
    shots: [
      {
        id: 'shot-a',
        prompt: '清晨窗台上的橘猫望向窗外雨滴',
        caption: '下雨的清晨',
        image: { assetId: imgId, url: `xingmang-asset://image/${imgId}` },
        seconds: 5,
        clip: { assetId: vidId1, thumbnailUrl: `xingmang-asset://video/${vidId1}`, width: 1280, height: 720, durationSeconds: 5.4 },
        borrowed: true,
        trimStart: 0.5,
        trimEnd: 0.5,
        requestId: 'req-shot-a',
        unconfirmed: true,
        unrecorded: false,
        status: 'done',
      },
      {
        id: 'shot-b',
        prompt: '咖啡师缓慢拉花特写',
        caption: '热气腾腾的拿铁',
        clip: { assetId: vidId2, thumbnailUrl: `xingmang-asset://video/${vidId2}`, width: 1280, height: 720, durationSeconds: 6 },
        trimStart: 1,
        requestId: 'req-shot-b',
        unrecorded: true,
        status: 'failed',
      },
    ],
    music: {
      assetId: musicId,
      name: '清晨爵士',
      durationSeconds: 45,
      clipSound: 'quiet',
    },
    exported: {
      assetId: exportedId,
      thumbnailUrl: `xingmang-asset://video/${exportedId}`,
      width: 1280,
      height: 720,
      durationSeconds: 9.4,
    },
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('convertVideoStudioProjectToCanvasWorkflow', () => {
  it('converts a v1 video-studio project into a valid PersistedWorkflowV2 preserving every critical billing and editing field', () => {
    const converted = convertVideoStudioProjectToCanvasWorkflow(sampleV1Project(), '咖啡馆清晨短片')
    expect(converted.shotCount).toBe(2)

    // Output passes the strict desktop persistence validator without errors.
    const verified = parseCanvasProjectWorkflow(converted.content)
    expect(verified.workflow.schemaVersion).toBe(2)
    expect(verified.workflow.activeSequenceId).toBe('seq-main')

    // Preserves sequence, clips, trims, transitions, billing guards (requestId/unconfirmed/unrecorded/borrowed), subtitles, music & exported asset.
    expect(converted.sequence.aspectRatio).toBe('16:9')
    expect(converted.sequence.exportedAssetId).toBe(exportedId)
    expect(converted.sequence.clips).toHaveLength(2)

    expect(converted.sequence.clips[0]).toMatchObject({
      id: 'shot-a',
      sourceNodeId: 'shot-video-1',
      assetId: vidId1,
      mediaKind: 'video',
      startSeconds: 0,
      durationSeconds: 4.4,
      sourceDurationSeconds: 5.4,
      trimInSeconds: 0.5,
      trimOutSeconds: 4.9,
      linkMode: 'slot-preserving',
      gain: 0.3,
      muted: false,
      borrowed: true,
      requestId: 'req-shot-a',
      unconfirmed: true,
      transitionOut: { kind: 'dissolve', durationSeconds: 0.5 },
    })
    expect(converted.sequence.clips[1]).toMatchObject({
      id: 'shot-b',
      sourceNodeId: 'shot-video-2',
      assetId: vidId2,
      startSeconds: 4.4,
      durationSeconds: 5,
      sourceDurationSeconds: 6,
      trimInSeconds: 1,
      trimOutSeconds: 6,
      requestId: 'req-shot-b',
      unrecorded: true,
      transitionOut: { kind: 'fade-black', durationSeconds: 0.8 },
    })

    expect(converted.sequence.subtitles).toEqual([
      { id: 'sub-1', clipId: 'shot-a', text: '下雨的清晨', startSeconds: 0, durationSeconds: 4.4, position: 'center', size: 'lg' },
      { id: 'sub-2', clipId: 'shot-b', text: '热气腾腾的拿铁', startSeconds: 4.4, durationSeconds: 5, position: 'center', size: 'lg' },
    ])
    expect(converted.sequence.audioClips).toEqual([
      {
        id: 'audio-music-1',
        track: 'a2-music',
        assetId: musicId,
        label: '清晨爵士',
        startSeconds: 0,
        durationSeconds: 45,
        trimInSeconds: 0,
        gain: 0.7,
        muted: false,
        fadeOutSeconds: 1.5,
      },
    ])

    // Image input node wired to shot 1 video node + audio input node for background music.
    const nodes = verified.workflow.nodes as Array<{ id: string; kind: string }>
    expect(nodes.map((node) => `${node.id}:${node.kind}`)).toEqual([
      'shot-image-1:image-input',
      'shot-video-1:video-generate',
      'shot-video-2:video-generate',
      'studio-music:audio-input',
    ])
  })

  it('keeps real source points, never invents media length and does not extend short cuts', () => {
    const convert = (durationSeconds: unknown, trimStart: unknown, trimEnd: unknown) => convertVideoStudioProjectToCanvasWorkflow({
      settings: { secondsPerShot: 8 }, shots: [{ id: 'one', clip: { assetId: vidId1, durationSeconds }, trimStart, trimEnd }],
    }, '短片').sequence.clips[0]
    expect(convert(6, 1, 2)).toMatchObject({ sourceDurationSeconds: 6, trimInSeconds: 1, trimOutSeconds: 4, durationSeconds: 3 })
    expect(convert(6, 1, undefined)).toMatchObject({ trimOutSeconds: 6, durationSeconds: 5 })
    expect(convert(0.3, 0.1, 0)).toMatchObject({ trimOutSeconds: 0.3, durationSeconds: 0.2 })
    expect(convert(1.2, 0.7, 0.3)).toMatchObject({ trimOutSeconds: 0.9, durationSeconds: 0.2 })
    for (const invalid of [undefined, null, 0, -1, NaN, Infinity, '6', 0.001, 86_401]) {
      expect(() => convert(invalid, 0, 0)).toThrow()
    }
    for (const invalid of [-1, '1', NaN, Infinity, 5.801, 6, 7]) {
      expect(() => convert(6, invalid, 0)).toThrow()
      expect(() => convert(6, 0, invalid)).toThrow()
    }
    const pending = convertVideoStudioProjectToCanvasWorkflow({ shots: [{ seconds: 5, requestId: 'req-a' }] }, '待生成').sequence.clips[0]
    expect(pending).toMatchObject({ requestId: 'req-a', durationSeconds: 5 })
    expect(pending).not.toHaveProperty('sourceDurationSeconds')
  })

  it('refuses forged normalized fields, missing media ids and conflicting first frames at the IPC boundary', () => {
    for (const shot of [
      { imageAssetId: imgId }, { image: { assetId: imgId }, imageAssetId: vidId2 }, { image: { assetId: '../file' } },
      { image: { assetId: imgId, url: 'file:///bad' } }, { clip: { assetId: 'bad' } }, { trimEnd: 1 },
      { clip: { assetId: vidId1, durationSeconds: 6 }, trimOutSeconds: 2 },
    ]) {
      expect(() => parseOpenVideoProjectInCanvasInput({ projectKey: 'p1', name: '旧工程', project: { shots: [shot] } })).toThrow()
    }
  })

  it('sanitizes path-like labels so converted workflows always pass parseCanvasProjectWorkflow', () => {
    const project = sampleV1Project()
    project.music.name = 'C:\\Music\\track.mp3'
    const converted = convertVideoStudioProjectToCanvasWorkflow(project, 'https://example.com/project')
    expect(() => parseCanvasProjectWorkflow(converted.content)).not.toThrow()
    expect(converted.sequence.audioClips?.[0].label).not.toMatch(/^[a-zA-Z]:\\/)
  })

  it('rejects malformed or hostile IPC inputs before touching any project or folder', () => {
    for (const invalid of [
      null,
      undefined,
      { projectKey: '../evil', name: 'x', project: sampleV1Project() },
      { projectKey: 'proj-1', name: '   ', project: sampleV1Project() },
      { projectKey: 'proj-1', name: 'ok\nbad', project: sampleV1Project() },
      { projectKey: 'proj-1', name: 'ok', project: sampleV1Project(), filePath: 'C:\\secret' },
      { projectKey: 'proj-1', name: 'ok', project: 'not-an-object' },
    ]) {
      expect(() => parseOpenVideoProjectInCanvasInput(invalid)).toThrow(videoStudioMigrationMessages.malformed)
    }
  })
})

describe('createVideoStudioToCanvasOpener', () => {
  it('saves a converted canvas project in the default folder, opens it, and never modifies original video-studio files', async () => {
    const projectsRoot = temporaryRoot('xingmang-mig-projects-')
    const defaultRoot = path.join(temporaryRoot('xingmang-mig-docs-'), '星芒画布')
    const legacyDir = temporaryRoot('xingmang-mig-legacy-')
    const legacyFile = path.join(legacyDir, 'p-proj-1.json')
    const legacyPayload = JSON.stringify(sampleV1Project())
    fs.writeFileSync(legacyFile, legacyPayload, 'utf8')

    const projects = new CanvasProjectStore(projectsRoot)
    const openCanvasProject = vi.fn(async () => true)
    const opener = createVideoStudioToCanvasOpener({
      projects, isCurrent: () => true, assets: { resolveOwnedFilePath: async () => 'unused' },
      defaultProjectsDirectory: () => defaultRoot,
      openCanvasProject,
    })

    const result = await opener(userId, parseOpenVideoProjectInCanvasInput({
      projectKey: 'proj-1',
      name: '咖啡馆清晨短片',
      project: sampleV1Project(),
    }))

    expect(result).toMatchObject({
      projectName: '咖啡馆清晨短片',
      opened: true,
      shotCount: 2,
    })
    expect(openCanvasProject).toHaveBeenCalledExactlyOnceWith(result.projectId)

    // Saved canvas project reopens cleanly with intact sequences.
    const opened = await projects.open(userId, result.projectId)
    const parsed = parseCanvasProjectWorkflow(opened.content)
    expect(parsed.workflow.activeSequenceId).toBe('seq-main')

    // Original video-studio file is untouched byte-for-byte (4-layer rollback safety net).
    expect(fs.readFileSync(legacyFile, 'utf8')).toBe(legacyPayload)
  })

  it('checks ownership before creating folders and rolls back a stale save on the original store', async () => {
    const projects = new CanvasProjectStore(temporaryRoot('migration-scoped-'))
    const defaultRoot = path.join(temporaryRoot('migration-scoped-docs-'), 'canvas')
    const input = parseOpenVideoProjectInCanvasInput({ projectKey: 'p1', name: '旧工程', project: sampleV1Project() })
    let current = true
    const openCanvasProject = vi.fn(async () => true)
    const resolveOwnedFilePath = vi.fn(async (_owner: number, id: string) => {
      if (id === musicId) throw new Error('unowned')
      return 'unused'
    })
    const opener = createVideoStudioToCanvasOpener({
      projects, assets: { resolveOwnedFilePath }, isCurrent: () => current,
      defaultProjectsDirectory: () => defaultRoot, openCanvasProject,
    })
    await expect(opener(userId, input)).rejects.toThrow('当前账号')
    expect(resolveOwnedFilePath).toHaveBeenCalledWith(7, musicId, 'audio')
    expect(fs.existsSync(defaultRoot)).toBe(false)
    resolveOwnedFilePath.mockResolvedValue('unused')
    const save = projects.save.bind(projects)
    vi.spyOn(projects, 'save').mockImplementationOnce(async (...args) => {
      const saved = await save(...args)
      current = false
      return saved
    })
    await expect(opener(userId, input)).rejects.toThrow('账号已切换')
    expect(await projects.list(userId)).toEqual([])
    expect(openCanvasProject).not.toHaveBeenCalled()
  })

  it('rolls back the created project and folder atomically if saving or opening fails', async () => {
    const projectsRoot = temporaryRoot('xingmang-mig-rb-projects-')
    const defaultRoot = path.join(temporaryRoot('xingmang-mig-rb-docs-'), '星芒画布')
    const projects = new CanvasProjectStore(projectsRoot)
    const opener = createVideoStudioToCanvasOpener({
      projects, isCurrent: () => true, assets: { resolveOwnedFilePath: async () => 'unused' },
      defaultProjectsDirectory: () => defaultRoot,
      openCanvasProject: vi.fn(async () => { throw new Error('窗口打开失败') }),
    })

    await expect(opener(userId, parseOpenVideoProjectInCanvasInput({
      projectKey: 'proj-rb',
      name: '失败回滚工程',
      project: sampleV1Project(),
    }))).rejects.toThrow('窗口打开失败')

    expect(await projects.list(userId)).toEqual([])
    expect(fs.existsSync(path.join(defaultRoot, '失败回滚工程'))).toBe(false)
  })
})
