import { cloneElement, isValidElement, useContext, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { allFeatures } from '../fixtures/open-features'
import { sidebarAccount, sidebarApps, sidebarEntries } from '../fixtures/shell'
import { Dialog } from '../ui/Dialog'
import { OverlayRootContext } from '../ui/Popover'
import { Sidebar } from './Sidebar'
import type { WindowActions } from './WindowControls'

interface RecordedEffect {
  effect: () => void | (() => void)
  deps: readonly unknown[] | undefined
}

const hookHarness = vi.hoisted(() => ({
  active: false,
  stateIndex: 0,
  states: [] as unknown[],
  refIndex: 0,
  refs: [] as { current: unknown }[],
  effects: [] as RecordedEffect[],
  portalInline: false,
}))

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>()
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      if (!hookHarness.active) return actual.useState(initial)
      const index = hookHarness.stateIndex++
      if (!(index in hookHarness.states)) {
        hookHarness.states[index] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      function setState(next: T | ((prev: T) => T)) {
        const previous = hookHarness.states[index] as T
        hookHarness.states[index] = typeof next === 'function' ? (next as (prev: T) => T)(previous) : next
      }
      return [hookHarness.states[index] as T, setState] as const
    },
    useRef<T>(initial: T) {
      if (!hookHarness.active) return actual.useRef(initial)
      const index = hookHarness.refIndex++
      if (!(index in hookHarness.refs)) hookHarness.refs[index] = { current: initial }
      return hookHarness.refs[index] as { current: T }
    },
    useCallback<T extends (...args: never[]) => unknown>(callback: T) {
      if (!hookHarness.active) return actual.useCallback(callback, [])
      return callback
    },
    useEffect(effect: RecordedEffect['effect'], deps?: readonly unknown[]) {
      if (!hookHarness.active) return actual.useEffect(effect, deps)
      hookHarness.effects.push({ effect, deps })
    },
    useSyncExternalStore<T>(subscribe: (onChange: () => void) => () => void, getSnapshot: () => T, getServerSnapshot?: () => T) {
      if (!hookHarness.active) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
      return getServerSnapshot ? getServerSnapshot() : getSnapshot()
    },
  }
})

vi.mock('react-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-dom')>()
  return {
    ...actual,
    createPortal(children: ReactNode, container: Element | DocumentFragment) {
      if (!hookHarness.portalInline) return actual.createPortal(children, container)
      return children
    },
  }
})

const { AppShell } = await import('./AppShell')
const { ReloginDialog } = await import('./ReloginDialog')
const {
  SignedOutShell,
  containSignedOutKeyboardFocus,
  getSignedOutFocusableElements,
  resolveWrappedFocusTarget,
} = await import('./SignedOutShell')

function doNothing() {}

const windowActions: WindowActions = {
  minimize: doNothing,
  toggleMaximize: doNothing,
  close: doNothing,
}

interface ElementProps {
  children?: ReactNode
  className?: string
  ref?: (node: HTMLDivElement | null) => void
  onKeyDown?(event: unknown): void
  [key: string]: unknown
}

function expandComponents(node: ReactNode, stopAt: Set<unknown> = new Set()): ReactNode {
  if (Array.isArray(node)) return node.map((child) => expandComponents(child, stopAt))
  if (!isValidElement<ElementProps>(node)) return node
  if (typeof node.type === 'function' && !stopAt.has(node.type)) {
    const render = node.type as (props: ElementProps) => ReactNode
    return expandComponents(render(node.props), stopAt)
  }
  if (node.props.children === undefined) return node
  return cloneElement(node, undefined, expandComponents(node.props.children, stopAt))
}

function findElement(node: ReactNode, predicate: (element: ReactElement<ElementProps>) => boolean): ReactElement<ElementProps> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate)
      if (found) return found
    }
    return null
  }
  if (!isValidElement<ElementProps>(node)) return null
  if (predicate(node)) return node
  return findElement(node.props.children, predicate)
}

function renderWithHooks(renderFn: () => ReactNode, resetStates = true, stopAt?: Set<unknown>): ReactNode {
  hookHarness.active = true
  if (resetStates) hookHarness.states = []
  hookHarness.stateIndex = 0
  hookHarness.refIndex = 0
  hookHarness.effects = []
  return expandComponents(renderFn(), stopAt)
}

function createWindowStub() {
  const listeners = new Map<string, Set<(event: KeyboardEvent) => void>>()
  return {
    listeners,
    addEventListener(type: string, listener: (event: KeyboardEvent) => void) {
      let bucket = listeners.get(type)
      if (!bucket) {
        bucket = new Set()
        listeners.set(type, bucket)
      }
      bucket.add(listener)
    },
    removeEventListener(type: string, listener: (event: KeyboardEvent) => void) {
      listeners.get(type)?.delete(listener)
    },
    dispatchKeydown(init: { key: string; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; shiftKey?: boolean }) {
      let defaultPrevented = false
      const event = {
        key: init.key,
        ctrlKey: Boolean(init.ctrlKey),
        metaKey: Boolean(init.metaKey),
        altKey: Boolean(init.altKey),
        shiftKey: Boolean(init.shiftKey),
        preventDefault() { defaultPrevented = true },
      } as unknown as KeyboardEvent
      for (const listener of listeners.get('keydown') ?? []) listener(event)
      return defaultPrevented
    },
  }
}

interface FakeNodeOptions {
  tagName?: string
  id?: string
  tabIndex?: number
  disabled?: boolean
  inert?: boolean
  hidden?: boolean
  ariaHidden?: boolean
  display?: string
  visibility?: string
  children?: FakeNode[]
}

class FakeNode {
  readonly tagName: string
  readonly id: string
  readonly tabIndex: number
  readonly disabled: boolean
  readonly inert: boolean
  readonly hidden: boolean
  readonly ariaHidden: boolean
  readonly display: string
  readonly visibility: string
  readonly children: FakeNode[]
  parentElement: FakeNode | null = null
  focusedCount = 0
  lastFocusOptions: FocusOptions | undefined

  constructor(options: FakeNodeOptions = {}) {
    this.tagName = options.tagName ?? 'div'
    this.id = options.id ?? ''
    this.tabIndex = options.tabIndex ?? -1
    this.disabled = Boolean(options.disabled)
    this.inert = Boolean(options.inert)
    this.hidden = Boolean(options.hidden)
    this.ariaHidden = Boolean(options.ariaHidden)
    this.display = options.display ?? 'block'
    this.visibility = options.visibility ?? 'visible'
    this.children = options.children ?? []
    for (const child of this.children) child.parentElement = this
  }

  closest(selector: string): FakeNode | null {
    const checks = selector.split(',').map((part) => part.trim())
    let current: FakeNode | null = this
    while (current) {
      for (const check of checks) {
        if (check === '[inert]' && current.inert) return current
        if (check === '[hidden]' && current.hidden) return current
        if (check === '[aria-hidden="true"]' && current.ariaHidden) return current
      }
      current = current.parentElement
    }
    return null
  }

  querySelectorAll(): FakeNode[] {
    const collected: FakeNode[] = []
    const visit = (node: FakeNode) => {
      for (const child of node.children) {
        if (!child.disabled && (child.tagName === 'button' || child.tagName === 'input' || child.tagName === 'a' || child.tabIndex >= 0)) {
          collected.push(child)
        }
        visit(child)
      }
    }
    visit(this)
    return collected
  }

  focus(options?: FocusOptions) {
    this.focusedCount += 1
    this.lastFocusOptions = options
    activeElementStub.current = this
  }
}

const activeElementStub: { current: FakeNode | null } = { current: null }

afterEach(() => {
  hookHarness.active = false
  hookHarness.stateIndex = 0
  hookHarness.states = []
  hookHarness.refIndex = 0
  hookHarness.refs = []
  hookHarness.effects = []
  hookHarness.portalInline = false
  activeElementStub.current = null
  vi.unstubAllGlobals()
})

describe('SignedOutShell', () => {
  it('renders a full-window signed-out shell without Sidebar and marks signed-out overlay state', () => {
    const html = renderToStaticMarkup(
      <SignedOutShell
        platform="windows"
        theme="light"
        overHero
        windowActions={windowActions}
        toast={{ key: 1, text: '验证码已发送', actionLabel: '知道了', onAction: doNothing }}
        overlays={<div className="custom-overlay">声明弹窗</div>}
      >
        <section className="login-card">登录表单</section>
      </SignedOutShell>,
    )

    expect(html).not.toContain('xm-sidebar')
    expect(html).not.toContain('<aside')
    expect(html).not.toContain('Ctrl K')
    expect(html).not.toContain('⌘K')
    expect(html).toContain('class="xm-app" data-theme="light" data-platform="windows"')
    expect(html).toContain('<main class="xm-signed-out over-hero"><div class="xm-drag-strip"></div><section class="login-card">登录表单</section>')
    expect(html).toContain('class="xm-window-controls"')
    expect(html).toContain('class="xm-overlay-root" data-signed-out="true"')
    expect(html).not.toContain('data-collapsed=')
    expect(html).toContain('<div class="custom-overlay">声明弹窗</div>')
    expect(html).toContain('class="xm-toast" role="status"')
    expect(html).toContain('验证码已发送')
    expect(html).toContain('知道了')
  })

  it('shows WindowControls on Windows/Linux (with maximized restore state) and omits them on macOS', () => {
    const linuxHtml = renderToStaticMarkup(
      <SignedOutShell platform="linux" theme="dark" maximized windowActions={windowActions}>
        <div>登录</div>
      </SignedOutShell>,
    )
    // 弹窗底下那一排跟着弹窗画，没开弹窗就只有自己这一排；开着的样子在 e2e/panels/window-drag.mjs 里核对。
    expect(linuxHtml.match(/class="xm-window-controls"/g)).toHaveLength(1)
    expect(linuxHtml).toContain('aria-label="还原"')

    const macHtml = renderToStaticMarkup(
      <SignedOutShell platform="macos" theme="light" windowActions={windowActions}>
        <div>登录</div>
      </SignedOutShell>,
    )
    expect(macHtml).not.toContain('xm-window-controls')
  })

  it('keeps AppShell DOM and data-collapsed contract completely intact', () => {
    const appHtml = renderToStaticMarkup(
      <AppShell
        platform="windows"
        theme="light"
        insideApp
        windowActions={windowActions}
        toast={{ key: 1, text: '已保存' }}
        topBar={{}}
        version={{ onOpen: () => undefined }}
        sidebar={{
          openFeatures: allFeatures,
          entries: sidebarEntries,
          apps: sidebarApps,
          account: sidebarAccount,
          activeId: 'home',
          onNavigate: doNothing,
          onBrand: doNothing,
          onSearch: doNothing,
          onRecharge: doNothing,
          onReloadBalance: doNothing,
          onOpenAccount: doNothing,
        }}
      >
        <div>工作区</div>
      </AppShell>,
    )

    expect(appHtml).toContain('class="xm-sidebar collapsed"')
    expect(appHtml).toContain('<main class="xm-main wide">')
    expect(appHtml).toContain('class="xm-overlay-root" data-collapsed="true"')
    expect(appHtml).not.toContain('data-signed-out')
  })

  it('provides OverlayRootContext to children and overlays once the overlay root mounts', () => {
    function OverlayProbe() {
      const overlayRoot = useContext(OverlayRootContext)
      return <span data-has-root={String(Boolean(overlayRoot))} />
    }

    const fakeOverlayElement = { nodeType: 1 } as unknown as HTMLDivElement
    const stopAt = new Set<unknown>([OverlayProbe])

    let tree = renderWithHooks(() => (
      <SignedOutShell platform="windows" theme="light" windowActions={windowActions} overlays={<OverlayProbe />}>
        <OverlayProbe />
      </SignedOutShell>
    ), true, stopAt)
    const initialProvider = findElement(tree, (element) => 'value' in element.props)
    expect(initialProvider?.props.value).toBeNull()

    const overlayRootElement = findElement(tree, (element) => element.props.className === 'xm-overlay-root')
    expect(typeof overlayRootElement?.props.ref).toBe('function')
    overlayRootElement?.props.ref?.(fakeOverlayElement)

    tree = renderWithHooks(() => (
      <SignedOutShell platform="windows" theme="light" windowActions={windowActions} overlays={<OverlayProbe />}>
        <OverlayProbe />
      </SignedOutShell>
    ), false, stopAt)
    const mountedProvider = findElement(tree, (element) => 'value' in element.props)
    expect(mountedProvider?.props.value).toBe(fakeOverlayElement)
  })

  it('does not register Ctrl+K or Cmd+K global shortcut listeners unlike AppShell', () => {
    const windowStub = createWindowStub()
    vi.stubGlobal('window', windowStub)

    for (const platform of ['windows', 'macos'] as const) {
      renderWithHooks(() => (
        <SignedOutShell platform={platform} theme="light" windowActions={windowActions}>
          <div>登录</div>
        </SignedOutShell>
      ))
      const cleanups = hookHarness.effects.map(({ effect }) => effect()).filter(Boolean)
      expect(windowStub.listeners.get('keydown')?.size ?? 0).toBe(0)
      expect(windowStub.dispatchKeydown({ key: 'k', ctrlKey: true })).toBe(false)
      expect(windowStub.dispatchKeydown({ key: 'k', metaKey: true })).toBe(false)
      for (const cleanup of cleanups) cleanup?.()
    }

    const onSearch = vi.fn()
    renderWithHooks(() => (
      <AppShell
        platform="windows"
        theme="light"
        windowActions={windowActions}
        topBar={{}}
        version={{ onOpen: () => undefined }}
        sidebar={{
          openFeatures: allFeatures,
          entries: sidebarEntries,
          apps: sidebarApps,
          account: sidebarAccount,
          activeId: 'home',
          onNavigate: doNothing,
          onBrand: doNothing,
          onSearch,
          onRecharge: doNothing,
          onReloadBalance: doNothing,
          onOpenAccount: doNothing,
        }}
      >
        <div>首页</div>
      </AppShell>
    ), true, new Set<unknown>([Sidebar]))
    const appCleanups = hookHarness.effects.map(({ effect }) => effect()).filter(Boolean)
    expect(windowStub.listeners.get('keydown')?.size).toBe(1)
    expect(windowStub.dispatchKeydown({ key: 'k', ctrlKey: true })).toBe(true)
    expect(onSearch).toHaveBeenCalledTimes(1)
    for (const cleanup of appCleanups) cleanup?.()
  })

  it('confines keyboard focusable elements strictly within the signed-out full-window container', () => {
    const emailInput = new FakeNode({ tagName: 'input', id: 'email', tabIndex: 0 })
    const forgotButton = new FakeNode({ tagName: 'button', id: 'forgot', tabIndex: 0 })
    const disabledButton = new FakeNode({ tagName: 'button', id: 'disabled-submit', tabIndex: 0, disabled: true })
    const hiddenLink = new FakeNode({ tagName: 'a', id: 'hidden-link', tabIndex: 0, hidden: true })
    const ariaHiddenButton = new FakeNode({ tagName: 'button', id: 'sr-hidden', tabIndex: 0, ariaHidden: true })
    const displayNoneButton = new FakeNode({ tagName: 'button', id: 'css-hidden', tabIndex: 0, display: 'none' })
    const winControlButton = new FakeNode({ tagName: 'button', id: 'win-close', tabIndex: -1 })
    const toastAction = new FakeNode({ tagName: 'button', id: 'toast-action', tabIndex: 0 })
    const main = new FakeNode({
      tagName: 'main',
      id: 'signed-out-main',
      children: [emailInput, forgotButton, disabledButton, hiddenLink, ariaHiddenButton, displayNoneButton, winControlButton],
    })
    const overlayRoot = new FakeNode({ tagName: 'div', id: 'overlay-root', children: [toastAction] })
    const appRoot = new FakeNode({ tagName: 'div', id: 'xm-app', children: [main, overlayRoot] })
    const outsideButton = new FakeNode({ tagName: 'button', id: 'outside-shell', tabIndex: 0 })
    new FakeNode({ tagName: 'body', children: [appRoot, outsideButton] })

    vi.stubGlobal('HTMLElement', FakeNode)
    vi.stubGlobal('getComputedStyle', (element: FakeNode) => ({ display: element.display, visibility: element.visibility }))
    vi.stubGlobal('document', {
      get activeElement() {
        return activeElementStub.current
      },
    })

    const focusables = getSignedOutFocusableElements(appRoot as unknown as HTMLElement)
    expect(focusables.map((node) => (node as unknown as FakeNode).id)).toEqual(['email', 'forgot', 'toast-action'])
    expect(focusables.includes(outsideButton as unknown as HTMLElement)).toBe(false)
    expect(focusables.includes(winControlButton as unknown as HTMLElement)).toBe(false)

    expect(resolveWrappedFocusTarget(focusables, toastAction as unknown as Element, false)).toBe(emailInput)
    expect(resolveWrappedFocusTarget(focusables, emailInput as unknown as Element, true)).toBe(toastAction)
    expect(resolveWrappedFocusTarget(focusables, forgotButton as unknown as Element, false)).toBeNull()

    const tree = renderWithHooks(() => (
      <SignedOutShell platform="windows" theme="light" windowActions={windowActions}>
        <div>登录</div>
      </SignedOutShell>
    ))
    const shellAppElement = findElement(tree, (element) => element.props.className === 'xm-app')
    expect(shellAppElement?.props.onKeyDown).toBe(containSignedOutKeyboardFocus)

    activeElementStub.current = toastAction
    let tabPrevented = false
    shellAppElement?.props.onKeyDown?.({
      key: 'Tab',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      nativeEvent: { isComposing: false },
      currentTarget: appRoot,
      preventDefault() { tabPrevented = true },
    })
    expect(tabPrevented).toBe(true)
    expect(activeElementStub.current).toBe(emailInput)

    let shiftTabPrevented = false
    shellAppElement?.props.onKeyDown?.({
      key: 'Tab',
      shiftKey: true,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      nativeEvent: { isComposing: false },
      currentTarget: appRoot,
      preventDefault() { shiftTabPrevented = true },
    })
    expect(shiftTabPrevented).toBe(true)
    expect(activeElementStub.current).toBe(toastAction)

    // Dialog opens -> main becomes inert -> Tab from dialog panel enters dialog focusables only.
    const dialogClose = new FakeNode({ tagName: 'button', id: 'dialog-close', tabIndex: 0 })
    const dialogPanel = new FakeNode({ tagName: 'div', id: 'dialog-panel', tabIndex: -1, children: [dialogClose] })
    const inertMain = new FakeNode({ tagName: 'main', inert: true, children: [emailInput, forgotButton] })
    const dialogOverlay = new FakeNode({ tagName: 'div', children: [dialogPanel] })
    const appWithDialog = new FakeNode({ tagName: 'div', children: [inertMain, dialogOverlay] })

    const dialogFocusables = getSignedOutFocusableElements(appWithDialog as unknown as HTMLElement)
    expect(dialogFocusables.map((node) => (node as unknown as FakeNode).id)).toEqual(['dialog-close'])

    activeElementStub.current = dialogPanel
    let dialogTabPrevented = false
    shellAppElement?.props.onKeyDown?.({
      key: 'Tab',
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      nativeEvent: { isComposing: false },
      currentTarget: appWithDialog,
      preventDefault() { dialogTabPrevented = true },
    })
    expect(dialogTabPrevented).toBe(true)
    expect(activeElementStub.current).toBe(dialogClose)
  })

  it('keeps the recovery action next to the copyable reauthentication code', () => {
    hookHarness.portalInline = true
    const html = renderToStaticMarkup(
      <OverlayRootContext.Provider value={{} as HTMLElement}>
        <ReloginDialog
          name="Alex" accountLabel="alex@example.com"
          error="登录失败" problemCode="P05-app-net" errorAction={{ label: '重新打开星芒', onSelect: doNothing }}
          onSubmit={doNothing} onForgotPassword={doNothing} onSwitchAccount={doNothing}
        />
      </OverlayRootContext.Provider>,
    )
    expect(html).toContain('登录失败')
    expect(html).toContain('重新打开星芒')
    expect(html).toContain('P05-app-net')
    expect(html).toContain('aria-label="复制问题编号"')
  })

  it('keeps ReloginDialog and Dialog rendering intact inside OverlayRootContext', () => {
    hookHarness.portalInline = true
    const fakeRoot = {} as unknown as HTMLElement
    const html = renderToStaticMarkup(
      <OverlayRootContext.Provider value={fakeRoot}>
        <ReloginDialog
          name="Alex"
          accountLabel="alex@example.com"
          onSubmit={doNothing}
          onForgotPassword={doNothing}
          onSwitchAccount={doNothing}
        />
      </OverlayRootContext.Provider>,
    )
    expect(html).toContain('role="dialog" aria-modal="true" aria-label="重新登录"')
    expect(html).toContain('class="xm-dialog xm-relogin"')
    expect(html).toContain('<div class="xm-field-box"><svg')
    expect(html).toContain('aria-invalid="false"')
    expect(html).toContain('role="alert"></div>')
    expect(html).toContain('当前页面与未发送的内容会保留')

    const signedOutDialog = renderToStaticMarkup(
      <OverlayRootContext.Provider value={fakeRoot}>
        <Dialog label="用户协议" width={520} onClose={doNothing}>
          <p>服务条款正文</p>
        </Dialog>
      </OverlayRootContext.Provider>,
    )
    expect(signedOutDialog).toContain('aria-label="用户协议"')
    expect(signedOutDialog).toContain('服务条款正文')
  })
})
