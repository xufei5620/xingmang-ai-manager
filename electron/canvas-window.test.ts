import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import { crc32 } from 'node:zlib'
import path from 'node:path'
import type { SaveDialogOptions } from 'electron'
import type { NewApiClientService } from './new-api-client'
import type { SystemService } from './system-service'
import type { CanvasProjectWorkspaceStatus } from './canvas-project-store'

const electronMocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  onHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  removeHandler: vi.fn(),
  removeAllListeners: vi.fn(),
  showSaveDialog: vi.fn<(...args: unknown[]) => Promise<{ canceled: boolean; filePath: string | undefined }>>(async () => ({ canceled: true, filePath: undefined })),
  showOpenDialog: vi.fn<() => Promise<{ canceled: boolean; filePaths: string[] }>>(async () => ({ canceled: true, filePaths: [] })),
  showMessageBox: vi.fn<(...args: unknown[]) => Promise<{ response: number; checkboxChecked: boolean }>>(async () => ({ response: 1, checkboxChecked: false })),
  browserWindowFromWebContents: vi.fn(() => undefined),
  protocolHandle: vi.fn(),
  protocolUnhandle: vi.fn(),
  shellOpenExternal: vi.fn(),
  notificationShow: vi.fn(),
  notificationSupported: vi.fn(() => true),
  browserWindowOptions: [] as unknown[],
  latestBrowserWindow: null as null | Record<string, unknown>,
  latestWebContents: null as null | Record<string, unknown>,
  // The canvas window uses the default session, which the main window shares.
  sessionListeners: new Map<string, Set<(...args: unknown[]) => void>>(),
  // Every page's renderer process; null means only the latest canvas, which then has its process to itself.
  allWebContents: null as null | Record<string, unknown>[],
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
  BrowserWindow: Object.assign(vi.fn(function BrowserWindowMock(options: unknown) {
    electronMocks.browserWindowOptions.push(options)
    const mainFrame = { url: 'xingmang-canvas://app/index.html' }
    const webContents = {
      id: 41,
      mainFrame,
      getURL: () => mainFrame.url,
      isDestroyed: () => false,
      isCrashed: vi.fn(() => false),
      getOSProcessId: vi.fn(() => 4242),
      forcefullyCrashRenderer: vi.fn(),
      send: vi.fn(),
      executeJavaScript: vi.fn(async () => true),
      setWindowOpenHandler: vi.fn(),
      on: vi.fn(),
      session: {
        on: vi.fn((name: string, listener: (...args: unknown[]) => void) => {
          const listeners = electronMocks.sessionListeners.get(name) ?? new Set()
          listeners.add(listener)
          electronMocks.sessionListeners.set(name, listeners)
        }),
        removeListener: vi.fn((name: string, listener: (...args: unknown[]) => void) => {
          electronMocks.sessionListeners.get(name)?.delete(listener)
        }),
      },
    }
    electronMocks.latestWebContents = webContents
    const events = new Map<string, (...args: unknown[]) => void>()
    let destroyed = false
    const browserWindow = {
      webContents,
      once: vi.fn(),
      on: vi.fn((name: string, listener: (...args: unknown[]) => void) => events.set(name, listener)),
      loadURL: vi.fn(async () => undefined),
      setBackgroundColor: vi.fn(),
      center: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      isDestroyed: vi.fn(() => destroyed),
      isMinimized: vi.fn(() => false),
      close: vi.fn(() => {
        const event = { preventDefault: vi.fn() }
        events.get('close')?.(event)
        if (event.preventDefault.mock.calls.length) return
        destroyed = true
        events.get('closed')?.()
      }),
      destroy: vi.fn(() => { destroyed = true; events.get('closed')?.() }),
    }
    electronMocks.latestBrowserWindow = browserWindow
    return browserWindow
  }), { fromWebContents: electronMocks.browserWindowFromWebContents }),
  dialog: {
    showSaveDialog: electronMocks.showSaveDialog,
    showOpenDialog: electronMocks.showOpenDialog,
    showMessageBox: electronMocks.showMessageBox,
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      electronMocks.handlers.set(channel, handler)
    },
    on: (channel: string, handler: (...args: unknown[]) => unknown) => {
      electronMocks.onHandlers.set(channel, handler)
    },
    removeHandler: electronMocks.removeHandler,
    removeAllListeners: electronMocks.removeAllListeners,
  },
  Notification: class {
    static isSupported() {
      return electronMocks.notificationSupported()
    }
    constructor(public options: unknown) {}
    show() {
      electronMocks.notificationShow(this.options)
    }
  },
  protocol: { handle: electronMocks.protocolHandle, unhandle: electronMocks.protocolUnhandle },
  shell: { openExternal: electronMocks.shellOpenExternal, openPath: vi.fn() },
  webContents: { getAllWebContents: () => electronMocks.allWebContents ?? [electronMocks.latestWebContents] },
}))

import { buildCanvasProjectPackage, parseCanvasProjectPackage } from './canvas-project-package'
import { AiAssetStore } from './ai-asset-store'
import { canvasHostChannels } from './canvas-contract'
import { canvasContentSecurityPolicy } from './canvas-protocol'
import {
  canvasHostCancelRequestChannel,
  canvasHostCopyAssetChannel,
  canvasHostCreateProjectChannel,
  canvasHostCreateProjectInDefaultFolderChannel,
  canvasHostCreatePromptPresetChannel,
  canvasHostDeletePromptPresetChannel,
  canvasHostDuplicateProjectChannel,
  canvasHostEditImageChannel,
  canvasHostGenerateImageChannel,
  canvasHostGenerateVideoChannel,
  canvasHostResumeVideoTaskChannel,
  canvasHostRetryImageDownloadChannel,
  canvasHostListGroupsChannel,
  canvasHostListAssetsChannel,
  canvasHostGetAssetDetailChannel,
  canvasHostListProjectsChannel,
  canvasHostMarkAssetUsedChannel,
  canvasHostListPromptPresetsChannel,
  canvasHostPickAssetChannel,
  canvasHostImportAssetFileChannel,
  canvasHostImportAssetBytesChannel,
  canvasHostCompleteRunPreparationChannel,
  canvasHostInspectAssetReferencesChannel,
  canvasHostStartRunChannel,
  canvasHostCancelRunChannel,
  canvasHostExportProjectChannel,
  canvasHostImportProjectChannel,
  canvasHostListRunsChannel,
  canvasHostNotifyChannel,
  canvasHostOpenProjectChannel,
  canvasHostPickFileChannel,
  canvasHostPrepareGroupChannel,
  canvasHostPreviewProjectChannel,
  canvasHostRenameAssetChannel,
  canvasHostUpdateAssetMetadataChannel,
  canvasHostDeleteAssetChannel,
  canvasHostRestoreAssetChannel,
  canvasHostPurgeAssetChannel,
  canvasHostRelinkProjectFolderChannel,
  canvasHostDeleteProjectChannel,
  canvasHostGetAccountSummaryChannel,
  canvasHostGetPriceSnapshotChannel,
  canvasHostRenameProjectChannel,
  canvasHostRunEventChannel,
  canvasHostAccountChangedChannel,
  canvasHostSaveFileChannel,
  canvasHostSaveAssetChannel,
  canvasHostSaveProjectChannel,
  canvasHostSetProjectArchivedChannel,
  canvasHostCloseProjectChannel,
  canvasHostShowAssetMenuChannel,
  canvasHostThemeChangedChannel,
  canvasHostUpdatePromptPresetChannel,
  canvasWindowBackgroundColor,
  canvasWindowLightBackgroundColor,
  canvasRendererAnswers,
  canvasProjectDeleteDetail,
  canvasProjectFolderToTrash,
  createCanvasWindowController,
  importedCanvasProjectName,
  parseCanvasProjectListId,
  toCanvasProjectList,
  type CanvasWindowControllerOptions,
} from './canvas-window'

const trustedCanvasUrl = 'xingmang-canvas://app/index.html'
const allowlist = ['https://docs.example.com', 'https://github.com/example/canvas-kernel']
const temporaryDirectories: string[] = []
const projectPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-canvas-window-'))
  temporaryDirectories.push(directory)
  return directory
}

function temporaryCanvasDistDirectory(): string {
  const directory = temporaryDirectory()
  fs.writeFileSync(path.join(directory, 'index.html'), '<!doctype html><title>canvas fixture</title>', 'utf8')
  return directory
}

function timelineDistDirectory(): string {
  const directory = temporaryCanvasDistDirectory()
  fs.writeFileSync(path.join(directory, 'desktop-timeline-v1'), '')
  return directory
}

function projectWorkflow(assetIds: readonly string[]): string {
  return JSON.stringify({
    schemaVersion: 2,
    name: '可移植项目',
    nodes: assetIds.map((assetId, index) => ({
      id: `image-${index}`,
      kind: 'image-input',
      definitionVersion: 1,
      position: { x: index * 300, y: 0 },
      data: {
        prompt: '', model: '',
        result: { kind: 'image', assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png' },
      },
    })),
    edges: [],
  })
}

/** The dialog is opened with or without a parent window, so read the last argument. */
function lastSaveDialogPath(): string | undefined {
  const call = electronMocks.showSaveDialog.mock.calls.at(-1)
  return (call?.at(-1) as SaveDialogOptions | undefined)?.defaultPath
}

function trustedEvent(url = trustedCanvasUrl) {
  const sender = electronMocks.latestWebContents!
  const senderFrame = url === trustedCanvasUrl
    ? sender.mainFrame
    : { url }
  return {
    senderFrame,
    sender,
  }
}

function foreignEvent(url = trustedCanvasUrl) {
  const mainFrame = { url }
  return {
    senderFrame: mainFrame,
    sender: { id: 99, mainFrame, getURL: () => url, isDestroyed: () => false, send: vi.fn() },
  }
}

function controllerOptions(
  overrides: Partial<CanvasWindowControllerOptions> = {},
): CanvasWindowControllerOptions {
  return {
    canvasDistRoot: temporaryCanvasDistDirectory(),
    externalUrlAllowlist: allowlist,
    systemService: {
      readStoredConfig: vi.fn(() => ({ theme: 'dark' })),
      revealApiKey: vi.fn(() => ''),
    } as unknown as SystemService,
    accountService: {
      getSessionState: vi.fn(() => ({ authenticated: true, account: { userId: 7 } })),
      provisionCliKey: vi.fn(),
    } as unknown as NewApiClientService,
    previewOnboarding: false,
    runtimeLog: { log: vi.fn(), exception: vi.fn() } as never,
    chatCredentials: {
      listGroups: vi.fn(async () => []),
      prepareGroup: vi.fn(async (group: string) => ({ group, models: [], keyCreated: false })),
      resolveCredential: vi.fn(),
    },
    imageService: {
      generate: vi.fn(async () => []),
      edit: vi.fn(async () => []),
      cancel: vi.fn(() => ({ canceled: false, mayStillComplete: false })),
      cancelSender: vi.fn(() => 0),
    } as never,
    videoService: {
      generate: vi.fn(), cancel: vi.fn(() => ({ canceled: false, mayStillComplete: false })),
      cancelSender: vi.fn(() => 0), cancelUser: vi.fn(() => 0), resumeUser: vi.fn(async () => []),
      resumeVideoTask: vi.fn(),
    } as never,
    aiAssets: {
      copy: vi.fn(async () => undefined),
      saveAs: vi.fn(async () => false),
      contextMenu: vi.fn(async () => undefined),
      listOwned: vi.fn(async () => []),
      listOwnedPage: vi.fn(async () => ({ items: [], offset: 0, limit: 24, total: 0, hasMore: false })),
      readOwned: vi.fn(),
      storeBase64: vi.fn(),
      removeOwned: vi.fn(async () => undefined),
    } as never,
    mediaAssets: {
      listOwnedPage: vi.fn(async () => ({ items: [], offset: 0, limit: 24, total: 0, hasMore: false })),
      copy: vi.fn(async () => undefined), saveAs: vi.fn(async () => false), contextMenu: vi.fn(async () => undefined),
      rename: vi.fn(),
      updateMetadata: vi.fn(), markUsed: vi.fn(), setSource: vi.fn(async () => undefined),
    } as never,
    promptPresets: {
      list: vi.fn(async () => []),
      create: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    } as never,
    canvasRuns: {
      start: vi.fn(() => ({ runId: 'run-1', graphRevision: 'revision', promise: Promise.resolve({}), cancel: vi.fn() })),
      cancel: vi.fn(() => false),
      cancelOwner: vi.fn(() => 0),
      listRuns: vi.fn(async () => []),
      getAssetLineage: vi.fn(async () => ({})),
      subscribe: vi.fn((_listener: unknown) => () => undefined),
    } as never,
    externalShell: { openExternal: vi.fn(async () => undefined), openPath: vi.fn(async () => undefined) },
    // The real probe starts a hidden renderer, which the BrowserWindow mock cannot
    // stand in for; linux-renderer-sandbox.test.ts covers its verdicts.
    inspectRendererSandbox: async () => ({ kind: 'sandboxed' }),
    ...overrides,
  }
}

// The popup and navigation hooks the canvas window installs on its latest
// webContents: the only remaining paths from the canvas page to a browser.
function popupAndNavigationHandlers() {
  const webContents = electronMocks.latestWebContents!
  const openHandler = (webContents.setWindowOpenHandler as ReturnType<typeof vi.fn>).mock.calls[0][0] as (
    details: { url: string },
  ) => { action: string }
  const navigate = (webContents.on as ReturnType<typeof vi.fn>).mock.calls
    .find(([event]) => event === 'will-navigate')![1] as (event: { preventDefault: () => void }, url: string) => void
  return { openHandler, navigate }
}

beforeEach(() => {
  electronMocks.handlers.clear()
  electronMocks.onHandlers.clear()
  electronMocks.removeHandler.mockClear()
  electronMocks.removeAllListeners.mockClear()
  electronMocks.showSaveDialog.mockClear()
  electronMocks.showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined })
  electronMocks.showOpenDialog.mockClear()
  electronMocks.showOpenDialog.mockResolvedValue({ canceled: true, filePaths: [] })
  electronMocks.showMessageBox.mockClear()
  electronMocks.showMessageBox.mockResolvedValue({ response: 1, checkboxChecked: false })
  electronMocks.protocolHandle.mockClear()
  electronMocks.protocolUnhandle.mockClear()
  electronMocks.shellOpenExternal.mockClear()
  electronMocks.notificationShow.mockClear()
  electronMocks.notificationSupported.mockReset()
  electronMocks.notificationSupported.mockReturnValue(true)
  electronMocks.browserWindowOptions.length = 0
  electronMocks.latestBrowserWindow = null
  electronMocks.latestWebContents = null
  electronMocks.sessionListeners.clear()
  electronMocks.allWebContents = null
})

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe('createCanvasWindowController', () => {
  it('keeps every sandbox preload channel literal aligned with the main-process contract', () => {
    const preloadSource = fs.readFileSync(path.join(process.cwd(), 'electron', 'canvas-preload.ts'), 'utf8')
    const preloadChannels = [...preloadSource.matchAll(/['"](canvas-host:[^'"]+)['"]/g)]
      .map((match) => match[1])
    expect([...new Set(preloadChannels)].sort()).toEqual([...Object.values(canvasHostChannels)].sort())
  })

  it('registers exactly the documented canvas-host invoke channels with no token channel', () => {
    createCanvasWindowController(controllerOptions())

    expect([...electronMocks.handlers.keys()].sort()).toEqual([
      canvasHostChannels.finishClose,
      canvasHostChannels.cancelCloseTasks,
      canvasHostCancelRequestChannel,
      canvasHostCopyAssetChannel,
      canvasHostCreateProjectChannel,
      canvasHostCreateProjectInDefaultFolderChannel,
      canvasHostCreatePromptPresetChannel,
      canvasHostDeletePromptPresetChannel,
      canvasHostDuplicateProjectChannel,
      canvasHostEditImageChannel,
      canvasHostGenerateImageChannel,
      canvasHostGenerateVideoChannel,
      canvasHostResumeVideoTaskChannel,
      canvasHostRetryImageDownloadChannel,
      canvasHostListAssetsChannel,
      canvasHostGetAssetDetailChannel,
      canvasHostMarkAssetUsedChannel,
      canvasHostListProjectsChannel,
      canvasHostListPromptPresetsChannel,
      canvasHostPickAssetChannel,
      canvasHostImportAssetFileChannel,
      canvasHostImportAssetBytesChannel,
      canvasHostCompleteRunPreparationChannel,
      canvasHostInspectAssetReferencesChannel,
      canvasHostStartRunChannel,
      canvasHostCancelRunChannel,
      canvasHostExportProjectChannel,
      canvasHostImportProjectChannel,
      canvasHostListRunsChannel,
      canvasHostListGroupsChannel,
      canvasHostNotifyChannel,
      canvasHostOpenProjectChannel,
      canvasHostPickFileChannel,
      canvasHostPrepareGroupChannel,
      canvasHostPreviewProjectChannel,
      canvasHostRenameAssetChannel,
      canvasHostUpdateAssetMetadataChannel,
      canvasHostDeleteAssetChannel,
      canvasHostRestoreAssetChannel,
      canvasHostPurgeAssetChannel,
      canvasHostRelinkProjectFolderChannel,
      canvasHostDeleteProjectChannel,
      canvasHostGetAccountSummaryChannel,
      canvasHostGetPriceSnapshotChannel,
      canvasHostChannels.readMediaRange,
      canvasHostChannels.beginLocalExport,
      canvasHostChannels.writeLocalExportChunk,
      canvasHostChannels.finishLocalExport,
      canvasHostChannels.abortLocalExport,
      canvasHostRenameProjectChannel,
      canvasHostSaveAssetChannel,
      canvasHostSaveProjectChannel,
      canvasHostSetProjectArchivedChannel,
      canvasHostCloseProjectChannel,
      canvasHostSaveFileChannel,
      canvasHostShowAssetMenuChannel,
      canvasHostUpdatePromptPresetChannel,
    ].sort())
    expect([...electronMocks.onHandlers.keys()]).toEqual([])
  })

  it('registers the xingmang-canvas:// protocol.handle callback once and serves HTML, Worker, SPA, and errors with CSP headers', async () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-canvas-window-protocol-'))
    temporaryDirectories.push(parent)
    const distRoot = path.join(parent, 'dist-canvas')
    fs.mkdirSync(path.join(distRoot, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(distRoot, 'index.html'), '<!doctype html><div id="root">canvas</div>', 'utf8')
    fs.writeFileSync(path.join(distRoot, 'assets', 'worker.js'), 'self.postMessage(1)', 'utf8')
    const outsideDir = path.join(parent, 'outside')
    fs.mkdirSync(outsideDir)
    fs.writeFileSync(path.join(outsideDir, 'secret.js'), 'secret', 'utf8')
    fs.symlinkSync(outsideDir, path.join(distRoot, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')

    const controller = createCanvasWindowController(controllerOptions({ canvasDistRoot: distRoot }))

    expect(electronMocks.protocolHandle).toHaveBeenCalledTimes(1)
    expect(electronMocks.protocolHandle).toHaveBeenCalledWith('xingmang-canvas', expect.any(Function))

    const protocolHandler = electronMocks.protocolHandle.mock.calls[0][1] as (request: Request) => Promise<Response>

    const html = await protocolHandler(new Request('xingmang-canvas://app/'))
    expect(html.status).toBe(200)
    expect(html.headers.get('content-security-policy')).toBe(canvasContentSecurityPolicy)
    expect(html.headers.get('x-content-type-options')).toBe('nosniff')
    expect(html.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(await html.text()).toBe('<!doctype html><div id="root">canvas</div>')

    const worker = await protocolHandler(new Request('xingmang-canvas://app/assets/worker.js'))
    expect(worker.status).toBe(200)
    expect(worker.headers.get('content-security-policy')).toContain("worker-src 'self'")
    expect(worker.headers.get('content-security-policy')).toContain('connect-src xingmang-asset:')
    expect(worker.headers.get('x-content-type-options')).toBe('nosniff')
    expect(worker.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
    expect(await worker.text()).toBe('self.postMessage(1)')

    const spa = await protocolHandler(new Request('xingmang-canvas://app/project/demo'))
    expect(spa.status).toBe(200)
    expect(spa.headers.get('content-security-policy')).toBe(canvasContentSecurityPolicy)
    expect(spa.headers.get('content-type')).toBe('text/html; charset=utf-8')

    const traversal = await protocolHandler(new Request('xingmang-canvas://app/..%2foutside/secret.js'))
    expect(traversal.status).toBe(403)
    expect(traversal.headers.get('content-security-policy')).toBe(canvasContentSecurityPolicy)
    expect(traversal.headers.get('x-content-type-options')).toBe('nosniff')

    const junction = await protocolHandler(new Request('xingmang-canvas://app/linked/secret.js'))
    expect(junction.status).toBe(403)
    expect(junction.headers.get('content-security-policy')).toBe(canvasContentSecurityPolicy)
    expect(junction.headers.get('x-content-type-options')).toBe('nosniff')

    const post = await protocolHandler(new Request('xingmang-canvas://app/index.html', { method: 'POST' }))
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
    expect(post.headers.get('content-security-policy')).toBe(canvasContentSecurityPolicy)
    expect(post.headers.get('x-content-type-options')).toBe('nosniff')

    controller.dispose()
    controller.dispose()
    expect(electronMocks.protocolUnhandle).toHaveBeenCalledTimes(1)
    expect(electronMocks.protocolUnhandle).toHaveBeenCalledWith('xingmang-canvas')
  })

  // yoyo 2026-11-10「素材库放开」：没开项目时只读聊天那个共享库里的图片，能列、能看、能另存，别的照旧拒。
  it('lets the home page list and save pictures from the shared library without an open project, and nothing more', async () => {
    const projectId = '11111111-1111-4111-8111-111111111111'
    const project = { id: projectId, name: '项目', createdAt: '2026-11-10T00:00:00.000Z', updatedAt: '2026-11-10T00:00:00.000Z' }
    const picture = { assetId: 'A'.repeat(43), mediaType: 'image', localUrl: `xingmang-asset://image/${'A'.repeat(43)}`, displayName: '聊天出的图', source: 'generated' }
    const page = { items: [picture], offset: 0, limit: 24, total: 1, hasMore: false, facets: { tags: [] } }
    const details: Record<string, unknown> = {
      ['A'.repeat(43)]: picture,
      ['B'.repeat(43)]: { ...picture, assetId: 'B'.repeat(43), mediaType: 'video' },
      ['C'.repeat(43)]: { ...picture, assetId: 'C'.repeat(43), deletedAt: '2026-11-10T01:00:00.000Z' },
    }
    const mediaAssets = {
      listOwnedPage: vi.fn(async () => page),
      readOwnedDetail: vi.fn(async (_userId: number, assetId: string) => details[assetId]),
      saveAs: vi.fn(async () => true),
      rename: vi.fn(), updateMetadata: vi.fn(), markUsed: vi.fn(), softDelete: vi.fn(), copy: vi.fn(), contextMenu: vi.fn(),
    }
    const folderMedia = { listOwnedPage: vi.fn(async () => ({ ...page, items: [] })), saveAs: vi.fn(async () => true), readOwnedDetail: vi.fn() }
    const getAssetLineage = vi.fn(async () => ({}))
    const listAssetIdsByLineage = vi.fn(async () => [])
    const controller = createCanvasWindowController(controllerOptions({
      projects: { list: vi.fn(async () => [project]), create: vi.fn(), open: vi.fn(async () => ({ project, content: '{}' })), save: vi.fn() } as never,
      projectAssets: { forProject: vi.fn(async () => ({ media: folderMedia })), forNewWorkspace: vi.fn(), forgetProject: vi.fn() } as never,
      mediaAssets: mediaAssets as never,
      canvasRuns: { ...controllerOptions().canvasRuns, getAssetLineage, listAssetIdsByLineage } as never,
    }))
    await controller.open()
    const list = electronMocks.handlers.get(canvasHostListAssetsChannel)!
    const save = electronMocks.handlers.get(canvasHostSaveAssetChannel)!
    const query = { mediaType: 'image', view: 'all', source: 'all', sort: 'created-desc', search: '猫', offset: 0, limit: 24 }

    await expect(list(trustedEvent(), query)).resolves.toEqual(page)
    expect(mediaAssets.listOwnedPage).toHaveBeenCalledWith(7, { mediaType: 'image', view: 'all', source: 'all', sort: 'created-desc', search: '猫', offset: 0, limit: 24 })
    // Which run or node made a picture is project history; the home page does not get it.
    expect(getAssetLineage).not.toHaveBeenCalled()
    for (const wrong of [
      { ...query, mediaType: 'all' }, { ...query, mediaType: 'video' }, { ...query, mediaType: undefined },
      { ...query, view: 'trash' }, { ...query, view: 'favorites' }, { ...query, view: 'recent' },
      { ...query, runId: 'run-1' }, { ...query, nodeId: 'node-1' }, { ...query, prompt: '一只猫' },
    ]) {
      await expect(list(trustedEvent(), wrong), JSON.stringify(wrong)).rejects.toThrow('没打开项目时只能查看素材库里的图片')
    }
    expect(mediaAssets.listOwnedPage).toHaveBeenCalledTimes(1)
    expect(listAssetIdsByLineage).not.toHaveBeenCalled()

    await expect(save(trustedEvent(), 'A'.repeat(43))).resolves.toEqual({ saved: true })
    expect(mediaAssets.saveAs).toHaveBeenCalledWith(7, 'A'.repeat(43), expect.any(Function))
    await expect(save(trustedEvent(), 'B'.repeat(43))).rejects.toThrow('没打开项目时只能另存素材库里的图片')
    await expect(save(trustedEvent(), 'C'.repeat(43))).rejects.toThrow('没打开项目时只能另存素材库里的图片')
    expect(mediaAssets.saveAs).toHaveBeenCalledTimes(1)

    // Everything that changes or reaches further than looking and saving still needs a project.
    for (const [channel, args] of [
      [canvasHostRenameAssetChannel, [{ assetId: 'A'.repeat(43), displayName: '新名字' }]],
      [canvasHostUpdateAssetMetadataChannel, [{ assetId: 'A'.repeat(43), favorite: true }]],
      [canvasHostMarkAssetUsedChannel, ['A'.repeat(43)]],
      [canvasHostDeleteAssetChannel, ['A'.repeat(43)]],
      [canvasHostCopyAssetChannel, ['A'.repeat(43)]],
      [canvasHostShowAssetMenuChannel, ['A'.repeat(43)]],
      [canvasHostGetAssetDetailChannel, ['A'.repeat(43)]],
    ] as const) {
      await expect(Promise.resolve().then(() => electronMocks.handlers.get(channel)!(trustedEvent(), ...args)), channel).rejects.toThrow('请先选择或新建一个画布项目')
    }
    for (const method of ['rename', 'updateMetadata', 'markUsed', 'softDelete', 'copy', 'contextMenu'] as const) expect(mediaAssets[method], method).not.toHaveBeenCalled()

    // With a project open the library is the project's own again, and the same query reads the folder.
    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
    await list(trustedEvent(), { ...query, mediaType: 'video' })
    expect(folderMedia.listOwnedPage).toHaveBeenCalledTimes(1)
    expect(mediaAssets.listOwnedPage).toHaveBeenCalledTimes(1)
  })

  // Mac 验收 R3：画布回到项目中心以后，主窗口「看做过的图」叫出来的素材库要读共享库，不再列刚离开那个项目的素材。
  it('serves the home page library again once the canvas says it left the open project', async () => {
    const projectId = '11111111-1111-4111-8111-111111111111'
    const project = { id: projectId, name: '项目', createdAt: '2026-11-10T00:00:00.000Z', updatedAt: '2026-11-10T00:00:00.000Z' }
    const page = { items: [], offset: 0, limit: 24, total: 0, hasMore: false, facets: { tags: [] } }
    const mediaAssets = { listOwnedPage: vi.fn(async () => page) }
    const folderMedia = { listOwnedPage: vi.fn(async () => page) }
    const save = vi.fn(async () => ({ project, workspaceStatus: 'ready' }))
    const session = { authenticated: true, account: { userId: 7 } }
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState: vi.fn(() => session), provisionCliKey: vi.fn() } as unknown as NewApiClientService,
      projects: { list: vi.fn(async () => [project]), create: vi.fn(), open: vi.fn(async () => ({ project, content: '{}' })), save } as never,
      projectAssets: { forProject: vi.fn(async () => ({ media: folderMedia })), forNewWorkspace: vi.fn(), forgetProject: vi.fn() } as never,
      mediaAssets: mediaAssets as never,
    }))
    await controller.open()
    const list = electronMocks.handlers.get(canvasHostListAssetsChannel)!
    const close = electronMocks.handlers.get(canvasHostCloseProjectChannel)!
    const query = { mediaType: 'image', view: 'all', source: 'all', sort: 'created-desc', offset: 0, limit: 24 }

    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
    await list(trustedEvent(), query)
    expect(folderMedia.listOwnedPage).toHaveBeenCalledTimes(1)

    // Another project, another account, or a malformed id leaves the open project alone.
    expect(await close(trustedEvent(), '22222222-2222-4222-8222-222222222222')).toBe(false)
    session.account = { userId: 8 }
    expect(await close(trustedEvent(), projectId)).toBe(false)
    session.account = { userId: 7 }
    await expect(Promise.resolve().then(() => close(trustedEvent(), 42))).rejects.toThrow('画布项目标识格式错误')
    await expect(Promise.resolve().then(() => close(foreignEvent(), projectId))).rejects.toThrow('已拒绝来自非画布页面的操作请求')
    await list(trustedEvent(), query)
    expect(folderMedia.listOwnedPage).toHaveBeenCalledTimes(2)
    expect(mediaAssets.listOwnedPage).not.toHaveBeenCalled()

    expect(await close(trustedEvent(), projectId)).toBe(true)
    await list(trustedEvent(), query)
    expect(mediaAssets.listOwnedPage).toHaveBeenCalledTimes(1)
    expect(folderMedia.listOwnedPage).toHaveBeenCalledTimes(2)
    // The project's own operations need it opened again; nothing is left to forget.
    await expect(electronMocks.handlers.get(canvasHostSaveProjectChannel)!(trustedEvent(), projectId, '{}')).rejects.toThrow('请先选择或新建一个画布项目')
    expect(save).not.toHaveBeenCalled()
    expect(await close(trustedEvent(), projectId)).toBe(false)

    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
    await list(trustedEvent(), query)
    expect(folderMedia.listOwnedPage).toHaveBeenCalledTimes(3)
    expect(mediaAssets.listOwnedPage).toHaveBeenCalledTimes(1)
  })

  // 画布崩溃或卡死后重新加载：新页面停在项目中心，「看做过的图」要读共享库，不能还当旧页面那个项目开着。
  it('serves the home page library again once a reloaded page replaces the one that had a project open', async () => {
    const projectId = '11111111-1111-4111-8111-111111111111'
    const project = { id: projectId, name: '项目', createdAt: '2026-11-10T00:00:00.000Z', updatedAt: '2026-11-10T00:00:00.000Z' }
    const page = { items: [], offset: 0, limit: 24, total: 0, hasMore: false, facets: { tags: [] } }
    const mediaAssets = { listOwnedPage: vi.fn(async () => page) }
    const folderMedia = { listOwnedPage: vi.fn(async () => page) }
    const save = vi.fn(async () => ({ project, workspaceStatus: 'ready' }))
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId: 7 } })), provisionCliKey: vi.fn() } as unknown as NewApiClientService,
      projects: { list: vi.fn(async () => [project]), create: vi.fn(), open: vi.fn(async () => ({ project, content: '{}' })), save } as never,
      projectAssets: { forProject: vi.fn(async () => ({ media: folderMedia })), forNewWorkspace: vi.fn(), forgetProject: vi.fn() } as never,
      mediaAssets: mediaAssets as never,
    }))
    await controller.open()
    const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
    const pageEvent = (name: string) => on.mock.calls.find(([event]) => event === name)![1]
    const list = electronMocks.handlers.get(canvasHostListAssetsChannel)!
    const query = { mediaType: 'image', view: 'all', source: 'all', sort: 'created-desc', offset: 0, limit: 24 }

    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
    await list(trustedEvent(), query)
    expect(folderMedia.listOwnedPage).toHaveBeenCalledTimes(1)

    // A navigation that has only begun may still be refused, leaving the page that opened the project in place.
    pageEvent('did-start-loading')()
    await list(trustedEvent(), query)
    expect(folderMedia.listOwnedPage).toHaveBeenCalledTimes(2)
    expect(mediaAssets.listOwnedPage).not.toHaveBeenCalled()

    canvasRendererGone({ reason: 'crashed', exitCode: 1 })
    expect(electronMocks.latestBrowserWindow!.loadURL).toHaveBeenCalledTimes(2)
    pageEvent('did-navigate')({}, trustedCanvasUrl, 200, 'OK')
    await list(trustedEvent(), query)
    expect(mediaAssets.listOwnedPage).toHaveBeenCalledTimes(1)
    expect(folderMedia.listOwnedPage).toHaveBeenCalledTimes(2)
    await expect(electronMocks.handlers.get(canvasHostSaveProjectChannel)!(trustedEvent(), projectId, '{}')).rejects.toThrow('请先选择或新建一个画布项目')
    expect(save).not.toHaveBeenCalled()
    expect(await electronMocks.handlers.get(canvasHostCloseProjectChannel)!(trustedEvent(), projectId)).toBe(false)

    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
    await list(trustedEvent(), query)
    expect(folderMedia.listOwnedPage).toHaveBeenCalledTimes(3)
    expect(mediaAssets.listOwnedPage).toHaveBeenCalledTimes(1)
  })

  it('does not hand a project the replaced page was still opening to the page that replaced it', async () => {
    const projectId = '11111111-1111-4111-8111-111111111111'
    const project = { id: projectId, name: '项目', createdAt: '2026-11-10T00:00:00.000Z', updatedAt: '2026-11-10T00:00:00.000Z' }
    const page = { items: [], offset: 0, limit: 24, total: 0, hasMore: false, facets: { tags: [] } }
    const mediaAssets = { listOwnedPage: vi.fn(async () => page) }
    const folderMedia = { listOwnedPage: vi.fn(async () => page) }
    let finishOpen!: () => void
    const open = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { finishOpen = () => resolve({ project, content: '{}' }) }))
      .mockImplementation(async () => ({ project, content: '{}' }))
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId: 7 } })), provisionCliKey: vi.fn() } as unknown as NewApiClientService,
      projects: { list: vi.fn(async () => [project]), create: vi.fn(), open, save: vi.fn() } as never,
      projectAssets: { forProject: vi.fn(async () => ({ media: folderMedia })), forNewWorkspace: vi.fn(), forgetProject: vi.fn() } as never,
      mediaAssets: mediaAssets as never,
    }))
    await controller.open()
    const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
    const list = electronMocks.handlers.get(canvasHostListAssetsChannel)!
    const query = { mediaType: 'image', view: 'all', source: 'all', sort: 'created-desc', offset: 0, limit: 24 }

    const opening = electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
    on.mock.calls.find(([event]) => event === 'did-navigate')![1]({}, trustedCanvasUrl, 200, 'OK')
    finishOpen()
    await opening
    await list(trustedEvent(), query)
    expect(mediaAssets.listOwnedPage).toHaveBeenCalledTimes(1)
    expect(folderMedia.listOwnedPage).not.toHaveBeenCalled()

    // The new page opening the project itself is remembered as usual.
    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
    await list(trustedEvent(), query)
    expect(folderMedia.listOwnedPage).toHaveBeenCalledTimes(1)
  })

  it('opens the canvas on the home page library, or asks an open canvas to show it', async () => {
    const controller = createCanvasWindowController(controllerOptions())

    await controller.openAssetLibrary()
    expect(electronMocks.browserWindowOptions).toHaveLength(1)
    expect(electronMocks.latestBrowserWindow?.loadURL).toHaveBeenCalledWith('xingmang-canvas://app/?theme=dark&view=assets')
    expect(electronMocks.latestWebContents!.send).not.toHaveBeenCalledWith(canvasHostChannels.showAccountAssets)

    await controller.openAssetLibrary()
    expect(electronMocks.browserWindowOptions).toHaveLength(1)
    expect(electronMocks.latestBrowserWindow?.focus).toHaveBeenCalled()
    expect(electronMocks.latestWebContents!.send).toHaveBeenCalledWith(canvasHostChannels.showAccountAssets)
    expect(electronMocks.latestBrowserWindow?.loadURL).toHaveBeenCalledTimes(1)
  })

  it('defines the dark canvas color used before the renderer becomes visible', () => {
    expect(canvasWindowBackgroundColor).toBe('#1f2023')
  })

  it('opens with the stored dark theme in both the native background and renderer URL', async () => {
    const controller = createCanvasWindowController(controllerOptions())

    await controller.open()

    expect(electronMocks.browserWindowOptions).toEqual([
      expect.objectContaining({ backgroundColor: canvasWindowBackgroundColor, icon: path.join(process.cwd(), 'assets', 'brand', 'v3', 'app-icon.png') }),
    ])
    expect(electronMocks.latestBrowserWindow?.loadURL).toHaveBeenCalledWith(
      'xingmang-canvas://app/?theme=dark',
    )
  })

  it('refuses to create the canvas window when the renderer sandbox is off', async () => {
    const runtimeLog = { log: vi.fn(), exception: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({
      runtimeLog: runtimeLog as never,
      inspectRendererSandbox: async () => ({ kind: 'disabled', reason: 'no-sandbox' }),
    }))

    await expect(controller.open()).rejects.toThrow('该保护已被关闭')

    expect(electronMocks.browserWindowOptions).toEqual([])
    expect(runtimeLog.log).toHaveBeenCalledWith('error', 'canvas', 'sandbox.refused', expect.any(String), {
      verdict: 'disabled',
      reason: 'no-sandbox',
    })
  })

  it('asks the sandbox gate again on the next open after a refusal', async () => {
    const inspectRendererSandbox = vi.fn()
      .mockResolvedValueOnce({ kind: 'unverified', reason: 'renderer status unreadable' })
      .mockResolvedValue({ kind: 'sandboxed' })
    const controller = createCanvasWindowController(controllerOptions({ inspectRendererSandbox }))

    await expect(controller.open()).rejects.toThrow('无法确认画布的安全保护')
    await controller.open()

    expect(inspectRendererSandbox).toHaveBeenCalledTimes(2)
    expect(electronMocks.browserWindowOptions).toEqual([
      expect.objectContaining({ webPreferences: expect.objectContaining({ sandbox: true, contextIsolation: true, nodeIntegration: false }) }),
    ])
  })

  it('opens with the stored light theme in both the native background and renderer URL', async () => {
    const systemService = {
      readStoredConfig: vi.fn(() => ({ theme: 'light' })),
      revealApiKey: vi.fn(() => ''),
    } as unknown as SystemService
    const controller = createCanvasWindowController(controllerOptions({ systemService }))

    await controller.open()

    expect(electronMocks.browserWindowOptions).toEqual([
      expect.objectContaining({ backgroundColor: canvasWindowLightBackgroundColor }),
    ])
    expect(electronMocks.latestBrowserWindow?.loadURL).toHaveBeenCalledWith(
      'xingmang-canvas://app/?theme=light',
    )
  })

  it('updates the native canvas background and notifies its renderer when the theme changes', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const send = electronMocks.latestWebContents!.send as ReturnType<typeof vi.fn>

    controller.setTheme('light')

    expect(electronMocks.latestBrowserWindow?.setBackgroundColor).toHaveBeenCalledWith(
      canvasWindowLightBackgroundColor,
    )
    expect(send).toHaveBeenCalledWith(canvasHostThemeChangedChannel, 'light')
  })

  it('rejects calls outside the current canvas main frame', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostListGroupsChannel)!

    expect(() => handler(trustedEvent('https://attacker.example/'))).toThrow(
      '已拒绝来自非画布页面的操作请求',
    )
    expect(() => handler(trustedEvent('xingmang://app/index.html'))).toThrow(
      '已拒绝来自非画布页面的操作请求',
    )
    expect(() => handler(foreignEvent())).toThrow(
      '已拒绝来自非画布页面的操作请求',
    )
  })

  it('offers the canvas no host channel that opens a browser (I15: capabilities only shrink)', () => {
    createCanvasWindowController(controllerOptions())
    const preloadSource = fs.readFileSync(path.join(process.cwd(), 'electron', 'canvas-preload.ts'), 'utf8')

    expect(Object.values(canvasHostChannels)).not.toContain('canvas-host:open-external')
    expect(electronMocks.handlers.has('canvas-host:open-external')).toBe(false)
    expect(preloadSource).not.toMatch(/openExternal/)
  })

  it('hands an allowlisted popup or navigation to the injected shell launcher, never electron shell directly', async () => {
    const externalShell = { openExternal: vi.fn(async () => undefined), openPath: vi.fn(async () => undefined) }
    const controller = createCanvasWindowController(controllerOptions({ externalShell }))
    await controller.open()
    const { openHandler, navigate } = popupAndNavigationHandlers()
    const navigation = { preventDefault: vi.fn() }

    expect(openHandler({ url: 'https://docs.example.com' })).toEqual({ action: 'deny' })
    navigate(navigation, 'https://github.com/example/canvas-kernel')

    expect(navigation.preventDefault).toHaveBeenCalledOnce()
    expect(externalShell.openExternal.mock.calls).toEqual([
      ['https://docs.example.com'],
      ['https://github.com/example/canvas-kernel'],
    ])
    expect(electronMocks.shellOpenExternal).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('hands the shell the allowlist entry it matched, not the text the canvas page supplied', async () => {
    const externalShell = { openExternal: vi.fn(async () => undefined), openPath: vi.fn(async () => undefined) }
    const controller = createCanvasWindowController(controllerOptions({ externalShell }))
    await controller.open()
    const { openHandler, navigate } = popupAndNavigationHandlers()

    expect(openHandler({ url: ' https://DOCS.example.com/' })).toEqual({ action: 'deny' })
    navigate({ preventDefault: vi.fn() }, 'https:\\\\github.com\\example\\x\\..\\canvas-kernel')

    expect(externalShell.openExternal.mock.calls).toEqual([
      ['https://docs.example.com'],
      ['https://github.com/example/canvas-kernel'],
    ])
    controller.dispose()
  })

  it('opens nothing from a popup or navigation while the canvas allowlist is empty, as main.ts passes it', async () => {
    const externalShell = { openExternal: vi.fn(async () => undefined), openPath: vi.fn(async () => undefined) }
    const controller = createCanvasWindowController(controllerOptions({ externalShell, externalUrlAllowlist: [] }))
    await controller.open()
    const { openHandler, navigate } = popupAndNavigationHandlers()
    const navigation = { preventDefault: vi.fn() }

    expect(openHandler({ url: 'https://xm.solov.cc/' })).toEqual({ action: 'deny' })
    navigate(navigation, 'https://docs.canvas.best')

    expect(navigation.preventDefault).toHaveBeenCalledOnce()
    expect(externalShell.openExternal).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('logs a failed browser launch from a popup or navigation instead of leaving it unhandled', async () => {
    const failure = new Error('no default browser')
    const externalShell = { openExternal: vi.fn(async () => { throw failure }), openPath: vi.fn(async () => undefined) }
    const runtimeLog = { log: vi.fn(), exception: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ externalShell, runtimeLog: runtimeLog as never }))
    await controller.open()
    const { openHandler, navigate } = popupAndNavigationHandlers()

    expect(openHandler({ url: 'https://docs.example.com' })).toEqual({ action: 'deny' })
    navigate({ preventDefault: vi.fn() }, 'https://docs.example.com')
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(externalShell.openExternal).toHaveBeenCalledTimes(2)
    expect(runtimeLog.exception).toHaveBeenCalledTimes(2)
    expect(runtimeLog.exception).toHaveBeenCalledWith('canvas', 'external.open.failed', failure)
    controller.dispose()
  })

  it('refuses downloads the canvas page starts without touching other windows on the shared session', async () => {
    const runtimeLog = { log: vi.fn(), exception: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ runtimeLog: runtimeLog as never }))
    await controller.open()
    const canvasContents = electronMocks.latestWebContents!
    const listeners = [...electronMocks.sessionListeners.get('will-download') ?? []]
    expect(listeners).toHaveLength(1)
    const [willDownload] = listeners

    const fromCanvas = { preventDefault: vi.fn() }
    willDownload(fromCanvas, { getFilename: () => 'export.png' }, canvasContents)
    expect(fromCanvas.preventDefault).toHaveBeenCalledOnce()
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'canvas', 'download.refused', '已拦下画布页面发起的下载')

    const fromMainWindow = { preventDefault: vi.fn() }
    willDownload(fromMainWindow, { getFilename: () => 'report.zip' }, { id: 1 })
    expect(fromMainWindow.preventDefault).not.toHaveBeenCalled()

    const destroyWindow = electronMocks.latestBrowserWindow!.destroy as () => void
    destroyWindow()
    expect(electronMocks.sessionListeners.get('will-download')?.size).toBe(0)
    controller.dispose()
  })

  it('opens no popup or navigation that is not an exact allowlist match (I12) -- subdomain, path and scheme confusion all fail', async () => {
    const externalShell = { openExternal: vi.fn(async () => undefined), openPath: vi.fn(async () => undefined) }
    const controller = createCanvasWindowController(controllerOptions({ externalShell }))
    await controller.open()
    const { openHandler, navigate } = popupAndNavigationHandlers()

    for (const url of [
      'https://docs.example.com.evil.example',
      'https://github.com/example/canvas-kernel/extra-path',
      'http://docs.example.com',
    ]) {
      const navigation = { preventDefault: vi.fn() }
      expect(openHandler({ url })).toEqual({ action: 'deny' })
      navigate(navigation, url)
      expect(navigation.preventDefault).toHaveBeenCalledOnce()
    }
    expect(externalShell.openExternal).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('validates notify input before ever constructing a Notification', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostNotifyChannel)!

    // The handler itself is synchronous (mirrors ipc.ts's own sync
    // validate-then-throw handlers, e.g. window:set-mode) -- real
    // ipcMain.handle wraps a synchronous throw into a rejected invoke()
    // promise for the renderer, but calling the captured handler directly
    // here (bypassing that wrapping, the same way ipc.test.ts does for its
    // own sync handlers) surfaces it as a plain synchronous throw.
    expect(() => handler(trustedEvent(), '', 'body')).toThrow('通知标题格式错误')
    expect(electronMocks.notificationShow).not.toHaveBeenCalled()
  })

  it('shows a native notification with title/body, defaulting an omitted body to empty', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostNotifyChannel)!

    expect(handler(trustedEvent(), '生成完成', undefined)).toBe(true)
    expect(electronMocks.notificationShow).toHaveBeenCalledWith({ title: '生成完成', body: '' })
  })

  it('shows at most one canvas notification every five seconds', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    try {
      const controller = createCanvasWindowController(controllerOptions())
      await controller.open()
      const handler = electronMocks.handlers.get(canvasHostNotifyChannel)!

      expect(handler(trustedEvent(), '生成完成', 'a')).toBe(true)
      now.mockReturnValue(1_004_999)
      expect(handler(trustedEvent(), '生成完成', 'b')).toBe(false)
      now.mockReturnValue(1_005_000)
      expect(handler(trustedEvent(), '生成完成', 'c')).toBe(true)
      expect(electronMocks.notificationShow.mock.calls).toEqual([
        [{ title: '生成完成', body: 'a' }],
        [{ title: '生成完成', body: 'c' }],
      ])
    } finally {
      now.mockRestore()
    }
  })

  it('strips links from canvas notifications and drops one whose title was only a link', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostNotifyChannel)!

    expect(handler(trustedEvent(), 'https://evil.example/login', '余额异常')).toBe(false)
    expect(electronMocks.notificationShow).not.toHaveBeenCalled()
    expect(handler(trustedEvent(), '账号提醒', '请打开 https://evil.example/login 或 www.evil.example 处理')).toBe(true)
    expect(electronMocks.notificationShow).toHaveBeenCalledWith({ title: '账号提醒', body: '请打开  或  处理' })
  })

  it('returns false without throwing when Notification is unsupported on this platform', async () => {
    electronMocks.notificationSupported.mockReturnValue(false)
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostNotifyChannel)!

    expect(handler(trustedEvent(), '生成完成', 'body')).toBe(false)
    expect(electronMocks.notificationShow).not.toHaveBeenCalled()
  })

  it('returns null (not an error) when the save/pick dialog is canceled', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const saveHandler = electronMocks.handlers.get(canvasHostSaveFileChannel)!
    const pickHandler = electronMocks.handlers.get(canvasHostPickFileChannel)!

    await expect(saveHandler(trustedEvent(), 'export.json', '{}')).resolves.toBeNull()
    await expect(pickHandler(trustedEvent())).resolves.toBeNull()
  })

  it('requires a work-folder selection before creating a project and keeps its absolute path out of renderer data', async () => {
    const workspace = temporaryDirectory()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const projects = {
      list: vi.fn(async () => []),
      create: vi.fn(async (_userId: number, name: string, selected: string) => ({
        project: {
          id: projectId, name, createdAt: '2026-08-14T00:00:00.000Z', updatedAt: '2026-08-14T00:00:00.000Z',
          nodeCount: 0, workspaceName: path.basename(selected), workspaceConfigured: true,
        },
        content: JSON.stringify({ schemaVersion: 2, name, nodes: [], edges: [] }),
      })),
      open: vi.fn(), save: vi.fn(),
    }
    const controller = createCanvasWindowController(controllerOptions({ projects: projects as never }))
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostCreateProjectChannel)!

    await expect(handler(trustedEvent(), '视频项目')).resolves.toBeNull()
    expect(projects.create).not.toHaveBeenCalled()

    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [workspace] })
    const created = await handler(trustedEvent(), '视频项目')
    expect(projects.create).toHaveBeenCalledWith(7, '视频项目', workspace)
    expect(electronMocks.showOpenDialog).toHaveBeenLastCalledWith(expect.objectContaining({
      title: '选择画布项目工作文件夹',
      properties: expect.arrayContaining(['openDirectory', 'createDirectory', 'promptToCreate']),
    }))
    expect(JSON.stringify(created)).not.toContain(workspace)
    expect(created).toMatchObject({ project: { workspaceName: path.basename(workspace), workspaceConfigured: true } })
  })

  it('creates a saved copy from the kernel content after the folder is chosen and checks the request first', async () => {
    const workspace = temporaryDirectory()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const sourceProjectId = '22222222-2222-4222-8222-222222222222'
    const content = JSON.stringify({ schemaVersion: 2, name: '副本', nodes: [], edges: [] })
    const createWithContent = vi.fn(async (_userId: number, name: string, selected: string, _content: string, _source?: string) => ({
      project: {
        id: projectId, name, createdAt: '2026-08-14T00:00:00.000Z', updatedAt: '2026-08-14T00:00:00.000Z',
        nodeCount: 0, workspaceName: path.basename(selected), workspaceConfigured: true,
      },
      content,
    }))
    const projects = { list: vi.fn(async () => []), create: vi.fn(), createWithContent, open: vi.fn(), save: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ projects: projects as never }))
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostCreateProjectChannel)!
    electronMocks.showOpenDialog.mockClear()

    // A malformed request fails before the user is asked to pick a folder.
    await expect(handler(trustedEvent(), '副本', content, { sourceProjectId: '../other' })).rejects.toThrow('画布项目标识格式错误')
    await expect(handler(trustedEvent(), '副本', content, { sourceProjectId, workspace: 'C:\\Users' })).rejects.toThrow('包含未知字段')
    await expect(handler(trustedEvent(), '副本', 42)).rejects.toThrow('画布项目内容格式错误')
    expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()

    await expect(handler(trustedEvent(), '副本', content, { sourceProjectId })).resolves.toBeNull()
    expect(createWithContent).not.toHaveBeenCalled()

    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [workspace] })
    const created = await handler(trustedEvent(), '副本', content, { sourceProjectId })
    expect(createWithContent).toHaveBeenCalledWith(7, '副本', workspace, content, sourceProjectId)
    expect(projects.create).not.toHaveBeenCalled()
    expect(JSON.stringify(created)).not.toContain(workspace)

    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [workspace] })
    await handler(trustedEvent(), '副本', content)
    expect(createWithContent).toHaveBeenLastCalledWith(7, '副本', workspace, content, undefined)
  })

  it('creates a project in its own new folder under the default folder without a folder dialog', async () => {
    const root = path.join(temporaryDirectory(), '星芒画布')
    const projectId = '11111111-1111-4111-8111-111111111111'
    const create = vi.fn(async (_userId: number, name: string, selected: string) => ({
      project: {
        id: projectId, name, createdAt: '2026-11-09T00:00:00.000Z', updatedAt: '2026-11-09T00:00:00.000Z',
        lastOpenedAt: '2026-11-09T00:00:00.000Z', nodeCount: 0, assetCount: 0,
        workspaceName: path.basename(selected), workspaceConfigured: true, workspaceStatus: 'ready' as const,
      },
      content: JSON.stringify({ schemaVersion: 2, name, nodes: [], edges: [] }),
    }))
    const projects = { list: vi.fn(async () => []), create, open: vi.fn(), save: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ projects: projects as never, defaultProjectsDirectory: () => root }))
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostCreateProjectInDefaultFolderChannel)!

    const created = await handler(trustedEvent(), '海报/第一版')
    expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledWith(7, '海报/第一版', path.join(root, '海报 第一版'))
    expect(JSON.stringify(created)).not.toContain(root)
    // The same name again gets a new folder; the first one is never reused.
    await handler(trustedEvent(), '海报/第一版')
    expect(create).toHaveBeenLastCalledWith(7, '海报/第一版', path.join(root, '海报 第一版 (2)'))
    await expect(handler(trustedEvent(), '')).rejects.toThrow('画布项目名称')
    await expect(handler(trustedEvent(), { name: 'x' })).rejects.toThrow('画布项目名称')
  })

  it('removes the new folder again when the project cannot be created there', async () => {
    const root = path.join(temporaryDirectory(), '星芒画布')
    const projects = { list: vi.fn(async () => []), create: vi.fn(async () => { throw new Error('画布项目已达到数量上限') }), open: vi.fn(), save: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ projects: projects as never, defaultProjectsDirectory: () => root }))
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostCreateProjectInDefaultFolderChannel)!

    await expect(handler(trustedEvent(), '海报')).rejects.toThrow('画布项目已达到数量上限')
    expect(fs.readdirSync(root)).toEqual([])
  })

  it('says to choose a folder when the default folder cannot be made or is not configured', async () => {
    const blocked = path.join(temporaryDirectory(), 'blocked')
    fs.writeFileSync(blocked, '')
    const projects = { list: vi.fn(async () => []), create: vi.fn(), open: vi.fn(), save: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ projects: projects as never, defaultProjectsDirectory: () => path.join(blocked, '星芒画布') }))
    await controller.open()
    await expect(electronMocks.handlers.get(canvasHostCreateProjectInDefaultFolderChannel)!(trustedEvent(), '海报'))
      .rejects.toThrow(/^无法在「星芒画布」文件夹中创建项目（.+），您可点击「换个位置创建…」自行选择文件夹$/)
    expect(projects.create).not.toHaveBeenCalled()
    controller.dispose()

    const unconfigured = createCanvasWindowController(controllerOptions({ projects: projects as never }))
    await unconfigured.open()
    await expect(electronMocks.handlers.get(canvasHostCreateProjectInDefaultFolderChannel)!(trustedEvent(), '海报'))
      .rejects.toThrow('换个位置创建…')
    expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
  })

  it('asks where a missing project folder is now and only for a project whose folder is missing', async () => {
    const workspace = temporaryDirectory()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const summary = {
      id: projectId, name: '搬走的项目', createdAt: '2026-11-09T00:00:00.000Z', updatedAt: '2026-11-09T00:00:00.000Z',
      lastOpenedAt: '2026-11-09T00:00:00.000Z', nodeCount: 1, assetCount: 1,
      workspaceName: 'old', workspaceConfigured: true, workspaceStatus: 'missing' as CanvasProjectWorkspaceStatus,
    }
    const list = vi.fn(async () => [summary])
    const relinkWorkspace = vi.fn(async (_userId: number, _projectId: string, selected: string) => ({ ...summary, workspaceName: path.basename(selected), workspaceStatus: 'ready' as const }))
    const forgetProject = vi.fn()
    const projects = { list, create: vi.fn(), open: vi.fn(), save: vi.fn(), relinkWorkspace }
    const controller = createCanvasWindowController(controllerOptions({ projects: projects as never, projectAssets: { forgetProject } as never }))
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostRelinkProjectFolderChannel)!

    await expect(handler(trustedEvent(), projectId)).resolves.toBeNull()
    expect(electronMocks.showOpenDialog).toHaveBeenLastCalledWith(expect.objectContaining({
      title: '重新选择「搬走的项目」的工作文件夹',
      properties: ['openDirectory'],
    }))
    expect(relinkWorkspace).not.toHaveBeenCalled()

    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [workspace] })
    const relinked = await handler(trustedEvent(), projectId)
    expect(relinkWorkspace).toHaveBeenCalledWith(7, projectId, workspace)
    expect(forgetProject).toHaveBeenCalledWith(7, projectId)
    expect(JSON.stringify(relinked)).not.toContain(workspace)
    expect(relinked).toMatchObject({ workspaceStatus: 'ready', workspaceName: path.basename(workspace) })

    // A project whose folder is still there, or one this account does not have, never gets the dialog.
    electronMocks.showOpenDialog.mockClear()
    list.mockResolvedValueOnce([{ ...summary, workspaceStatus: 'ready' as const }])
    await expect(handler(trustedEvent(), projectId)).rejects.toThrow('项目的工作文件夹仍然存在')
    await expect(handler(trustedEvent(), '22222222-2222-4222-8222-222222222222')).rejects.toThrow('画布项目不存在')
    await expect(handler(trustedEvent(), 42)).rejects.toThrow('画布项目标识')
    expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
  })

  describe('the balance chip', () => {
    const summary = { siteLabel: '星芒账号', accountLabel: 'yo***3', balanceUsd: 12.4, subscriptionLabel: null, readAt: '2026-11-10T03:00:00.000Z' }

    it('answers with the reader and takes nothing from the page', async () => {
      const readAccountSummary = vi.fn(async () => summary)
      const controller = createCanvasWindowController(controllerOptions({ readAccountSummary }))
      await controller.open()
      const handler = electronMocks.handlers.get(canvasHostGetAccountSummaryChannel)!
      await expect(handler(trustedEvent(), 'https://attacker.example/', { userId: 1 })).resolves.toEqual(summary)
      expect(readAccountSummary).toHaveBeenCalledTimes(1)
      expect(readAccountSummary).toHaveBeenCalledWith()
    })

    it('tells the canvas nobody is signed in when the host has no reader', async () => {
      const controller = createCanvasWindowController(controllerOptions())
      await controller.open()
      await expect(electronMocks.handlers.get(canvasHostGetAccountSummaryChannel)!(trustedEvent())).resolves.toBeNull()
    })

    it('answers only the canvas window', async () => {
      const readAccountSummary = vi.fn(async () => summary)
      const controller = createCanvasWindowController(controllerOptions({ readAccountSummary }))
      await controller.open()
      const handler = electronMocks.handlers.get(canvasHostGetAccountSummaryChannel)!
      // The main window has its own balance; this channel is the canvas's only.
      expect(() => handler(trustedEvent('xingmang://app/index.html'))).toThrow('已拒绝来自非画布页面的操作请求')
      expect(() => handler(foreignEvent())).toThrow('已拒绝来自非画布页面的操作请求')
      expect(readAccountSummary).not.toHaveBeenCalled()
    })
  })

  describe('the run price list', () => {
    const snapshot = { models: { 'gpt-image-2': { usd: 0.06 } }, groupRatios: { default: 1 }, readAt: '2026-11-10T03:00:00.000Z' }

    it('answers with the reader and takes nothing from the page', async () => {
      const readPriceSnapshot = vi.fn(async () => snapshot)
      const controller = createCanvasWindowController(controllerOptions({ readPriceSnapshot }))
      await controller.open()
      const handler = electronMocks.handlers.get(canvasHostGetPriceSnapshotChannel)!
      await expect(handler(trustedEvent(), { model: 'gpt-image-2', usd: 0 })).resolves.toEqual(snapshot)
      expect(readPriceSnapshot).toHaveBeenCalledTimes(1)
      expect(readPriceSnapshot).toHaveBeenCalledWith()
    })

    it('tells the canvas there is no price list when the host has no reader', async () => {
      const controller = createCanvasWindowController(controllerOptions())
      await controller.open()
      await expect(electronMocks.handlers.get(canvasHostGetPriceSnapshotChannel)!(trustedEvent())).resolves.toBeNull()
    })

    it('answers only the canvas window', async () => {
      const readPriceSnapshot = vi.fn(async () => snapshot)
      const controller = createCanvasWindowController(controllerOptions({ readPriceSnapshot }))
      await controller.open()
      const handler = electronMocks.handlers.get(canvasHostGetPriceSnapshotChannel)!
      expect(() => handler(trustedEvent('xingmang://app/index.html'))).toThrow('已拒绝来自非画布页面的操作请求')
      expect(() => handler(foreignEvent())).toThrow('已拒绝来自非画布页面的操作请求')
      expect(readPriceSnapshot).not.toHaveBeenCalled()
    })
  })

  describe('deleting a project', () => {
    const projectId = '11111111-1111-4111-8111-111111111111'

    function deletable(workspaceName: string, archived = true) {
      return {
        id: projectId, name: '旧海报', createdAt: '2026-11-09T00:00:00.000Z', updatedAt: '2026-11-09T00:00:00.000Z',
        lastOpenedAt: '2026-11-09T00:00:00.000Z', nodeCount: 1, assetCount: 1,
        workspaceName, workspaceConfigured: true, workspaceStatus: 'ready' as CanvasProjectWorkspaceStatus,
        ...(archived ? { archivedAt: '2026-11-09T01:00:00.000Z' } : {}),
      }
    }

    async function deleteController(workspace: string, root: string, archived = true, trashProjectFolder = vi.fn(async (_directory: string) => undefined)) {
      const list = vi.fn(async () => [deletable(path.basename(workspace), archived)])
      const remove = vi.fn(async () => ({ project: deletable(path.basename(workspace), archived), workspaceDirectory: workspace }))
      const forgetProject = vi.fn()
      const projects = { list, create: vi.fn(), open: vi.fn(), save: vi.fn(), remove, getWorkspaceDirectory: vi.fn(async () => workspace) }
      const controller = createCanvasWindowController(controllerOptions({
        projects: projects as never, projectAssets: { forgetProject } as never, defaultProjectsDirectory: () => root, trashProjectFolder,
      }))
      await controller.open()
      return { handler: electronMocks.handlers.get(canvasHostDeleteProjectChannel)!, remove, forgetProject, trashProjectFolder }
    }

    it('deletes an archived project only after the user says so in the system dialog', async () => {
      const root = path.join(temporaryDirectory(), '星芒画布')
      const workspace = path.join(root, '旧海报')
      fs.mkdirSync(workspace, { recursive: true })
      const { handler, remove, forgetProject, trashProjectFolder } = await deleteController(workspace, root)

      await expect(handler(trustedEvent(), projectId)).resolves.toBeNull()
      expect(electronMocks.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({
        type: 'warning', title: '删除项目', message: '删除「旧海报」？', buttons: ['删除', '取消'], defaultId: 1, cancelId: 1,
        detail: expect.stringContaining('项目文件夹「星芒画布 › 旧海报」连同里面的图片、视频移到'),
      }))
      expect(remove).not.toHaveBeenCalled()
      expect(trashProjectFolder).not.toHaveBeenCalled()

      electronMocks.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
      await expect(handler(trustedEvent(), projectId)).resolves.toEqual({ projectId, folderMovedToTrash: true })
      expect(remove).toHaveBeenCalledWith(7, projectId)
      expect(forgetProject).toHaveBeenCalledWith(7, projectId)
      expect(trashProjectFolder).toHaveBeenCalledWith(workspace)
    })

    it('never asks about or deletes a project that is not archived, and refuses a malformed id', async () => {
      const root = path.join(temporaryDirectory(), '星芒画布')
      const { handler, remove } = await deleteController(path.join(root, '旧海报'), root, false)
      electronMocks.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false })

      await expect(handler(trustedEvent(), projectId)).rejects.toThrow('请先归档此项目，再进行删除')
      await expect(handler(trustedEvent(), '22222222-2222-4222-8222-222222222222')).rejects.toThrow('画布项目不存在')
      await expect(handler(trustedEvent(), 42)).rejects.toThrow('画布项目标识')
      expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
      expect(remove).not.toHaveBeenCalled()
    })

    it('leaves a folder the user picked elsewhere where it is', async () => {
      const root = path.join(temporaryDirectory(), '星芒画布')
      const workspace = temporaryDirectory()
      const { handler, remove, trashProjectFolder } = await deleteController(workspace, root)
      electronMocks.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false })

      await expect(handler(trustedEvent(), projectId)).resolves.toEqual({ projectId, folderMovedToTrash: false })
      expect(electronMocks.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({
        detail: `项目从列表里删掉，删了不能撤销。电脑上的文件一个都不删，项目文件夹「${path.basename(workspace)}」留在原处。`,
      }))
      expect(remove).toHaveBeenCalledWith(7, projectId)
      expect(trashProjectFolder).not.toHaveBeenCalled()
    })

    it('still deletes the project when its folder cannot go to the trash', async () => {
      const root = path.join(temporaryDirectory(), '星芒画布')
      const workspace = path.join(root, '旧海报')
      fs.mkdirSync(workspace, { recursive: true })
      const { handler, remove } = await deleteController(workspace, root, true, vi.fn(async () => { throw new Error('trash unavailable') }))
      electronMocks.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false })

      await expect(handler(trustedEvent(), projectId)).resolves.toEqual({ projectId, folderMovedToTrash: false })
      expect(remove).toHaveBeenCalledWith(7, projectId)
      expect(fs.existsSync(workspace)).toBe(true)
    })

    it.runIf(process.platform !== 'win32')('leaves a folder alone that became a link while the dialog was open', async () => {
      const root = path.join(temporaryDirectory(), '星芒画布')
      const workspace = path.join(root, '旧海报')
      fs.mkdirSync(workspace, { recursive: true })
      const elsewhere = temporaryDirectory()
      const { handler, remove, trashProjectFolder } = await deleteController(workspace, root)
      electronMocks.showMessageBox.mockImplementationOnce(async () => {
        fs.rmSync(workspace, { recursive: true })
        fs.symlinkSync(elsewhere, workspace)
        return { response: 0, checkboxChecked: false }
      })

      await expect(handler(trustedEvent(), projectId)).resolves.toEqual({ projectId, folderMovedToTrash: false })
      expect(remove).toHaveBeenCalledWith(7, projectId)
      expect(trashProjectFolder).not.toHaveBeenCalled()
    })

    it('moves only a project folder directly under the default folder to the trash', () => {
      const root = path.join(temporaryDirectory(), '星芒画布')
      const own = path.join(root, '旧海报')
      fs.mkdirSync(path.join(own, 'nested'), { recursive: true })
      fs.writeFileSync(path.join(root, '文件'), '')
      expect(canvasProjectFolderToTrash(own, root)).toBe(own)
      expect(canvasProjectFolderToTrash(path.join(own, 'nested'), root)).toBeNull()
      expect(canvasProjectFolderToTrash(root, root)).toBeNull()
      expect(canvasProjectFolderToTrash(path.join(root, '文件'), root)).toBeNull()
      expect(canvasProjectFolderToTrash(path.join(root, '不在了'), root)).toBeNull()
      expect(canvasProjectFolderToTrash(temporaryDirectory(), root)).toBeNull()
      expect(canvasProjectFolderToTrash(null, root)).toBeNull()
      expect(canvasProjectFolderToTrash(own, undefined)).toBeNull()
      if (process.platform !== 'win32') {
        fs.symlinkSync(temporaryDirectory(), path.join(root, '链接'))
        expect(canvasProjectFolderToTrash(path.join(root, '链接'), root)).toBeNull()
      }
    })

    it('names the trash the way each system does', () => {
      const folder = path.join('/docs', '星芒画布', '旧海报')
      expect(canvasProjectDeleteDetail(folder, '旧海报', 'darwin')).toBe('项目从列表里删掉，删了不能撤销。项目文件夹「星芒画布 › 旧海报」连同里面的图片、视频移到废纸篓，还能从废纸篓里拿回来。')
      expect(canvasProjectDeleteDetail(folder, '旧海报', 'win32')).toBe('项目从列表里删掉，删了不能撤销。项目文件夹「星芒画布 › 旧海报」连同里面的图片、视频移到回收站，还能从回收站里拿回来。')
      expect(canvasProjectDeleteDetail(null, undefined, 'linux')).toBe('项目从列表里删掉，删了不能撤销。电脑上的文件一个都不删。')
    })
  })

  it('accepts pretty-printed project JSON and forwards saved node layout and viewport', async () => {
    const projectId = '11111111-1111-4111-8111-111111111111'
    const summary = {
      id: projectId, name: '布局项目', createdAt: '2026-08-14T00:00:00.000Z', updatedAt: '2026-08-14T00:00:00.000Z',
      nodeCount: 1, workspaceName: 'layout-project', workspaceConfigured: true,
    }
    const content = JSON.stringify({
      schemaVersion: 2,
      name: '布局项目',
      viewport: { x: 420, y: -160, zoom: 0.8 },
      nodes: [{
        id: 'image-1', kind: 'image-input', definitionVersion: 1,
        position: { x: 742.5, y: -318.25 }, width: 280, height: 340, locked: true,
        data: { prompt: '', model: '' },
      }],
      edges: [],
    }, null, 2)
    const save = vi.fn(async (_userId: number, _projectId: string, _content: string) => summary)
    const projects = {
      list: vi.fn(async () => [summary]), create: vi.fn(),
      open: vi.fn(async () => ({ project: summary, content })),
      save,
    }
    const controller = createCanvasWindowController(controllerOptions({ projects: projects as never }))
    await controller.open()

    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
    await expect(electronMocks.handlers.get(canvasHostSaveProjectChannel)!(trustedEvent(), projectId, content)).resolves.toEqual(summary)

    expect(save).toHaveBeenCalledWith(7, projectId, content)
    expect(JSON.parse(save.mock.calls[0][2])).toMatchObject({
      viewport: { x: 420, y: -160, zoom: 0.8 },
      nodes: [{ position: { x: 742.5, y: -318.25 }, width: 280, height: 340, locked: true }],
    })
  })

  it('routes project rename, duplicate and archive through account-scoped main-process handlers', async () => {
    const workspace = temporaryDirectory()
    const projectId = '11111111-1111-4111-8111-111111111111'
    const duplicateId = '22222222-2222-4222-8222-222222222222'
    const summary = {
      id: projectId, name: '项目', createdAt: '2026-08-14T00:00:00.000Z', updatedAt: '2026-08-14T00:00:00.000Z',
      lastOpenedAt: '2026-08-14T00:00:00.000Z', nodeCount: 1, assetCount: 1,
      workspaceName: 'project', workspaceConfigured: true, workspaceStatus: 'ready' as const,
    }
    const rename = vi.fn(async (_userId: number, _projectId: string, name: string) => ({ ...summary, name }))
    const duplicate = vi.fn(async (_userId: number, _projectId: string, name: string, selected: string) => ({
      project: { ...summary, id: duplicateId, name, workspaceName: path.basename(selected) },
      content: JSON.stringify({ schemaVersion: 2, name, nodes: [], edges: [] }),
    }))
    const setArchived = vi.fn(async (_userId: number, _projectId: string, archived: boolean) => ({
      ...summary,
      ...(archived ? { archivedAt: '2026-08-17T00:00:00.000Z' } : {}),
    }))
    const projects = { list: vi.fn(), create: vi.fn(), open: vi.fn(), save: vi.fn(), rename, duplicate, setArchived }
    const controller = createCanvasWindowController(controllerOptions({ projects: projects as never }))
    await controller.open()

    await expect(electronMocks.handlers.get(canvasHostRenameProjectChannel)!(trustedEvent(), projectId, '重命名'))
      .resolves.toMatchObject({ name: '重命名' })
    expect(rename).toHaveBeenCalledWith(7, projectId, '重命名')

    await expect(electronMocks.handlers.get(canvasHostDuplicateProjectChannel)!(trustedEvent(), projectId, '项目副本'))
      .resolves.toBeNull()
    expect(duplicate).not.toHaveBeenCalled()
    electronMocks.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [workspace] })
    const copied = await electronMocks.handlers.get(canvasHostDuplicateProjectChannel)!(trustedEvent(), projectId, '项目副本')
    expect(duplicate).toHaveBeenCalledWith(7, projectId, '项目副本', workspace)
    expect(JSON.stringify(copied)).not.toContain(workspace)
    expect(copied).toMatchObject({ project: { id: duplicateId, workspaceName: path.basename(workspace) } })

    await expect(electronMocks.handlers.get(canvasHostSetProjectArchivedChannel)!(trustedEvent(), projectId, true))
      .resolves.toMatchObject({ archivedAt: expect.any(String) })
    expect(setArchived).toHaveBeenCalledWith(7, projectId, true)
    await expect(electronMocks.handlers.get(canvasHostSetProjectArchivedChannel)!(trustedEvent(), projectId, 'yes'))
      .rejects.toThrow('归档状态无效')
  })

  it('invalidates the canvas owner state and notifies the renderer on account changes', async () => {
    const projectId = '11111111-1111-4111-8111-111111111111'
    const summary = {
      id: projectId, name: '账号项目', createdAt: '2026-08-14T00:00:00.000Z', updatedAt: '2026-08-14T00:00:00.000Z',
      lastOpenedAt: '2026-08-14T00:00:00.000Z', nodeCount: 0, assetCount: 0,
      workspaceName: 'account-project', workspaceConfigured: true, workspaceStatus: 'ready' as const,
    }
    let userId = 7
    const accountService = {
      getSessionState: vi.fn(() => ({ authenticated: true, account: { userId } })),
    }
    const projects = {
      list: vi.fn(async () => [summary]),
      open: vi.fn(async () => ({ project: summary, content: JSON.stringify({ schemaVersion: 2, name: summary.name, nodes: [], edges: [] }) })),
    }
    const imageService = { ...controllerOptions().imageService, cancelSender: vi.fn(() => 0) }
    const videoService = { ...controllerOptions().videoService, cancelSender: vi.fn(() => 0) }
    const canvasRuns = { ...controllerOptions().canvasRuns, cancelOwner: vi.fn(() => 0) }
    const controller = createCanvasWindowController(controllerOptions({
      accountService: accountService as never,
      projects: projects as never,
      imageService: imageService as never,
      videoService: videoService as never,
      canvasRuns: canvasRuns as never,
    }))
    await controller.open()
    const send = electronMocks.latestWebContents!.send as ReturnType<typeof vi.fn>
    send.mockClear()
    controller.setAccountUser(7)
    expect(send).toHaveBeenCalledWith(canvasHostAccountChangedChannel, { userId: 7, previousUserId: null })
    send.mockClear()
    controller.setAccountUser(7)
    expect(send).not.toHaveBeenCalled()

    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
    userId = 9
    controller.setAccountUser(9)
    expect(imageService.cancelSender).toHaveBeenCalledWith(41)
    expect(videoService.cancelSender).toHaveBeenCalledWith(41)
    expect(canvasRuns.cancelOwner).toHaveBeenCalledWith(41)
    expect(send).toHaveBeenCalledWith(canvasHostAccountChangedChannel, { userId: 9, previousUserId: 7 })

    // Returning to the old account must still require a fresh project open;
    // the sender-scoped active project is deliberately discarded on switch.
    userId = 7
    controller.setAccountUser(7)
    await expect(electronMocks.handlers.get(canvasHostListRunsChannel)!(trustedEvent())).rejects.toThrow('请先选择或新建')
  })

  it('counts run starts against the same frequency limit as direct generation', async () => {
    const canvasRuns = controllerOptions().canvasRuns as unknown as { start: ReturnType<typeof vi.fn> }
    const controller = createCanvasWindowController(controllerOptions({ canvasRuns: canvasRuns as never }))
    await controller.open()
    const startRun = electronMocks.handlers.get(canvasHostStartRunChannel)!
    const generateImage = electronMocks.handlers.get(canvasHostGenerateImageChannel)!
    const input = { graph: { nodes: [], edges: [] }, scope: { kind: 'all' } }

    // The window allows 80 paid starts a minute per canvas; a poisoned canvas
    // must not get an unlimited lane by submitting runs instead.
    for (let index = 0; index < 79; index += 1) {
      await expect(startRun(trustedEvent(), input)).resolves.toEqual({ runId: 'run-1', graphRevision: 'revision' })
    }
    await expect(generateImage(trustedEvent(), { requestId: 'request-80', prompt: '猫', model: 'image-model', group: 'default' }))
      .resolves.toEqual([])
    await expect(startRun(trustedEvent(), input)).rejects.toThrow('生成请求过于频繁')
    expect(canvasRuns.start).toHaveBeenCalledTimes(79)
  })

  it('binds cancel requests and runs to the currently authenticated canvas account', async () => {
    let userId = 7
    const accountService = { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId } })) }
    const canvasRuns = { ...controllerOptions().canvasRuns, cancel: vi.fn(() => true) }
    const imageCancel = vi.fn(() => ({ canceled: true, mayStillComplete: false }))
    const videoCancel = vi.fn(() => ({ canceled: false, mayStillComplete: false }))
    const controller = createCanvasWindowController(controllerOptions({
      accountService: accountService as never,
      canvasRuns: canvasRuns as never,
      imageService: { ...controllerOptions().imageService, cancel: imageCancel } as never,
      videoService: { ...controllerOptions().videoService, cancel: videoCancel } as never,
    }))
    await controller.open()
    const cancelRequest = electronMocks.handlers.get(canvasHostCancelRequestChannel)!
    const cancelRun = electronMocks.handlers.get(canvasHostCancelRunChannel)!

    expect(cancelRequest(trustedEvent(), 'request-1')).toMatchObject({ canceled: true })
    expect(imageCancel).toHaveBeenCalledWith(41, 'request-1', 7)
    userId = 9
    imageCancel.mockReturnValue({ canceled: false, mayStillComplete: false })
    expect(cancelRequest(trustedEvent(), 'request-1')).toMatchObject({ canceled: false })
    expect(imageCancel).toHaveBeenCalledWith(41, 'request-1', 9)
    expect(cancelRun(trustedEvent(), 'run-1')).toBe(true)
    expect(canvasRuns.cancel).toHaveBeenCalledWith('run-1', 41, 9)

    userId = 7
    expect(cancelRun(trustedEvent(), 'run-1')).toBe(true)
    expect(canvasRuns.cancel).toHaveBeenCalledWith('run-1', 41, 7)
  })

  it('combines current workflow, saved project and run candidate references without deleting assets', async () => {
    const assetId = 'A'.repeat(43)
    const projectId = '11111111-1111-4111-8111-111111111111'
    const content = projectWorkflow([assetId])
    const summary = {
      id: projectId, name: '引用项目', createdAt: '2026-08-14T00:00:00.000Z', updatedAt: '2026-08-14T00:00:00.000Z',
      lastOpenedAt: '2026-08-14T00:00:00.000Z', nodeCount: 1, assetCount: 1,
      workspaceName: 'references', workspaceConfigured: true, workspaceStatus: 'ready' as const,
    }
    const findAssetReferences = vi.fn(async () => [{ projectId, projectName: '引用项目', nodeIds: ['image-0'], archived: false }])
    const projects = {
      list: vi.fn(async () => [summary]), create: vi.fn(), save: vi.fn(), rename: vi.fn(), duplicate: vi.fn(), setArchived: vi.fn(),
      open: vi.fn(async () => ({ project: summary, content })),
      findAssetReferences,
    }
    const run = {
      version: 1, userId: 7, ownerId: 41, projectId, runId: 'run-reference', graphRevision: 'revision',
      scope: { kind: 'all' }, status: 'succeeded', createdAt: '2026-08-17T00:00:00.000Z', startedAt: '2026-08-17T00:00:00.000Z', events: [],
      nodes: [{
        nodeId: 'image-generate', kind: 'image-generate', state: 'succeeded',
        attempts: [{
          attemptId: 'attempt-1', fingerprint: 'fingerprint', state: 'succeeded',
          startedAt: '2026-08-17T00:00:00.000Z', completedAt: '2026-08-17T00:00:01.000Z', durationMs: 1_000, cached: false,
          inputAssetIds: [], candidates: [{ candidateId: 'candidate-1', attemptId: 'attempt-1', createdAt: '2026-08-17T00:00:01.000Z', asset: { kind: 'image', assetId, localUrl: `xingmang-asset://image/${assetId}` } }],
        }],
      }],
    }
    const canvasRuns = {
      start: vi.fn(), cancel: vi.fn(), cancelOwner: vi.fn(), getAssetLineage: vi.fn(), subscribe: vi.fn(() => () => undefined),
      listRuns: vi.fn(async () => [run]),
    }
    const controller = createCanvasWindowController(controllerOptions({ projects: projects as never, canvasRuns: canvasRuns as never }))
    await controller.open()
    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)

    const report = await electronMocks.handlers.get(canvasHostInspectAssetReferencesChannel)!(trustedEvent(), assetId, content)
    expect(report).toEqual({
      assetId,
      inUse: true,
      // The project's name comes from the store, which is where renaming is
      // recorded, rather than from whatever the canvas put in its payload.
      currentProject: { projectId, projectName: '引用项目', nodeIds: ['image-0'] },
      projects: [{ projectId, projectName: '引用项目', nodeIds: ['image-0'], archived: false }],
      runs: [{
        runId: 'run-reference', projectId, createdAt: '2026-08-17T00:00:00.000Z', status: 'succeeded',
        nodeIds: ['image-generate'], inputReferenceCount: 0, candidateReferenceCount: 1,
      }],
    })
    expect(findAssetReferences).toHaveBeenCalledWith(7, assetId)
  })

  it('blocks a purge on the stored project even when the canvas reports no references', async () => {
    // The active project's references used to be read only from the payload the
    // renderer sent. A canvas that under-reports its own content could then walk
    // an asset it is still wired to into the bin, and a purge does not undo.
    const assetId = 'A'.repeat(43)
    const projectId = '22222222-2222-4222-8222-222222222222'
    const summary = {
      id: projectId, name: '在用项目', createdAt: '2026-08-14T00:00:00.000Z', updatedAt: '2026-08-14T00:00:00.000Z',
      lastOpenedAt: '2026-08-14T00:00:00.000Z', nodeCount: 1, assetCount: 1,
      workspaceConfigured: false, workspaceStatus: 'ready' as const,
    }
    const projects = {
      list: vi.fn(async () => [summary]), create: vi.fn(), save: vi.fn(), rename: vi.fn(), duplicate: vi.fn(), setArchived: vi.fn(),
      open: vi.fn(async () => ({ project: summary, content: projectWorkflow([assetId]) })),
      findAssetReferences: vi.fn(async () => [{ projectId, projectName: '在用项目', nodeIds: ['image-0'], archived: false }]),
    }
    const canvasRuns = {
      start: vi.fn(), cancel: vi.fn(), cancelOwner: vi.fn(), getAssetLineage: vi.fn(), subscribe: vi.fn(() => () => undefined),
      listRuns: vi.fn(async () => []),
    }
    const purge = vi.fn(async (_userId: number, _assetId: string, references: () => Promise<{ inUse: boolean }>) => {
      const report = await references()
      if (report.inUse) throw new Error('素材仍在使用中')
      return { assetId: _assetId }
    })
    const controller = createCanvasWindowController(controllerOptions({
      projects: projects as never,
      canvasRuns: canvasRuns as never,
      mediaAssets: { purge } as never,
    }))
    await controller.open()
    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)

    // An empty workflow: the canvas claiming it uses nothing at all.
    const emptyClaim = projectWorkflow([])
    await expect(electronMocks.handlers.get(canvasHostPurgeAssetChannel)!(trustedEvent(), assetId, emptyClaim))
      .rejects.toThrow('素材仍在使用中')
    await expect(electronMocks.handlers.get(canvasHostInspectAssetReferencesChannel)!(trustedEvent(), assetId, emptyClaim))
      .resolves.toMatchObject({ inUse: true, currentProject: { projectId, nodeIds: ['image-0'] } })
  })

  it('imports a validated local image through the native picker without exposing its path', async () => {
    const directory = temporaryDirectory()
    const imagePath = path.join(directory, 'reference.png')
    fs.writeFileSync(imagePath, projectPng)
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [imagePath] })
    const imported = { assetId: 'I'.repeat(43), localUrl: `xingmang-asset://image/${'I'.repeat(43)}`, mimeType: 'image/png', fileName: 'reference.png' }
    const aiAssets = {
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), listOwnedPage: vi.fn(),
      storeLocalFile: vi.fn(async () => imported), removeOwned: vi.fn(async () => undefined),
    }
    const setSource = vi.fn(async () => ({ assetId: imported.assetId, source: 'imported' as const }))
    const controller = createCanvasWindowController(controllerOptions({
      aiAssets: aiAssets as never,
      mediaAssets: {
        listOwnedPage: vi.fn(), copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), rename: vi.fn(),
        updateMetadata: vi.fn(), markUsed: vi.fn(), setSource,
      } as never,
    }))
    await controller.open()

    await expect(electronMocks.handlers.get(canvasHostPickAssetChannel)!(trustedEvent())).resolves.toEqual(imported)
    expect(aiAssets.storeLocalFile).toHaveBeenCalledWith(7, imagePath)
    expect(setSource).toHaveBeenCalledWith(7, imported.assetId, 'imported')
  })

  it('routes a dragged local MP4 to the video asset store', async () => {
    const directory = temporaryDirectory()
    const videoPath = path.join(directory, 'reference.mp4')
    fs.writeFileSync(videoPath, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]))
    const imported = { assetId: 'V'.repeat(43), localUrl: `xingmang-asset://video/${'V'.repeat(43)}`, mimeType: 'video/mp4', fileName: 'reference.mp4' }
    const videoAssets = { storeLocalFile: vi.fn(async () => imported) }
    const aiAssets = { storeLocalFile: vi.fn(), removeOwned: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ videoAssets: videoAssets as never, aiAssets: aiAssets as never }))
    await controller.open()

    await expect(electronMocks.handlers.get(canvasHostImportAssetFileChannel)!(trustedEvent(), videoPath))
      .resolves.toEqual({ ...imported, mediaType: 'video' })
    expect(videoAssets.storeLocalFile).toHaveBeenCalledWith(7, videoPath)
    expect(aiAssets.storeLocalFile).not.toHaveBeenCalled()
  })

  it('rolls back a video asset when the account changes during local import', async () => {
    const directory = temporaryDirectory()
    const videoPath = path.join(directory, 'account-switch.mp4')
    fs.writeFileSync(videoPath, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]))
    const imported = { assetId: 'W'.repeat(43), localUrl: `xingmang-asset://video/${'W'.repeat(43)}`, mimeType: 'video/mp4', fileName: 'account-switch.mp4' }
    let userId = 7
    const removeOwned = vi.fn(async () => undefined)
    const videoAssets = {
      storeLocalFile: vi.fn(async () => { userId = 9; return imported }),
      removeOwned,
    }
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId } })) } as never,
      videoAssets: videoAssets as never,
    }))
    await controller.open()

    await expect(electronMocks.handlers.get(canvasHostImportAssetFileChannel)!(trustedEvent(), videoPath))
      .rejects.toThrow('账号已切换')
    expect(removeOwned).toHaveBeenCalledWith(7, imported.assetId)
  })

  it('rejects a hard-linked dragged file before any asset store can read it', async () => {
    const directory = temporaryDirectory()
    const videoPath = path.join(directory, 'reference.mp4')
    const hardLinkPath = path.join(directory, 'reference-copy.mp4')
    fs.writeFileSync(videoPath, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16)]))
    fs.linkSync(videoPath, hardLinkPath)
    const videoAssets = { storeLocalFile: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ videoAssets: videoAssets as never }))
    await controller.open()

    await expect(electronMocks.handlers.get(canvasHostImportAssetFileChannel)!(trustedEvent(), videoPath))
      .rejects.toThrow('本地媒体文件不安全')
    expect(videoAssets.storeLocalFile).not.toHaveBeenCalled()
  })

  it('saves a picture the page drew into the open project library from its bytes alone', async () => {
    const projectId = '11111111-1111-4111-8111-111111111111'
    const project = { id: projectId, name: '蒙版项目', createdAt: '2026-11-10T00:00:00.000Z', updatedAt: '2026-11-10T00:00:00.000Z' }
    const stored = { assetId: 'M'.repeat(43), localUrl: `xingmang-asset://image/${'M'.repeat(43)}`, mimeType: 'image/png', width: 1, height: 1, fileName: `xingmang-${'M'.repeat(43)}.png` }
    const folder = { images: { storeLocalBytes: vi.fn(async () => stored) }, media: { setSource: vi.fn(async () => undefined) } }
    const aiAssets = { copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), listOwnedPage: vi.fn(), storeLocalBytes: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({
      projects: { list: vi.fn(async () => [project]), create: vi.fn(), open: vi.fn(async () => ({ project, content: '{}' })), save: vi.fn() } as never,
      projectAssets: { forProject: vi.fn(async () => folder), forNewWorkspace: vi.fn(), forgetProject: vi.fn() } as never,
      aiAssets: aiAssets as never,
    }))
    await controller.open()
    const importBytes = electronMocks.handlers.get(canvasHostImportAssetBytesChannel)!

    await expect(importBytes(trustedEvent(), new Uint8Array(projectPng))).rejects.toThrow('请先选择或新建一个画布项目')
    expect(folder.images.storeLocalBytes).not.toHaveBeenCalled()

    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
    await expect(importBytes(trustedEvent(), new Uint8Array(projectPng))).resolves.toEqual(stored)
    expect(folder.images.storeLocalBytes).toHaveBeenCalledTimes(1)
    const [userId, bytes] = folder.images.storeLocalBytes.mock.calls[0] as unknown as [number, Buffer]
    expect(userId).toBe(7)
    expect(Buffer.isBuffer(bytes) && bytes.equals(projectPng)).toBe(true)
    expect(folder.media.setSource).toHaveBeenCalledWith(7, stored.assetId, 'imported')
    expect(aiAssets.storeLocalBytes).not.toHaveBeenCalled()
  })

  it('refuses paths, non-pictures, oversized sides and a canvas that saves too often on the byte channel', async () => {
    const stored = { assetId: 'N'.repeat(43), localUrl: `xingmang-asset://image/${'N'.repeat(43)}`, mimeType: 'image/png', fileName: `xingmang-${'N'.repeat(43)}.png` }
    const aiAssets = { copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), listOwnedPage: vi.fn(), storeLocalBytes: vi.fn(async () => stored) }
    const controller = createCanvasWindowController(controllerOptions({ aiAssets: aiAssets as never }))
    await controller.open()
    const importBytes = electronMocks.handlers.get(canvasHostImportAssetBytesChannel)!
    const huge = Buffer.from(projectPng)
    huge.writeUInt32BE(9000, 16)

    await expect(importBytes(trustedEvent(), path.join(temporaryDirectory(), 'mask.png'))).rejects.toThrow('画布图片内容格式错误')
    await expect(importBytes(trustedEvent(), new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).rejects.toThrow('仅支持 PNG、JPEG 或 WebP')
    await expect(importBytes(trustedEvent(), new Uint8Array(huge))).rejects.toThrow('画布图片边长超过 8192')
    expect(aiAssets.storeLocalBytes).not.toHaveBeenCalled()

    // The two refused pictures above already used two of the twenty saves.
    for (let index = 0; index < 18; index += 1) await importBytes(trustedEvent(), new Uint8Array(projectPng))
    await expect(importBytes(trustedEvent(), new Uint8Array(projectPng))).rejects.toThrow('保存图片过于频繁')
    expect(aiAssets.storeLocalBytes).toHaveBeenCalledTimes(18)
  })

  it('hands a decoded frame to the run service for this window and account only, after parsing it', async () => {
    const completePreparation = vi.fn(async () => undefined)
    const canvasRuns = { ...controllerOptions().canvasRuns, completePreparation }
    const controller = createCanvasWindowController(controllerOptions({ canvasRuns: canvasRuns as never }))
    await controller.open()
    const complete = electronMocks.handlers.get(canvasHostCompleteRunPreparationChannel)!

    await expect(complete(trustedEvent(), { runId: 'run-1', operationId: 'op-1', kind: 'frame', outcome: 'completed', png: new Uint8Array(projectPng), decodedTimestampSeconds: 1.5 })).resolves.toBeUndefined()
    const [userId, ownerId, completion] = completePreparation.mock.calls[0] as unknown as [number, number, { png: Buffer; decodedTimestampSeconds: number }]
    expect(userId).toBe(7)
    expect(ownerId).toBe(electronMocks.latestWebContents!.id)
    expect(Buffer.isBuffer(completion.png) && completion.png.equals(projectPng)).toBe(true)
    expect(completion.decodedTimestampSeconds).toBe(1.5)

    await expect(complete(trustedEvent(), { runId: 'run-1', operationId: 'op-1', kind: 'frame', outcome: 'completed', png: '/tmp/frame.png' })).rejects.toThrow('视频帧图片内容格式错误')
    await expect(complete(trustedEvent(), { runId: 'run-1', operationId: 'op-1', kind: 'frame', outcome: 'failed', message: '<b>page text</b>' })).rejects.toThrow('画布运行准备回执格式错误')
    expect(() => complete(trustedEvent('https://evil.example/'), { runId: 'run-1', operationId: 'op-1', kind: 'frame', outcome: 'failed' })).toThrow('已拒绝来自非画布页面的操作请求')
    expect(completePreparation).toHaveBeenCalledTimes(1)
  })

  it('reads one asset from the library the canvas lists, with its lineage, for the account that asked', async () => {
    let activeUserId = 7
    const projectId = '11111111-1111-4111-8111-111111111111'
    const project = { id: projectId, name: '抽帧项目', createdAt: '2026-11-10T00:00:00.000Z', updatedAt: '2026-11-10T00:00:00.000Z' }
    const row = (assetId: string) => ({ assetId, localUrl: `xingmang-asset://image/${assetId}`, mediaType: 'image', displayName: '一帧', source: 'imported' })
    const lineage = { runId: 'run-1', nodeId: 'frame', attemptId: 'attempt-1' }
    let releaseLateRead!: () => void
    const folder = {
      media: {
        readOwnedDetail: vi.fn(async (_userId: number, assetId: string) => {
          if (assetId === 'Q'.repeat(43)) await new Promise<void>((resolve) => { releaseLateRead = resolve })
          return row(assetId)
        }),
      },
    }
    const mediaAssets = { readOwnedDetail: vi.fn(async (_userId: number, assetId: string) => row(assetId)) }
    const getAssetLineage = vi.fn(async (_userId: number, assetIds: string[]) => (assetIds[0] === 'L'.repeat(43) ? { [assetIds[0]]: lineage } : {}))
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId: activeUserId } })) } as never,
      projects: { list: vi.fn(async () => [project]), create: vi.fn(), open: vi.fn(async () => ({ project, content: '{}' })), save: vi.fn() } as never,
      projectAssets: { forProject: vi.fn(async () => folder), forNewWorkspace: vi.fn(), forgetProject: vi.fn() } as never,
      mediaAssets: mediaAssets as never,
      canvasRuns: { ...controllerOptions().canvasRuns, getAssetLineage } as never,
    }))
    await controller.open()
    const detail = electronMocks.handlers.get(canvasHostGetAssetDetailChannel)!

    // No open project: only the home page library's picture listing and save read without one.
    await expect(detail(trustedEvent(), 'L'.repeat(43))).rejects.toThrow('请先选择或新建一个画布项目')

    await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
    await expect(detail(trustedEvent(), 'L'.repeat(43))).resolves.toEqual({ ...row('L'.repeat(43)), lineage })
    await expect(detail(trustedEvent(), 'P'.repeat(43))).resolves.toEqual(row('P'.repeat(43)))
    expect(folder.media.readOwnedDetail).toHaveBeenCalledWith(7, 'L'.repeat(43))
    expect(getAssetLineage).toHaveBeenCalledWith(7, ['L'.repeat(43)])

    // An answer that lands after an account switch is dropped.
    const pending = detail(trustedEvent(), 'Q'.repeat(43))
    await vi.waitFor(() => expect(folder.media.readOwnedDetail).toHaveBeenCalledWith(7, 'Q'.repeat(43)))
    activeUserId = 9
    controller.setAccountUser(9)
    releaseLateRead()
    await expect(pending).rejects.toThrow('账号已切换')
    // The open project's library answered every read; the account-wide one never did.
    expect(mediaAssets.readOwnedDetail).not.toHaveBeenCalled()
  })

  it('offers MP4 in the native media picker', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()

    await electronMocks.handlers.get(canvasHostPickAssetChannel)!(trustedEvent())

    expect(electronMocks.showOpenDialog).toHaveBeenCalledWith(expect.objectContaining({
      title: '画布：选择媒体素材',
      filters: expect.arrayContaining([expect.objectContaining({ name: '视频', extensions: ['mp4'] })]),
    }))
  })

  it('rejects oversized or non-string saveFile input before ever opening a dialog', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostSaveFileChannel)!

    await expect(handler(trustedEvent(), 'export.json', 12345)).rejects.toThrow('保存内容格式错误')
    expect(electronMocks.showSaveDialog).not.toHaveBeenCalled()
  })

  it('never lets the canvas aim a save dialog at a startup directory', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostSaveFileChannel)!

    // A poisoned canvas build proposes the Windows per-user startup folder, so
    // one click on "save" would leave a payload that runs at the next sign-in.
    await handler(
      trustedEvent(),
      'C:\\Users\\yoyo\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\update.cmd',
      '{}',
    )
    expect(lastSaveDialogPath()).toBe('update.cmd.xingcanvas')

    // The macOS equivalent is a LaunchAgent plist run at the next login.
    await handler(trustedEvent(), '/Users/yoyo/Library/LaunchAgents/com.xingmang.update.plist', '{}')
    expect(lastSaveDialogPath()).toBe('com.xingmang.update.plist.xingcanvas')
  })

  it('pins canvas saves to the project file type the canvas actually writes', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostSaveFileChannel)!

    // The canvas chooses the content too, so a free extension would let it
    // propose a script the user later double-clicks.
    await handler(trustedEvent(), 'readme.cmd', '@echo off')
    const options = electronMocks.showSaveDialog.mock.calls.at(-1)?.at(-1) as SaveDialogOptions | undefined
    expect(options?.defaultPath).toBe('readme.cmd.xingcanvas')
    expect(options?.filters).toEqual([{ name: '星芒画布项目', extensions: ['xingcanvas'] }])

    await handler(trustedEvent(), 'xingmang-project.xingcanvas', '{}')
    expect(lastSaveDialogPath()).toBe('xingmang-project.xingcanvas')
    await handler(trustedEvent(), '..', '{}')
    expect(lastSaveDialogPath()).toBe('xingmang-project.xingcanvas')
  })

  // #1368 第 14 条：原来先把项目里的图全读进内存才弹保存框，图多的项目点了「导出」半天没反应。
  it('asks where to save a project export before reading any picture', async () => {
    const assetId = 'E'.repeat(43)
    const order: string[] = []
    const readOwned = vi.fn(async () => {
      order.push('read')
      return { asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png', fileName: `xingmang-${assetId}.png` }, bytes: projectPng }
    })
    electronMocks.showSaveDialog.mockImplementation(async () => {
      order.push('dialog')
      return { canceled: true, filePath: undefined }
    })
    const controller = createCanvasWindowController(controllerOptions({
      aiAssets: { copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), listOwned: vi.fn(async () => []), readOwned, storeBase64: vi.fn(), removeOwned: vi.fn() } as never,
    }))
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostExportProjectChannel)!

    // Cancelling reads nothing at all.
    await expect(handler(trustedEvent(), 'xingmang-project.xingcanvas', projectWorkflow([assetId]))).resolves.toBeNull()
    expect(order).toEqual(['dialog'])
    expect(readOwned).not.toHaveBeenCalled()

    const target = path.join(temporaryDirectory(), '导出.xingcanvas')
    electronMocks.showSaveDialog.mockImplementation(async () => {
      order.push('dialog')
      return { canceled: false, filePath: target }
    })
    await expect(handler(trustedEvent(), 'xingmang-project.xingcanvas', projectWorkflow([assetId]))).resolves.toEqual({ savedPath: target })
    expect(order).toEqual(['dialog', 'dialog', 'read'])
    expect(readOwned).toHaveBeenCalledWith(7, assetId)
    expect(parseCanvasProjectPackage(fs.readFileSync(target, 'utf8')).assets).toHaveLength(1)
  })

  it('directs an oversized saved picture package to preview and imports the same file without widening plain Open', async () => {
    const filePath = path.join(temporaryDirectory(), '带图片.xingcanvas')
    // 合法 PNG，在 IEND 前放一个可忽略的私有块。编码后的包刚超过普通工作流上限。
    const chunk = Buffer.alloc(15 * 1024 * 1024 + 12)
    chunk.writeUInt32BE(chunk.length - 12)
    chunk.write('xmAg', 4)
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
    const bytes = Buffer.concat([projectPng.subarray(0, -12), chunk, projectPng.subarray(-12)])
    const aiAssets = new AiAssetStore({ outputRoot: temporaryDirectory() })
    const { assetId: source } = await aiAssets.storeLocalBytes(7, bytes)
    const storeBase64 = vi.spyOn(aiAssets, 'storeBase64')
    const controller = createCanvasWindowController(controllerOptions({ aiAssets }))
    await controller.open()
    const event = trustedEvent()
    electronMocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath })
    await electronMocks.handlers.get(canvasHostExportProjectChannel)!(event, '带图片.xingcanvas', projectWorkflow([source]))
    expect(fs.statSync(filePath).size).toBeGreaterThan(20 * 1024 * 1024)
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [filePath] })
    await expect(electronMocks.handlers.get(canvasHostPickFileChannel)!(event)).rejects.toThrow(/20 MiB.*更多操作.*导入工作流.*同一文件/)
    expect(storeBase64).not.toHaveBeenCalled()
    const preview = await electronMocks.handlers.get(canvasHostPreviewProjectChannel)!(event) as { previewId: string }
    expect(preview).toMatchObject({ nodeCount: 1, assetCount: 1 })
    expect(storeBase64).not.toHaveBeenCalled()
    const result = await electronMocks.handlers.get(canvasHostImportProjectChannel)!(event, preview.previewId) as { content: string }
    const target = JSON.parse(result.content).nodes[0].data.result.assetId
    expect(target).not.toBe(source)
    expect((await aiAssets.readOwned(7, target)).bytes.equals(bytes)).toBe(true)
    expect(storeBase64).toHaveBeenCalledTimes(1)
  })

  it('keeps plain JSON capped, rejects oversized or fake packages and never bypasses the safe file checks', async () => {
    const root = temporaryDirectory()
    const filePath = path.join(root, 'graph.json')
    const projectPath = path.join(root, 'graph.XINGCANVAS')
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const pick = electronMocks.handlers.get(canvasHostPickFileChannel)!
    const preview = electronMocks.handlers.get(canvasHostPreviewProjectChannel)!
    const event = trustedEvent()
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [filePath] })
    const workflow = projectWorkflow([])
    fs.writeFileSync(filePath, workflow)
    await expect(pick(event)).resolves.toEqual({ name: 'graph.json', content: workflow })
    fs.truncateSync(filePath, 20 * 1024 * 1024 + 1)
    await expect(pick(event)).rejects.toThrow('画布导入文件超过 20480 KB 安全上限')
    fs.linkSync(filePath, projectPath)
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [projectPath] })
    await expect(pick(event)).rejects.toThrow('单链接普通文件')
    fs.unlinkSync(filePath)
    await expect(preview(event)).rejects.toThrow('不是有效 JSON')
    fs.truncateSync(projectPath, 96 * 1024 * 1024 + 1)
    await expect(pick(event)).rejects.toThrow(/超出 96 MiB/)
    await expect(preview(event)).rejects.toThrow('画布项目导入文件超过 98304 KB 安全上限')
  })

  it('never lets the canvas aim a project export at a startup directory', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostExportProjectChannel)!

    await handler(trustedEvent(), '../../LaunchAgents/com.xingmang.update.plist', projectWorkflow([]))
    expect(lastSaveDialogPath()).toBe('com.xingmang.update.plist.xingcanvas')

    await handler(trustedEvent(), 'C:\\Users\\yoyo\\Startup\\', projectWorkflow([]))
    expect(lastSaveDialogPath()).toBe('xingmang-project.xingcanvas')
  })

  it('previews then imports a portable project with one-time asset remapping', async () => {
    const oldAssetId = 'A'.repeat(43)
    const newAssetId = 'B'.repeat(43)
    const directory = temporaryDirectory()
    const projectPath = path.join(directory, '测试项目.xingcanvas')
    fs.writeFileSync(projectPath, buildCanvasProjectPackage(projectWorkflow([oldAssetId]), [{
      asset: { assetId: oldAssetId, localUrl: `xingmang-asset://image/${oldAssetId}`, mimeType: 'image/png', fileName: `xingmang-${oldAssetId}.png` },
      bytes: projectPng,
    }]), 'utf8')
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [projectPath] })
    const aiAssets = {
      copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), listOwned: vi.fn(async () => []), readOwned: vi.fn(),
      storeBase64: vi.fn(async () => ({ assetId: newAssetId, localUrl: `xingmang-asset://image/${newAssetId}`, mimeType: 'image/png', fileName: `xingmang-${newAssetId}.png` })),
      removeOwned: vi.fn(async () => undefined),
    }
    const controller = createCanvasWindowController(controllerOptions({ aiAssets: aiAssets as never }))
    await controller.open()

    const preview = await electronMocks.handlers.get(canvasHostPreviewProjectChannel)!(trustedEvent()) as { previewId: string; assetCount: number }
    const imported = await electronMocks.handlers.get(canvasHostImportProjectChannel)!(trustedEvent(), preview.previewId) as { content: string; importedAssetCount: number }

    expect(preview.assetCount).toBe(1)
    // Without project storage and a default folder the import still replaces the open canvas.
    expect(preview).not.toHaveProperty('createsProject')
    expect(imported).not.toHaveProperty('projectId')
    expect(imported.importedAssetCount).toBe(1)
    expect(imported.content).not.toContain(oldAssetId)
    expect(imported.content).toContain(newAssetId)
    expect(aiAssets.storeBase64).toHaveBeenCalledWith(7, expect.stringMatching(/^data:image\/png;base64,/))
    await expect(electronMocks.handlers.get(canvasHostImportProjectChannel)!(trustedEvent(), preview.previewId))
      .rejects.toThrow('预览已失效')
  })

  it('rolls back assets imported before a project transaction fails', async () => {
    const oldAssetIds = ['A'.repeat(43), 'C'.repeat(43)]
    const importedAssetId = 'B'.repeat(43)
    const directory = temporaryDirectory()
    const projectPath = path.join(directory, 'rollback.xingcanvas')
    fs.writeFileSync(projectPath, buildCanvasProjectPackage(projectWorkflow(oldAssetIds), oldAssetIds.map((assetId) => ({
      asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png', fileName: `xingmang-${assetId}.png` },
      bytes: projectPng,
    }))), 'utf8')
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [projectPath] })
    const removeOwned = vi.fn(async () => undefined)
    const storeBase64 = vi.fn()
      .mockResolvedValueOnce({ assetId: importedAssetId, localUrl: `xingmang-asset://image/${importedAssetId}`, mimeType: 'image/png', fileName: 'first.png' })
      .mockRejectedValueOnce(new Error('磁盘写入失败'))
    const controller = createCanvasWindowController(controllerOptions({
      aiAssets: { copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), listOwned: vi.fn(), readOwned: vi.fn(), storeBase64, removeOwned } as never,
    }))
    await controller.open()
    const preview = await electronMocks.handlers.get(canvasHostPreviewProjectChannel)!(trustedEvent()) as { previewId: string }

    await expect(electronMocks.handlers.get(canvasHostImportProjectChannel)!(trustedEvent(), preview.previewId)).rejects.toThrow('磁盘写入失败')
    expect(removeOwned).toHaveBeenCalledWith(7, importedAssetId)
  })

  it('invalidates a project preview and rolls back imported assets after an account switch', async () => {
    const oldAssetIds = ['A'.repeat(43), 'C'.repeat(43)]
    const importedAssetId = 'B'.repeat(43)
    const directory = temporaryDirectory()
    const projectPath = path.join(directory, 'account-switch.xingcanvas')
    fs.writeFileSync(projectPath, buildCanvasProjectPackage(projectWorkflow(oldAssetIds), oldAssetIds.map((assetId) => ({
      asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png', fileName: `xingmang-${assetId}.png` },
      bytes: projectPng,
    }))), 'utf8')
    electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [projectPath] })
    let userId = 7
    const getSessionState = vi.fn(() => ({ authenticated: true, account: { userId } }))
    const removeOwned = vi.fn(async () => undefined)
    const storeBase64 = vi.fn(async () => {
      userId = 9
      return { assetId: importedAssetId, localUrl: `xingmang-asset://image/${importedAssetId}`, mimeType: 'image/png', fileName: 'first.png' }
    })
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState } as never,
      aiAssets: { copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), listOwned: vi.fn(), readOwned: vi.fn(), storeBase64, removeOwned } as never,
    }))
    await controller.open()
    const preview = await electronMocks.handlers.get(canvasHostPreviewProjectChannel)!(trustedEvent()) as { previewId: string }

    await expect(electronMocks.handlers.get(canvasHostImportProjectChannel)!(trustedEvent(), preview.previewId))
      .rejects.toThrow('账号已切换')
    expect(storeBase64).toHaveBeenCalledTimes(1)
    expect(removeOwned).toHaveBeenCalledWith(7, importedAssetId)
  })

  it('names an imported project after the package and never after a control character', () => {
    expect(importedCanvasProjectName('  春季海报  ', '/tmp/a.xingcanvas')).toBe('春季海报')
    expect(importedCanvasProjectName('第一行\n第二行\u0000', '/tmp/a.xingcanvas')).toBe('第一行 第二行')
    expect(importedCanvasProjectName('', '/tmp/客户样稿.XINGCANVAS')).toBe('客户样稿')
    expect(importedCanvasProjectName(42, '/tmp/.xingcanvas')).toBe('导入的项目')
    expect(importedCanvasProjectName('\n\t', '/tmp/\t.xingcanvas')).toBe('导入的项目')
    expect(importedCanvasProjectName('图'.repeat(200), '/tmp/a.xingcanvas')).toHaveLength(128)
  })

  describe('importing a project package as a new project', () => {
    const openProjectId = '11111111-1111-4111-8111-111111111111'
    const newProjectId = '33333333-3333-4333-8333-333333333333'
    const oldAssetId = 'A'.repeat(43)
    const newAssetId = 'B'.repeat(43)

    function packageFile(assetIds: readonly string[]): string {
      const projectPath = path.join(temporaryDirectory(), '客户样稿.xingcanvas')
      fs.writeFileSync(projectPath, buildCanvasProjectPackage(projectWorkflow(assetIds), assetIds.map((assetId) => ({
        asset: { assetId, localUrl: `xingmang-asset://image/${assetId}`, mimeType: 'image/png', fileName: `xingmang-${assetId}.png` },
        bytes: projectPng,
      }))), 'utf8')
      return projectPath
    }

    function summary(id: string, name: string) {
      return {
        id, name, createdAt: '2026-11-09T00:00:00.000Z', updatedAt: '2026-11-09T00:00:00.000Z',
        lastOpenedAt: '2026-11-09T00:00:00.000Z', nodeCount: 1, assetCount: 1,
        workspaceName: name, workspaceConfigured: true, workspaceStatus: 'ready' as CanvasProjectWorkspaceStatus,
      }
    }

    /** A folder's asset store that writes real files, so a rollback can be seen on disk. */
    function folderAssets(directory: string, storeBase64?: (userId: number, dataUrl: string) => Promise<unknown>) {
      const images = {
        ensureOutputDirectory: vi.fn(),
        storeBase64: vi.fn(storeBase64 ?? (async () => {
          fs.mkdirSync(path.join(directory, 'assets', 'user-7'), { recursive: true })
          fs.writeFileSync(path.join(directory, 'assets', 'user-7', `${newAssetId}.png`), projectPng)
          return { assetId: newAssetId, localUrl: `xingmang-asset://image/${newAssetId}`, mimeType: 'image/png', fileName: `xingmang-${newAssetId}.png` }
        })),
        removeOwned: vi.fn(async (_userId: number, assetId: string) => {
          fs.rmSync(path.join(directory, 'assets', 'user-7', `${assetId}.png`), { force: true })
        }),
      }
      return { images, media: { setSource: vi.fn(async () => undefined) } }
    }

    async function openedController(
      createImported: (...args: unknown[]) => Promise<unknown>,
      overrides: Partial<CanvasWindowControllerOptions> = {},
      storeBase64?: (directory: string) => (userId: number, dataUrl: string) => Promise<unknown>,
    ) {
      const created = projectController(createImported, overrides, storeBase64)
      await created.controller.open()
      await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), openProjectId)
      return created
    }

    function projectController(
      createImported: (...args: unknown[]) => Promise<unknown>,
      overrides: Partial<CanvasWindowControllerOptions> = {},
      storeBase64?: (directory: string) => (userId: number, dataUrl: string) => Promise<unknown>,
    ) {
      const root = path.join(temporaryDirectory(), '星芒画布')
      const contexts: ReturnType<typeof folderAssets>[] = []
      const forNewWorkspace = vi.fn((directory: string) => {
        const context = folderAssets(directory, storeBase64?.(directory))
        contexts.push(context)
        return context
      })
      const projects = {
        list: vi.fn(async () => []), create: vi.fn(), createImported: vi.fn(createImported),
        open: vi.fn(async (_userId: number, id: string) => ({ project: summary(id, id === newProjectId ? '可移植项目' : '在开的项目'), content: projectWorkflow([]) })),
        save: vi.fn(async (_userId: number, id: string) => summary(id, '在开的项目')),
      }
      const aiAssets = { copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), listOwned: vi.fn(), readOwned: vi.fn(), storeBase64: vi.fn(), removeOwned: vi.fn() }
      const controller = createCanvasWindowController(controllerOptions({
        projects: projects as never,
        projectAssets: { forNewWorkspace, forProject: vi.fn(async () => folderAssets(temporaryDirectory())), forgetProject: vi.fn() } as never,
        defaultProjectsDirectory: () => root,
        aiAssets: aiAssets as never,
        ...overrides,
      }))
      return { controller, root, projects, forNewWorkspace, contexts, aiAssets }
    }

    it('puts the package into a new project in the default folder and leaves the open project alone', async () => {
      electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [packageFile([oldAssetId])] })
      const { root, projects, forNewWorkspace, contexts, aiAssets } = await openedController(async (_userId, name, directory, content) => ({
        project: summary(newProjectId, String(name)), content, directory,
      }))
      const save = electronMocks.handlers.get(canvasHostSaveProjectChannel)!

      const preview = await electronMocks.handlers.get(canvasHostPreviewProjectChannel)!(trustedEvent()) as { previewId: string; createsProject?: boolean }
      expect(preview.createsProject).toBe(true)
      expect(forNewWorkspace).not.toHaveBeenCalled()
      expect(fs.existsSync(root)).toBe(false)

      const imported = await electronMocks.handlers.get(canvasHostImportProjectChannel)!(trustedEvent(), preview.previewId) as { projectId: string; content: string; importedAssetCount: number }
      const folder = path.join(root, '可移植项目')
      expect(forNewWorkspace).toHaveBeenCalledWith(folder)
      expect(contexts[0]!.images.storeBase64).toHaveBeenCalledWith(7, expect.stringMatching(/^data:image\/png;base64,/))
      expect(contexts[0]!.media.setSource).toHaveBeenCalledWith(7, newAssetId, 'imported')
      expect(aiAssets.storeBase64).not.toHaveBeenCalled()
      expect(projects.createImported).toHaveBeenCalledWith(7, '可移植项目', folder, expect.stringContaining(newAssetId))
      expect(projects.createImported.mock.calls[0]![3]).not.toContain(oldAssetId)
      expect(imported).toMatchObject({ projectId: newProjectId, importedAssetCount: 1 })
      expect(JSON.stringify(imported)).not.toContain(root)

      // The canvas opens the new project itself; until then the one it shows keeps saving.
      await expect(save(trustedEvent(), openProjectId, projectWorkflow([]))).resolves.toMatchObject({ id: openProjectId })
      await expect(save(trustedEvent(), newProjectId, projectWorkflow([]))).rejects.toThrow('只能保存当前打开的画布项目')
      await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), newProjectId)
      await expect(save(trustedEvent(), newProjectId, projectWorkflow([]))).resolves.toMatchObject({ id: newProjectId })
      await expect(electronMocks.handlers.get(canvasHostImportProjectChannel)!(trustedEvent(), preview.previewId)).rejects.toThrow('预览已失效')
    })

    it('removes the imported files and the new folder when the project cannot be registered', async () => {
      electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [packageFile([oldAssetId])] })
      const { root, contexts } = await openedController(async () => { throw new Error('画布项目已达到数量上限') })
      const preview = await electronMocks.handlers.get(canvasHostPreviewProjectChannel)!(trustedEvent()) as { previewId: string }

      await expect(electronMocks.handlers.get(canvasHostImportProjectChannel)!(trustedEvent(), preview.previewId)).rejects.toThrow('画布项目已达到数量上限')
      expect(contexts[0]!.images.removeOwned).toHaveBeenCalledWith(7, newAssetId)
      expect(fs.readdirSync(root)).toEqual([])
    })

    it('stops before registering a project when the account changes during the import', async () => {
      let userId = 7
      const getSessionState = vi.fn(() => ({ authenticated: true, account: { userId } }))
      electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [packageFile([oldAssetId, 'C'.repeat(43)])] })
      const { root, projects, contexts } = await openedController(async () => { throw new Error('should not register') }, {
        accountService: { getSessionState } as never,
      }, (directory) => async () => {
        userId = 9
        fs.mkdirSync(path.join(directory, 'assets', 'user-7'), { recursive: true })
        fs.writeFileSync(path.join(directory, 'assets', 'user-7', `${newAssetId}.png`), projectPng)
        return { assetId: newAssetId, localUrl: `xingmang-asset://image/${newAssetId}`, mimeType: 'image/png', fileName: 'first.png' }
      })
      const preview = await electronMocks.handlers.get(canvasHostPreviewProjectChannel)!(trustedEvent()) as { previewId: string }

      await expect(electronMocks.handlers.get(canvasHostImportProjectChannel)!(trustedEvent(), preview.previewId)).rejects.toThrow('账号已切换')
      expect(contexts[0]!.images.storeBase64).toHaveBeenCalledTimes(1)
      expect(projects.createImported).not.toHaveBeenCalled()
      expect(contexts[0]!.images.removeOwned).toHaveBeenCalledWith(7, newAssetId)
      expect(fs.readdirSync(root)).toEqual([])
    })

    it('says the import did not happen when the default folder cannot be made', async () => {
      const blocked = path.join(temporaryDirectory(), 'blocked')
      fs.writeFileSync(blocked, '')
      electronMocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [packageFile([oldAssetId])] })
      const { projects, forNewWorkspace } = await openedController(async () => { throw new Error('should not register') }, {
        defaultProjectsDirectory: () => path.join(blocked, '星芒画布'),
      })
      const preview = await electronMocks.handlers.get(canvasHostPreviewProjectChannel)!(trustedEvent()) as { previewId: string }

      await expect(electronMocks.handlers.get(canvasHostImportProjectChannel)!(trustedEvent(), preview.previewId))
        .rejects.toThrow(/^无法在「星芒画布」文件夹中创建项目（.+），本次未导入$/)
      expect(forNewWorkspace).not.toHaveBeenCalled()
      expect(projects.createImported).not.toHaveBeenCalled()
    })

    describe('opening a project file the system handed over (double-click, D92)', () => {
      function importsNewProject(_userId: unknown, name: unknown, directory: unknown, content: unknown) {
        return Promise.resolve({ project: summary(newProjectId, String(name)), content, directory })
      }

      function loadedProjectId(window: Record<string, unknown> | null): string | null {
        const loadURL = window!.loadURL as ReturnType<typeof vi.fn>
        return new URL(loadURL.mock.calls.at(-1)![0] as string).searchParams.get('project')
      }

      function latestCloseRequestId(): string | undefined {
        const send = electronMocks.latestWebContents!.send as ReturnType<typeof vi.fn>
        return [...send.mock.calls].reverse().find(([channel]) => channel === canvasHostChannels.closeRequested)?.[1].requestId
      }

      it('imports the file as a new project and opens the canvas on it, without any dialog', async () => {
        const { controller, root, projects, contexts } = projectController(importsNewProject)

        await expect(controller.openProjectFile(packageFile([oldAssetId]))).resolves.toBe(true)
        const folder = path.join(root, '可移植项目')
        expect(projects.createImported).toHaveBeenCalledWith(7, '可移植项目', folder, expect.stringContaining(newAssetId))
        expect(contexts[0]!.media.setSource).toHaveBeenCalledWith(7, newAssetId, 'imported')
        expect(electronMocks.browserWindowOptions).toHaveLength(1)
        expect(loadedProjectId(electronMocks.latestBrowserWindow)).toBe(newProjectId)
        expect(electronMocks.showOpenDialog).not.toHaveBeenCalled()
        expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
      })

      it('lets an open canvas save and close through its own confirmation before switching to the new project', async () => {
        const { controller, projects } = await openedController(importsNewProject)
        const firstWindow = electronMocks.latestBrowserWindow!

        const opening = controller.openProjectFile(packageFile([oldAssetId]))
        await vi.waitFor(() => expect(latestCloseRequestId()).toBeDefined())
        expect(projects.createImported).not.toHaveBeenCalled()
        expect(electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), latestCloseRequestId(), true)).toBe(true)

        await expect(opening).resolves.toBe(true)
        expect(firstWindow.close).toHaveBeenCalledOnce()
        expect(projects.createImported).toHaveBeenCalledOnce()
        expect(electronMocks.latestBrowserWindow).not.toBe(firstWindow)
        expect(loadedProjectId(electronMocks.latestBrowserWindow)).toBe(newProjectId)
      })

      it('stays on the open project and imports nothing when the user keeps the canvas open', async () => {
        const { controller, projects, forNewWorkspace } = await openedController(importsNewProject)
        const firstWindow = electronMocks.latestBrowserWindow!
        const shown = (firstWindow.show as ReturnType<typeof vi.fn>).mock.calls.length

        const opening = controller.openProjectFile(packageFile([oldAssetId]))
        await vi.waitFor(() => expect(latestCloseRequestId()).toBeDefined())
        electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), latestCloseRequestId(), false)

        await expect(opening).resolves.toBe(false)
        expect(firstWindow.close).not.toHaveBeenCalled()
        expect((firstWindow.show as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(shown)
        expect(forNewWorkspace).not.toHaveBeenCalled()
        expect(projects.createImported).not.toHaveBeenCalled()
        expect(electronMocks.browserWindowOptions).toHaveLength(1)
      })

      it('refuses a broken file before it touches the open canvas', async () => {
        const { controller, projects } = await openedController(importsNewProject)
        const broken = path.join(temporaryDirectory(), '坏的.xingcanvas')
        fs.writeFileSync(broken, '{not json', 'utf8')

        await expect(controller.openProjectFile(broken)).rejects.toThrow('画布项目文件不是有效 JSON')
        expect(latestCloseRequestId()).toBeUndefined()
        expect(projects.createImported).not.toHaveBeenCalled()
      })

      it('checks the path the way it checks a dropped file: absolute, the right kind, one link, no links on the way', async () => {
        const { controller, projects } = projectController(importsNewProject)
        const original = packageFile([oldAssetId])
        const hardLink = path.join(temporaryDirectory(), '硬链接.xingcanvas')
        fs.linkSync(original, hardLink)
        const renamed = path.join(temporaryDirectory(), '样稿.json')
        fs.copyFileSync(original, renamed)

        await expect(controller.openProjectFile('样稿.xingcanvas')).rejects.toThrow('画布项目文件路径无效')
        await expect(controller.openProjectFile(renamed)).rejects.toThrow('画布项目文件路径无效')
        await expect(controller.openProjectFile(hardLink)).rejects.toThrow('画布项目文件不安全')
        expect(projects.createImported).not.toHaveBeenCalled()
        expect(electronMocks.browserWindowOptions).toHaveLength(0)
      })

      it.runIf(process.platform !== 'win32')('refuses a file reached through a link', async () => {
        const { controller, projects } = projectController(importsNewProject)
        const original = packageFile([oldAssetId])
        const linkedFolder = path.join(temporaryDirectory(), 'linked')
        fs.symlinkSync(path.dirname(original), linkedFolder)
        const linkedFile = path.join(temporaryDirectory(), '链接.xingcanvas')
        fs.symlinkSync(original, linkedFile)

        await expect(controller.openProjectFile(path.join(linkedFolder, path.basename(original)))).rejects.toThrow('不能经过符号链接或目录联接')
        await expect(controller.openProjectFile(linkedFile)).rejects.toThrow('不能经过符号链接或目录联接')
        expect(projects.createImported).not.toHaveBeenCalled()
      })

      it('needs a signed-in account and does not import for an account that changed while the canvas was closing', async () => {
        const signedOut = projectController(importsNewProject, {
          accountService: { getSessionState: vi.fn(() => ({ authenticated: false, account: null })) } as never,
        })
        await expect(signedOut.controller.openProjectFile(packageFile([oldAssetId]))).rejects.toThrow('请先登录星芒账号')

        let userId = 7
        const { controller, projects } = await openedController(importsNewProject, {
          accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId } })) } as never,
        })
        const opening = controller.openProjectFile(packageFile([oldAssetId]))
        await vi.waitFor(() => expect(latestCloseRequestId()).toBeDefined())
        userId = 9
        electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), latestCloseRequestId(), true)
        await expect(opening).rejects.toThrow('账号已切换')
        expect(projects.createImported).not.toHaveBeenCalled()
      })
    })
  })

  it('lists for the main window only the id, name and time of projects that are not archived, newest first', () => {
    const first = '11111111-1111-4111-8111-111111111111'
    const second = '22222222-2222-4222-8222-222222222222'
    const third = '33333333-3333-4333-8333-333333333333'

    expect(toCanvasProjectList([
      { id: first, name: '春季海报', updatedAt: '2026-11-18T08:00:00.000Z' },
      { id: second, name: '  橘猫\n回家\u0000 ', updatedAt: '2026-11-19T13:14:00.000Z' },
      { id: third, name: '旧稿', updatedAt: '2026-11-20T00:00:00.000Z', archivedAt: '2026-11-20T01:00:00.000Z' },
      { id: '../../etc/passwd', name: '坏编号', updatedAt: '2026-11-20T02:00:00.000Z' },
    ])).toEqual([
      { id: second, name: '橘猫 回家', updatedAt: Date.parse('2026-11-19T13:14:00.000Z') },
      { id: first, name: '春季海报', updatedAt: Date.parse('2026-11-18T08:00:00.000Z') },
    ])
    // A name with nothing printable and a time that does not parse still list; the entry sorts last.
    expect(toCanvasProjectList([
      { id: first, name: '\n\t', updatedAt: 'not a date' },
      { id: second, name: '图'.repeat(200), updatedAt: '2026-11-19T13:14:00.000Z' },
    ])).toEqual([
      { id: second, name: '图'.repeat(128), updatedAt: Date.parse('2026-11-19T13:14:00.000Z') },
      { id: first, name: '未命名项目', updatedAt: 0 },
    ])
    expect(toCanvasProjectList(Array.from({ length: 130 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, name: `项目 ${index}`, updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    })))).toHaveLength(100)
  })

  it('hands the main window a cover only for a picture or video whose id has the asset id shape', () => {
    const base = { updatedAt: '2026-11-19T13:14:00.000Z' }
    const assetId = 'a'.repeat(43)
    const listed = toCanvasProjectList([
      { ...base, id: '11111111-1111-4111-8111-111111111111', name: '有图', previewAsset: { kind: 'image', assetId, localUrl: `xingmang-asset://image/${assetId}` } },
      { ...base, id: '22222222-2222-4222-8222-222222222222', name: '有视频', previewAsset: { kind: 'video', assetId, localUrl: 'https://attacker.example/cover.mp4' } },
      { ...base, id: '33333333-3333-4333-8333-333333333333', name: '只有声音', previewAsset: { kind: 'audio', assetId, localUrl: `xingmang-asset://audio/${assetId}` } },
      { ...base, id: '44444444-4444-4444-8444-444444444444', name: '坏编号', previewAsset: { kind: 'image', assetId: '../../etc/passwd', localUrl: 'file:///etc/passwd' } },
      { ...base, id: '55555555-5555-4555-8555-555555555555', name: '空的' },
    ])
    expect(Object.fromEntries(listed.map((project) => [project.name, project.cover]))).toEqual({
      有图: { assetId, mediaType: 'image' },
      有视频: { assetId, mediaType: 'video' },
      只有声音: undefined,
      坏编号: undefined,
      空的: undefined,
    })
    // Only the id and the kind leave: no address the project file wrote reaches the main window.
    expect(JSON.stringify(listed)).not.toMatch(/localUrl|attacker|file:|xingmang-asset/)
    expect(listed.filter((project) => 'cover' in project)).toHaveLength(2)
  })

  it('takes a project id from the main window only in the shape the project store hands out', () => {
    expect(parseCanvasProjectListId('11111111-1111-4111-8111-111111111111')).toBe('11111111-1111-4111-8111-111111111111')
    for (const value of [undefined, null, 7, '', '../../etc/passwd', '11111111-1111-4111-8111-11111111111', '11111111-1111-4111-8111-111111111111/', 'G1111111-1111-4111-8111-111111111111', ['11111111-1111-4111-8111-111111111111']]) {
      expect(() => parseCanvasProjectListId(value)).toThrow('画布项目标识格式错误')
    }
  })

  describe('the project list and 「打开画布」 the main window asks for', () => {
    const firstId = '11111111-1111-4111-8111-111111111111'
    const secondId = '22222222-2222-4222-8222-222222222222'
    const archivedId = '44444444-4444-4444-8444-444444444444'
    const unknownId = '55555555-5555-4555-8555-555555555555'

    function stored(id: string, name: string, updatedAt: string, archivedAt?: string) {
      return {
        id, name, createdAt: '2026-11-09T00:00:00.000Z', updatedAt,
        lastOpenedAt: '2026-11-09T00:00:00.000Z', nodeCount: 1, assetCount: 1,
        workspaceName: name, workspaceConfigured: true, workspaceStatus: 'ready' as CanvasProjectWorkspaceStatus,
        ...(archivedAt ? { archivedAt } : {}),
      }
    }

    function listedController(overrides: Partial<CanvasWindowControllerOptions> = {}) {
      const projects = {
        list: vi.fn(async () => [
          stored(firstId, '春季海报', '2026-11-18T08:00:00.000Z'),
          stored(secondId, '橘猫回家', '2026-11-19T13:14:00.000Z'),
          stored(archivedId, '旧稿', '2026-11-20T00:00:00.000Z', '2026-11-20T01:00:00.000Z'),
        ]),
        create: vi.fn(),
        open: vi.fn(async (_userId: number, id: string) => ({ project: stored(id, '在开的项目', '2026-11-19T13:14:00.000Z'), content: projectWorkflow([]) })),
        save: vi.fn(),
      }
      const projectAssets = {
        forNewWorkspace: vi.fn(),
        forProject: vi.fn(async () => ({
          images: { ensureOutputDirectory: vi.fn(), storeBase64: vi.fn(), removeOwned: vi.fn() },
          media: { setSource: vi.fn(async () => undefined) },
        })),
        forgetProject: vi.fn(),
      }
      const controller = createCanvasWindowController(controllerOptions({ projects: projects as never, projectAssets: projectAssets as never, ...overrides }))
      return { controller, projects }
    }

    /** The canvas window is up and its page has opened this project. */
    async function showing(projectId: string, overrides: Partial<CanvasWindowControllerOptions> = {}) {
      const created = listedController(overrides)
      await created.controller.open()
      await electronMocks.handlers.get(canvasHostOpenProjectChannel)!(trustedEvent(), projectId)
      return created
    }

    function loadedProjectId(window: Record<string, unknown> | null): string | null {
      const loadURL = window!.loadURL as ReturnType<typeof vi.fn>
      return new URL(loadURL.mock.calls.at(-1)![0] as string).searchParams.get('project')
    }

    function latestCloseRequestId(): string | undefined {
      const send = electronMocks.latestWebContents!.send as ReturnType<typeof vi.fn>
      return [...send.mock.calls].reverse().find(([channel]) => channel === canvasHostChannels.closeRequested)?.[1].requestId
    }

    it('lists the signed-in account\'s projects without opening the canvas or telling its page', async () => {
      const { controller, projects } = listedController()

      await expect(controller.listProjects()).resolves.toEqual([
        { id: secondId, name: '橘猫回家', updatedAt: Date.parse('2026-11-19T13:14:00.000Z') },
        { id: firstId, name: '春季海报', updatedAt: Date.parse('2026-11-18T08:00:00.000Z') },
      ])
      expect(projects.list).toHaveBeenCalledWith(7)
      expect(electronMocks.browserWindowOptions).toHaveLength(0)
    })

    it('lists nothing for a signed-out window and drops a list read for an account that has since changed', async () => {
      const signedOut = listedController({
        accountService: { getSessionState: vi.fn(() => ({ authenticated: false, account: null })) } as never,
      })
      await expect(signedOut.controller.listProjects()).rejects.toThrow('请先登录星芒账号')
      expect(signedOut.projects.list).not.toHaveBeenCalled()

      let userId = 7
      const { controller, projects } = listedController({
        accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId } })) } as never,
      })
      projects.list.mockImplementationOnce(async () => {
        userId = 9
        return [stored(firstId, '上一个账号的项目', '2026-11-18T08:00:00.000Z')]
      })
      await expect(controller.listProjects()).rejects.toThrow('账号已切换')
    })

    it('opens a closed canvas straight on the project the main window named', async () => {
      const { controller } = listedController()

      await expect(controller.openProject(secondId)).resolves.toBe(true)
      expect(electronMocks.browserWindowOptions).toHaveLength(1)
      expect(loadedProjectId(electronMocks.latestBrowserWindow)).toBe(secondId)
      expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
    })

    it('opens no window for an id that is malformed, unknown to this account or archived', async () => {
      const { controller, projects } = listedController()

      await expect(controller.openProject('../../etc/passwd')).rejects.toThrow('画布项目标识格式错误')
      expect(projects.list).not.toHaveBeenCalled()
      await expect(controller.openProject(unknownId)).rejects.toThrow('未找到该画布项目，可能已在画布中删除或归档')
      await expect(controller.openProject(archivedId)).rejects.toThrow('未找到该画布项目，可能已在画布中删除或归档')
      expect(electronMocks.browserWindowOptions).toHaveLength(0)
    })

    it('brings the canvas forward without reloading it when it already shows that project', async () => {
      const { controller } = await showing(secondId)
      const window = electronMocks.latestBrowserWindow!
      const loads = (window.loadURL as ReturnType<typeof vi.fn>).mock.calls.length
      const shown = (window.show as ReturnType<typeof vi.fn>).mock.calls.length

      await expect(controller.openProject(secondId)).resolves.toBe(true)
      expect(latestCloseRequestId()).toBeUndefined()
      expect(window.close).not.toHaveBeenCalled()
      expect((window.loadURL as ReturnType<typeof vi.fn>).mock.calls.length).toBe(loads)
      expect((window.show as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(shown)
      expect(electronMocks.browserWindowOptions).toHaveLength(1)
    })

    it('lets a canvas on another project save and close through its own confirmation before reopening on the named one', async () => {
      const { controller } = await showing(firstId)
      const firstWindow = electronMocks.latestBrowserWindow!

      const opening = controller.openProject(secondId)
      await vi.waitFor(() => expect(latestCloseRequestId()).toBeDefined())
      expect(electronMocks.browserWindowOptions).toHaveLength(1)
      expect(electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), latestCloseRequestId(), true)).toBe(true)

      await expect(opening).resolves.toBe(true)
      expect(firstWindow.close).toHaveBeenCalledOnce()
      expect(electronMocks.latestBrowserWindow).not.toBe(firstWindow)
      expect(loadedProjectId(electronMocks.latestBrowserWindow)).toBe(secondId)
    })

    it('asks the project centre to close the same way, since no project is open there to compare', async () => {
      const { controller } = listedController()
      await controller.open()
      const firstWindow = electronMocks.latestBrowserWindow!

      const opening = controller.openProject(secondId)
      await vi.waitFor(() => expect(latestCloseRequestId()).toBeDefined())
      electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), latestCloseRequestId(), true)

      await expect(opening).resolves.toBe(true)
      expect(electronMocks.latestBrowserWindow).not.toBe(firstWindow)
      expect(loadedProjectId(electronMocks.latestBrowserWindow)).toBe(secondId)
    })

    it('stays on the open project and answers false when the user keeps the canvas open', async () => {
      const { controller } = await showing(firstId)
      const firstWindow = electronMocks.latestBrowserWindow!
      const shown = (firstWindow.show as ReturnType<typeof vi.fn>).mock.calls.length

      const opening = controller.openProject(secondId)
      await vi.waitFor(() => expect(latestCloseRequestId()).toBeDefined())
      electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), latestCloseRequestId(), false)

      await expect(opening).resolves.toBe(false)
      expect(firstWindow.close).not.toHaveBeenCalled()
      expect((firstWindow.show as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(shown)
      expect(electronMocks.browserWindowOptions).toHaveLength(1)
    })

    it('answers false at once when an account switch gives up on the close confirmation, so the switch does not wait out its timeout', async () => {
      const { controller } = await showing(firstId)
      const firstWindow = electronMocks.latestBrowserWindow!

      const opening = controller.openProject(secondId)
      await vi.waitFor(() => expect(latestCloseRequestId()).toBeDefined())
      controller.cancelPendingClose('星芒账号正在切换，已取消画布关闭确认')

      await expect(opening).resolves.toBe(false)
      expect(firstWindow.close).not.toHaveBeenCalled()
      expect(electronMocks.browserWindowOptions).toHaveLength(1)
    })

    it('needs a signed-in account and does not reopen for an account that changed while the canvas was closing', async () => {
      const signedOut = listedController({
        accountService: { getSessionState: vi.fn(() => ({ authenticated: false, account: null })) } as never,
      })
      await expect(signedOut.controller.openProject(secondId)).rejects.toThrow('请先登录星芒账号')

      let userId = 7
      const { controller } = await showing(firstId, {
        accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId } })) } as never,
      })
      const opening = controller.openProject(secondId)
      await vi.waitFor(() => expect(latestCloseRequestId()).toBeDefined())
      userId = 9
      electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), latestCloseRequestId(), true)
      await expect(opening).rejects.toThrow('账号已切换')
      expect(electronMocks.browserWindowOptions).toHaveLength(1)
    })

    it('refuses both once the canvas host has shut down or was built without the project store', async () => {
      const { controller } = listedController()
      controller.dispose()
      await expect(controller.openProject(secondId)).rejects.toThrow('画布宿主已关闭')

      const bare = createCanvasWindowController(controllerOptions())
      await expect(bare.listProjects()).rejects.toThrow('项目自动保存能力不可用')
      await expect(bare.openProject(secondId)).rejects.toThrow('项目自动保存能力不可用')
      expect(electronMocks.browserWindowOptions).toHaveLength(0)
    })
  })

  it('publishes run events only to their originating window while its account is still active', async () => {
    let activeUserId = 7
    let listener: ((publication: { event: unknown; userId: number; ownerId: number }) => void) | undefined
    const canvasRuns = {
      start: vi.fn(), cancel: vi.fn(), cancelOwner: vi.fn(), listRuns: vi.fn(async () => []),
      getAssetLineage: vi.fn(async () => ({})),
      subscribe: vi.fn((next: typeof listener) => { listener = next; return () => undefined }),
    }
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId: activeUserId } })) } as never,
      canvasRuns: canvasRuns as never,
    }))
    await controller.open()
    const send = electronMocks.latestWebContents!.send as ReturnType<typeof vi.fn>
    const event = { type: 'node-state', runId: 'run-1' }

    listener?.({ event, userId: 7, ownerId: 99 })
    activeUserId = 9
    listener?.({ event, userId: 7, ownerId: 41 })
    listener?.({ event, userId: 9, ownerId: 41 })

    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith(canvasHostRunEventChannel, event)
  })

  it('delegates group, image and asset operations without returning API keys', async () => {
    const chatCredentials = {
      listGroups: vi.fn(async () => [{ name: '生图分组', description: '图片', ratio: 1 }]),
      prepareGroup: vi.fn(async (group: string) => ({ group, models: ['gpt-image-1'], keyCreated: true })),
      resolveCredential: vi.fn(),
    }
    const imageService = {
      generate: vi.fn(async () => [{ assetId: 'a'.repeat(43), localUrl: `xingmang-asset://image/${'a'.repeat(43)}` }]),
      edit: vi.fn(async () => [{ assetId: 'b'.repeat(43), localUrl: `xingmang-asset://image/${'b'.repeat(43)}` }]),
      cancel: vi.fn(() => ({ canceled: true, mayStillComplete: false })),
      cancelSender: vi.fn(() => 0),
    }
    const aiAssets = {
      copy: vi.fn(async () => undefined),
      saveAs: vi.fn(async () => true),
      contextMenu: vi.fn(async () => undefined),
      listOwned: vi.fn(async () => []),
      listOwnedPage: vi.fn(async () => ({ items: [], offset: 24, limit: 24, total: 25, hasMore: false })),
    }
    const mediaAssets = {
      listOwnedPage: vi.fn(async () => ({ items: [], offset: 24, limit: 24, total: 25, hasMore: false })),
      copy: vi.fn(async () => undefined), saveAs: vi.fn(async () => true), contextMenu: vi.fn(async () => undefined),
      rename: vi.fn(async (_userId: number, assetId: string, displayName: string) => ({ assetId, displayName })),
      updateMetadata: vi.fn(async (_userId: number, assetId: string, metadata: { favorite?: boolean; tags?: string[] }) => ({
        assetId, favorite: metadata.favorite ?? false, tags: metadata.tags ?? [],
      })),
      markUsed: vi.fn(async (_userId: number, assetId: string) => ({ assetId, lastUsedAt: '2026-08-19T00:00:00.000Z' })),
      setSource: vi.fn(),
    }
    const controller = createCanvasWindowController(controllerOptions({
      chatCredentials,
      imageService: imageService as never,
      aiAssets: aiAssets as never,
      mediaAssets: mediaAssets as never,
    }))
    await controller.open()

    const groups = await electronMocks.handlers.get(canvasHostListGroupsChannel)!(trustedEvent())
    const prepared = await electronMocks.handlers.get(canvasHostPrepareGroupChannel)!(trustedEvent(), '生图分组')
    const generated = await electronMocks.handlers.get(canvasHostGenerateImageChannel)!(trustedEvent(), {
      requestId: 'request-1', group: '生图分组', model: 'gpt-image-1', prompt: '星空',
    })
    const edited = await electronMocks.handlers.get(canvasHostEditImageChannel)!(trustedEvent(), {
      requestId: 'edit-1', group: '生图分组', model: 'gpt-image-1', prompt: '改成夜景',
      sourceAssetIds: ['a'.repeat(43)],
    })
    await electronMocks.handlers.get(canvasHostCopyAssetChannel)!(trustedEvent(), 'a'.repeat(43))
    await expect(electronMocks.handlers.get(canvasHostSaveAssetChannel)!(trustedEvent(), 'a'.repeat(43)))
      .resolves.toEqual({ saved: true })
    await expect(electronMocks.handlers.get(canvasHostListAssetsChannel)!(trustedEvent(), {
      offset: 24, limit: 24, mediaType: 'image', search: '产品',
    })).resolves.toMatchObject({ offset: 24, total: 25 })
    await expect(electronMocks.handlers.get(canvasHostRenameAssetChannel)!(trustedEvent(), {
      assetId: 'a'.repeat(43), displayName: ' 产品主视觉 ',
    })).resolves.toEqual({ assetId: 'a'.repeat(43), displayName: '产品主视觉' })
    await expect(electronMocks.handlers.get(canvasHostUpdateAssetMetadataChannel)!(trustedEvent(), {
      assetId: 'a'.repeat(43), favorite: true, tags: [' 产品 '],
    })).resolves.toEqual({ assetId: 'a'.repeat(43), favorite: true, tags: ['产品'] })
    await expect(electronMocks.handlers.get(canvasHostMarkAssetUsedChannel)!(trustedEvent(), 'a'.repeat(43)))
      .resolves.toEqual({ assetId: 'a'.repeat(43), lastUsedAt: '2026-08-19T00:00:00.000Z' })

    expect(JSON.stringify({ groups, prepared, generated, edited })).not.toContain('apiKey')
    expect(imageService.generate).toHaveBeenCalledWith(41, expect.objectContaining({ requestId: 'request-1', expectedUserId: 7 }))
    expect(imageService.edit).toHaveBeenCalledWith(41, {
      requestId: 'edit-1', group: '生图分组', model: 'gpt-image-1', prompt: '改成夜景',
      sourceAssetIds: ['a'.repeat(43)], expectedUserId: 7,
    })
    expect(mediaAssets.copy).toHaveBeenCalledWith(7, 'a'.repeat(43), expect.any(Function))
    expect(mediaAssets.listOwnedPage).toHaveBeenCalledWith(7, { offset: 24, limit: 24, mediaType: 'image', search: '产品' })
    expect(mediaAssets.rename).toHaveBeenCalledWith(7, 'a'.repeat(43), '产品主视觉')
    expect(mediaAssets.updateMetadata).toHaveBeenCalledWith(7, 'a'.repeat(43), { favorite: true, tags: ['产品'] })
    expect(mediaAssets.markUsed).toHaveBeenCalledWith(7, 'a'.repeat(43))
  })

  it('rejects group reads and preparation that finish after an account switch', async () => {
    let userId = 7
    let releaseGroups!: (value: Array<{ name: string; description: string; ratio: number }>) => void
    let releasePrepared!: (value: { group: string; models: string[]; keyCreated: boolean }) => void
    const listGroups = vi.fn(() => new Promise<Array<{ name: string; description: string; ratio: number }>>((resolve) => { releaseGroups = resolve }))
    const prepareGroup = vi.fn(() => new Promise<{ group: string; models: string[]; keyCreated: boolean }>((resolve) => { releasePrepared = resolve }))
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId } })) } as never,
      chatCredentials: { listGroups, prepareGroup, resolveCredential: vi.fn() },
    }))
    await controller.open()
    controller.setAccountUser(7)

    const groupsPending = electronMocks.handlers.get(canvasHostListGroupsChannel)!(trustedEvent())
    await vi.waitFor(() => expect(listGroups).toHaveBeenCalledTimes(1))
    userId = 9
    controller.setAccountUser(9)
    releaseGroups([{ name: '旧账号分组', description: '', ratio: 1 }])
    await expect(groupsPending).rejects.toThrow('账号已切换')

    userId = 7
    controller.setAccountUser(7)
    const preparedPending = electronMocks.handlers.get(canvasHostPrepareGroupChannel)!(trustedEvent(), '旧账号分组')
    await vi.waitFor(() => expect(prepareGroup).toHaveBeenCalledTimes(1))
    userId = 9
    controller.setAccountUser(9)
    releasePrepared({ group: '旧账号分组', models: ['gpt-image-2'], keyCreated: false })
    await expect(preparedPending).rejects.toThrow('账号已切换')
  })

  it('holds every asset channel to the same identifier shape', async () => {
    // copy, save and the context menu used to accept any string up to 64
    // characters while the rest demanded the 43 character asset id. The stores
    // caught the difference, but two validation strengths for one identifier is
    // how a gap eventually gets through.
    const mediaAssets = {
      copy: vi.fn(async () => undefined),
      saveAs: vi.fn(async () => true),
      contextMenu: vi.fn(async () => undefined),
      markUsed: vi.fn(async () => ({ assetId: 'a', lastUsedAt: '2026-08-19T00:00:00.000Z' })),
      softDelete: vi.fn(async () => ({ assetId: 'a', deletedAt: '2026-08-19T00:00:00.000Z' })),
      restore: vi.fn(async () => ({ assetId: 'a' })),
      readOwnedDetail: vi.fn(async () => ({ assetId: 'a' })),
    }
    const controller = createCanvasWindowController(controllerOptions({ mediaAssets: mediaAssets as never }))
    await controller.open()

    for (const channel of [
      canvasHostGetAssetDetailChannel,
      canvasHostCopyAssetChannel,
      canvasHostSaveAssetChannel,
      canvasHostShowAssetMenuChannel,
      canvasHostMarkAssetUsedChannel,
      canvasHostDeleteAssetChannel,
      canvasHostRestoreAssetChannel,
    ]) {
      for (const rejected of ['../secrets', 'a'.repeat(44), 'a'.repeat(42), `${'a'.repeat(42)}/`, '']) {
        await expect(electronMocks.handlers.get(channel)!(trustedEvent(), rejected)).rejects.toThrow(/画布资产标识/)
      }
    }
    expect(mediaAssets.copy).not.toHaveBeenCalled()
    expect(mediaAssets.saveAs).not.toHaveBeenCalled()
    expect(mediaAssets.contextMenu).not.toHaveBeenCalled()
    expect(mediaAssets.markUsed).not.toHaveBeenCalled()
    expect(mediaAssets.softDelete).not.toHaveBeenCalled()
    expect(mediaAssets.restore).not.toHaveBeenCalled()
    expect(mediaAssets.readOwnedDetail).not.toHaveBeenCalled()
  })

  it('rejects a completed asset rename when the account changes in flight', async () => {
    let activeUserId = 7
    let release!: (value: { assetId: string; displayName: string }) => void
    const rename = vi.fn((_userId: number, assetId: string, displayName: string) => new Promise((resolve) => {
      release = resolve
    }))
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId: activeUserId } })) } as never,
      mediaAssets: {
        listOwnedPage: vi.fn(), copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), rename,
      } as never,
    }))
    await controller.open()
    const pending = electronMocks.handlers.get(canvasHostRenameAssetChannel)!(trustedEvent(), {
      assetId: 'a'.repeat(43), displayName: '新名称',
    })
    await vi.waitFor(() => expect(rename).toHaveBeenCalled())
    activeUserId = 8
    release({ assetId: 'a'.repeat(43), displayName: '新名称' })
    await expect(pending).rejects.toThrow('账号已切换')
  })

  it('does not return a completed asset metadata mutation after the account changes', async () => {
    let activeUserId = 7
    let release!: (value: { assetId: string; favorite: boolean; tags: string[] }) => void
    const updateMetadata = vi.fn((_userId: number, assetId: string) => new Promise((resolve) => {
      release = resolve
    }))
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId: activeUserId } })) } as never,
      mediaAssets: {
        listOwnedPage: vi.fn(), copy: vi.fn(), saveAs: vi.fn(), contextMenu: vi.fn(), rename: vi.fn(),
        updateMetadata, markUsed: vi.fn(), setSource: vi.fn(),
      } as never,
    }))
    await controller.open()
    const pending = electronMocks.handlers.get(canvasHostUpdateAssetMetadataChannel)!(trustedEvent(), {
      assetId: 'a'.repeat(43), favorite: true,
    })
    await vi.waitFor(() => expect(updateMetadata).toHaveBeenCalled())
    activeUserId = 8
    release({ assetId: 'a'.repeat(43), favorite: true, tags: [] })
    await expect(pending).rejects.toThrow('账号已切换')
  })

  it('delegates video generation without exposing credentials and cancels through the shared request channel', async () => {
    const videoService = {
      generate: vi.fn(async () => ({
        assetId: 'v'.repeat(43), localUrl: `xingmang-asset://video/${'v'.repeat(43)}`,
        mimeType: 'video/mp4', fileName: 'video.mp4', taskId: 'video_123',
      })),
      cancel: vi.fn(() => ({ canceled: true, mayStillComplete: true })),
      cancelSender: vi.fn(() => 0), cancelUser: vi.fn(() => 0), resumeUser: vi.fn(async () => []),
      resumeVideoTask: vi.fn(),
    }
    const controller = createCanvasWindowController(controllerOptions({ videoService: videoService as never }))
    await controller.open()
    const result = await electronMocks.handlers.get(canvasHostGenerateVideoChannel)!(trustedEvent(), {
      requestId: 'video-1', group: '生图分组', model: 'grok-imagine-video', prompt: '海浪', seconds: '5',
    })
    const canceled = await electronMocks.handlers.get(canvasHostCancelRequestChannel)!(trustedEvent(), 'video-1')
    expect(result).toMatchObject({ taskId: 'video_123', mimeType: 'video/mp4' })
    expect(JSON.stringify(result)).not.toMatch(/apiKey|accessToken|refreshToken/)
    expect(videoService.generate).toHaveBeenCalledWith(41, expect.objectContaining({ expectedUserId: 7 }))
    expect(canceled).toEqual({ canceled: true, mayStillComplete: true })
  })

  it('resumes only one validated task id for the current account', async () => {
    const asset = {
      assetId: 'v'.repeat(43), localUrl: `xingmang-asset://video/${'v'.repeat(43)}`,
      mimeType: 'video/mp4', fileName: 'video.mp4', taskId: 'video_resume_1',
    }
    const videoService = {
      generate: vi.fn(), cancel: vi.fn(() => ({ canceled: false, mayStillComplete: false })),
      cancelSender: vi.fn(() => 0), cancelUser: vi.fn(() => 0), resumeUser: vi.fn(async () => []),
      resumeVideoTask: vi.fn(async () => asset),
    }
    const controller = createCanvasWindowController(controllerOptions({ videoService: videoService as never }))
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostResumeVideoTaskChannel)!

    await expect(handler(trustedEvent(), 'video_resume_1')).resolves.toEqual(asset)
    await expect(handler(trustedEvent(), { taskId: 'video_resume_1' })).rejects.toThrow('任务标识格式错误')
    expect(videoService.resumeVideoTask).toHaveBeenCalledTimes(1)
    expect(videoService.resumeVideoTask).toHaveBeenCalledWith(41, 7, 'video_resume_1')
    expect(videoService.generate).not.toHaveBeenCalled()
  })

  it('downloads a paid picture again from only a run and node id, for the current account', async () => {
    const recoverImageDownload = vi.fn(async () => ({ outcome: 'recovered' as const }))
    const controller = createCanvasWindowController(controllerOptions({
      canvasRuns: { ...controllerOptions().canvasRuns, recoverImageDownload } as never,
    }))
    await controller.open()
    const handler = electronMocks.handlers.get(canvasHostRetryImageDownloadChannel)!

    await expect(handler(trustedEvent(), { runId: 'run-1', nodeId: 'node-1' })).resolves.toEqual({ outcome: 'recovered' })
    expect(recoverImageDownload).toHaveBeenCalledWith({ userId: 7, ownerId: 41, runId: 'run-1', nodeId: 'node-1' })
    // The link, the request id and the project are the main process's own: the
    // canvas cannot hand any of them in.
    await expect(handler(trustedEvent(), { runId: 'run-1', nodeId: 'node-1', url: 'https://download.example/a.png' })).rejects.toThrow('重新下载请求包含未知字段')
    await expect(handler(trustedEvent(), { runId: 'run-1', nodeId: 'node-1', projectId: 'other' })).rejects.toThrow('重新下载请求包含未知字段')
    await expect(handler(trustedEvent(), 'run-1')).rejects.toThrow('重新下载请求格式错误')
    expect(recoverImageDownload).toHaveBeenCalledTimes(1)
  })

  it('says the account changed and offers no second try when the account switches during the download', async () => {
    let activeUserId = 7
    const recoverImageDownload = vi.fn(async () => {
      activeUserId = 8
      return { outcome: 'recovered' as const }
    })
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId: activeUserId } })) } as never,
      canvasRuns: { ...controllerOptions().canvasRuns, recoverImageDownload } as never,
    }))
    await controller.open()

    await expect(electronMocks.handlers.get(canvasHostRetryImageDownloadChannel)!(trustedEvent(), { runId: 'run-1', nodeId: 'node-1' })).resolves.toEqual({
      outcome: 'failed', message: '登录账号已变化，无法重新下载该图片', retryable: false,
    })
    expect(recoverImageDownload).toHaveBeenCalledWith(expect.objectContaining({ userId: 7 }))
  })

  it('does not return a resumed video asset after the active account changes', async () => {
    let activeUserId = 7
    let release!: (value: unknown) => void
    const resumeVideoTask = vi.fn(() => new Promise((resolve) => { release = resolve }))
    const controller = createCanvasWindowController(controllerOptions({
      accountService: {
        getSessionState: vi.fn(() => ({ authenticated: true, account: { userId: activeUserId } })),
      } as never,
      videoService: {
        generate: vi.fn(), cancel: vi.fn(() => ({ canceled: false, mayStillComplete: false })),
        cancelSender: vi.fn(() => 0), cancelUser: vi.fn(() => 0), resumeUser: vi.fn(async () => []),
        resumeVideoTask,
      } as never,
    }))
    await controller.open()
    const pending = electronMocks.handlers.get(canvasHostResumeVideoTaskChannel)!(trustedEvent(), 'video_resume_1')
    await vi.waitFor(() => expect(resumeVideoTask).toHaveBeenCalledWith(41, 7, 'video_resume_1'))
    activeUserId = 8
    release({
      assetId: 'v'.repeat(43), localUrl: `xingmang-asset://video/${'v'.repeat(43)}`,
      mimeType: 'video/mp4', fileName: 'video.mp4', taskId: 'video_resume_1',
    })
    await expect(pending).rejects.toThrow('账号已切换')
  })

  it('scopes prompt preset CRUD to the current account and returns no credentials', async () => {
    const promptPresets = {
      list: vi.fn(async () => [{ id: 'preset-id-0000000000000001', name: '商品', prompt: '棚拍', tags: [], createdAt: '2026-08-13T00:00:00.000Z', updatedAt: '2026-08-13T00:00:00.000Z', provenance: 'user-created' }]),
      create: vi.fn(async (_userId: number, input: unknown) => ({ id: 'preset-id-0000000000000002', ...(input as object), tags: [], createdAt: '2026-08-13T00:00:00.000Z', updatedAt: '2026-08-13T00:00:00.000Z', provenance: 'user-created' })),
      update: vi.fn(async (_userId: number, input: unknown) => ({ ...(input as object), prompt: '更新', tags: [], createdAt: '2026-08-13T00:00:00.000Z', updatedAt: '2026-08-13T00:01:00.000Z', provenance: 'user-created' })),
      delete: vi.fn(async () => true),
    }
    const controller = createCanvasWindowController(controllerOptions({ promptPresets: promptPresets as never }))
    await controller.open()

    const listed = await electronMocks.handlers.get(canvasHostListPromptPresetsChannel)!(trustedEvent())
    const created = await electronMocks.handlers.get(canvasHostCreatePromptPresetChannel)!(trustedEvent(), { name: '商品', prompt: '棚拍' })
    const updated = await electronMocks.handlers.get(canvasHostUpdatePromptPresetChannel)!(trustedEvent(), { id: 'preset-id-0000000000000002', prompt: '更新' })
    const deleted = await electronMocks.handlers.get(canvasHostDeletePromptPresetChannel)!(trustedEvent(), 'preset-id-0000000000000002')

    expect(promptPresets.list).toHaveBeenCalledWith(7)
    expect(promptPresets.create).toHaveBeenCalledWith(7, { name: '商品', prompt: '棚拍' })
    expect(promptPresets.update).toHaveBeenCalledWith(7, { id: 'preset-id-0000000000000002', prompt: '更新' })
    expect(promptPresets.delete).toHaveBeenCalledWith(7, 'preset-id-0000000000000002')
    expect(deleted).toBe(true)
    expect(JSON.stringify({ listed, created, updated })).not.toMatch(/apiKey|accessToken|refreshToken/)
  })

  it('rejects a prompt preset mutation if the account changes before it completes', async () => {
    let activeUserId = 7
    let release!: (value: unknown) => void
    const create = vi.fn(() => new Promise((resolve) => { release = resolve }))
    const controller = createCanvasWindowController(controllerOptions({
      accountService: { getSessionState: vi.fn(() => ({ authenticated: true, account: { userId: activeUserId } })) } as never,
      promptPresets: { list: vi.fn(), create, update: vi.fn(), delete: vi.fn() } as never,
    }))
    await controller.open()
    const pending = electronMocks.handlers.get(canvasHostCreatePromptPresetChannel)!(trustedEvent(), { name: '预设', prompt: '内容' })
    await vi.waitFor(() => expect(create).toHaveBeenCalled())
    activeUserId = 8
    release({ id: 'preset-id-0000000000000001' })
    await expect(pending).rejects.toThrow('账号已切换')
  })

  it('dispose() removes every handle channel', () => {
    const controller = createCanvasWindowController(controllerOptions())

    controller.dispose()

    for (const channel of Object.values({
      canvasHostSaveFileChannel, canvasHostPickFileChannel, canvasHostNotifyChannel,
      canvasHostListGroupsChannel, canvasHostPrepareGroupChannel,
      canvasHostGenerateImageChannel, canvasHostCancelRequestChannel, canvasHostCopyAssetChannel,
      canvasHostGenerateVideoChannel,
      canvasHostResumeVideoTaskChannel,
      canvasHostEditImageChannel,
      canvasHostCreatePromptPresetChannel, canvasHostDeletePromptPresetChannel,
      canvasHostSaveAssetChannel, canvasHostShowAssetMenuChannel, canvasHostListAssetsChannel,
      canvasHostRenameAssetChannel,
      canvasHostUpdateAssetMetadataChannel, canvasHostMarkAssetUsedChannel,
      canvasHostDeleteAssetChannel, canvasHostRestoreAssetChannel, canvasHostPurgeAssetChannel,
      canvasHostStartRunChannel, canvasHostCancelRunChannel, canvasHostListRunsChannel,
      canvasHostExportProjectChannel, canvasHostPreviewProjectChannel, canvasHostImportProjectChannel,
      canvasHostListPromptPresetsChannel, canvasHostUpdatePromptPresetChannel,
    })) {
      expect(electronMocks.removeHandler).toHaveBeenCalledWith(channel)
    }
  })
})

function canvasWindowListener(name: string): (...args: unknown[]) => void {
  const on = electronMocks.latestBrowserWindow!.on as ReturnType<typeof vi.fn>
  return on.mock.calls.find(([event]) => event === name)![1]
}

function canvasRendererGone(details: { reason: string; exitCode: number }): void {
  const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
  on.mock.calls.find(([event]) => event === 'render-process-gone')![1]({}, details)
}

describe('a canvas that stops responding', () => {
  it('asks with the main window wording, with the canvas as its subject', async () => {
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
    const runtimeLog = { log: vi.fn(), exception: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ runtimeLog: runtimeLog as never }))
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    canvasWindowListener('unresponsive')()

    await vi.waitFor(() => expect(runtimeLog.log).toHaveBeenCalledWith('info', 'canvas', 'window.unresponsive.wait', '用户选择继续等待画布'))
    expect(electronMocks.showMessageBox).toHaveBeenCalledOnce()
    expect(electronMocks.showMessageBox).toHaveBeenCalledWith(window, {
      type: 'warning',
      title: '界面无响应',
      message: '无限画布暂时无响应。',
      detail: '可稍候片刻，画布通常会自动恢复。重新加载仅会重启画布，正在进行的安装、下载和已保存的设置均不受影响，但画布上尚未保存的改动将丢失。',
      buttons: ['继续等待', '重新加载'],
      defaultId: 0,
      cancelId: 0,
      signal: expect.any(AbortSignal),
    })
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'canvas', 'window.unresponsive', '画布窗口暂时无响应')
    expect(electronMocks.latestWebContents!.forcefullyCrashRenderer).not.toHaveBeenCalled()
    expect(window.loadURL).toHaveBeenCalledOnce()
  })

  it('shows one dialog however often Electron reports the same hang', async () => {
    let answer!: (value: { response: number; checkboxChecked: boolean }) => void
    electronMocks.showMessageBox.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve }))
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const unresponsive = canvasWindowListener('unresponsive')
    unresponsive()
    unresponsive()
    await vi.waitFor(() => expect(electronMocks.showMessageBox).toHaveBeenCalledOnce())
    unresponsive()
    await Promise.resolve()
    expect(electronMocks.showMessageBox).toHaveBeenCalledOnce()
    answer({ response: 0, checkboxChecked: false })
  })

  it('ends the stuck renderer and reloads the canvas home page in a fresh process, not as a crash', async () => {
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    const runtimeLog = { log: vi.fn(), exception: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ runtimeLog: runtimeLog as never }))
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    const loadURL = window.loadURL as ReturnType<typeof vi.fn>
    controller.setTheme('light')
    canvasWindowListener('unresponsive')()

    await vi.waitFor(() => expect(electronMocks.latestWebContents!.forcefullyCrashRenderer).toHaveBeenCalledOnce())
    // The load waits for the old process to be gone, so it cannot land in it.
    expect(loadURL).toHaveBeenCalledOnce()
    canvasRendererGone({ reason: 'killed', exitCode: 2 })

    expect(loadURL).toHaveBeenCalledTimes(2)
    const reloaded = new URL(loadURL.mock.calls[1]![0] as string)
    expect(reloaded.pathname).toBe('/')
    expect(reloaded.searchParams.get('theme')).toBe('light')
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'canvas', 'window.unresponsive.reload', '用户选择重新加载画布')
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'canvas', 'process.ended-for-reload', '已结束卡住的画布界面进程，重新加载', { reason: 'killed', exitCode: 2 })
    expect(runtimeLog.log).not.toHaveBeenCalledWith('error', 'canvas', 'process.gone', expect.anything(), expect.anything())
    expect(runtimeLog.log).not.toHaveBeenCalledWith('warn', 'canvas', 'process.gone.reload', expect.anything())

    // Only the user's reload was spent: two real crashes in the same minute still reload by themselves.
    canvasRendererGone({ reason: 'crashed', exitCode: 1 })
    canvasRendererGone({ reason: 'crashed', exitCode: 1 })
    expect(loadURL).toHaveBeenCalledTimes(4)
    expect(runtimeLog.log).not.toHaveBeenCalledWith('warn', 'canvas', 'process.gone.reload-limit', expect.anything())
  })

  it('gives up a pending close confirmation when the stuck renderer is ended', async () => {
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const closing = controller.requestClose()
    canvasWindowListener('unresponsive')()
    await vi.waitFor(() => expect(electronMocks.latestWebContents!.forcefullyCrashRenderer).toHaveBeenCalledOnce())
    canvasRendererGone({ reason: 'killed', exitCode: 2 })
    expect(await closing).toBe(false)
    expect(electronMocks.latestBrowserWindow!.loadURL).toHaveBeenCalledTimes(2)
  })

  it('only reloads, without ending the process, when another page shares the renderer', async () => {
    electronMocks.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const contents = electronMocks.latestWebContents!
    electronMocks.allWebContents = [contents, { isDestroyed: () => false, getOSProcessId: () => 4242 }]
    canvasWindowListener('unresponsive')()

    await vi.waitFor(() => expect(electronMocks.latestBrowserWindow!.loadURL).toHaveBeenCalledTimes(2))
    expect(contents.forcefullyCrashRenderer).not.toHaveBeenCalled()
  })

  it('takes the dialog away when the canvas recovers or closes, and never reloads for it', async () => {
    const signals: AbortSignal[] = []
    electronMocks.showMessageBox.mockImplementation((...args: unknown[]) => {
      const signal = (args[1] as { signal: AbortSignal }).signal
      signals.push(signal)
      // Electron settles an aborted box as if cancelled; answering 重新加载 proves that is ignored.
      return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ response: 1, checkboxChecked: false })))
    })
    const runtimeLog = { log: vi.fn(), exception: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ runtimeLog: runtimeLog as never }))
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    canvasWindowListener('unresponsive')()
    await vi.waitFor(() => expect(signals).toHaveLength(1))
    canvasWindowListener('responsive')()
    await vi.waitFor(() => expect(runtimeLog.log).toHaveBeenCalledWith('info', 'canvas', 'window.unresponsive.dismissed', '画布已恢复，提示自动关闭'))
    expect(signals[0]!.aborted).toBe(true)

    canvasWindowListener('unresponsive')()
    await vi.waitFor(() => expect(signals).toHaveLength(2))
    ;(window.destroy as () => void)()
    expect(signals[1]!.aborted).toBe(true)
    await vi.waitFor(() => expect(runtimeLog.log.mock.calls.filter(([, , event]) => event === 'window.unresponsive.dismissed')).toHaveLength(2))
    expect(electronMocks.latestWebContents!.forcefullyCrashRenderer).not.toHaveBeenCalled()
    expect(window.loadURL).toHaveBeenCalledOnce()
  })

  it('does not ask once the app is shutting the canvas down', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const unresponsive = canvasWindowListener('unresponsive')
    controller.dispose()
    unresponsive()
    await Promise.resolve()
    expect(electronMocks.showMessageBox).not.toHaveBeenCalled()
  })
})

describe('canvasRendererAnswers', () => {
  it('answers true when the page runs the script, even with an error, and false when it never settles', async () => {
    expect(await canvasRendererAnswers({ executeJavaScript: vi.fn(async () => 1) }, 50)).toBe(true)
    expect(await canvasRendererAnswers({ executeJavaScript: vi.fn(async () => { throw new Error('blocked') }) }, 50)).toBe(true)
    expect(await canvasRendererAnswers({ executeJavaScript: vi.fn(() => new Promise<never>(() => undefined)) }, 50)).toBe(false)
    expect(await canvasRendererAnswers({ executeJavaScript: vi.fn(() => { throw new Error('destroyed') }) }, 50)).toBe(true)
  })
})

describe('canvas close confirmation', () => {
  function latestRequestId(): string {
    const send = electronMocks.latestWebContents!.send as ReturnType<typeof vi.fn>
    return [...send.mock.calls].reverse().find(([channel]) => channel === canvasHostChannels.closeRequested)![1].requestId
  }

  it('resolves an unopened canvas without asking a renderer', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    expect(await controller.requestClose()).toBe(true)
  })

  it('fails open when the canvas closes before the React close guard is ready', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
    on.mock.calls.find(([event]) => event === 'did-start-loading')![1]()

    expect(await controller.requestClose()).toBe(true)
    expect(window.destroy).toHaveBeenCalledOnce()
  })

  it('shares repeated close requests and waits for the current renderer acknowledgement', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const first = controller.requestClose()
    expect(controller.requestClose()).toBe(first)
    expect(electronMocks.latestBrowserWindow!.close).not.toHaveBeenCalled()
    const handler = electronMocks.handlers.get(canvasHostChannels.finishClose)!
    expect(handler(trustedEvent(), latestRequestId(), true)).toBe(true)
    expect(await first).toBe(true)
    expect(electronMocks.latestBrowserWindow!.close).toHaveBeenCalledOnce()
  })

  it('retains the same window when the renderer cancels or reports a save failure', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const closing = controller.requestClose()
    const requestId = latestRequestId()
    electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), requestId, false)
    expect(await closing).toBe(false)
    expect(electronMocks.latestBrowserWindow!.close).not.toHaveBeenCalled()
    expect(electronMocks.latestWebContents!.send).toHaveBeenCalledWith(canvasHostChannels.closeCancelled, { requestId })
  })

  it('does not resolve success until the native window actually emits closed', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    ;(window.close as ReturnType<typeof vi.fn>).mockImplementation(() => {})
    const closing = controller.requestClose()
    let resolved = false
    void closing.then(() => { resolved = true })
    electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), latestRequestId(), true)
    await Promise.resolve()
    expect(resolved).toBe(false)
    const on = window.on as ReturnType<typeof vi.fn>
    on.mock.calls.find(([event]) => event === 'closed')![1]()
    expect(await closing).toBe(true)
  })

  it('routes the native X button through confirmation instead of destroying the renderer', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    ;(window.close as () => void)()
    expect((window.isDestroyed as () => boolean)()).toBe(false)
    const closing = controller.requestClose()
    electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), latestRequestId(), true)
    expect(await closing).toBe(true)
    expect((window.isDestroyed as () => boolean)()).toBe(true)
  })

  it('fails closed on timeout and rejects expired acknowledgements during a newer request', async () => {
    vi.useFakeTimers()
    try {
      const controller = createCanvasWindowController(controllerOptions({ closeRequestTimeoutMs: 100 }))
      await controller.open()
      const first = controller.requestClose()
      const expiredId = latestRequestId()
      await vi.advanceTimersByTimeAsync(100)
      expect(await first).toBe(false)
      const next = controller.requestClose()
      const nextId = latestRequestId()
      expect(nextId).not.toBe(expiredId)
      const handler = electronMocks.handlers.get(canvasHostChannels.finishClose)!
      expect(handler(trustedEvent(), expiredId, true)).toBe(false)
      expect(electronMocks.latestBrowserWindow!.close).not.toHaveBeenCalled()
      handler(trustedEvent(), nextId, false)
      expect(await next).toBe(false)
    } finally { vi.useRealTimers() }
  })

  it('rejects another window and permits task cancellation only for the active close nonce', async () => {
    const options = controllerOptions()
    const controller = createCanvasWindowController(options)
    await controller.open()
    const closing = controller.requestClose()
    const requestId = latestRequestId()
    const finish = electronMocks.handlers.get(canvasHostChannels.finishClose)!
    const cancelTasks = electronMocks.handlers.get(canvasHostChannels.cancelCloseTasks)!
    expect(() => finish(foreignEvent(), requestId, true)).toThrow('非画布页面')
    expect(() => cancelTasks(foreignEvent(), requestId)).toThrow('非画布页面')
    expect(cancelTasks(trustedEvent(), 'expired')).toBe(false)
    expect(options.canvasRuns.cancelOwner).not.toHaveBeenCalled()
    expect(cancelTasks(trustedEvent(), requestId)).toBe(true)
    expect(options.canvasRuns.cancelOwner).toHaveBeenCalledExactlyOnceWith(41)
    expect(options.imageService.cancelSender).toHaveBeenCalledExactlyOnceWith(41)
    expect(options.videoService.cancelSender).toHaveBeenCalledExactlyOnceWith(41)
    finish(trustedEvent(), requestId, false)
    expect(await closing).toBe(false)
    expect(cancelTasks(trustedEvent(), requestId)).toBe(false)
  })

  it('gives up on a pending close at once when asked, and does nothing when no close is pending', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    controller.cancelPendingClose()
    await controller.open()
    controller.cancelPendingClose()
    expect(electronMocks.latestWebContents!.send).not.toHaveBeenCalledWith(canvasHostChannels.closeCancelled, expect.anything())

    const closing = controller.requestClose()
    const requestId = latestRequestId()
    controller.cancelPendingClose('星芒账号正在切换，已取消画布关闭确认')
    expect(await closing).toBe(false)
    expect(electronMocks.latestWebContents!.send).toHaveBeenCalledWith(canvasHostChannels.closeCancelled, { requestId })
    expect(electronMocks.latestBrowserWindow!.close).not.toHaveBeenCalled()
    // The canvas page answering afterwards finds nothing to confirm.
    expect(electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), requestId, true)).toBe(false)
    expect(electronMocks.latestBrowserWindow!.close).not.toHaveBeenCalled()
  })

  it('destroys a canvas page that does not answer when the app quits, instead of waiting out the close handshake', async () => {
    vi.useFakeTimers()
    try {
      const runtimeLog = { log: vi.fn(), exception: vi.fn() }
      const controller = createCanvasWindowController(controllerOptions({ runtimeLog: runtimeLog as never }))
      await controller.open()
      const window = electronMocks.latestBrowserWindow!
      // A page stuck in a loop never settles the script it is asked to run.
      ;(electronMocks.latestWebContents!.executeJavaScript as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise(() => undefined))
      let result: boolean | undefined
      void controller.requestCloseForQuit().then((value) => { result = value })
      await vi.advanceTimersByTimeAsync(3_999)
      expect(result).toBeUndefined()
      await vi.advanceTimersByTimeAsync(1)
      expect(result).toBe(true)
      expect(window.destroy).toHaveBeenCalledOnce()
      expect(electronMocks.latestWebContents!.send).not.toHaveBeenCalledWith(canvasHostChannels.closeRequested, expect.anything())
      expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'canvas', 'close.unresponsive', '画布没响应，退出时直接关掉', { waitedMs: 4_000 })
    } finally { vi.useRealTimers() }
  })

  it('keeps the normal close handshake on quit when the canvas page answers, and waits for the user there', async () => {
    vi.useFakeTimers()
    try {
      const controller = createCanvasWindowController(controllerOptions())
      await controller.open()
      const window = electronMocks.latestBrowserWindow!
      let result: boolean | undefined
      void controller.requestCloseForQuit().then((value) => { result = value })
      await vi.advanceTimersByTimeAsync(0)
      const requestId = latestRequestId()
      // The page is showing its running-tasks dialog: no answer yet, and the quit check is long over.
      await vi.advanceTimersByTimeAsync(10_000)
      expect(result).toBeUndefined()
      expect(window.destroy).not.toHaveBeenCalled()
      electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), requestId, false)
      await vi.advanceTimersByTimeAsync(0)
      expect(result).toBe(false)
      expect(window.destroy).not.toHaveBeenCalled()
    } finally { vi.useRealTimers() }
  })

  it('treats a page that answers the quit check with an error as alive', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    ;(electronMocks.latestWebContents!.executeJavaScript as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('Script failed to execute'))
    const closing = controller.requestCloseForQuit()
    await vi.waitFor(() => expect(electronMocks.latestWebContents!.send).toHaveBeenCalledWith(canvasHostChannels.closeRequested, expect.anything()))
    electronMocks.handlers.get(canvasHostChannels.finishClose)!(trustedEvent(), latestRequestId(), true)
    expect(await closing).toBe(true)
    expect(electronMocks.latestBrowserWindow!.destroy).not.toHaveBeenCalled()
  })

  it('opens the canvas again after an update installer it stood aside for never started', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const firstWindow = electronMocks.latestBrowserWindow!

    controller.suspendForQuit()
    expect(firstWindow.destroy).toHaveBeenCalledOnce()
    // The host stays registered: the installer may still fail to start and leave the app running.
    expect(electronMocks.removeHandler).not.toHaveBeenCalled()
    await expect(controller.open()).rejects.toThrow('画布宿主已关闭')
    await expect(controller.openAssetLibrary()).rejects.toThrow('画布宿主已关闭')
    expect(electronMocks.browserWindowOptions).toHaveLength(1)

    controller.resumeAfterAbortedQuit()
    await controller.open()
    expect(electronMocks.browserWindowOptions).toHaveLength(2)
    expect(electronMocks.latestBrowserWindow).not.toBe(firstWindow)
    expect(electronMocks.handlers.has(canvasHostChannels.finishClose)).toBe(true)
    controller.dispose()
  })

  it('does not bring back a canvas whose close was pending when it stands aside for an update installer', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    const closing = controller.requestClose()
    const shown = (window.show as ReturnType<typeof vi.fn>).mock.calls.length

    controller.suspendForQuit()

    expect(await closing).toBe(false)
    expect(window.show).toHaveBeenCalledTimes(shown)
    expect(electronMocks.latestWebContents!.send).not.toHaveBeenCalledWith(canvasHostChannels.closeCancelled, expect.anything())
    expect(window.destroy).toHaveBeenCalledOnce()
  })

  it('lets a canvas window that finished opening after it stood aside close with the installer quit', async () => {
    let answerSandbox!: () => void
    const controller = createCanvasWindowController(controllerOptions({
      inspectRendererSandbox: () => new Promise((resolve) => { answerSandbox = () => resolve({ kind: 'sandboxed' }) }),
    }))
    const opening = controller.open()
    controller.suspendForQuit()
    answerSandbox()
    await opening
    const window = electronMocks.latestBrowserWindow!

    ;(window.close as () => void)()

    expect((window.isDestroyed as () => boolean)()).toBe(true)
    expect(electronMocks.latestWebContents!.send).not.toHaveBeenCalledWith(canvasHostChannels.closeRequested, expect.anything())
  })

  it('stays disposed when an aborted update quit follows the final shutdown', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    controller.dispose()
    controller.suspendForQuit()
    controller.resumeAfterAbortedQuit()
    await expect(controller.open()).rejects.toThrow('画布宿主已关闭')
    expect(electronMocks.browserWindowOptions).toEqual([])
  })

  it('does not run the quit check when no canvas is open or its renderer is already gone', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    expect(await controller.requestCloseForQuit()).toBe(true)
    await controller.open()
    const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
    on.mock.calls.find(([event]) => event === 'render-process-gone')![1]({}, { reason: 'crashed', exitCode: 1 })
    expect(await controller.requestCloseForQuit()).toBe(true)
    expect(electronMocks.latestWebContents!.executeJavaScript).not.toHaveBeenCalled()
    expect(electronMocks.latestBrowserWindow!.destroy).toHaveBeenCalledOnce()
  })

  it('invalidates the pending handshake when the renderer crashes', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const closing = controller.requestClose()
    const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
    on.mock.calls.find(([event]) => event === 'render-process-gone')![1]({}, { reason: 'crashed', exitCode: 1 })
    expect(await closing).toBe(false)
    expect(electronMocks.latestBrowserWindow!.close).not.toHaveBeenCalled()
  })

  it('reloads a crashed canvas from an entry URL with the current appearance', async () => {
    const runtimeLog = { log: vi.fn(), exception: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ runtimeLog: runtimeLog as never }))
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    const loadURL = window.loadURL as ReturnType<typeof vi.fn>
    expect(new URL(loadURL.mock.calls[0]![0] as string).searchParams.get('theme')).toBe('dark')
    controller.setTheme('light')
    const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
    on.mock.calls.find(([event]) => event === 'render-process-gone')![1]({}, { reason: 'crashed', exitCode: 1 })

    expect(loadURL).toHaveBeenCalledTimes(2)
    const reloaded = new URL(loadURL.mock.calls[1]![0] as string)
    expect(reloaded.pathname).toBe('/')
    expect(reloaded.searchParams.get('theme')).toBe('light')
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'canvas', 'process.gone.reload', '画布界面进程退出后自动重新加载')
  })

  it('stops reloading a canvas that keeps crashing and reloads it when the user opens it again', async () => {
    const runtimeLog = { log: vi.fn(), exception: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ runtimeLog: runtimeLog as never }))
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    const webContents = electronMocks.latestWebContents!
    const loadURL = window.loadURL as ReturnType<typeof vi.fn>
    const gone = (webContents.on as ReturnType<typeof vi.fn>).mock.calls.find(([event]) => event === 'render-process-gone')![1]
    gone({}, { reason: 'crashed', exitCode: 1 })
    gone({}, { reason: 'crashed', exitCode: 1 })
    gone({}, { reason: 'crashed', exitCode: 1 })
    expect(loadURL).toHaveBeenCalledTimes(3)
    expect(runtimeLog.log).toHaveBeenCalledWith('warn', 'canvas', 'process.gone.reload-limit', '画布界面接连退出，不再自动重新加载')

    ;(webContents.isCrashed as ReturnType<typeof vi.fn>).mockReturnValue(true)
    await controller.open()
    expect(loadURL).toHaveBeenCalledTimes(4)
    expect(window.focus).toHaveBeenCalled()
    expect(runtimeLog.log).toHaveBeenCalledWith('info', 'canvas', 'process.gone.reopen-reload', '重新打开画布时重新加载界面')
  })

  it('only focuses a healthy canvas when it is opened again', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    await controller.open()
    expect(electronMocks.latestBrowserWindow!.loadURL).toHaveBeenCalledOnce()
    expect(electronMocks.latestBrowserWindow!.focus).toHaveBeenCalledOnce()
  })

  it('does not bring back a canvas whose renderer exits during app shutdown', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    const gone = (electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>).mock.calls.find(([event]) => event === 'render-process-gone')![1]
    controller.dispose()
    gone({}, { reason: 'killed', exitCode: 1 })
    expect(window.loadURL).toHaveBeenCalledOnce()
  })

  it('records a preload failure and invalidates an in-flight close handshake', async () => {
    const runtimeLog = { log: vi.fn(), exception: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ runtimeLog: runtimeLog as never }))
    await controller.open()
    const closing = controller.requestClose()
    const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
    on.mock.calls.find(([event]) => event === 'preload-error')![1]({}, '/tmp/canvas-preload.js', new Error('module not found'))
    expect(await closing).toBe(false)
    expect(runtimeLog.log).toHaveBeenCalledWith(
      'error',
      'canvas',
      'preload.failed',
      '画布宿主 preload 加载失败',
      expect.objectContaining({ preloadPath: '/tmp/canvas-preload.js', reason: 'module not found' }),
    )
  })

  it('allows the native close after a preload failure instead of trapping the window', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
    on.mock.calls.find(([event]) => event === 'preload-error')![1]({}, '/tmp/canvas-preload.js', new Error('module not found'))
    ;(window.close as () => void)()
    expect((window.isDestroyed as () => boolean)()).toBe(true)
    controller.dispose()
  })

  it('fails open when the app quit path requests a close after preload failure', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
    on.mock.calls.find(([event]) => event === 'preload-error')![1]({}, '/tmp/canvas-preload.js', new Error('module not found'))

    expect(await controller.requestClose()).toBe(true)
    expect(window.destroy).toHaveBeenCalledOnce()
  })

  it('fails open when the renderer process is gone before the app quit path', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
    on.mock.calls.find(([event]) => event === 'render-process-gone')![1]({}, { reason: 'crashed', exitCode: 1 })

    expect(await controller.requestClose()).toBe(true)
    expect(window.destroy).toHaveBeenCalledOnce()
  })

  it('marks a main-frame load failure as unavailable for later close requests', async () => {
    const controller = createCanvasWindowController(controllerOptions())
    await controller.open()
    const window = electronMocks.latestBrowserWindow!
    const on = electronMocks.latestWebContents!.on as ReturnType<typeof vi.fn>
    on.mock.calls.find(([event]) => event === 'did-fail-load')![1]({}, -105, 'NAME_NOT_RESOLVED', 'xingmang-canvas://app/', true)

    expect(await controller.requestClose()).toBe(true)
    expect(window.destroy).toHaveBeenCalledOnce()
  })

  it('detects a missing bridge after page load even when preload-error is not emitted', async () => {
    const runtimeLog = { log: vi.fn(), exception: vi.fn() }
    const controller = createCanvasWindowController(controllerOptions({ runtimeLog: runtimeLog as never }))
    await controller.open()
    const webContents = electronMocks.latestWebContents!
    ;(webContents.executeJavaScript as ReturnType<typeof vi.fn>).mockResolvedValueOnce(false)
    const on = webContents.on as ReturnType<typeof vi.fn>
    const finishLoad = on.mock.calls.find(([event]) => event === 'did-finish-load')![1] as () => void
    finishLoad()
    await Promise.resolve()
    expect(runtimeLog.log).toHaveBeenCalledWith(
      'error',
      'canvas',
      'preload.failed',
      '画布宿主 preload 加载失败',
      expect.objectContaining({ reason: '画布页面未发现宿主桥接' }),
    )
    controller.dispose()
  })

  it('sends only display preferences through initial URL and appearance events, never the stored skin', async () => {
    // The canvas follows the main window (#1103): an old stored skin such as mist no longer reaches it.
    const systemService = {
      readStoredConfig: vi.fn(() => ({ theme: 'dark', uiSkin: 'mist' })),
      revealApiKey: vi.fn(() => ''),
    } as unknown as SystemService
    const controller = createCanvasWindowController(controllerOptions({ systemService }))
    controller.setAppearance({ theme: 'light', uiSkin: 'mist', reducedMotion: true })
    await controller.open()
    expect(electronMocks.latestBrowserWindow!.loadURL).toHaveBeenCalledWith('xingmang-canvas://app/?theme=light&reducedMotion=1')
    expect(electronMocks.browserWindowOptions).toEqual([expect.objectContaining({ backgroundColor: canvasWindowLightBackgroundColor })])
    controller.setAppearance({ theme: 'dark', uiSkin: 'aurora' })
    expect(electronMocks.latestBrowserWindow!.setBackgroundColor).toHaveBeenLastCalledWith(canvasWindowBackgroundColor)
    expect(electronMocks.latestWebContents!.send).toHaveBeenCalledWith(canvasHostChannels.appearanceChanged, { theme: 'dark', reducedMotion: false })
  })

  it('opens with the stored dark theme without the stored skin', async () => {
    const systemService = {
      readStoredConfig: vi.fn(() => ({ theme: 'dark', uiSkin: 'mist' })),
      revealApiKey: vi.fn(() => ''),
    } as unknown as SystemService
    const controller = createCanvasWindowController(controllerOptions({ systemService }))
    await controller.open()
    expect(electronMocks.latestBrowserWindow!.loadURL).toHaveBeenCalledWith('xingmang-canvas://app/?theme=dark')
    expect(electronMocks.browserWindowOptions).toEqual([expect.objectContaining({ backgroundColor: canvasWindowBackgroundColor })])
  })


  it('refuses an old canvas copying its first shot even if it invokes export directly', async () => {
    const beginComposedWrite = vi.fn()
    const controller = createCanvasWindowController(controllerOptions({ videoAssets: { beginComposedWrite } as never }))
    await controller.open()
    try {
      expect(electronMocks.browserWindowOptions.at(-1)).not.toMatchObject({
        webPreferences: { additionalArguments: expect.arrayContaining(['--xm-canvas-timeline-v1']) },
      })
      await expect(electronMocks.handlers.get(canvasHostChannels.beginLocalExport)!(trustedEvent())).rejects.toThrow('分镜视频')
      expect(beginComposedWrite).not.toHaveBeenCalled()
    } finally {
      controller.dispose()
    }
  })

  it('invalidates pending reads and unfinished exports on a project round trip, including close', async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const abort = vi.fn(async () => undefined)
    const writeChunk = vi.fn()
    const finish = vi.fn()
    const options = controllerOptions({
      canvasDistRoot: timelineDistDirectory(),
      projects: { open: async (_userId: number, id: string) => ({ project: { id }, content: '{}' }) } as never,
      videoAssets: {
        readOwnedRange: vi.fn(async () => {
          await pending
          return { totalBytes: 1, asset: { mimeType: 'video/mp4' }, bytes: Buffer.from([1]) }
        }),
        beginComposedWrite: async () => ({ maximumBytes: 12, maximumChunkBytes: 4, writeChunk, finish, abort }),
      } as never,
    })
    const controller = createCanvasWindowController(options)
    await controller.open()
    const open = electronMocks.handlers.get(canvasHostOpenProjectChannel)!
    const begin = electronMocks.handlers.get(canvasHostChannels.beginLocalExport)!
    const event = trustedEvent()
    await open(event, 'first')
    const { sessionId } = await begin(event) as { sessionId: string }
    const read = electronMocks.handlers.get(canvasHostChannels.readMediaRange)!(event, {
      mediaType: 'video', assetId: 'Z'.repeat(43), start: 0, end: 1,
    })
    await vi.waitFor(() => expect(options.videoAssets!.readOwnedRange).toHaveBeenCalledOnce())
    await open(event, 'second')
    await open(event, 'first')
    release()
    await expect(read).rejects.toThrow(/切换|变化/)
    expect(abort).toHaveBeenCalledOnce()
    expect(controller.hasActiveLocalExports()).toBe(false)
    await expect(electronMocks.handlers.get(canvasHostChannels.writeLocalExportChunk)!(event, {
      sessionId, position: 0, bytes: new Uint8Array([1]),
    })).rejects.toThrow()
    await expect(electronMocks.handlers.get(canvasHostChannels.finishLocalExport)!(event, sessionId)).rejects.toThrow()
    expect(writeChunk).not.toHaveBeenCalled()
    expect(finish).not.toHaveBeenCalled()
    await begin(event)
    await electronMocks.handlers.get(canvasHostCloseProjectChannel)!(event, 'first')
    expect(abort).toHaveBeenCalledTimes(2)
    controller.dispose()
  })

  it('keeps the final commit busy and suppresses a late receipt after the owner changes', async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const finish = vi.fn(async () => {
      await pending
      return { assetId: 'A'.repeat(43), mimeType: 'video/mp4', localUrl: '', fileName: 'clip.mp4' }
    })
    const onAssetsChanged = vi.fn()
    const controller = createCanvasWindowController(controllerOptions({
      canvasDistRoot: timelineDistDirectory(),
      onAssetsChanged,
      videoAssets: { beginComposedWrite: async () => ({ maximumBytes: 100, maximumChunkBytes: 4, finish, abort: vi.fn() }) } as never,
    }))
    await controller.open()
    const event = trustedEvent()
    const { sessionId } = await electronMocks.handlers.get(canvasHostChannels.beginLocalExport)!(event) as { sessionId: string }
    const result = electronMocks.handlers.get(canvasHostChannels.finishLocalExport)!(event, sessionId)
    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce())
    const busy = controller.hasActiveLocalExports()
    controller.setAccountUser(13)
    release()
    await expect(result).rejects.toThrow(/切换|变化/)
    expect(busy).toBe(true)
    expect(controller.hasActiveLocalExports()).toBe(false)
    expect(onAssetsChanged).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('serves controlled streaming media range reads and chunked local exports, tracks active exports for G17, notifies main window, and aborts on account switch or close', async () => {
    const videoId = 'V'.repeat(43)
    const audioId = 'M'.repeat(43)
    const exportedId = 'E'.repeat(43)
    const onAssetsChanged = vi.fn()
    const writeChunk = vi.fn(async (position: number, bytes: Buffer) => ({ writtenBytes: bytes.byteLength, totalBytes: position + bytes.byteLength }))
    const finish = vi.fn(async () => ({
      assetId: exportedId,
      localUrl: `xingmang-asset://video/${exportedId}`,
      mimeType: 'video/mp4' as const,
      fileName: `xingmang-${exportedId}.mp4`,
      width: 1280,
      height: 720,
      durationSeconds: 4.5,
    }))
    const abort = vi.fn(async () => undefined)
    const videoAssets = {
      readOwnedRange: vi.fn(async () => ({ asset: { mimeType: 'video/mp4' as const }, totalBytes: 120, bytes: Buffer.from('mp4!') })),
      beginComposedWrite: vi.fn(async () => ({
        assetId: exportedId,
        maximumBytes: 512 * 1024 * 1024,
        maximumChunkBytes: 4 * 1024 * 1024,
        writeChunk,
        finish,
        abort,
      })),
    }
    const audioAssets = {
      readOwnedRange: vi.fn(async () => ({ asset: { mimeType: 'audio/mpeg' as const }, totalBytes: 64, bytes: Buffer.from('id3') })),
    }
    const controller = createCanvasWindowController(controllerOptions({
      canvasDistRoot: timelineDistDirectory(),
      videoAssets: videoAssets as never,
      audioAssets: audioAssets as never,
      onAssetsChanged,
    }))
    await controller.open()
    expect(electronMocks.browserWindowOptions.at(-1)).toMatchObject({
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, additionalArguments: ['--xm-canvas-timeline-v1'] },
    })

    const readMediaRange = electronMocks.handlers.get(canvasHostChannels.readMediaRange)!
    const beginLocalExport = electronMocks.handlers.get(canvasHostChannels.beginLocalExport)!
    const writeLocalExportChunk = electronMocks.handlers.get(canvasHostChannels.writeLocalExportChunk)!
    const finishLocalExport = electronMocks.handlers.get(canvasHostChannels.finishLocalExport)!
    const abortLocalExport = electronMocks.handlers.get(canvasHostChannels.abortLocalExport)!

    // Reject untrusted sender & malformed inputs.
    expect(() => readMediaRange(trustedEvent('https://evil.example/'), { mediaType: 'video', assetId: videoId })).toThrow('已拒绝来自非画布页面的操作请求')
    await expect(readMediaRange(trustedEvent(), { mediaType: 'image', assetId: videoId })).rejects.toThrow('画布媒体分片读取类型错误')

    // Range read works for both video and audio.
    await expect(readMediaRange(trustedEvent(), { mediaType: 'video', assetId: videoId, start: 0, end: 4 })).resolves.toMatchObject({ totalBytes: 120, mimeType: 'video/mp4' })
    await expect(readMediaRange(trustedEvent(), { mediaType: 'audio', assetId: audioId, start: 0, end: 3 })).resolves.toMatchObject({ totalBytes: 64, mimeType: 'audio/mpeg' })

    // Full local export lifecycle updates G17 busy indicator and notifies the main window.
    expect(controller.hasActiveLocalExports()).toBe(false)
    const started = await beginLocalExport(trustedEvent()) as { sessionId: string }
    expect(controller.hasActiveLocalExports()).toBe(true)
    await expect(writeLocalExportChunk(trustedEvent(), { sessionId: started.sessionId, position: 0, bytes: new Uint8Array([1, 2, 3, 4]) })).resolves.toEqual({ writtenBytes: 4, totalBytes: 4 })
    await expect(finishLocalExport(trustedEvent(), started.sessionId)).resolves.toMatchObject({
      assetId: exportedId,
      localUrl: `xingmang-asset://video/${exportedId}`,
      mimeType: 'video/mp4',
      taskId: `local-export:${started.sessionId}`,
      width: 1280,
      height: 720,
      durationSeconds: 4.5,
    })
    expect(controller.hasActiveLocalExports()).toBe(false)
    expect(onAssetsChanged).toHaveBeenCalledWith({ mediaType: 'video', reason: 'created', assetId: exportedId })

    // Enforces max 2 concurrent local exports and aborts cleanly on account change.
    const s1 = await beginLocalExport(trustedEvent()) as { sessionId: string }
    const s2 = await beginLocalExport(trustedEvent()) as { sessionId: string }
    await expect(beginLocalExport(trustedEvent())).rejects.toThrow('同时进行的画布导出任务过多')
    expect(controller.hasActiveLocalExports()).toBe(true)

    await expect(abortLocalExport(trustedEvent(), s1.sessionId)).resolves.toEqual({ aborted: true })
    await expect(abortLocalExport(trustedEvent(), s1.sessionId)).resolves.toEqual({ aborted: false })
    expect(controller.hasActiveLocalExports()).toBe(true)

    controller.setAccountUser(99)
    expect(controller.hasActiveLocalExports()).toBe(false)
    expect(abort).toHaveBeenCalledTimes(2)
    await expect(writeLocalExportChunk(trustedEvent(), { sessionId: s2.sessionId, position: 0, bytes: new Uint8Array([1]) })).rejects.toThrow('本次导出已结束，请重新导出')
    controller.dispose()
  })
})
