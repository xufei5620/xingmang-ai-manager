import { describe, expect, it, vi } from 'vitest'
import type { UiTransferPreview } from '../../../../core/device-data-contract'
import { uiOk } from '../result'
import { createDeviceTransfer } from './device-transfer'

type Service = Parameters<typeof createDeviceTransfer>[0]
const preview: UiTransferPreview = { token: 'preview-a', settings: ['界面字号'], conversations: 2, excluded: ['图片'] }
const imported = { added: 1, existing: 1, settings: 0 }

function fixture() {
  const service = {
    chooseTransfer: vi.fn<Service['chooseTransfer']>().mockResolvedValue(uiOk(preview)),
    cancelTransfer: vi.fn<Service['cancelTransfer']>().mockResolvedValue(uiOk({ canceled: true })),
    importTransfer: vi.fn<Service['importTransfer']>().mockResolvedValue(uiOk(imported)),
    exportTransfer: vi.fn<Service['exportTransfer']>().mockResolvedValue(uiOk({ conversations: 2, settings: false })),
  }
  return { ...service, controller: createDeviceTransfer(service), refresh: vi.fn() }
}

describe('transfer for the current login', () => {
  it('discards a late selection without replacing another preview or exposing its token', async () => {
    const { controller, chooseTransfer, cancelTransfer, importTransfer, refresh } = fixture()
    let release!: () => void
    chooseTransfer.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve(uiOk({ ...preview, token: 'old-preview', conversations: 8 }))
    }))
    const pending = controller.choose()
    await controller.choose()
    expect(chooseTransfer).toHaveBeenCalledOnce()
    controller.dismiss()
    await controller.choose()
    release()
    await pending
    expect(cancelTransfer).toHaveBeenCalledExactlyOnceWith({ token: 'old-preview' })
    expect(controller.getState().importState).toEqual({
      status: 'ready', preview: { settings: ['界面字号'], conversations: 2, excluded: ['图片'] },
    })
    await Promise.all([controller.submit('keep', refresh), controller.submit('replace', refresh)])
    expect(importTransfer).toHaveBeenCalledExactlyOnceWith({ token: 'preview-a', replaceSettings: false })
    expect(refresh).toHaveBeenCalledOnce()
    expect(controller.getState().importState).toMatchObject({ status: 'done', summary: expect.stringContaining('跳过 1 段重复对话') })
    controller.dismiss()
    expect(cancelTransfer).toHaveBeenCalledOnce()
  })

  it('releases the prior preview even if the replacement picker is canceled', async () => {
    const { controller, chooseTransfer, cancelTransfer, importTransfer, refresh } = fixture()
    await controller.choose()
    chooseTransfer.mockResolvedValueOnce(uiOk(null))
    await controller.choose()
    await controller.submit('replace', refresh)
    expect(cancelTransfer).toHaveBeenCalledExactlyOnceWith({ token: preview.token })
    expect(controller.getState().importState).toEqual({ status: 'empty' })
    expect(importTransfer).not.toHaveBeenCalled()
  })

  it('requires an explicit replacement for a settings-only file and refuses an empty file', async () => {
    const { controller, chooseTransfer, importTransfer, refresh } = fixture()
    chooseTransfer.mockResolvedValueOnce(uiOk({ ...preview, conversations: 0, settings: [] }))
    await controller.choose()
    await controller.submit('replace', refresh)
    chooseTransfer.mockResolvedValueOnce(uiOk({ ...preview, token: 'settings-only', conversations: 0 }))
    await controller.choose()
    await controller.submit('keep', refresh)
    expect(importTransfer).not.toHaveBeenCalled()
    importTransfer.mockResolvedValueOnce(uiOk({ added: 0, existing: 0, settings: 1 }))
    await controller.submit('replace', refresh)
    expect(importTransfer).toHaveBeenCalledExactlyOnceWith({ token: 'settings-only', replaceSettings: true })
    expect(controller.getState().importState).toMatchObject({ status: 'done', hasConversations: false })
  })

  it('never submits an expired preview again and does not refresh a different login', async () => {
    const { controller, importTransfer, refresh } = fixture()
    importTransfer.mockResolvedValueOnce({ ok: false, error: { code: 'TRANSFER_FAILED', customerMessage: '预览已过期，请重新选择。', retryable: false } })
    await controller.choose()
    await controller.submit('keep', refresh)
    await controller.submit('keep', refresh)
    expect(importTransfer).toHaveBeenCalledOnce()
    expect(controller.getState().importState).toEqual({ status: 'empty', failure: '预览已过期，请重新选择。' })
    await controller.choose()
    const previous = controller.submit('replace', refresh)
    controller.dismiss()
    await previous
    expect(refresh).not.toHaveBeenCalled()
    expect(controller.getState().importState).toEqual({ status: 'empty' })
  })

  it('exports only the checked parts once and returns to the choices on cancel', async () => {
    const { controller, exportTransfer } = fixture()
    await controller.save([])
    await controller.save(['works'])
    expect(exportTransfer).not.toHaveBeenCalled()
    exportTransfer.mockResolvedValueOnce(uiOk(null))
    await controller.save(['settings'])
    expect(controller.getState().exportState).toEqual({ status: 'choosing' })
    await Promise.all([controller.save(['conversations']), controller.save(['settings', 'conversations'])])
    expect(exportTransfer.mock.calls).toEqual([[{ settings: true, conversations: false }], [{ settings: false, conversations: true }]])
    expect(controller.getState().exportState).toMatchObject({ status: 'done', summary: expect.stringContaining('请妥善保管') })
  })

  it('does not show host exceptions or claim an uncertain write failed', async () => {
    const { controller, importTransfer, exportTransfer, refresh } = fixture()
    exportTransfer.mockRejectedValueOnce(new Error('private file name'))
    await controller.save(['settings'])
    expect(controller.getState().exportState).toEqual({ status: 'choosing', failure: '未收到导出结果，请在选择的保存位置检查文件。' })
    controller.dismiss()
    await controller.choose()
    importTransfer.mockRejectedValueOnce(new Error('private conversation'))
    await controller.submit('replace', refresh)
    expect(controller.getState().importState).toEqual({ status: 'empty', failure: '未收到导入结果，请先核对本机设置和导入的对话。' })
  })
})
