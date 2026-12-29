import { useEffect, useState } from 'react'
import type { WorkHistoryItem, WorkHistoryPage, WorkHistoryQuery } from '../../../core/works-contract'
import type { WorkHistoryProps } from '../../pages/app-center/types'
import type { ToastMessage } from '../../ui/Toast'
import { useLatestRequest } from '../latest-request'
import type { WorksApi } from './HostWork'

interface HistoryView {
  readonly api: WorksApi
  readonly page: WorkHistoryPage
  readonly query: string
  readonly busy: boolean
  readonly error?: string
  readonly detail?: WorkHistoryProps['detail']
  readonly media?: WorkHistoryItem
}

export function useWorkHistory(
  api: WorksApi | undefined,
  showToast: (message: ToastMessage) => void,
  fillComposer: ((text: string) => void) | undefined,
) {
  const [view, setView] = useState<HistoryView>()
  // 接口绑在本次登录上。切换时当前这一帧就要藏起旧记录，不能等下一次读取完成。
  const visible = view?.api === api ? view : undefined
  const list = useLatestRequest()
  const selection = useLatestRequest()

  async function load(input: WorkHistoryQuery) {
    if (!api) return
    const current = list.begin()
    selection.invalidate()
    setView((old) => old?.api === api ? {
      api, query: input.query, busy: true,
      page: { ...old.page, section: input.section ?? old.page.section, offset: input.offset },
    } : undefined)
    const result = await api.listHistory(input).catch(() => null)
    if (!current()) return
    if (result?.ok) {
      const page = result.data
      setView(Object.values(page.counts).some(Boolean) ? { api, page, query: input.query, busy: false } : undefined)
    } else {
      const error = '以前的内容暂时读不到，请重新读取'
      if (!input.section) {
        showToast({ text: error, actionLabel: '重新读取', onAction: () => { if (current()) void load(input) } })
      } else {
        setView((old) => old?.api === api ? { ...old, busy: false, error } : undefined)
      }
    }
  }

  useEffect(() => {
    setView(undefined)
    // 没有作品领域的界面不请求，旧版预览夹具不提供历史接口。
    if (api?.listHistory) void load({ query: '', offset: 0 })
    return () => {
      list.invalidate()
      selection.invalidate()
    }
  }, [api, list, selection])

  function close() {
    selection.invalidate()
    setView((old) => old && { ...old, detail: undefined, media: undefined })
  }

  async function open(item: WorkHistoryItem) {
    if (!visible || visible.busy || item.state !== 'ready') return
    const current = selection.begin()
    if (item.kind === 'image' || item.kind === 'video') {
      setView({ ...visible, media: item })
      return
    }
    setView({ ...visible, detail: { item } })
    const result = await visible.api.readHistory({ id: item.id }).catch(() => null)
    if (!current()) return
    setView({ ...visible, detail: result?.ok ? { item, text: result.data.text } : { item, failed: true } })
  }

  async function copy(text: string) {
    const current = selection.capture()
    try {
      await navigator.clipboard.writeText(text)
      if (current()) showToast({ text: '已复制' })
    } catch {
      if (current()) showToast({ text: '复制失败，请手动选择后复制' })
    }
  }

  async function save() {
    if (!visible?.media) return
    const current = selection.capture()
    const result = await visible.api.saveHistory({ id: visible.media.id }).catch(() => null)
    if (!current()) return
    if (!result?.ok) showToast({ text: result?.error.customerMessage ?? '没有另存成功，请重试' })
    else if (result.data.saved) showToast({ text: '已另存到所选位置' })
  }

  const history: WorkHistoryProps | undefined = visible && {
    page: visible.page, query: visible.query, busy: visible.busy, error: visible.error, detail: visible.detail,
    onOpen: open, onClose: close, onCopy: copy,
    onList: (section, query, offset) => void load({ section, query, offset }),
    onContinue(text) {
      if (!fillComposer) return showToast({ text: '暂时不能开始对话，请先复制文字' })
      close()
      fillComposer(text)
    },
  }
  return { history, media: visible?.media, close, save }
}
