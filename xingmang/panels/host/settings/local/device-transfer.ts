import type { DataTransfer } from '../../../pages/settings/DataPage'
import { canImport, type ExportPartId, type ImportSettingsChoice } from '../../../pages/settings/TransferDialogs'
import type { UiDomainApis } from '../../bridge'
import { createLatestRequest } from '../../latest-request'
import { createObservable } from '../../observable'
import { settle } from '../use-loaded'
import type {} from './domains'

type TransferService = Pick<UiDomainApis['deviceData'], 'chooseTransfer' | 'importTransfer' | 'cancelTransfer' | 'exportTransfer'>
type TransferState = Pick<DataTransfer, 'exportState' | 'importState'>

const initial: TransferState = { exportState: { status: 'choosing' }, importState: { status: 'empty' } }

/** 预览编号只留在这次登录的控制器里。替换文件和关窗时归还，提交时只使用一次。 */
export function createDeviceTransfer(service: TransferService) {
  const state = createObservable(initial)
  const latest = createLatestRequest()
  let token: string | undefined

  function release(unused: string | undefined) {
    if (unused !== undefined) void settle(() => service.cancelTransfer({ token: unused }))
  }

  function dismiss() {
    latest.invalidate()
    release(token)
    token = undefined
    state.setState(() => initial)
  }

  async function choose() {
    const { importState, exportState } = state.getState()
    if (exportState.status !== 'choosing' || (importState.status !== 'empty' && importState.status !== 'ready')) return
    const current = latest.begin()
    release(token)
    token = undefined
    state.setState(() => ({ ...initial, importState: { status: 'reading' } }))
    const result = await settle(() => service.chooseTransfer())
    if (!current()) {
      if (result.ok) release(result.data?.token)
      return
    }
    if (!result.ok) {
      state.setState(() => ({ ...initial, importState: { status: 'empty', failure: result.error.customerMessage } }))
    } else if (!result.data) {
      state.setState(() => initial)
    } else {
      const { settings, conversations, excluded } = result.data
      token = result.data.token
      state.setState(() => ({ ...initial, importState: { status: 'ready', preview: { settings, conversations, excluded } } }))
    }
  }

  async function submit(choice: ImportSettingsChoice, onImported: () => void) {
    const { importState } = state.getState()
    if (importState.status !== 'ready' || token === undefined) return
    const { preview } = importState
    if (!('settings' in preview) || !canImport(preview, choice)) return
    const input = { token, replaceSettings: preview.settings.length > 0 && choice === 'replace' }
    token = undefined
    const current = latest.begin()
    state.setState(() => ({ ...initial, importState: { status: 'importing', preview } }))
    const result = await settle(() => service.importTransfer(input))
    if (!result.ok) release(input.token)
    if (!current()) return
    if (!result.ok) {
      // 回执丢失时不能自动重试，也不能断言没有写入。
      const failure = result.error.code === 'UNEXPECTED' ? '未收到导入结果，请先核对本机设置和导入的对话。' : result.error.customerMessage
      state.setState(() => ({ ...initial, importState: { status: 'empty', failure } }))
      return
    }
    const { added, existing, settings } = result.data
    const hasConversations = added + existing > 0
    const copies = hasConversations ? `新增 ${added} 段对话，跳过 ${existing} 段重复对话。` : ''
    const summary = copies + (settings > 0 ? `已替换 ${settings} 项设置。` : '本机设置未更改。')
    state.setState(() => ({ ...initial, importState: { status: 'done', summary, hasConversations } }))
    onImported()
  }

  async function save(parts: readonly ExportPartId[]) {
    const { importState, exportState } = state.getState()
    const input = { settings: parts.includes('settings'), conversations: parts.includes('conversations') }
    if (importState.status !== 'empty' || exportState.status !== 'choosing' || (!input.settings && !input.conversations)) return
    const current = latest.begin()
    state.setState(() => ({ ...initial, exportState: { status: 'exporting' } }))
    const result = await settle(() => service.exportTransfer(input))
    if (!current()) return
    if (!result.ok) {
      const failure = result.error.code === 'UNEXPECTED' ? '未收到导出结果，请在选择的保存位置检查文件。' : result.error.customerMessage
      state.setState(() => ({ ...initial, exportState: { status: 'choosing', failure } }))
    } else if (result.data === null) {
      state.setState(() => initial)
    } else {
      const { settings, conversations } = result.data
      const saved = [settings && '设置', input.conversations && `${conversations} 段对话`].filter(Boolean).join('和')
      const summary = `已导出${saved}。${conversations > 0 ? '文件含对话正文，请妥善保管。' : ''}`
      state.setState(() => ({ ...initial, exportState: { status: 'done', summary } }))
    }
  }

  return { getState: state.getState, subscribe: state.subscribe, choose, submit, save, dismiss }
}
