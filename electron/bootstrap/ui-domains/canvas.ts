import fs from 'node:fs'
import path from 'node:path'
import { app, clipboard, dialog, nativeImage } from 'electron'
import { createCanvasClassicSource } from '../../canvas-projects/canvas-classic-source'
import { createCanvasCodec } from '../../canvas-projects/canvas-codec'
import { addPictureToFolder, readPickedPicture, writePickedPicture } from '../../canvas-projects/canvas-files'
import { createCanvasFolders } from '../../canvas-projects/canvas-folder'
import { CanvasLocalWorkFailed, createCanvasService, type CanvasBusiness, type CanvasFileDialogs } from '../../canvas-projects/canvas-service'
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
const upscaleMessages: readonly string[] = Object.values(imageUpscaleMessages)

export function createCanvasRuntime(environment: UiDomainEnvironment): UiDomainRuntime<CanvasDomainService> {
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
        models: { listGroups: () => realm.listImageGroups(), listModels: async (group) => (await realm.chatCredentials.prepareGroup(group)).models },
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
      const options: Electron.SaveDialogOptions = {
        title: '图片另存为', defaultPath: suggestedName, filters: [{ name: '图片', extensions: [path.extname(suggestedName).slice(1) || 'png'] }],
      }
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
    business, dialogs, log,
    codec: createCanvasCodec(nativeImage),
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

  return {
    service: host.service,
    quiesce: () => host.stop(),
    accountChanged: () => host.forget(),
    transitionSettled() {
      host.transitionSettled().catch((error: unknown) => log('canvas.transition-settled.failed', error))
    },
    activeWork() {
      const { paid, local } = host.activeWork()
      return [{ label: '画布生成', count: paid, mayCost: true }, { label: '画布图片处理', count: local, mayCost: false }]
    },
    prepareToQuit: () => host.stop(),
    dispose: () => host.dispose(),
  }
}
