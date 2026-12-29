import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ts from 'typescript'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { app } from 'electron'
import { createAccountWorkGate } from '../account-work-gate'
import * as assetPublication from '../ai-asset-publication'
import { AiAssetStore } from '../ai-asset-store'
import { AiVideoAssetStore } from '../ai-video-asset-store'
import * as aiOutputLocation from '../ai-output-location'
import * as documentsFallback from '../documents-fallback'
import { recoveryHomeCases, withRecoveryHome } from '../recovery-home.test-support'
import type { RuntimeLogStore } from '../runtime-log'
import { createGlobalVideoAssetWriter, createRealmBusinesses, type RealmBusinessesOptions } from './ai-services'

vi.mock('electron', () => ({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  clipboard: {},
  dialog: {},
  Menu: {},
  nativeImage: {},
  safeStorage: { isEncryptionAvailable: () => false },
  shell: {},
}))

// Keep track of which realms a renderer listener reaches without running a graph.
vi.mock('../canvas-run-service', () => ({
  createCanvasRunService: vi.fn(() => ({
    subscribe: vi.fn(() => vi.fn()),
    shutdown: vi.fn(),
    flush: vi.fn(async () => undefined),
  })),
}))

// Windows runners can return RUNNER~1 and macOS can return /var. Use an
// unambiguous test root so a parent alias does not prevent the recovery
// check from ruling out a previous workspace takeover.
const tempRoot = fs.realpathSync.native(os.tmpdir())
const directories: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

function create(overrides: Partial<RealmBusinessesOptions> = {}) {
  const root = fs.mkdtempSync(path.join(tempRoot, 'xingmang-ai-services-'))
  directories.push(root)
  const accounts = {
    client: {},
    getSiteId: () => 'solov' as const,
    assertReady: () => undefined,
  } as unknown as RealmBusinessesOptions['accounts']
  return createRealmBusinesses({
    managerDataDirectory: path.join(root, 'data'),
    projectRoot: root,
    accounts,
    accountWork: createAccountWorkGate({ assertReady: accounts.assertReady, revision: () => 1 }),
    mainWindow: () => null,
    onAccountUsageChanged: vi.fn(),
    sendChatStream: vi.fn(() => false),
    credentialPersistence: 'durable',
    systemService: {
      fetchAvailableModels: vi.fn(async () => []),
      harnessRuntime: { inspect: vi.fn(), install: vi.fn(), launch: vi.fn(), configure: vi.fn() },
    },
    readAccountGroupHints: async () => null,
    readDocumentsDirectory: () => null,
    canvasProjectsDirectory: () => path.join(root, '星芒画布'),
    runtimeLog: { log: vi.fn(), exception: vi.fn() } as unknown as RuntimeLogStore,
    sessionFetch: vi.fn() as unknown as typeof fetch,
    routedRelayFetch: vi.fn() as unknown as typeof fetch,
    ...overrides,
  })
}

describe('realm businesses', () => {
  it('builds each account site once, the first time it is asked for', () => {
    const { businesses, ensureBusiness } = create()
    expect(businesses.size).toBe(0)
    const solov = ensureBusiness('solov')
    expect(ensureBusiness('solov')).toBe(solov)
    const history = ensureBusiness('solov-api')
    expect(history).not.toBe(solov)
    expect([...businesses.entries()]).toEqual([['solov', solov], ['solov-api', history]])
  })

  it('keeps each site in its own data folder', () => {
    const { ensureBusiness } = create()
    expect(ensureBusiness('solov').aiOutputPlacement.root).not.toBe(ensureBusiness('solov-api').aiOutputPlacement.root)
  })

  it('turns video generation away for the history account site only', async () => {
    const { ensureBusiness } = create()
    for (const service of ['videoService', 'chatVideoService'] as const) {
      await expect(ensureBusiness('solov-api')[service].generate(1, {} as never)).rejects.toThrow('当前账号暂不支持视频生成')
      await expect(ensureBusiness('solov-api')[service].resumeVideoTask(1, 7, 'task')).rejects.toThrow('当前账号暂不支持视频生成')
      expect(ensureBusiness('solov')[service].generate).not.toBe(ensureBusiness('solov-api')[service].generate)
    }
  })

  // 画布那份按项目存，没选项目就在扣费前停下；主窗口出的视频没有项目，要的是另一份。
  it('gives the main window its own video service that does not need a canvas project', () => {
    const { ensureBusiness } = create()
    const solov = ensureBusiness('solov')
    expect(solov.chatVideoService).not.toBe(solov.videoService)
  })

  it('publishes a streamed main-window clip only after a successful finish and keeps its source', async () => {
    const outputRoot = fs.mkdtempSync(path.join(tempRoot, 'xingmang-global-video-stream-'))
    directories.push(outputRoot)
    const videos = new AiVideoAssetStore({ outputRoot })
    const setSource = vi.fn(async () => { throw new Error('磁盘满了') })
    const onChanged = vi.fn()
    const log = { log: vi.fn() }
    const writer = createGlobalVideoAssetWriter({
      images: {} as never, videos, references: {} as never, media: { setSource }, log, onChanged,
    })
    const session = await writer.beginMp4!(7, { taskId: 'video_global', prompt: '雨夜的猫' })
    const bytes = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)])
    await session.writeChunk(0, bytes)
    expect(onChanged).not.toHaveBeenCalled()
    expect(setSource).not.toHaveBeenCalled()
    const stored = await session.finish()
    expect(stored.taskId).toBe('video_global')
    await expect(videos.readOwned(7, stored.assetId)).resolves.toMatchObject({ bytes })
    expect(setSource).toHaveBeenCalledWith(7, stored.assetId, 'generated', '雨夜的猫', { notify: false })
    expect(onChanged).toHaveBeenCalledExactlyOnceWith({ mediaType: 'video', reason: 'created', assetId: stored.assetId })
    expect(log.log).toHaveBeenCalledWith('warn', 'ai-chat', 'asset.source.persist.failed', expect.any(String), expect.anything())
  })

  it('stores main-window clips in the global library and keeps a clip whose source note fails', async () => {
    const stored = { assetId: 'a'.repeat(43) }
    const images = { assertWritable: vi.fn(async () => undefined) }
    const videos = { storeMp4: vi.fn(async () => stored) }
    const media = { setSource: vi.fn(async () => { throw new Error('磁盘满了') }) }
    const references = {
      readImageDataUri: vi.fn(async () => 'data:image/png;base64,AA=='),
      readMediaOwned: vi.fn(async () => ({ bytes: Buffer.from('clip') })),
    }
    const log = { log: vi.fn() }
    const writer = createGlobalVideoAssetWriter({
      images, videos, media, references, log,
    } as unknown as Parameters<typeof createGlobalVideoAssetWriter>[0])

    expect(writer).not.toHaveProperty('prepareProject')
    await writer.assertWritable?.(7)
    expect(images.assertWritable).toHaveBeenCalledWith(7)
    const bytes = Buffer.from('mp4')
    await expect(writer.storeMp4(7, bytes, { taskId: 'video_1', prompt: '雨夜的猫' })).resolves.toBe(stored)
    expect(videos.storeMp4).toHaveBeenCalledWith(7, bytes, { taskId: 'video_1' })
    expect(media.setSource).toHaveBeenCalledWith(7, stored.assetId, 'generated', '雨夜的猫')
    expect(log.log).toHaveBeenCalledWith('warn', 'ai-chat', 'asset.source.persist.failed', expect.any(String),
      expect.objectContaining({ userId: 7, assetId: stored.assetId, reason: '磁盘满了' }))
    await writer.readImageDataUri(7, 'img')
    expect(references.readImageDataUri).toHaveBeenCalledWith(7, 'img')
  })

  it('logs only the reason for unavailable publication records in both libraries', async () => {
    const recordRoot = fs.mkdtempSync(path.join(tempRoot, 'xm-record-'))
    const workspace = fs.mkdtempSync(path.join(tempRoot, 'xingmang-ai-services-workspace-'))
    directories.push(recordRoot, workspace)
    vi.spyOn(assetPublication, 'assetPublicationDirectory').mockReturnValue(recordRoot)
    const log = vi.fn()
    const solov = create({ runtimeLog: { log, exception: vi.fn() } as unknown as RuntimeLogStore }).ensureBusiness('solov')
    const project = (await solov.canvasProjects.create(7, '项目', workspace)).project
    const open = fs.promises.open
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      const [file, flags] = args
      if (typeof file === 'string' && path.dirname(file) === recordRoot && flags === 'wx') {
        throw Object.assign(new Error('private path ' + file), { code: 'ENOSPC' })
      }
      return open(...args)
    })
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const bytes = Buffer.from('000000146674797069736f6d0000000069736f6d0000000d6d646174766964656f', 'hex')
    await solov.assetStore.storeBase64(7, png)
    await solov.canvasProjectAssets.storeBase64(7, png, { projectId: project.id })
    await solov.videoAssets.storeMp4(7, bytes, { taskId: 'global' })
    await solov.canvasProjectAssets.storeMp4(7, bytes, { taskId: 'project', projectId: project.id })
    expect(log.mock.calls.filter(call => call[2] === 'asset.publication.record-unavailable')).toEqual(
      Array.from({ length: 4 }, () => [
        'warn', 'ai-chat', 'asset.publication.record-unavailable', '保存记录暂时无法写入，本次继续保存作品', { code: 'ENOSPC' },
      ]),
    )
  })

  // 融合第 5 步：作品库里列出来的画布作品放在项目自己的文件夹里，对话拿它当附图要读得到。
  it('lets the chat read back a picture a canvas project keeps in its own folder, for its owner only', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const { ensureBusiness } = create()
    const solov = ensureBusiness('solov')
    const workspace = fs.mkdtempSync(path.join(tempRoot, 'xingmang-ai-services-workspace-'))
    directories.push(workspace)
    const project = (await solov.canvasProjects.create(7, '项目', workspace)).project
    const made = await solov.canvasProjectAssets.storeBase64(7, png, { projectId: project.id })
    const chatImage = await solov.assetStore.storeBase64(7, png)
    await expect(solov.assetStore.readOwned(7, made.assetId)).rejects.toThrow()

    await expect(solov.chatAttachments.readDataUri(7, made.assetId)).resolves.toBe(png)
    await expect(solov.chatAttachments.readDataUri(7, chatImage.assetId)).resolves.toBe(png)
    await expect(solov.chatAttachments.readDataUri(8, made.assetId)).rejects.toThrow()
    await expect(ensureBusiness('solov-api').chatAttachments.readDataUri(7, made.assetId)).rejects.toThrow()
  })

  it('attaches a canvas run listener to every site, including sites built after it subscribed', () => {
    const { ensureBusiness, subscribeCanvasRuns } = create()
    const solov = ensureBusiness('solov')
    const listener = vi.fn()
    const unsubscribe = subscribeCanvasRuns(listener)
    expect(solov.canvasRuns.subscribe).toHaveBeenCalledWith(listener)
    const history = ensureBusiness('solov-api')
    expect(history.canvasRuns.subscribe).toHaveBeenCalledWith(listener)

    unsubscribe()
    for (const business of [solov, history]) {
      const [detach] = vi.mocked(business.canvasRuns.subscribe).mock.results.map((result) => result.value as () => void)
      expect(detach).toHaveBeenCalledTimes(1)
    }
    // A second call is a no-op, like the dispatch it replaces.
    unsubscribe()
    for (const business of [solov, history]) {
      const [detach] = vi.mocked(business.canvasRuns.subscribe).mock.results.map((result) => result.value as () => void)
      expect(detach).toHaveBeenCalledTimes(1)
    }
  })

  it.each([true, false])('leaves legacy output untouched before and after sign-in (packaged: %s)', async (packaged) => {
    const home = fs.mkdtempSync(path.join(tempRoot, 'xingmang-ai-services-home-'))
    directories.push(home)
    const documents = path.join(home, 'Documents')
    fs.mkdirSync(documents)
    const projectRoot = path.join(home, 'app')
    const legacyOutput = path.join(home, 'old-app', 'output')
    const homeOutput = path.join(home, aiOutputLocation.aiOutputFolderName)
    const output = packaged ? path.join(documents, aiOutputLocation.aiOutputFolderName) : path.join(projectRoot, 'output')
    const work = path.join('user-7', '2026-11-05', `xingmang-${'b'.repeat(43)}.png`)
    for (const source of [homeOutput, legacyOutput]) {
      fs.mkdirSync(path.dirname(path.join(source, work)), { recursive: true })
      fs.writeFileSync(path.join(source, work), 'png')
    }
    vi.spyOn(os, 'homedir').mockReturnValue(home)
    vi.spyOn(aiOutputLocation, 'resolveLegacyAiOutputRoot').mockReturnValue(packaged ? legacyOutput : null)
    const migrate = vi.spyOn(aiOutputLocation, 'migrateLegacyAiOutput').mockResolvedValue({ moved: 0, kept: 0, failed: 0 })
    const probeDirectory = vi.spyOn(documentsFallback, 'probeDirectoryWritableSync').mockImplementation(() => undefined)
    const probeStore = vi.spyOn(AiAssetStore.prototype, 'assertWritable').mockResolvedValue(undefined)
    let signedIn = false
    const accounts = {
      client: {
        getSessionState: () => ({ authenticated: signedIn, account: signedIn ? { userId: 7 } : null }),
        getSessionRevision: () => signedIn ? 1 : 0,
      },
      getSiteId: () => signedIn ? 'solov-api' : 'solov',
      assertReady: () => undefined,
    } as unknown as RealmBusinessesOptions['accounts']
    const mockedApp: { isPackaged: boolean } = app
    mockedApp.isPackaged = packaged
    try {
      const { ensureBusiness, subscribeCanvasRuns } = create({ accounts, projectRoot, readDocumentsDirectory: () => documents })
      const initial = ensureBusiness(accounts.getSiteId())
      expect(initial.aiOutputPlacement.root).toBe(output)
      const unsubscribe = subscribeCanvasRuns(vi.fn())
      signedIn = true
      const restored = ensureBusiness(accounts.getSiteId())
      expect(restored.aiOutputPlacement.root).toBe(path.join(output, 'realms', 'api-account'))
      expect(restored.aiOutputSharedRoot()).toBe(output)
      unsubscribe()
      // The old migration queue started on a promise continuation.
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect.soft(probeDirectory).not.toHaveBeenCalled()
      expect.soft(probeStore).not.toHaveBeenCalled()
      expect.soft(migrate).not.toHaveBeenCalled()
      expect(fs.existsSync(output)).toBe(false)
      for (const source of [homeOutput, legacyOutput]) {
        expect(fs.readFileSync(path.join(source, work), 'utf8')).toBe('png')
      }
      await restored.assetStore.assertWritable(7)
      expect(probeStore).toHaveBeenCalledExactlyOnceWith(7)
    } finally {
      mockedApp.isPackaged = false
    }
  })

  it.each(['recovery-inbox', 'media-roots'])('never probes the output folder at startup, whether or not %s exists for the realm', (marker) => {
    const outputProbes = vi.spyOn(AiAssetStore.prototype, 'assertWritable')
    const managerDataDirectory = fs.mkdtempSync(path.join(tempRoot, 'xingmang-takeover-'))
    directories.push(managerDataDirectory)
    fs.mkdirSync(path.join(managerDataDirectory, marker, 'v1', 'xm-account'), { recursive: true })
    const { ensureBusiness } = create({ managerDataDirectory })
    ensureBusiness('solov')
    ensureBusiness('solov-api')
    expect(outputProbes).not.toHaveBeenCalled()
  })

  for (const kind of recoveryHomeCases) {
    it(`protects taken-over works during startup through ${kind}`, async ({ skip }) => {
      const outputProbes = vi.spyOn(AiAssetStore.prototype, 'assertWritable')
      if (await withRecoveryHome(kind, ({ realUserData, userData }) => {
        fs.mkdirSync(path.join(realUserData, 'recovery-inbox', 'v1', 'xm-account'), { recursive: true })
        fs.mkdirSync(path.join(realUserData, 'media-roots', 'v1', 'api-account'), { recursive: true })
        const { ensureBusiness } = create({ managerDataDirectory: userData })
        ensureBusiness('solov')
        ensureBusiness('solov-api')
        expect(outputProbes).not.toHaveBeenCalled()
      }) === 'unsupported') skip()
    })

    // 经典版没接管过时会在启动时试写并把主目录的作品搬回「文档」，1.0 一律不动，等客户自己选。
    it(`leaves works where they are before takeover through ${kind}`, async ({ skip }) => {
      if (await withRecoveryHome(kind, async ({ home, userData }) => {
        const outputProbes = vi.spyOn(AiAssetStore.prototype, 'assertWritable')
        const documents = path.join(home, 'Documents')
        fs.mkdirSync(documents)
        const work = path.join(home, aiOutputLocation.aiOutputFolderName, 'user-7', '2026-11-05', `xingmang-${'b'.repeat(43)}.png`)
        fs.mkdirSync(path.dirname(work), { recursive: true })
        fs.writeFileSync(work, 'png')
        vi.spyOn(os, 'homedir').mockReturnValue(home)
        vi.spyOn(aiOutputLocation, 'resolveLegacyAiOutputRoot').mockReturnValue(path.join(home, 'legacy-output'))
        const mockedApp: { isPackaged: boolean } = app
        mockedApp.isPackaged = true
        try {
          const { ensureBusiness } = create({ managerDataDirectory: userData, readDocumentsDirectory: () => documents })
          expect(ensureBusiness('solov').aiOutputPlacement.root).toBe(path.join(documents, aiOutputLocation.aiOutputFolderName))
          await new Promise<void>((resolve) => setImmediate(resolve))
          expect(outputProbes).not.toHaveBeenCalled()
          expect(fs.readdirSync(documents)).toEqual([])
          expect(fs.readFileSync(work, 'utf8')).toBe('png')
        } finally {
          mockedApp.isPackaged = false
        }
      }) === 'unsupported') skip()
    })
  }

  // 退出前写完每个站点还攒着的画布进度；一个站点写不成，别的照写，退出也不卡住。
  it('flushes canvas run progress on every site it built, even when one of them fails', async () => {
    const { ensureBusiness, flushCanvasRuns } = create()
    const solov = ensureBusiness('solov')
    const history = ensureBusiness('solov-api')
    vi.mocked(solov.canvasRuns.flush).mockRejectedValueOnce(new Error('磁盘满了'))

    await expect(flushCanvasRuns()).resolves.toBeUndefined()
    expect(solov.canvasRuns.flush).toHaveBeenCalledOnce()
    expect(history.canvasRuns.flush).toHaveBeenCalledOnce()
  })

  it('stops attaching a listener to new sites once it unsubscribed', () => {
    const { ensureBusiness, subscribeCanvasRuns } = create()
    ensureBusiness('solov')
    subscribeCanvasRuns(vi.fn())()
    expect(ensureBusiness('solov-api').canvasRuns.subscribe).not.toHaveBeenCalled()
  })
})

// createRealmBusinesses needs a signed-in account to resolve an image key, so
// which image service finishes a paid picture after a stop is read from source.
describe('image services that finish a paid picture after a stop', () => {
  function imageServiceOptions(name: string, factory = 'createAiImageService'): ts.ObjectLiteralExpression {
    const file = path.join(__dirname, 'ai-services.ts')
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    let found: ts.ObjectLiteralExpression | undefined
    function visit(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer
        && ts.isCallExpression(node.initializer) && node.initializer.expression.getText() === factory) {
        const [options] = node.initializer.arguments
        if (options && ts.isObjectLiteralExpression(options)) found = options
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    if (!found) throw new Error(`${name} not found`)
    return found
  }

  function property(options: ts.ObjectLiteralExpression, key: string): ts.ObjectLiteralElementLike | undefined {
    return options.properties.find((item) => item.name !== undefined && item.name.getText() === key)
  }

  it('keeps receiving a dispatched picture for the chat page as well as the canvas, and tags it in the paying account library', () => {
    for (const name of ['imageService', 'canvasImageService']) {
      const options = imageServiceOptions(name)
      const finish = property(options, 'finishDispatchedAfterStop')
      expect(finish && ts.isPropertyAssignment(finish) ? finish.initializer.kind : undefined, name).toBe(ts.SyntaxKind.TrueKeyword)
      expect(property(options, 'onFinishedAfterStop'), name).toBeDefined()
      const assets = property(options, 'assets')
      expect(assets && ts.isPropertyAssignment(assets) && ts.isObjectLiteralExpression(assets.initializer) ? property(assets.initializer, 'addTag') : undefined, name).toBeDefined()
    }
  })

  it('goes on to fetch a paid clip after a stop only for the canvas, whose close prompt says so (C4-09)', () => {
    const canvas = imageServiceOptions('videoService', 'createAiVideoService')
    const finish = property(canvas, 'finishDispatchedAfterStop')
    expect(finish && ts.isPropertyAssignment(finish) ? finish.initializer.kind : undefined).toBe(ts.SyntaxKind.TrueKeyword)
    expect(property(canvas, 'onFinishedAfterStop')).toBeDefined()
    expect(property(imageServiceOptions('chatVideoService', 'createAiVideoService'), 'finishDispatchedAfterStop')).toBeUndefined()
  })
})
