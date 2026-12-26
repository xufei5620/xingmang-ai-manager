import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { canvasFixture, solidPng } from '../../canvas-projects/canvas-fixture.test-support'
import { dataOf } from '../../canvas-projects/canvas-service.test-support'
import { createCanvasRuntime } from './canvas'
import type { UiDomainEnvironment } from './types'

const electron = vi.hoisted(() => ({
  root: '', showOpenDialog: vi.fn(), showSaveDialog: vi.fn(),
  image: { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) },
}))
vi.mock('electron', () => ({
  app: { getAppPath: () => electron.root, getVersion: () => '1.0.0', isPackaged: false },
  clipboard: {}, dialog: { showOpenDialog: electron.showOpenDialog, showSaveDialog: electron.showSaveDialog },
  nativeImage: { createFromBuffer: () => electron.image },
}))

beforeEach(() => {
  electron.root = path.resolve(__dirname, '../../..')
  electron.showOpenDialog.mockReset()
  electron.showSaveDialog.mockReset()
})

async function fixture() {
  const stored = await canvasFixture()
  const realm = () => ({
    captureRecovery: stored.capture, generationDesk: stored.openDesk(), canvasPictureSender: { send: vi.fn(), download: vi.fn() },
    listImageGroups: vi.fn(async () => []), chatCredentials: { prepareGroup: vi.fn(async () => ({ models: [] })) },
    canvasProjects: { listTransferable: vi.fn(async () => []) }, canvasProjectAssets: { readImageOwned: vi.fn() },
  })
  const current = { realm: realm() }
  const currentBusiness = vi.fn(() => current.realm)
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const runtime = createCanvasRuntime({
    platform: 'win32', runtimeLog, userDataDirectory: stored.userData, mainWindow: () => null, currentBusiness,
    captureAccount: () => ({ lease: { siteId: 'xm', userId: stored.state.userId, sessionRevision: stored.state.revision }, isCurrent: () => true }),
  } as unknown as UiDomainEnvironment)
  return { stored, runtime, current, currentBusiness, runtimeLog, realm }
}

describe('canvas runtime', () => {
  it('touches neither the account nor the disk until it is first used', async () => {
    const f = await fixture()
    expect(f.currentBusiness).not.toHaveBeenCalled()
    expect(f.runtime.activeWork?.()).toEqual([{ label: '画布生成', count: 0, mayCost: true }, { label: '画布图片处理', count: 0, mayCost: false }])
    f.runtime.dispose?.()
  })

  it('offers the bundled template and opens it as a new board', async () => {
    const { runtime } = await fixture()
    const [template] = dataOf(await runtime.service.listTemplates())
    expect(template).toMatchObject({ origin: 'official', title: expect.stringMatching(/[\u4e00-\u9fff]/) })
    const board = dataOf(await runtime.service.useTemplate({ templateId: template.templateId }))
    expect(board.document.nodes.length).toBeGreaterThan(0)
    expect(dataOf(await runtime.service.listProjects()).map(({ projectId }) => projectId)).toEqual([board.projectId])
  })

  it('still lists the boards and the own templates when the bundled file is missing', async () => {
    const { runtime, runtimeLog } = await fixture()
    electron.root = path.join(electron.root, 'nowhere')
    expect(dataOf(await runtime.service.listTemplates())).toEqual([])
    expect(runtimeLog.exception).toHaveBeenCalledWith('canvas', 'canvas.templates.failed', expect.any(Error))
    expect(dataOf(await runtime.service.listProjects())).toEqual([])
  })

  it('keeps one folder and one desk per site and takes the ones of the current site', async () => {
    const f = await fixture()
    await f.runtime.service.listAssets({ limit: 1 })
    await f.runtime.service.listClassicProjects()
    expect(f.current.realm.canvasProjects.listTransferable).toHaveBeenCalledOnce()
    const first = f.current.realm
    f.current.realm = f.realm()
    await f.runtime.service.listClassicProjects()
    expect(first.canvasProjects.listTransferable).toHaveBeenCalledOnce()
    expect(f.current.realm.canvasProjects.listTransferable).toHaveBeenCalledOnce()
  })

  it('writes a picture only where the customer said, and nowhere when the window is closed', async () => {
    const { runtime, stored } = await fixture()
    const { assetId } = dataOf(await runtime.service.importPictureBytes({ name: '杯子.png', bytes: await solidPng(4, 4) }))
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: '' })
    expect(await runtime.service.exportPictures({ assetIds: [assetId] })).toMatchObject({ ok: false, error: { code: 'CANCELLED' } })
    const target = path.join(stored.userData, 'out.png')
    electron.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: target })
    expect(dataOf(await runtime.service.exportPictures({ assetIds: [assetId] }))).toEqual({ saved: 1, failed: 0 })
    expect(electron.showSaveDialog).toHaveBeenLastCalledWith(expect.objectContaining({ defaultPath: '杯子.png' }))
  })
})
