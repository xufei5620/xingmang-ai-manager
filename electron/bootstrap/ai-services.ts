// 按账号站点分开的 AI 工作区（#1070 第 5 步从 main.ts 的启动回调原样搬出）：聊天、画图、视频、画布运行、
// 作品存储和缩略图每个站点一份，第一次用到那个站点时才建，之后一直用这一份。main.ts 只把当前站点那份
// 用 createRealmServiceDispatch 包一层交出去。

import os from 'node:os'
import path from 'node:path'
import { app, type BrowserWindow, clipboard, ClipboardItem, dialog, Menu, nativeImage, safeStorage, shell } from 'electron'
import { AccountCredentialStore } from '../account-credential-store'
import { createAccountUsageTracker } from '../account-usage-tracker'
import { createActiveIdentityReader } from '../active-identity'
import type { AccountWorkGate } from '../account-work-gate'
import { createHarnessAccountStore } from '../harness-account-store'
import { createHarnessService } from '../harness-service'
import { createUnattendedRateLimiter } from '../automations/unattended-rate-limiter'
import { createCanvasFolders, createSessionCache } from '../canvas-projects/canvas-folder'
import { createCanvasLibrary } from '../canvas-projects/canvas-library'
import { createCanvasPictureSender } from '../canvas-projects/canvas-picture-sender'
import { createCanvasVideoSender } from '../canvas-projects/canvas-video-sender'
import { createGenerationDesk, type GenerationDesk } from '../generation-desk'
import { createRecoveryInbox, type RecoveryInbox } from '../recovery-inbox'
import { ownershipProbeRoot } from '../recovery-files'
import { createStoredClipProbe } from '../recovery-stored-clips'
import { resolveRelocatedPath } from '../relocated-folders'
import { isChatKeyName } from '../new-api-client'
import { createAiAssetChangeNotifier } from '../ai-asset-change-notifier'
import { AiAssetMetadataStore } from '../ai-asset-metadata-store'
import { createAiAssetProtocolHandler } from '../ai-asset-protocol'
import type { AssetPublicationWarning } from '../ai-asset-publication'
import { AiAssetStore } from '../ai-asset-store'
import { AiAudioAssetStore } from '../ai-audio-asset-store'
import { createChatAttachmentService, prepareImageReference, type ChatImageCodec } from '../ai-chat-attachments'
import { inspectPickedFile } from '../picked-file'
import { AI_CHAT_STREAM_LIMITS, createAiChatService } from '../ai-chat-service'
import { markImageChatGroups } from '../ai-chat-protocol'
import { buildImageDownloadHeldNotice, createAiImageService } from '../ai-image-service'
import { createAiMediaAssetService, type AiMediaAssetService } from '../ai-media-asset-service'
import { createAccountWorksTransfer } from '../data-transfer-works'
import { createCanvasProjectsMigration } from '../data-transfer-canvas'
import { resolveAiOutputRoot, type AiOutputPlacement } from '../ai-output-location'
import { AiUnsavedImageStash, unsavedImageLogEntry, type AiUnsavedImagePlace } from '../ai-unsaved-image-stash'
import { AiVideoAssetStore } from '../ai-video-asset-store'
import { createAiVideoService, type AiVideoAssetWriter } from '../ai-video-service'
import { AiVideoTaskStore } from '../ai-video-task-store'
import { assetThumbnailMaxEdge, assetThumbnailSize } from '../asset-thumbnail'
import { createAssetThumbnailService, type AssetThumbnailRenderer } from '../asset-thumbnail-service'
import { AssetThumbnailStore } from '../asset-thumbnail-store'
import { createCanvasNodeExecutors } from '../canvas-node-executors'
import { CanvasProjectAssetManager, createCanvasProjectAssetContext } from '../canvas-project-asset-manager'
import { CanvasProjectStore } from '../canvas-project-store'
import { CanvasPromptPresetStore } from '../canvas-prompt-preset-store'
import { createCanvasRunChargeChecker } from '../canvas-run-charges'
import { CanvasRunPreparationBroker, createCanvasFrameExtraction, createCanvasImageToolProcessing } from '../canvas-run-preparations'
import { createCanvasRunService } from '../canvas-run-service'
import { CanvasRunStore } from '../canvas-run-store'
import { readCanvasTextImages } from '../canvas-text-image-input'
import { createChatCredentialCoordinator } from '../chat-credential-coordinator'
import { ChatKeyStore } from '../chat-key-store'
import { readClipboardFilePaths, readClipboardPng, writeClipboardPng } from '../clipboard-image'
import type { AccountUsageChangedEvent, AiAssetsChangedEvent, AiChatStreamEvent } from '../ipc-contract'
import type { AccountGroupHints } from '../managed-cli-groups'
import { ManagedCliKeyStore } from '../managed-cli-key-store'
import type { RealmAccountService, RealmAccountSiteId } from '../realm-account-service'
import { resolveRealmDataRoots } from '../realm-data-roots'
import { createRealmServiceDispatch } from '../realm-service-dispatch'
import type { RuntimeLogStore } from '../runtime-log'
import type { CredentialPersistence } from '../safe-storage-backend'
import { requireSiteRuntimeDefinition } from '../site-runtime'
import type { SystemService } from '../system-service'
import { assetMenuFailureDialog, type AssetMenuMediaType } from '../window-presentation'

/**
 * Derives thumbnails with Electron's bundled Skia encoder.
 *
 * The plan called for `createImageBitmap` plus `OffscreenCanvas` in a
 * `utilityProcess`. That is not available: a utility process is a Node.js
 * environment with Electron's `net` module, not a Blink one, so it has neither
 * global. The alternative that keeps those APIs would be a hidden
 * `BrowserWindow`, which adds a renderer surface for no benefit. `nativeImage`
 * gives the same Chromium decoders synchronously in the main process with zero
 * new dependencies, which is why generation is serialized behind a queue.
 */
/**
 * 主窗口（视频剪辑页）出的视频存进全局作品库，和对话里出的图片同一处。没有 prepareProject：
 * 它不属于哪个画布项目，画布那份没选项目就停下的检查不该拦它。参考图按编号先找全局、再找各个项目，
 * 对话里选的图片也在全局里。
 */
export function createGlobalVideoAssetWriter(options: {
  images: Pick<AiAssetStore, 'assertWritable'>
  videos: Pick<AiVideoAssetStore, 'storeMp4' | 'beginGeneratedWrite'>
  media: Pick<AiMediaAssetService, 'setSource'>
  references: Pick<CanvasProjectAssetManager, 'readImageDataUri' | 'readMediaOwned'>
  log: Pick<RuntimeLogStore, 'log'>
  onChanged?: (event: AiAssetsChangedEvent) => void
}): AiVideoAssetWriter {
  async function recordClip(userId: number, assetId: string, prompt?: string): Promise<void> {
    // 来源只影响作品库里的筛选和提示词显示；片段已经存下了，记不上也不该让这次出片算失败。
    const persistSource = options.onChanged
      ? options.media.setSource(userId, assetId, 'generated', prompt, { notify: false })
      : options.media.setSource(userId, assetId, 'generated', prompt)
    await persistSource.catch((error: unknown) => options.log.log(
      'warn', 'ai-chat', 'asset.source.persist.failed', '生成素材已保存，但来源信息保存失败',
      { userId, assetId, source: 'generated', reason: error instanceof Error ? error.message : String(error) },
    ))
    try { options.onChanged?.({ mediaType: 'video', reason: 'created', assetId }) } catch { /* already stored */ }
  }
  return {
    assertWritable: (userId) => options.images.assertWritable(userId),
    async storeMp4(userId, bytes, metadata) {
      const asset = await options.videos.storeMp4(userId, bytes, { taskId: metadata.taskId })
      await recordClip(userId, asset.assetId, metadata.prompt)
      return asset
    },
    beginMp4: (userId, metadata) => options.videos.beginGeneratedWrite(userId, metadata.taskId,
      (assetId) => recordClip(userId, assetId, metadata.prompt)),
    readImageDataUri: (userId, assetId) => options.references.readImageDataUri(userId, assetId),
    readOwned: (userId, assetId, kind) => options.references.readMediaOwned(userId, assetId, kind),
  }
}

function createNativeThumbnailRenderer(): AssetThumbnailRenderer {
  return {
    async fromImageBytes(bytes, mimeType, maxEdge) {
      const image = nativeImage.createFromBuffer(bytes)
      if (image.isEmpty()) return null
      const { width, height } = image.getSize()
      const contained = assetThumbnailSize(width, height, maxEdge)
      const resized = image.resize({ ...contained, quality: 'better' })
      if (resized.isEmpty()) return null
      return mimeType === 'image/jpeg' ? resized.toJPEG(82) : resized.toPNG()
    },
    async fromMediaFile(filePath) {
      // Backed by the platform shell thumbnail provider, which exists only on
      // Windows and macOS. Both are the platforms this product ships on, and
      // elsewhere the tray falls back to its own placeholder.
      if (process.platform !== 'win32' && process.platform !== 'darwin') return null
      try {
        const image = await nativeImage.createThumbnailFromPath(filePath, {
          width: assetThumbnailMaxEdge,
          height: assetThumbnailMaxEdge,
        })
        return image.isEmpty() ? null : image.toPNG()
      } catch {
        return null
      }
    },
  }
}

// 作品菜单的「复制」：先用系统的图片解码认一遍（坏图当场说），再统一以 PNG 放上剪贴板。
async function copyImageToClipboard(bytes: Buffer): Promise<void> {
  const image = nativeImage.createFromBuffer(bytes)
  if (image.isEmpty()) throw new Error('图片内容无效，无法复制')
  await writeClipboardPng(clipboard, (payload) => new ClipboardItem(payload), image.toPNG())
}

// Screenshots pasted into the chat are shrunk here, in the main process, before
// anything is stored or sent. nativeImage decodes PNG and JPEG on every
// platform; a WebP it cannot read comes back empty and is reported as such.
export const nativeChatImageCodec: ChatImageCodec = {
  decode(bytes, maxEdge) {
    let image = nativeImage.createFromBuffer(bytes)
    if (image.isEmpty()) return null
    const size = image.getSize()
    const longest = Math.max(size.width, size.height)
    if (longest > maxEdge) {
      const scale = maxEdge / longest
      image = image.resize({ width: Math.max(1, Math.round(size.width * scale)), height: Math.max(1, Math.round(size.height * scale)), quality: 'good' })
    }
    const resized = image.getSize()
    return { width: resized.width, height: resized.height, png: () => image.toPNG(), jpeg: (quality) => image.toJPEG(quality) }
  },
}

export interface RealmBusinessesOptions {
  managerDataDirectory: string
  /** 开发版的 AI 作品默认存在项目目录下（resolveAiOutputRoot），由 main.ts 按它自己所在的位置给。 */
  projectRoot: string
  accounts: Pick<RealmAccountService, 'client' | 'getSiteId' | 'assertReady'>
  accountWork: AccountWorkGate
  /** 作品库通知每次发送时才取仍在显示可信页面的主窗口。 */
  mainWindow: () => BrowserWindow | null
  onAccountUsageChanged: (event: AccountUsageChangedEvent) => void
  sendChatStream: (senderId: number, event: AiChatStreamEvent) => boolean
  credentialPersistence: CredentialPersistence
  systemService: Pick<SystemService, 'fetchAvailableModels' | 'harnessRuntime'>
  readAccountGroupHints: () => Promise<AccountGroupHints | null>
  readDocumentsDirectory: () => string | null
  /** 新建画布项目默认放的「文档 › 星芒画布」；「迁移到新电脑」导入的画布项目也放这里。 */
  canvasProjectsDirectory: () => string
  runtimeLog: RuntimeLogStore
  sessionFetch: typeof fetch
  routedRelayFetch: typeof fetch
  /** Quota per dollar from the balance main.ts already read; null when it has none yet. */
  cachedQuotaPerUnit?: () => number | null
}

export function createRealmBusinesses(options: RealmBusinessesOptions) {
  const {
    managerDataDirectory, projectRoot, accounts, mainWindow, credentialPersistence, systemService,
    readAccountGroupHints, readDocumentsDirectory, canvasProjectsDirectory, runtimeLog, sessionFetch, routedRelayFetch,
  } = options
  function createBusiness(siteId: RealmAccountSiteId) {
    // AI 工作区的请求同样按默认线路的地址发，走哪条线路由 routedRelayFetch 换（「自动」会在运行中换线路）。
    const definition = requireSiteRuntimeDefinition(siteId)
    const roots = resolveRealmDataRoots(managerDataDirectory, definition.realmId)
    const accountService = createRealmServiceDispatch(() => {
      if (accounts.getSiteId() !== siteId) throw new Error('账号刚刚切换，请重试')
      return accounts.client
    })
    const identities = createActiveIdentityReader(definition, {
      getSessionState: () => accountService.getSessionState(),
      getSessionRevision: () => accountService.getSessionRevision!(),
    })
    const onAiRequestStarted = createAccountUsageTracker({
      identities,
      assertReady: accounts.assertReady,
      emit: options.onAccountUsageChanged,
    })
    const accountCredentialStore = new AccountCredentialStore(path.join(roots.rootDirectory, 'account-credentials.dat'), safeStorage)
    const managedCliKeyStore = new ManagedCliKeyStore(roots.managedCliKeysFile, safeStorage, siteId, credentialPersistence)
    const chatKeyStore = new ChatKeyStore(roots.chatKeysFile, safeStorage, credentialPersistence, siteId)
    // AI 工作区查模型是星芒自己的请求：「自动」时直连没走通当场改走默认线路。
    const chatCredentials = createChatCredentialCoordinator({ accountService, keyStore: chatKeyStore, modelService: {
      fetchAvailableModels: (apiKey, options) => systemService.fetchAvailableModels(apiKey, { ...options, routed: true }),
    }, loadAccountGroupHints: readAccountGroupHints })
    const harness = createHarnessService({
      userDataPath: managerDataDirectory, identities, accountWork: options.accountWork,
      store: createHarnessAccountStore({ userDataPath: managerDataDirectory, storage: safeStorage }),
      credentialPersistence, runtime: systemService.harnessRuntime, chatCredentials,
    })
    // 1.0 启动和恢复登录时只定位旧作品。即使只是选目录，也不能建目录试写或把旧作品搬回来。
    // 用户主动生成时仍由对应的服务在扣费前检查写入能力。
    const aiOutputRoot = roots.assetOutputDirectory(resolveAiOutputRoot({
      isPackaged: app.isPackaged,
      projectRoot,
      documentsDirectory: readDocumentsDirectory(),
      location: { platform: process.platform, home: os.homedir(), env: process.env },
    }))
    const aiOutputPlacement: AiOutputPlacement = { root: aiOutputRoot, movedFromDocuments: false, earlierWorksLeftInDocuments: false }
    const canvasProjects = new CanvasProjectStore(roots.canvasProjectsDirectory)
    let recoveryDataDirectory = managerDataDirectory
    try {
      recoveryDataDirectory = ownershipProbeRoot(managerDataDirectory)
    } catch {
      // Keep the raw path so strict recovery checks reject any invalid link.
    }
    const recoveryRoots = resolveRealmDataRoots(recoveryDataDirectory, definition.realmId)
    const sharedAiOutputRoot = roots.sharedAssetOutputDirectory(aiOutputRoot)
    const resolvedSharedAiOutputRoot = resolveRelocatedPath(sharedAiOutputRoot)
    const excludedRoots = resolvedSharedAiOutputRoot !== sharedAiOutputRoot
      ? [sharedAiOutputRoot, resolvedSharedAiOutputRoot]
      : [sharedAiOutputRoot]
    const recoveryMedia = { excludedRoots }
    const recovery: RecoveryInbox = createRecoveryInbox({
      userData: managerDataDirectory, identities, assertReady: accounts.assertReady,
      media: recoveryMedia,
      // 只有 1.0 界面会叫 takeOver（ui-domains/storage.ts），经典界面照旧只读。
      takeover: {
        hasClassicWork: () => videoService.hasActiveRequests() || chatVideoService.hasActiveRequests(),
        // 任务号还在路上时不能换文件夹。
        hasActiveGeneration: () => generationDesk.hasActiveRequests(),
        mayAlreadyBeStored: createStoredClipProbe({
          async libraryRoots(userId, source, projectId) {
            if (source !== 'canvas-video' || !projectId) return [aiOutputRoot]
            const directory = await canvasProjects.getUsableWorkspaceDirectory(userId, projectId)
            return directory ? [roots.assetOutputDirectory(path.join(directory, 'assets')), aiOutputRoot] : [aiOutputRoot]
          },
        }),
      },
      async resolveLegacyVideo(userId, source, projectId, assetId) {
        // forProject() normally creates the output folder. Looking up an
        // existing delivery must not even create an empty project directory.
        if (source === 'canvas-video') {
          if (!projectId) throw new Error('无法核对旧画布项目')
          const directory = await canvasProjects.getUsableWorkspaceDirectory(userId, projectId)
          if (directory) {
            const outputRoot = roots.assetOutputDirectory(path.join(directory, 'assets'))
            return new AiVideoAssetStore({ outputRoot }).resolveOwnedFilePath(userId, assetId)
          }
        }
        return videoAssets.resolveOwnedFilePath(userId, assetId)
      },
    })
    // 1.0 的扣费生成都从这一份 generation-desk 走，画布的存盘跟它排同一个队，两边不会同时改账号文件夹。
    const captureRecovery = createSessionCache((userId) => recovery.capture(userId))
    // 这一份只给画布用，每次都是客户自己点的（trigger 一律 manual），不算「没人看着」，从不排队，所以用自己的计数器，
    // 不占自动任务、Bot 和邮件那一分钟 12 次。没人看着的要从这里出图时，得先换成 resolveUnattendedParts 那一个传进来。
    const generationDesk: GenerationDesk = createGenerationDesk({ capture: captureRecovery, limiter: createUnattendedRateLimiter() })
    async function readRecoveryKey(userId: number, group: string) {
      if (siteId !== 'solov') return undefined
      const check = recovery.captureAuthorization(userId)
      const username = accountService.getSessionState().account?.username ?? ''
      const keys = await chatKeyStore.read(userId)
      check()
      return keys.find((entry) => entry.group === group && isChatKeyName(entry.keyName, username, group))?.key
    }
    // 以前这六个菜单出错时一行日志都不记，客服事后查不到；错误框里只说中文（assetMenuFailureDialog）。
    function showAssetMenuFailure(source: 'ai-chat' | 'canvas', mediaType: AssetMenuMediaType, action: string, error: unknown): void {
      runtimeLog.exception(source, 'asset.menu.failed', error, { mediaType, action })
      const content = assetMenuFailureDialog(mediaType, error)
      dialog.showErrorBox(content.title, content.message)
    }
    // 付过钱的图存不进去时先暂存、腾出空间后补存进作品库（深查 S-1）。对话、画布项目两边的图都补存进
    // 这个账号的作品库：画布项目文件夹写不进多半是文件夹本身出了状况（被移走、U 盘拔了），补回原处还是失败。
    // 收在哪要原样交回去：只留在内存里的，生图那边得提醒先别退出（总单 #61）。
    const keepUnsavedImage = (userId: number, bytes: Buffer): Promise<AiUnsavedImagePlace | null> => unsavedImages.keep(userId, bytes)
    const onPublicationRecordUnavailable: AssetPublicationWarning = (code) => runtimeLog.log(
      'warn', 'ai-chat', 'asset.publication.record-unavailable', '保存记录暂时无法写入，本次继续保存作品', { code },
    )
    const assetStore = new AiAssetStore({
      onPublicationRecordUnavailable,
      outputRoot: aiOutputRoot,
      keepUnsaved: keepUnsavedImage,
      // 全局保存位置在「文档」里，写不进多半是整个文档出了状况，用户自己能绕开的是
      // 画布项目：新项目的作品存在用户自己选的文件夹里。
      unwritableGuidance: '可以先在画布里新建一个项目、给它选一个自己的文件夹，在那里生成就能存下来；也可以联系客服。',
      trustedProxyFetchImpl: sessionFetch,
      nativeOperations: {
        copyImage: copyImageToClipboard,
        selectSavePath: async (suggestedFileName) => {
          const result = await dialog.showSaveDialog({
            title: '图片另存为',
            defaultPath: suggestedFileName,
            filters: [{ name: '图片', extensions: ['png', 'jpg', 'webp'] }],
          })
          return result.canceled ? null : result.filePath ?? null
        },
        revealInFolder: (filePath) => shell.showItemInFolder(filePath),
        showContextMenu: (items) => {
          const menu = Menu.buildFromTemplate(items.map((item) => ({
            id: item.id,
            label: item.label,
            click: () => {
              void item.run().catch((error) => showAssetMenuFailure('ai-chat', 'image', item.id, error))
            },
          })))
          menu.popup()
        },
      },
    })
    const unsavedImages: AiUnsavedImageStash = new AiUnsavedImageStash({
      recovery: recovery.images,
      // 软件自己的数据文件夹（不在「文档」里）：「文档」被拦、画布项目文件夹出状况时这里多半还写得进。
      root: path.join(roots.rootDirectory, 'ai-unsaved-images'),
      target: assetStore,
      log: (event) => {
        const entry = unsavedImageLogEntry(event)
        runtimeLog.log(entry.level, 'ai-chat', entry.event, entry.message, entry.detail)
      },
    })
    const videoAssets = new AiVideoAssetStore({
      onPublicationRecordUnavailable,
      resolveRecoveryVideo: recovery.resolveVideo,
      captureRecoveryAuthorization: recovery.captureAuthorization,
      outputRoot: aiOutputRoot,
      nativeOperations: {
        selectSavePath: async (suggestedFileName) => {
          const result = await dialog.showSaveDialog({
            title: '视频另存为', defaultPath: suggestedFileName,
            filters: [{ name: '视频', extensions: ['mp4'] }],
          })
          return result.canceled ? null : result.filePath ?? null
        },
        revealInFolder: (filePath) => shell.showItemInFolder(filePath),
        showContextMenu: (items) => {
          Menu.buildFromTemplate(items.map((item) => ({
            id: item.id, label: item.label,
            click: () => { void item.run().catch((error) => showAssetMenuFailure('ai-chat', 'video', item.id, error)) },
          }))).popup()
        },
      },
    })
    const audioAssets = new AiAudioAssetStore({
      outputRoot: aiOutputRoot,
      nativeOperations: {
        selectSavePath: async (suggestedFileName) => {
          const result = await dialog.showSaveDialog({ title: '音频另存为', defaultPath: suggestedFileName, filters: [{ name: '音频', extensions: ['mp3', 'wav', 'ogg', 'm4a'] }] })
          return result.canceled ? null : result.filePath ?? null
        },
        revealInFolder: (filePath) => shell.showItemInFolder(filePath),
        showContextMenu: (items) => {
          Menu.buildFromTemplate(items.map((item) => ({ id: item.id, label: item.label, click: () => { void item.run().catch((error) => showAssetMenuFailure('ai-chat', 'audio', item.id, error)) } }))).popup()
        },
      },
    })
    const assetMetadata = new AiAssetMetadataStore({ outputRoot: aiOutputRoot })
    // Permanent deletion hands the file to the OS recycle bin rather than
    // unlinking it. The bytes are the user's artwork; the last recoverable copy
    // should not depend on this program being right.
    const trashItem = (filePath: string) => shell.trashItem(filePath)
    const assetChangeNotifier = createAiAssetChangeNotifier({ targets: () => [mainWindow()] })
    let invalidateLibrarySnapshots = (): void => {}
    function notifyAiAssetsChanged(event: AiAssetsChangedEvent): void {
      invalidateLibrarySnapshots()
      assetChangeNotifier.notify(event)
    }
    const mediaAssets = createAiMediaAssetService({
      images: assetStore,
      videos: videoAssets,
      audios: audioAssets,
      metadata: assetMetadata,
      trashItem,
      onChanged: notifyAiAssetsChanged,
    })
    const createProjectAssetContext = (outputRoot: string, projectId?: string) => {
      const images = new AiAssetStore({
        onPublicationRecordUnavailable,
        outputRoot,
        keepUnsaved: keepUnsavedImage,
        unwritableGuidance: '该项目的文件夹可能已被移动，或无法写入新文件。请新建项目或更换文件夹后重试。',
        trustedProxyFetchImpl: sessionFetch,
        nativeOperations: {
          copyImage: copyImageToClipboard,
          selectSavePath: async (suggestedFileName) => {
            const result = await dialog.showSaveDialog({
              title: '图片另存为', defaultPath: suggestedFileName,
              filters: [{ name: '图片', extensions: ['png', 'jpg', 'webp'] }],
            })
            return result.canceled ? null : result.filePath ?? null
          },
          revealInFolder: (filePath) => shell.showItemInFolder(filePath),
          showContextMenu: (items) => {
            Menu.buildFromTemplate(items.map((item) => ({
              id: item.id, label: item.label,
              click: () => { void item.run().catch((error) => showAssetMenuFailure('canvas', 'image', item.id, error)) },
            }))).popup()
          },
        },
      })
      const videos = new AiVideoAssetStore({
        onPublicationRecordUnavailable,
        outputRoot,
        resolveRecoveryVideo: projectId ? (userId, deliveryId) => recovery.resolveVideo(userId, deliveryId, projectId) : undefined,
        captureRecoveryAuthorization: recovery.captureAuthorization,
        nativeOperations: {
          selectSavePath: async (suggestedFileName) => {
            const result = await dialog.showSaveDialog({ title: '视频另存为', defaultPath: suggestedFileName, filters: [{ name: '视频', extensions: ['mp4'] }] })
            return result.canceled ? null : result.filePath ?? null
          },
          revealInFolder: (filePath) => shell.showItemInFolder(filePath),
          showContextMenu: (items) => {
            Menu.buildFromTemplate(items.map((item) => ({ id: item.id, label: item.label, click: () => { void item.run().catch((error) => showAssetMenuFailure('canvas', 'video', item.id, error)) } }))).popup()
          },
        },
      })
      const audios = new AiAudioAssetStore({
        outputRoot,
        nativeOperations: {
          selectSavePath: async (suggestedFileName) => {
            const result = await dialog.showSaveDialog({ title: '音频另存为', defaultPath: suggestedFileName, filters: [{ name: '音频', extensions: ['mp3', 'wav', 'ogg', 'm4a'] }] })
            return result.canceled ? null : result.filePath ?? null
          },
          revealInFolder: (filePath) => shell.showItemInFolder(filePath),
          showContextMenu: (items) => {
            Menu.buildFromTemplate(items.map((item) => ({ id: item.id, label: item.label, click: () => { void item.run().catch((error) => showAssetMenuFailure('canvas', 'audio', item.id, error)) } }))).popup()
          },
        },
      })
      return createCanvasProjectAssetContext(images, videos, audios, new AiAssetMetadataStore({ outputRoot }), trashItem, notifyAiAssetsChanged)
    }
    const canvasProjectAssets = new CanvasProjectAssetManager({
      realmId: definition.realmId,
      projects: canvasProjects,
      global: createCanvasProjectAssetContext(assetStore, videoAssets, audioAssets, assetMetadata, trashItem, notifyAiAssetsChanged),
      create: createProjectAssetContext,
      createForProject: createProjectAssetContext,
      onAssetChanged: notifyAiAssetsChanged,
      onMetadataError: (error, context) => runtimeLog.log(
        'warn',
        'canvas',
        'asset.source.persist.failed',
        '生成素材已保存，但来源信息保存失败',
        { ...context, reason: error instanceof Error ? error.message : String(error) },
      ),
    })
    invalidateLibrarySnapshots = () => canvasProjectAssets.invalidateLibrarySnapshots()
    // 「迁移到新电脑」带上这个账号作品库里的作品（「搬作品改」），连同作品库页列出的画布项目里生成的那些（「画布也搬」），
    // 和画布项目本身（节点、连线和项目文件夹里的素材，第三轮复查第 6 条）。
    // 元数据跟作品库共用这一个 store，导入时补记录和收藏、改名排在同一个队里。
    const worksTransfer = createAccountWorksTransfer({
      outputRoot: aiOutputRoot,
      metadata: assetMetadata,
      canvasFolders: (userId) => canvasProjectAssets.listLibraryFolders(userId),
      canvasProjects: createCanvasProjectsMigration({
        projects: canvasProjects,
        assets: canvasProjectAssets,
        projectsDirectory: canvasProjectsDirectory,
      }),
    })
    const assetThumbnails = createAssetThumbnailService({
      store: new AssetThumbnailStore({ cacheRoot: roots.assetThumbnailsDirectory }),
      renderer: createNativeThumbnailRenderer(),
      sources: {
        // Must resolve through the project asset manager, not the global store.
        // Canvas projects keep their media under the project workspace, so
        // deriving from `output/` alone left every project asset without a
        // thumbnail and the tray showed a placeholder for all of them.
        readImage: async (userId, assetId) => {
          const owned = await canvasProjectAssets.readOwned(userId, assetId, 'image')
          return { bytes: owned.bytes, mimeType: owned.asset.mimeType }
        },
        resolveVideoPath: (userId, assetId) => canvasProjectAssets.resolveOwnedFilePath(userId, assetId, 'video'),
      },
      onFailure: (assetId, reason) => runtimeLog.log(
        'warn',
        'canvas',
        'asset.thumbnail.failed',
        '素材缩略图生成失败，已回退到占位图',
        { assetId, reason },
      ),
    })
    // 融合第 5 步: the library now lists what canvas projects made, and those files stay in the project's
    // folder. Reading one back (to send it to a vision model, or to edit it) looks there too; what the
    // chat itself stores still goes to the account library.
    const readHeldImage = async (userId: number, assetId: string) => (
      await canvasProjectAssets.holderOf(userId, 'image', assetId)
    ).images.readOwned(userId, assetId)
    const chatAttachments = createChatAttachmentService({
      store: {
        readLocalFile: (filePath, maximumBytes) => assetStore.readLocalFile(filePath, maximumBytes),
        inspectLocalFile: inspectPickedFile,
        storeLocalBytes: async (userId, bytes) => {
          const asset = await assetStore.storeLocalBytes(userId, bytes)
          notifyAiAssetsChanged({ mediaType: 'image', reason: 'imported', assetId: asset.assetId })
          return asset
        },
        readOwned: readHeldImage,
      },
      codec: nativeChatImageCodec,
      pickFiles: async () => {
        const result = await dialog.showOpenDialog({
          title: '选择要发给 AI 的图片',
          properties: ['openFile', 'multiSelections'],
          filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
        })
        return result.canceled ? [] : result.filePaths
      },
      readClipboardImage: async () => {
        const png = await readClipboardPng(clipboard)
        if (!png) return null
        const image = nativeImage.createFromBuffer(png)
        return image.isEmpty() ? null : image.toPNG()
      },
      readClipboardFiles: () => readClipboardFilePaths(clipboard, process.platform),
    })
    // 只读，不排画布存盘那条队。
    const openCanvasFolder = createCanvasFolders(captureRecovery)
    const canvasLibrary = createCanvasLibrary()
    const assetProtocol = createAiAssetProtocolHandler({
      assets: canvasProjectAssets,
      canvasVideos: { readOwnedRange: async (userId, assetId, select) => canvasLibrary.readVideoRange(openCanvasFolder(userId), assetId, select) },
      identities: createActiveIdentityReader(definition, { getSessionState: () => accountService.getSessionState(),
        getSessionRevision: () => accountService.getSessionRevision!() }),
      thumbnails: assetThumbnails,
    })
    const chatService = createAiChatService({
      onRequestStarted: onAiRequestStarted,
      readChatImage: (userId, assetId) => chatAttachments.readDataUri(userId, assetId),
      baseUrl: definition.aiBaseUrl,
      backend: definition.backend,
      credentialCoordinator: chatCredentials,
      fetchImpl: routedRelayFetch,
      emit: (senderId, event) => {
        function send(payload: AiChatStreamEvent): void {
          if (!options.sendChatStream(senderId, payload)) throw new Error('AI聊天窗口已关闭')
        }
        if (event.type === 'delta') {
          if (event.content) send({
            requestId: event.requestId,
            type: 'content',
            content: event.content,
          })
          if (event.reasoning) send({
            requestId: event.requestId,
            type: 'reasoning',
            content: event.reasoning,
          })
          return
        }
        if (event.type === 'error') send({
          requestId: event.requestId,
          type: 'error',
          code: event.code,
          message: event.message,
        })
        else if (event.type === 'complete') send({
          requestId: event.requestId,
          type: 'complete',
          ...(event.cutOff ? { cutOff: event.cutOff } : {}),
        })
        else send({
          requestId: event.requestId,
          type: event.type,
        })
      },
      log: (entry) => runtimeLog.log(
        entry.status === 'error' ? 'warn' : 'debug',
        'chat',
        `stream.${entry.status}`,
        `AI聊天流已${entry.status === 'complete' ? '完成' : '结束'}`,
        entry,
      ),
    })
    runtimeLog.log('info', 'chat', 'network.ready', 'AI聊天网络栈已就绪', {
      transport: 'electron-net',
      responseHeaderTimeoutMs: AI_CHAT_STREAM_LIMITS.connectionTimeoutMs,
    })
    const imageService = createAiImageService({
      onRequestStarted: onAiRequestStarted,
      fetchImpl: routedRelayFetch,
      baseUrl: definition.aiBaseUrl,
      backend: definition.backend,
      credentials: chatCredentials,
      // 对话页（含视频剪辑画分镜图）点停止、换号时，已经发出去的图跟画布一样照样收完，存进付钱那个账号的
      // 作品库并打上「已停止，但已扣费」：钱扣了图不丢（yoyo 2026-12-09 同意「停了也收图」）。对话里那条回复不回填。
      finishDispatchedAfterStop: true,
      onFinishedAfterStop: (outcome) => {
        if ('error' in outcome) runtimeLog.log('warn', 'chat', 'image.after-stop.failed', '停止后继续收的图没收到', outcome)
        else runtimeLog.log('info', 'chat', 'image.after-stop.stored', '停止后继续收的图已存入作品库', outcome)
        // 生成了、扣了费、没下下来：告诉点停止的那个页面，那条回复下面放「重新下载」（C4-28）。页面关了就算了，链接照样记着。
        const notice = buildImageDownloadHeldNotice(outcome)
        if (!notice) return
        options.sendChatStream(notice.senderId, notice.event)
      },
      onRemoteDownloadFailed: (entry) => runtimeLog.log('warn', 'chat', 'image.download.failed', '图片已生成但下载失败', entry),
      // Gemini 带参考图走对话接口，作品库里 4K 的成图也会拿来当参考图，先缩到对话附图那个标准再发。
      prepareReference: (bytes) => prepareImageReference(bytes, nativeChatImageCodec),
      assets: {
        assertWritable: (userId) => assetStore.assertWritable(userId),
        storeBase64: async (userId, value, metadata) => {
          const asset = await assetStore.storeBase64(userId, value, metadata)
          notifyAiAssetsChanged({ mediaType: 'image', reason: 'created', assetId: asset.assetId })
          return asset
        },
        storeRemoteUrl: async (userId, url, metadata, downloadOptions) => {
          const asset = await assetStore.storeRemoteUrl(userId, url, metadata, downloadOptions)
          notifyAiAssetsChanged({ mediaType: 'image', reason: 'created', assetId: asset.assetId })
          return asset
        },
        readOwned: readHeldImage,
        addTag: async (userId, assetIds, tag) => {
          for (const assetId of assetIds) await assetMetadata.addTag(userId, assetId, tag)
        },
      },
    })
    // 1.0 画布和出图页：只管发一次、把图交回来，登记和存盘都在 generation-desk。
    const canvasPictureSender = createCanvasPictureSender({
      onRequestStarted: onAiRequestStarted,
      fetchImpl: routedRelayFetch,
      baseUrl: definition.aiBaseUrl,
      backend: definition.backend,
      credentials: chatCredentials,
      prepareReference: (bytes) => prepareImageReference(bytes, nativeChatImageCodec),
      download: (url) => assetStore.downloadPaidImage(url),
    })
    // 1.0 画布的视频：发一次、查、取都在这一份，任务号和存盘也在 generation-desk。历史账号那个站没有视频接口。
    const canvasVideoSender = siteId !== 'solov' ? null : createCanvasVideoSender({
      onRequestStarted: onAiRequestStarted,
      fetchImpl: routedRelayFetch,
      baseUrl: definition.aiBaseUrl,
      credentials: chatCredentials,
      readKey: readRecoveryKey,
      prepareReference: (bytes) => prepareImageReference(bytes, nativeChatImageCodec),
    })
    const canvasImageService = createAiImageService({
      onRequestStarted: onAiRequestStarted,
      fetchImpl: routedRelayFetch,
      baseUrl: definition.aiBaseUrl,
      backend: definition.backend,
      credentials: chatCredentials,
      // 画布点停止、关窗、换号时，已经发出去的图照样收完放进付钱那个账号的素材库（#1394 第 6 条）；对话页那份 2026-12-09 起也开。
      finishDispatchedAfterStop: true,
      onFinishedAfterStop: (outcome) => {
        if ('error' in outcome) runtimeLog.log('warn', 'canvas', 'image.after-stop.failed', '停止后继续收的图没收到', outcome)
        else runtimeLog.log('info', 'canvas', 'image.after-stop.stored', '停止后继续收的图已放进素材库', outcome)
        // 生成了、扣了费、没下下来：告诉画布是哪个节点，那个节点下放「重新下载」（C4-28）。canvasRuns 在下面建，
        // 这里只在停止以后才会被叫到。
        if ('error' in outcome && outcome.downloadHeld) {
          void canvasRuns.noteHeldImageDownload(outcome.downloadHeld.userId, outcome.requestId).catch((error: unknown) => {
            runtimeLog.log('warn', 'canvas', 'image.after-stop.notice.failed', '没能告诉画布哪张图可以重新下载', {
              requestId: outcome.requestId,
              reason: error instanceof Error ? error.message : String(error),
            })
          })
        }
      },
      onRemoteDownloadFailed: (entry) => runtimeLog.log('warn', 'canvas', 'image.download.failed', '图片已生成但下载失败', entry),
      prepareReference: (bytes) => prepareImageReference(bytes, nativeChatImageCodec),
      assets: {
        prepareProject: (userId, projectId) => canvasProjectAssets.prepareProject(userId, projectId),
        assertWritable: (userId, projectId) => canvasProjectAssets.assertWritable(userId, projectId),
        storeBase64: (userId, value, metadata) => canvasProjectAssets.storeBase64(userId, value, metadata),
        storeRemoteUrl: (userId, url, metadata, downloadOptions) => canvasProjectAssets.storeRemoteUrl(userId, url, metadata, downloadOptions),
        readOwned: (userId, assetId, projectId) => canvasProjectAssets.readImageOwned(userId, assetId, projectId),
        addTag: (userId, assetIds, tag, projectId) => canvasProjectAssets.addImageTag(userId, assetIds, tag, projectId),
      },
    })
    function beforeClassicVideoWrite(userId: number) {
      if (!recovery.capture(userId).isClassic()) throw new Error('原视频任务已接管，请到找回记录中核对。')
    }
    const videoTasks = new AiVideoTaskStore({
      rootDirectory: roots.canvasVideoTasksDirectory,
      beforeWrite: beforeClassicVideoWrite,
    })
    const videoService = createAiVideoService({
      recovery: {
        inbox: recovery, source: 'canvas-video', generationEnabled: siteId === 'solov',
        afterTakeoverDirectory: recoveryRoots.canvasVideoTasksDirectory + '-after-takeover',
      },
      readRecoveryKey,
      onRequestStarted: onAiRequestStarted,
      fetchImpl: routedRelayFetch,
      baseUrl: definition.aiBaseUrl,
      credentials: chatCredentials,
      tasks: videoTasks,
      // 画布点停止、关画布时，已经交给服务端的视频当场接着取回、存进付钱那个账号的本项目素材库，不等下次登录
      // （复查第 4 块 C4-09「视频停止改」，同出图 #1394 第 6 条）。换账号、退出照旧停下，下次登录 resumeUser 接着取回。
      finishDispatchedAfterStop: true,
      onFinishedAfterStop: (outcome) => {
        if ('error' in outcome) runtimeLog.log('warn', 'canvas', 'video.after-stop.failed', '停止后继续取回的视频没收到', outcome)
        else runtimeLog.log('info', 'canvas', 'video.after-stop.stored', '停止后继续取回的视频已放进素材库', outcome)
      },
      assets: {
        prepareProject: (userId, projectId) => canvasProjectAssets.prepareProject(userId, projectId),
        assertWritable: (userId, projectId) => canvasProjectAssets.assertWritable(userId, projectId),
        storeMp4: (userId, bytes, metadata) => canvasProjectAssets.storeMp4(userId, bytes, metadata),
        beginMp4: (userId, metadata) => canvasProjectAssets.beginMp4(userId, metadata),
        readImageDataUri: (userId, assetId, projectId) => canvasProjectAssets.readImageDataUri(userId, assetId, projectId),
        readOwned: (userId, assetId, kind, projectId) => canvasProjectAssets.readMediaOwned(userId, assetId, kind, projectId),
      },
    })
    // 主窗口（视频剪辑页）出的视频不属于哪个画布项目，存进全局作品库，和对话里出的图片同一处。
    // 画布那份按项目存、没选项目就在扣费前停下，所以另起一份；任务记录也分开放，开机续查时两份各认各的。
    const chatVideoService = createAiVideoService({
      recovery: {
        inbox: recovery, source: 'chat-video', generationEnabled: siteId === 'solov',
        afterTakeoverDirectory: recoveryRoots.chatVideoTasksDirectory + '-after-takeover',
      },
      readRecoveryKey,
      onRequestStarted: onAiRequestStarted,
      fetchImpl: routedRelayFetch,
      baseUrl: definition.aiBaseUrl,
      credentials: chatCredentials,
      tasks: new AiVideoTaskStore({ rootDirectory: roots.chatVideoTasksDirectory, beforeWrite: beforeClassicVideoWrite }),
      assets: createGlobalVideoAssetWriter({
        images: assetStore, videos: videoAssets, media: mediaAssets, references: canvasProjectAssets, log: runtimeLog,
        onChanged: notifyAiAssetsChanged,
      }),
    })
    const canvasRunStore = new CanvasRunStore({
      rootDirectory: roots.canvasRuntimeDirectory,
      assets: canvasProjectAssets,
    })
    const canvasPromptPresets = new CanvasPromptPresetStore({
      rootDirectory: path.join(roots.rootDirectory, 'canvas-content'),
    })
    // 跑完写实扣只认星芒账号：它的用量记录按请求号记每一笔扣费（画布完善第 2b 条第 3 步）。
    const canvasRunCharges = siteId === 'solov'
      ? (publish: Parameters<typeof createCanvasRunChargeChecker>[0]['publish']) => createCanvasRunChargeChecker({
        current: () => {
          try {
            if (accounts.getSiteId() !== siteId) return null
            const revision = accountService.getSessionRevision!()
            const state = accountService.getSessionState()
            const userId = state.authenticated ? state.account?.userId : undefined
            return typeof userId === 'number' ? { userId, key: `${revision}:${userId}` } : null
          } catch {
            return null
          }
        },
        readUsage: async (query) => {
          const page = await accountService.getUsage({ ...query, type: 2, recordsOnly: true })
          return { records: page.records.map((record) => ({ requestId: record.requestId, quota: record.quota, type: record.type })), total: page.total }
        },
        readQuotaPerUnit: async () => options.cachedQuotaPerUnit?.() ?? (await accountService.getBalance()).quotaPerUnit,
        getRun: (userId, runId) => canvasRunStore.getRun(userId, runId),
        saveRun: (userId, record) => canvasRunStore.saveRun(userId, record),
        updateRun: (userId, runId, change) => canvasRunStore.updateRun(userId, runId, change),
        publish,
      })
      : undefined
    // 画布完善第 7 条第二步：抽帧节点等页面交回的那一帧。每个账号域一份，换域时跟着运行一起停。
    const canvasRunPreparations = new CanvasRunPreparationBroker()
    const canvasRuns = createCanvasRunService({
      store: canvasRunStore,
      // 「重新下载」：扣过费却没下下来的图，链接记在画布那份生图服务里（canvas-run-download-recovery.ts）。
      heldDownloads: canvasImageService,
      ...(canvasRunCharges ? { charges: canvasRunCharges } : {}),
      preparations: canvasRunPreparations,
      executors: createCanvasNodeExecutors({
        imageService: canvasImageService,
        videoService,
        assets: canvasProjectAssets,
        frames: createCanvasFrameExtraction({
          broker: canvasRunPreparations,
          assets: canvasProjectAssets,
          onSourceError: (error, assetId) => runtimeLog.log('warn', 'canvas', 'asset.source.persist.failed', '视频帧已保存，但来源信息保存失败', {
            assetId,
            reason: error instanceof Error ? error.message : String(error),
          }),
        }),
        // 画布完善第 7 条第三步：图片工具等页面交回的图。运行图里的图片工具节点只在 imageTools 打开后才收（canvas-request-parser.ts）。
        imageTools: createCanvasImageToolProcessing({
          broker: canvasRunPreparations,
          assets: canvasProjectAssets,
          onSourceError: (error, assetId) => runtimeLog.log('warn', 'canvas', 'asset.source.persist.failed', '图片处理结果已保存，但来源信息保存失败', {
            assetId,
            reason: error instanceof Error ? error.message : String(error),
          }),
        }),
        completeText: {
          completeOnce: (input) => {
            const images = input.images
            return chatService.completeOnce({
              group: input.group,
              model: input.model,
              messages: [
                ...(input.system ? [{ role: 'system' as const, content: input.system }] : []),
                { role: 'user', content: input.user, ...(images ? { images: images.assetIds } : {}) },
              ],
              signal: input.signal,
              ...(input.billing ? { billing: input.billing } : {}),
              // 画布完善第 6 条：文字节点连的图从画布自己的项目素材库读，按凭据给出的那个账号读。
              ...(images ? {
                readImages: (userId: number, signal: AbortSignal) => readCanvasTextImages(
                  (owner, assetId, projectId) => canvasProjectAssets.readImageOwned(owner, assetId, projectId),
                  userId,
                  images.assetIds,
                  images.projectId,
                  signal,
                ),
              } : {}),
            })
          },
        },
        // 画布完善第 8 条第二步：室外两张图、故事板几张图在付费前读出来比内容，从画布自己的项目素材库读。
        sceneSources: (userId, assetId, projectId) => canvasProjectAssets.readImageOwned(userId, assetId, projectId),
      }),
    })
    return { accountCredentialStore, managedCliKeyStore, chatKeyStore, chatCredentials, harness, assetStore, videoAssets,
      audioAssets, mediaAssets, worksTransfer, canvasPromptPresets, canvasProjects, canvasProjectAssets, notifyAiAssetsChanged,
      chatService, imageService, canvasImageService, videoService, chatVideoService, canvasRuns, assetProtocol, chatAttachments, aiOutputPlacement,
      // 两个站点共用的那一层作品文件夹（设置页量占用用，A08）：用到时才算，算不出来只让那一行没算出来，不拖垮整个账号的服务。
      aiOutputSharedRoot: () => roots.sharedAssetOutputDirectory(aiOutputRoot),
      unsavedImages, recovery, recoveryMedia, captureRecovery, generationDesk, canvasPictureSender, canvasVideoSender,
      listImageGroups: async () => markImageChatGroups(await chatCredentials.listGroups(), (await readAccountGroupHints())?.image) }
  }
  const businesses = new Map<RealmAccountSiteId, ReturnType<typeof createBusiness>>()
  type CanvasRunListener = Parameters<ReturnType<typeof createCanvasRunService>['subscribe']>[0]
  type CanvasRunUnsubscribe = ReturnType<ReturnType<typeof createCanvasRunService>['subscribe']>
  const canvasRunSubscriptions = new Set<{
    listener: CanvasRunListener
    removers: Map<RealmAccountSiteId, CanvasRunUnsubscribe>
  }>()
  const ensureBusiness = (siteId: RealmAccountSiteId) => {
    const existing = businesses.get(siteId)
    if (existing) return existing
    const created = createBusiness(siteId)
    businesses.set(siteId, created)
    // A renderer subscription can outlive a realm switch. Attach it to a
    // lazily-created realm as soon as that realm becomes available.
    for (const subscription of canvasRunSubscriptions) {
      subscription.removers.set(siteId, created.canvasRuns.subscribe(subscription.listener))
    }
    return created
  }
  function subscribeCanvasRuns(listener: CanvasRunListener): CanvasRunUnsubscribe {
    const subscription = { listener, removers: new Map<RealmAccountSiteId, CanvasRunUnsubscribe>() }
    for (const [siteId, business] of businesses) {
      subscription.removers.set(siteId, business.canvasRuns.subscribe(listener))
    }
    canvasRunSubscriptions.add(subscription)
    return () => {
      if (!canvasRunSubscriptions.delete(subscription)) return
      for (const unsubscribe of subscription.removers.values()) unsubscribe()
    }
  }
  // 每个站点的画布运行进度都写完；一个站点写不成不拦别的，也不拦退出。
  async function flushCanvasRuns(): Promise<void> {
    await Promise.allSettled([...businesses.values()].map((business) => business.canvasRuns.flush()))
  }
  return { businesses, ensureBusiness, subscribeCanvasRuns, flushCanvasRuns }
}
