import fs from 'node:fs'
import path from 'node:path'
import { app, clipboard, dialog, nativeImage } from 'electron'
import { createCanvasClassicSource } from '../../canvas-projects/canvas-classic-source'
import { createCanvasCodec } from '../../canvas-projects/canvas-codec'
import { addPictureToFolder, addVideoToFolder, copyPickedVideo, readPickedPicture, writePickedPicture } from '../../canvas-projects/canvas-files'
import { createCanvasFolders } from '../../canvas-projects/canvas-folder'
import { CanvasLocalWorkFailed, createCanvasService, type CanvasBusiness, type CanvasFileDialogs, type CanvasServiceOptions } from '../../canvas-projects/canvas-service'
import { createOfficialTemplates } from '../../canvas-projects/canvas-templates'
import { readClipboardPng } from '../../clipboard-image'
import { readTemplateCatalog, type CanvasTemplateCatalog } from '../../cloud-config/canvas-templates'
import { createCloudConfigStore, type CloudConfigStore } from '../../cloud-config/store'
import {
  createImageUpscaleService, imageUpscaleMessages, resolveImageUpscaleModelPath, resolveImageUpscaleOrtDirectory,
} from '../../image-upscale-service'
import type { PackageSite } from '../../package-site'
import type { CanvasDomainService } from '../../ui-bridge/core/canvas-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

const pictureFilters = [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
const videoCoverEdge = 960
const upscaleMessages: readonly string[] = Object.values(imageUpscaleMessages)

/** 0.9. 开头的是自己人试用的测试包，先打开视频真做一条试试。发给客户的版本不在这里开，跟着 canvas-service.ts 的 videoGenerationReady。 */
export function resolveCanvasVideoTrial(version: string): true | undefined {
  return version.startsWith('0.9.') ? true : undefined
}

/** `testing` 只有测试给，用来把还没开放的视频打开。 */
export function createCanvasRuntime(environment: UiDomainEnvironment, testing: Pick<CanvasServiceOptions, 'video'> = {}): UiDomainRuntime<CanvasDomainService> {
  const { runtimeLog, currentBusiness } = environment
  function log(event: string, error: unknown): void {
    runtimeLog.exception('canvas', event, error)
  }

  type Realm = ReturnType<typeof currentBusiness>
  const businesses = new WeakMap<Realm, CanvasBusiness>()
  function business(): CanvasBusiness {
    const realm = currentBusiness()
    let known = businesses.get(realm)
    if (!known) {
      known = {
        openFolder: createCanvasFolders(realm.captureRecovery), desk: realm.generationDesk, sender: realm.canvasPictureSender,
        videoSender: realm.canvasVideoSender,
        models: {
          listGroups: () => realm.listImageGroups(),
          listModels: async (group) => (await realm.chatCredentials.prepareGroup(group, { readOnly: true })).models,
          prepareModels: async (group) => (await realm.chatCredentials.prepareGroup(group)).models,
        },
        classic: createCanvasClassicSource(realm.canvasProjects, realm.canvasProjectAssets),
      }
      businesses.set(realm, known)
    }
    return known
  }

  function showOpen(options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> {
    const parent = environment.mainWindow()
    return parent ? dialog.showOpenDialog(parent, options) : dialog.showOpenDialog(options)
  }
  const dialogs: CanvasFileDialogs = {
    async pickPictures(multiple) {
      const result = await showOpen({
        title: '选择图片', filters: pictureFilters, properties: multiple ? ['openFile', 'multiSelections'] : ['openFile'],
      })
      return result.canceled ? [] : result.filePaths
    },
    async pickSavePath(suggestedName) {
      const extension = path.extname(suggestedName).slice(1) || 'png'
      const name = extension === 'mp4' ? '视频' : '图片'
      const options: Electron.SaveDialogOptions = { title: `${name}另存为`, defaultPath: suggestedName, filters: [{ name, extensions: [extension] }] }
      const parent = environment.mainWindow()
      const result = await (parent ? dialog.showSaveDialog(parent, options) : dialog.showSaveDialog(options))
      return result.canceled ? null : result.filePath || null
    },
    async pickSaveFolder() {
      const result = await showOpen({ title: '存到哪个文件夹', properties: ['openDirectory', 'createDirectory'] })
      return result.canceled ? null : result.filePaths[0] ?? null
    },
    async readClipboardPicture() {
      const png = await readClipboardPng(clipboard)
      const image = png ? nativeImage.createFromBuffer(png) : null
      return image && !image.isEmpty() ? image.toPNG() : null
    },
    readPicture: readPickedPicture,
    writePicture: writePickedPicture,
    addPicture: addPictureToFolder,
    copyVideo: copyPickedVideo,
    addVideo: addVideoToFolder,
  }

  // 客户点了才在后台线程里跑随包带的模型，跑完就收；跟经典界面「变清晰」是同一套。
  const upscaler = createImageUpscaleService({
    modelPath: resolveImageUpscaleModelPath(app.getAppPath()),
    ortModuleDirectory: resolveImageUpscaleOrtDirectory(app.getAppPath(), app.isPackaged),
    decode(bytes) {
      const image = nativeImage.createFromBuffer(bytes)
      if (image.isEmpty()) return null
      const { width, height } = image.getSize()
      return { width, height, bgra: image.toBitmap() }
    },
    log: (level, event, message, detail) => runtimeLog.log(level, 'canvas', event, message, detail),
  })

  // 模板先用随包带的。云端那份的校验、存盘、撤回都做好了，等正式签发以后在这里加一句按时去取。
  const templateStores = new Map<PackageSite, CloudConfigStore<CanvasTemplateCatalog>>()
  function templates(site: PackageSite): CloudConfigStore<CanvasTemplateCatalog> {
    let store = templateStores.get(site)
    if (!store) {
      store = createCloudConfigStore({
        kind: 'canvas-templates', site, directory: path.join(environment.userDataDirectory, 'cloud-configs', 'v1'),
        bundled: fs.readFileSync(path.join(app.getAppPath(), 'bundled-catalog', 'canvas-templates.json'), 'utf8'),
        read: (payload) => readTemplateCatalog(payload, { site, appVersion: app.getVersion() }),
        log: (event, detail) => runtimeLog.log('warn', 'canvas', event, '画布模板没有用云端那份', detail),
      })
      templateStores.set(site, store)
    }
    return store
  }

  const host = createCanvasService({
    captureAccount: () => environment.captureAccount(),
    pictureBilling: environment.accountClient,
    business, dialogs, log, video: resolveCanvasVideoTrial(app.getVersion()), ...testing,
    codec: createCanvasCodec(nativeImage),
    async videoCover(filePath) {
      // 只有 Windows 和 macOS 的系统会给视频取封面，别的先留空底。
      if (environment.platform === 'linux') return null
      try {
        const cover = await nativeImage.createThumbnailFromPath(filePath, { width: videoCoverEdge, height: videoCoverEdge })
        return cover.isEmpty() ? null : { mimeType: 'image/jpeg', bytes: cover.toJPEG(86) }
      } catch (error) {
        log('canvas.video-cover.failed', error)
        return null
      }
    },
    async upscale(bytes, { width, height }, scale, signal) {
      try {
        return (await upscaler.upscale({ bytes, width, height, scale, signal })).png
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        if (upscaleMessages.includes(message)) throw new CanvasLocalWorkFailed(message)
        throw error
      }
    },
    templates: createOfficialTemplates(async (site) => {
      try {
        return (await templates(site).active()).catalog
      } catch (error) {
        // 模板读不出来只是少几个模板，客户自己存的照样列出来。
        log('canvas.templates.failed', error)
        return { catalogVersion: '', templates: [], skipped: 0 }
      }
    }),
  })

  /** 准备退出以后，到退出、或者没退成为止：醒来、连上网都不接着取视频、存图。 */
  let suspended = false
  let transitioning = false
  let disposed = false
  let queuedSave = false
  function resumePictures(): void {
    // 从睡眠恢复时同一轮还可能收到联网通知，只叫醒一次。
    if (disposed || suspended || transitioning || queuedSave) return
    queuedSave = true
    queueMicrotask(() => {
      queuedSave = false
      if (!disposed && !suspended && !transitioning) host.resumeSaving()
    })
  }
  function resume(): void {
    if (disposed || suspended || transitioning) return
    resumePictures()
    host.resumeVideos().catch((error: unknown) => log('canvas.video.resume-failed', error))
  }
  void environment.accountSessionReady.then(resume, () => undefined)

  return {
    service: host.service,
    quiesce() {
      transitioning = true
      host.stop()
      return host.ordersAnswered()
    },
    accountChanged: () => host.forget(),
    transitionSettled() {
      transitioning = false
      host.transitionSettled().catch((error: unknown) => log('canvas.transition-settled.failed', error))
      resume()
    },
    online: resume,
    resumed: resume,
    folderReady: resumePictures,
    activeWork() {
      const { paid, local, videos, unwritten } = host.activeWork()
      return [
        { label: '画布生成', count: paid, mayCost: true }, { label: '画布图片处理', count: local, mayCost: false },
        // 服务端已经收下，关掉也不丢，下次打开接着取。系统盘满了、任务号没能留一份的，要多提醒一句。
        {
          label: '等待取回的视频', count: Math.max(videos, unwritten), mayCost: unwritten > 0,
          keepsRunning: Math.max(videos - unwritten, 0), resumesNextTime: Math.max(videos - unwritten, 0),
        },
      ]
    },
    prepareToQuit() {
      suspended = true
      host.stop()
      return host.ordersAnswered()
    },
    // 图片那边停完不用管：没发出去的不补发。
    quitAborted() {
      suspended = false
      resume()
    },
    dispose() {
      disposed = true
      host.dispose()
    },
  }
}
