import { useEffect, useRef, useState } from 'react'
import type { WorkKind, WorksDomainService, WorkViewBounds } from '../../../core/works-contract'
import { WorkPage, type WorkPageProps, type WorkViewState } from '../../pages/works/WorkPage'
import type { IconName } from '../../ui/Icon'
import type { ToastMessage } from '../../ui/Toast'
import type { UiDomainApi } from '../bridge'

declare module '../bridge' {
  interface UiDomainApis { readonly works: UiDomainApi<WorksDomainService> }
}

export type WorksApi = UiDomainApi<WorksDomainService>

/** 各种作品的图标和底色，应用中心、左侧栏、打开以后都用这一份。 */
export const workLooks: Readonly<Record<WorkKind, { readonly icon: IconName; readonly background: string }>> = {
  web: { icon: 'app-window', background: '#f3ebdd' },
  image: { icon: 'image', background: '#e9e8f3' },
  video: { icon: 'film', background: '#e3eef6' },
}

type ViewApi = Pick<WorksApi, 'openWork' | 'placeWork' | 'closeWork'>

export interface WorkSlot {
  /** 这会儿那块空地在哪、上面有没有弹窗盖着。 */
  measure(): { readonly bounds: WorkViewBounds; readonly visible: boolean }
  /** 位置或弹窗变了就叫一声，回一个停下来的办法。 */
  watch(onChange: () => void): () => void
}

/** 开着的弹窗、菜单、搜索框。作品那一层是系统画的，永远在网页上面，有它们时要让开。 */
export const coveringSelector = '.xm-overlay-root .xm-dialog-layer, .xm-overlay-root .xm-popover'

export function createWorkSlot(element: HTMLElement): WorkSlot {
  return {
    measure() {
      const { x, y, width, height } = element.getBoundingClientRect()
      return { bounds: { x: Math.max(0, x), y: Math.max(0, y), width, height }, visible: element.ownerDocument.querySelector(coveringSelector) === null }
    },
    watch(onChange) {
      const resize = new ResizeObserver(onChange)
      resize.observe(element)
      const root = element.ownerDocument.querySelector('.xm-overlay-root')
      const overlays = new MutationObserver(onChange)
      if (root) overlays.observe(root, { childList: true, subtree: true })
      window.addEventListener('resize', onChange)
      return () => {
        resize.disconnect()
        overlays.disconnect()
        window.removeEventListener('resize', onChange)
      }
    },
  }
}

export function watchWorkView(api: Pick<WorksApi, 'subscribe'>, workId: string, onState: (state: WorkViewState) => void): () => void {
  let current = true
  const unsubscribe = api.subscribe((event) => {
    if (!current || event.type !== 'view' || event.workId !== workId) return
    onState(event.state === 'open' ? { status: 'open' } : { status: 'failed', message: event.message })
  })
  return () => {
    current = false
    unsubscribe()
  }
}

/**
 * 从打开到离开这一页：只在位置真的变了时才告诉主程序。
 * 接口每次现取：同一个人续期会换一份接口，为这个关掉重开，客户在作品里填的就没了。
 */
export function runWork(readApi: () => ViewApi, workId: string, slot: WorkSlot, onState: (state: WorkViewState) => void): () => void {
  let current = true
  const first = slot.measure()
  let sent = JSON.stringify(first)
  onState({ status: 'opening' })
  void readApi().openWork({ workId, ...first })
    .then((result) => { if (current && !result.ok) onState({ status: 'failed', message: result.error.customerMessage }) })
    .catch(() => { if (current) onState({ status: 'failed', message: '作品没有打开，请重新打开' }) })
  const unwatch = slot.watch(() => {
    const next = slot.measure()
    const key = JSON.stringify(next)
    if (!current || key === sent) return
    sent = key
    void readApi().placeWork(next).catch(() => undefined)
  })
  return () => {
    current = false
    unwatch()
    void readApi().closeWork().catch(() => undefined)
  }
}

const told = new Set<string>()

/** 每个作品在软件开着的时候只说一次，天天记账的人不用每次打开都看。 */
export function tellOnce(workId: string, tell: () => void): void {
  if (told.has(workId)) return
  told.add(workId)
  tell()
}

export interface HostWorkProps extends Pick<WorkPageProps, 'back' | 'title' | 'onContinue'> {
  readonly api: WorksApi
  readonly workId: string
  readonly kind: WorkKind
  showToast(message: ToastMessage): void
}

/** 打开以后的那一整页。画面由主程序放在中间那块空地上，这里只管告诉它摆在哪。 */
export function HostWork({ api, workId, kind, showToast, ...page }: HostWorkProps) {
  const slot = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<WorkViewState>({ status: 'opening' })
  const [attempt, setAttempt] = useState(0)

  const latestApi = useRef(api)

  useEffect(() => {
    latestApi.current = api
    return watchWorkView(api, workId, setState)
  }, [api, workId])
  useEffect(() => (
    slot.current ? runWork(() => latestApi.current, workId, createWorkSlot(slot.current), setState) : undefined
  ), [workId, attempt])

  function reopen() {
    // 打不开时那块空地不在页面上，先放回来，下面那次打开才量得到。
    setState({ status: 'opening' })
    setAttempt((count) => count + 1)
  }

  const interactive = kind === 'web' && state.status === 'open'
  useEffect(() => {
    if (interactive) tellOnce(workId, () => showToast({ text: '填写的内容只保存在这台电脑上，删除作品时一起删除' }))
  }, [interactive, showToast, workId])

  return (
    <WorkPage {...page} {...workLooks[kind]} state={state} onReload={reopen}>
      <div ref={slot} className="works-slot" />
    </WorkPage>
  )
}
