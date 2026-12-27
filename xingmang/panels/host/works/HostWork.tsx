import { useEffect, useRef, useState } from 'react'
import type { WorkKind, WorksDomainService, WorkShortcut, WorkViewBounds } from '../../../core/works-contract'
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

export function watchWorkView(api: Pick<WorksApi, 'subscribe'>, workId: string, onState: (state: WorkViewState) => void, onShortcut: (shortcut: WorkShortcut) => void): () => void {
  let current = true
  const unsubscribe = api.subscribe((event) => {
    if (!current || event.type === 'changed' || event.workId !== workId) return
    if (event.type === 'shortcut') onShortcut(event.shortcut)
    else if (event.state === 'failed') onState({ status: 'failed', message: event.message })
    else onState(event.wantsInternet ? { status: 'open', wantsInternet: true } : { status: 'open' })
  })
  return () => {
    current = false
    unsubscribe()
  }
}

export interface WorkRun {
  /** 问一声作品还开着没有，没有了就叫 onGone。问不到的当作还在，不能把开着的关掉重开。 */
  check(onGone: () => void): Promise<void>
  leave(): void
}

/**
 * 从打开到离开这一页：只在位置真的变了时才告诉主程序。
 * 接口每次现取：同一个人续期会换一份接口，为这个关掉重开，客户在作品里填的就没了。
 */
export function runWork(readApi: () => ViewApi, workId: string, slot: WorkSlot, onState: (state: WorkViewState) => void): WorkRun {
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
  return {
    async check(onGone) {
      const place = slot.measure()
      sent = JSON.stringify(place)
      const result = await readApi().placeWork(place).catch(() => undefined)
      if (current && result?.ok && !result.data.placed) onGone()
    },
    leave() {
      current = false
      unwatch()
      void readApi().closeWork().catch(() => undefined)
    },
  }
}

const told = new Set<string>()

/** 每句话在软件开着的时候只说一次，天天记账的人不用每次打开都看。这次说了没有。 */
export function tellOnce(key: string, tell: () => void): boolean {
  if (told.has(key)) return false
  told.add(key)
  tell()
  return true
}

/** 网页作品打开时要说的话，一次只说得了一句：眼前缺了东西先说为什么，存在哪里下次打开再说。 */
export function tellAboutPage(workId: string, wantsInternet: boolean, showToast: (message: ToastMessage) => void): void {
  if (wantsInternet && tellOnce(`internet:${workId}`, () => showToast({ text: '网页里引用了网上的内容，在这里不会显示' }))) return
  tellOnce(workId, () => showToast({ text: '填写的内容只保存在这台电脑上，移除作品时一起删除' }))
}

export interface HostWorkProps extends Pick<WorkPageProps, 'back' | 'title' | 'onContinue'> {
  readonly api: WorksApi
  readonly workId: string
  readonly kind: WorkKind
  showToast(message: ToastMessage): void
  /** 光标在作品里时按了星芒自己的快捷键，跟在外面按做同一件事。 */
  onShortcut(shortcut: WorkShortcut): void
}

/** 打开以后的那一整页。画面由主程序放在中间那块空地上，这里只管告诉它摆在哪。 */
export function HostWork({ api, workId, kind, showToast, onShortcut, ...page }: HostWorkProps) {
  const slot = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<WorkViewState>({ status: 'opening' })
  const [attempt, setAttempt] = useState(0)

  const latestApi = useRef(api)
  const run = useRef<WorkRun>(undefined)
  const runShortcut = useRef(onShortcut)
  useEffect(() => { runShortcut.current = onShortcut })

  useEffect(() => {
    const renewed = latestApi.current !== api
    latestApi.current = api
    const unsubscribe = watchWorkView(api, workId, setState, (shortcut) => runShortcut.current(shortcut))
    // 切换账号没切成、续上登录以后接口都会换一份，换的那一会儿主程序说的话这边收不到：作品已经收掉的，重新打开。
    if (renewed && state.status !== 'failed') void run.current?.check(reopen)
    return unsubscribe
  }, [api, workId])
  useEffect(() => {
    if (!slot.current) return undefined
    const mine = runWork(() => latestApi.current, workId, createWorkSlot(slot.current), setState)
    run.current = mine
    return () => {
      run.current = undefined
      mine.leave()
    }
  }, [workId, attempt])

  function reopen() {
    // 打不开时那块空地不在页面上，先放回来，下面那次打开才量得到。
    setState({ status: 'opening' })
    setAttempt((count) => count + 1)
  }

  const interactive = kind === 'web' && state.status === 'open'
  const wantsInternet = state.status === 'open' && state.wantsInternet === true
  useEffect(() => {
    if (interactive) tellAboutPage(workId, wantsInternet, showToast)
  }, [interactive, wantsInternet, showToast, workId])

  return (
    <WorkPage {...page} {...workLooks[kind]} state={state} onReload={reopen}>
      <div ref={slot} className="works-slot" />
    </WorkPage>
  )
}
