import { describe, expect, it, vi } from 'vitest'
import { canvasHostEntryPoints, withoutUnavailableNodeEntries } from './host-entry-points'
import { resolveCanvasCapabilities, v2EquivalentCapabilities } from './host-capabilities'
import { fullCanvasCapabilities, fullCanvasCapabilityProfile } from './host-capabilities.test-fixture'

async function method() { return undefined as never }

const allMethods = {
  getAssetDetail: method, downloadAssets: method, readAssetOrigin: method, listRunHistory: method,
  readRunHistory: method, renderImageAnnotation: method, readVideoForFramePreview: method,
  listProjectHistory: method, readProjectRevision: method, restoreProjectRevision: method, inspectProjectRestore: method,
  previewProjectExport: method, exportProjectPackage: method, cancelProjectExport: method,
  createProjectInDefaultFolder: method, relinkProjectFolder: method, deleteProject: method, getAccountSummary: method, getPriceSnapshot: method,
  retryImageDownload: method,
}

describe('canvas host entry points', () => {
  it('offers none of them to a desktop without the methods or the switches', () => {
    // The 000f913 desktop bridge has none of these methods and declares nothing.
    expect(Object.values(canvasHostEntryPoints({}, v2EquivalentCapabilities))).toEqual(Array(17).fill(false))
  })

  it('offers all of them to a host with every method and switch', () => {
    expect(Object.values(canvasHostEntryPoints(allMethods, fullCanvasCapabilityProfile))).toEqual(Array(17).fill(true))
  })

  it('turns off every entry that reads complete asset records when that method is missing', () => {
    const { getAssetDetail: _missing, ...rest } = allMethods
    expect(canvasHostEntryPoints(rest, fullCanvasCapabilityProfile)).toEqual({
      batchAdd: false, batchDownload: true, assetOrigin: true, runResultCollection: false,
      imageAnnotation: false, videoFrames: false, menuPaste: true, pageDownload: true, projectHistory: true, projectPackageExport: true,
      projectDefaultFolder: true, projectFolderRelink: true, projectDelete: true, accountSummary: true, quote: true, maskAssetSave: true, imageDownloadRetry: true,
    })
  })

  it('creates into a default folder and relinks missing folders only where the host has those methods', () => {
    const { createProjectInDefaultFolder: _create, ...withoutDefault } = allMethods
    expect(canvasHostEntryPoints(withoutDefault, fullCanvasCapabilityProfile)).toMatchObject({ projectDefaultFolder: false, projectFolderRelink: true })
    const { relinkProjectFolder: _relink, ...withoutRelink } = allMethods
    expect(canvasHostEntryPoints(withoutRelink, fullCanvasCapabilityProfile)).toMatchObject({ projectDefaultFolder: true, projectFolderRelink: false })
  })

  it('offers deleting an archived project only where the host can confirm and delete it', () => {
    const { deleteProject: _delete, ...withoutDelete } = allMethods
    expect(canvasHostEntryPoints(withoutDelete, fullCanvasCapabilityProfile)).toMatchObject({ projectDelete: false, projectFolderRelink: true })
    expect(canvasHostEntryPoints(allMethods, fullCanvasCapabilityProfile).projectDelete).toBe(true)
  })

  it('shows the balance chip only where the host declared it and can answer the summary', () => {
    const { getAccountSummary: _summary, ...withoutSummary } = allMethods
    expect(canvasHostEntryPoints(withoutSummary, fullCanvasCapabilityProfile).accountSummary).toBe(false)
    const undeclared = resolveCanvasCapabilities({ ...fullCanvasCapabilities, features: { ...fullCanvasCapabilities.features, accountSummary: false } })
    expect(canvasHostEntryPoints(allMethods, undeclared).accountSummary).toBe(false)
    expect(canvasHostEntryPoints(allMethods, v2EquivalentCapabilities).accountSummary).toBe(false)
    expect(canvasHostEntryPoints(allMethods, fullCanvasCapabilityProfile).accountSummary).toBe(true)
  })

  it('quotes a run only where the host declared it and can answer the price list', () => {
    const { getPriceSnapshot: _prices, ...withoutPrices } = allMethods
    expect(canvasHostEntryPoints(withoutPrices, fullCanvasCapabilityProfile).quote).toBe(false)
    const undeclared = resolveCanvasCapabilities({ ...fullCanvasCapabilities, features: { ...fullCanvasCapabilities.features, quote: false } })
    expect(canvasHostEntryPoints(allMethods, undeclared).quote).toBe(false)
    expect(canvasHostEntryPoints(allMethods, fullCanvasCapabilityProfile).quote).toBe(true)
  })

  it('offers saving a mask as an image only where the host takes page-built bytes', () => {
    // The desktop can run a masked edit before it can take the PNG the editor builds.
    const desktopLike = resolveCanvasCapabilities({ ...fullCanvasCapabilities, features: { ...fullCanvasCapabilities.features, imageEditMask: true, byteUpload: false } })
    expect(canvasHostEntryPoints(allMethods, desktopLike).maskAssetSave).toBe(false)
    expect(canvasHostEntryPoints(allMethods, v2EquivalentCapabilities).maskAssetSave).toBe(false)
    expect(canvasHostEntryPoints({}, fullCanvasCapabilityProfile).maskAssetSave).toBe(true)
  })

  it('offers frame selection only where frame extraction can run', () => {
    expect(canvasHostEntryPoints(allMethods, v2EquivalentCapabilities).videoFrames).toBe(false)
    const noFrames = resolveCanvasCapabilities({ ...fullCanvasCapabilities, features: { ...fullCanvasCapabilities.features, frameExtract: false } })
    expect(canvasHostEntryPoints(allMethods, noFrames).videoFrames).toBe(false)
  })

  it('follows the declared clipboard and download switches, which desktop v1 leaves out', () => {
    const { fileDownload: _download, clipboardRead: _clipboard, ...v1Features } = fullCanvasCapabilities.features
    const v1 = resolveCanvasCapabilities({ ...fullCanvasCapabilities, features: v1Features })
    expect(canvasHostEntryPoints(allMethods, v1)).toMatchObject({ menuPaste: false, pageDownload: false, batchDownload: true })
  })

  it('needs every revision method for version history and every package method for the package export', () => {
    for (const name of ['listProjectHistory', 'readProjectRevision', 'restoreProjectRevision', 'inspectProjectRestore'] as const) {
      const { [name]: _missing, ...rest } = allMethods
      expect(canvasHostEntryPoints(rest, fullCanvasCapabilityProfile)).toMatchObject({ projectHistory: false, projectPackageExport: true })
    }
    for (const name of ['previewProjectExport', 'exportProjectPackage', 'cancelProjectExport'] as const) {
      const { [name]: _missing, ...rest } = allMethods
      expect(canvasHostEntryPoints(rest, fullCanvasCapabilityProfile)).toMatchObject({ projectHistory: true, projectPackageExport: false })
    }
  })

  it('drops the node annotation and frame selection handlers the host cannot serve and keeps the rest', () => {
    const handlers = { onAnnotateImage: vi.fn(), onSelectVideoFrame: vi.fn(), onRename: vi.fn() }
    expect(withoutUnavailableNodeEntries(handlers, { imageAnnotation: false, videoFrames: false, imageDownloadRetry: true })).toEqual({ onAnnotateImage: undefined, onSelectVideoFrame: undefined, onRename: handlers.onRename })
    expect(withoutUnavailableNodeEntries(handlers, { imageAnnotation: true, videoFrames: false, imageDownloadRetry: true })).toEqual({ ...handlers, onSelectVideoFrame: undefined })
    expect(withoutUnavailableNodeEntries(handlers, { imageAnnotation: true, videoFrames: true, imageDownloadRetry: true })).toEqual(handlers)
  })

  it('offers 重新下载 on a node only where the host can fetch the kept link again', () => {
    const { retryImageDownload: _retry, ...withoutRetry } = allMethods
    expect(canvasHostEntryPoints(withoutRetry, fullCanvasCapabilityProfile).imageDownloadRetry).toBe(false)
    expect(canvasHostEntryPoints(allMethods, v2EquivalentCapabilities).imageDownloadRetry).toBe(true)
    const handlers = { onRetryImageDownload: vi.fn(), onRename: vi.fn() }
    expect(withoutUnavailableNodeEntries(handlers, { imageAnnotation: true, videoFrames: true, imageDownloadRetry: false })).toEqual({ onRetryImageDownload: undefined, onRename: handlers.onRename })
    expect(withoutUnavailableNodeEntries(handlers, { imageAnnotation: true, videoFrames: true, imageDownloadRetry: true }).onRetryImageDownload).toBe(handlers.onRetryImageDownload)
  })
})
