import { session, WebContentsView, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { accessChannel, layoutChannel, type WorkbenchAccess } from '../contract'
import { resolvePlacement } from './placement'
import { guideChannels, type SetupSummary } from '../setup'
import type { MeterReader } from './meter'
import { createSetupPresentation, parseSettingsViewport, parseSetupSummary, parseViewport } from './guide'

export interface SurfaceOptions {
  appFile: string
  bundle: string
  onAccessChanged?: (ready: boolean) => void
  createBackend?: (
    contents: WebContents, documentUrl: string, onAccess: (allowed: boolean) => void,
    bindMeter: (reader: MeterReader) => void, accountChanged: () => void,
  ) => Promise<() => void>
}

export function isOwner(event: IpcMainEvent | IpcMainInvokeEvent, owner: WebContents, url: string): boolean {
  return !owner.isDestroyed() && event.sender === owner && event.senderFrame !== null
    && event.senderFrame === owner.mainFrame && event.senderFrame.url === url && owner.getURL() === url
}

export function attachSurface(parent: BrowserWindow, options: SurfaceOptions): () => void {
  const owner = parent.webContents
  const hostUrl = pathToFileURL(options.appFile).href
  const panelDir = path.join(options.bundle, 'panel')
  const panelUrl = pathToFileURL(path.join(panelDir, 'index.html')).href
  const files = new Set(['index.html', 'panel.js', 'panel.css'].map((name) => pathToFileURL(path.join(panelDir, name)).href))
  let child: WebContentsView | undefined
  let disposeBackend: (() => void) | undefined
  let meter: MeterReader | undefined
  let accountEpoch = 0
  let request: unknown = null
  let done = false
  let starting = false
  let loaded = false
  let guarding = false
  let access: WorkbenchAccess = options.createBackend ? 'locked' : 'ready'
  const guide = createSetupPresentation()
  let summary: SetupSummary = {}

  function updateGuide(viewport: ReturnType<typeof parseViewport>, force = false) {
    if (guide.change(viewport, force)) {
      const panel = child?.webContents
      if (panel && !panel.isDestroyed() && panel.getURL() === panelUrl) {
        panel.send(guideChannels.view, guide.view())
      }
    }
    place()
  }

  function readSummary(event: IpcMainInvokeEvent, ...args: unknown[]) {
    if (done || args.length || !isOwner(event, owner, hostUrl) || access !== 'ready') {
      throw new Error('此窗口无法读取安装状态。')
    }
    return summary
  }

  function presentGuide(event: IpcMainEvent, input: unknown, ...extra: unknown[]) {
    if (done || !guarding || access !== 'ready' || !isOwner(event, owner, hostUrl)) return
    const viewport = extra.length ? null : parseViewport(input, parent.getContentBounds(), owner.getZoomFactor())
    updateGuide(viewport)
  }

  function presentSettings(event: IpcMainEvent, input: unknown, ...extra: unknown[]) {
    if (done || !guarding || access !== 'ready' || !isOwner(event, owner, hostUrl)) return
    if (guide.view().tool) return
    request = null
    updateGuide(extra.length ? null : parseSettingsViewport(input, parent.getContentBounds(), owner.getZoomFactor()))
  }

  function accountChanged() {
    accountEpoch++
    if (!done && guarding && !owner.isDestroyed() && owner.getURL() === hostUrl) {
      owner.send(guideChannels.invalidate)
    }
  }

  function canRead(event: IpcMainInvokeEvent) {
    return !done && guarding && access === 'ready' && isOwner(event, owner, hostUrl)
  }

  // The host can only see per-tool totals and scrubbed billing rows. Keep
  // account identity, payment actions and the raw API response inside the panel.
  async function readMeter(event: IpcMainInvokeEvent, refresh: unknown, ...extra: unknown[]) {
    const epoch = accountEpoch
    if (!extra.length && typeof refresh === 'boolean' && meter && canRead(event)) {
      const result = await meter.meter(refresh)
      if (accountEpoch === epoch && canRead(event)) {
        const panel = child?.webContents
        if (panel && !panel.isDestroyed() && panel.getURL() === panelUrl) panel.send(guideChannels.balance, result.balance)
        return result
      }
    }
    throw new Error('当前无法读取余额和用量。')
  }

  async function readUsage(event: IpcMainInvokeEvent, input: unknown, ...extra: unknown[]) {
    const epoch = accountEpoch
    if (!extra.length && meter && canRead(event)) {
      const result = await meter.usage(input)
      if (accountEpoch === epoch && canRead(event)) return result
    }
    throw new Error('当前无法读取用量明细。')
  }

  function setAccess(next: WorkbenchAccess) {
    if (done || access === next) return
    access = next
    if (!guarding) return
    // Discard the old page's geometry before the authenticated panel can paint.
    request = null
    summary = {}
    updateGuide(null, next === 'ready')
    if (!owner.isDestroyed() && owner.getURL() === hostUrl) owner.send(accessChannel, access)
    options.onAccessChanged?.(next === 'ready')
  }

  function place() {
    if (!child || done || child.webContents.isDestroyed() || parent.isDestroyed() || owner.isDestroyed()) return
    const zoom = owner.getZoomFactor()
    const area = parent.getContentBounds()
    const locked = guarding && access === 'locked'
    // Keep the native close/minimize controls and draggable titlebar available at any zoom.
    const top = Math.max(36, Math.round(36 * zoom))
    const bounds = !loaded || owner.getURL() !== hostUrl || access === 'failed' ? null
      : locked && area.height > top ? { x: 0, y: top, width: area.width, height: area.height - top }
      : resolvePlacement(guide.placement(request), area, zoom)
    if (bounds) {
      child.webContents.setZoomFactor(zoom)
      child.setBounds(bounds)
    }
    child.setVisible(bounds !== null)
  }

  function unmount() {
    loaded = false
    const current = child
    child = undefined
    const release = disposeBackend
    disposeBackend = undefined
    meter = undefined
    accountEpoch++
    try {
      release?.()
    } finally {
      if (current && !parent.isDestroyed()) parent.contentView.removeChildView(current)
      if (current && !current.webContents.isDestroyed()) current.webContents.close()
    }
  }

  async function mount() {
    starting = true
    try {
      const isolated = session.fromPartition('xm-panel-' + owner.id, { cache: false })
      isolated.setPermissionRequestHandler((_contents, _permission, allow) => allow(false))
      isolated.setPermissionCheckHandler(() => false)
      isolated.webRequest.onBeforeRequest((details, reply) => {
        const asset = details.resourceType === 'image' && details.url.startsWith('data:image/')
        reply({ cancel: !asset && !files.has(details.url) })
      })
      const view = new WebContentsView({
        webPreferences: {
          session: isolated, contextIsolation: true, sandbox: true, nodeIntegration: false,
          webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, devTools: false,
          ...(options.createBackend ? { preload: path.join(options.bundle, 'panel-preload.cjs') } : {}),
        },
      })
      child = view
      const contents = view.webContents
      const fromPanel = (event: IpcMainEvent | IpcMainInvokeEvent) =>
        !done && child === view && isOwner(event, contents, panelUrl)
      contents.ipc.handle(guideChannels.view, (event, ...args: unknown[]) => {
        if (args.length || !fromPanel(event)) throw new Error('此窗口无法读取引导状态。')
        return guide.view()
      })
      contents.ipc.on(guideChannels.rendered, (event, revision: unknown, ...extra: unknown[]) => {
        if (!extra.length && fromPanel(event) && guide.rendered(revision)) place()
      })
      contents.ipc.on(guideChannels.report, (event, value: unknown, ...extra: unknown[]) => {
        if (extra.length || !fromPanel(event) || access !== 'ready') return
        const next = parseSetupSummary(value)
        if (!next) return
        summary = next
        if (!owner.isDestroyed() && owner.getURL() === hostUrl) owner.send(guideChannels.summary, summary)
      })
      contents.ipc.on(guideChannels.measured, (event, revision: unknown, height: unknown, ...extra: unknown[]) => {
        const view = guide.view()
        const id = view.section ?? view.tool
        if (extra.length || !fromPanel(event) || access !== 'ready' || !id
          || view.revision !== revision || typeof height !== 'number'
          || !Number.isSafeInteger(height) || height < 36 || height > (view.section ? 32768 : 512)) return
        if (!owner.isDestroyed() && owner.getURL() === hostUrl) owner.send(guideChannels.size, id, height)
      })
      contents.ipc.on(guideChannels.scroll, (event, revision: unknown, delta: unknown, ...extra: unknown[]) => {
        const current = guide.view()
        if (extra.length || !fromPanel(event) || access !== 'ready' || !current.section
          || revision !== current.revision || typeof delta !== 'number' || !Number.isFinite(delta)) return
        if (!owner.isDestroyed() && owner.getURL() === hostUrl) {
          owner.send(guideChannels.scroll, current.section, Math.max(-4096, Math.min(4096, delta)))
        }
      })
      contents.ipc.on(guideChannels.recharge, (event, revision: unknown, ...extra: unknown[]) => {
        const current = guide.view()
        if (extra.length || !fromPanel(event) || access !== 'ready' || revision !== current.revision
          || !current.section || current.section === 'recharge') return
        if (!owner.isDestroyed() && owner.getURL() === hostUrl) owner.send(guideChannels.recharge, current.section)
      })
      contents.ipc.handle(guideChannels.balance, async (event, refresh: unknown, ...extra: unknown[]) => {
        const epoch = accountEpoch
        if (extra.length || !fromPanel(event) || access !== 'ready' || typeof refresh !== 'boolean' || !meter) return null
        const value = await meter.meter(refresh)
        if (epoch !== accountEpoch || !fromPanel(event) || access !== 'ready') return null
        if (refresh && !owner.isDestroyed() && owner.getURL() === hostUrl) owner.send(guideChannels.refreshed, value)
        return value.balance
      })
      view.setVisible(false)
      parent.contentView.addChildView(view)
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      // Retry and sign-out recovery may reload only the very same bundled document.
      contents.on('will-navigate', (event) => {
        if (event.url !== panelUrl) event.preventDefault()
      })
      contents.on('will-frame-navigate', (event) => {
        if (!event.isMainFrame || event.url !== panelUrl) event.preventDefault()
      })
      contents.on('will-attach-webview', (event) => event.preventDefault())
      contents.on('render-process-gone', () => {
        if (child !== view || done) return
        setAccess('failed')
        unmount()
      })
      let allowed = false
      const release = await options.createBackend?.(contents, panelUrl, (next) => {
        if (done || child !== view || contents.isDestroyed()) return
        allowed = next
        if (loaded) setAccess(allowed ? 'ready' : 'locked')
      }, (reader) => {
        if (!done && child === view) meter = reader
      }, () => {
        if (!done && child === view) accountChanged()
      })
      if (done || child !== view || contents.isDestroyed()) {
        release?.()
        return
      }
      disposeBackend = release
      await contents.loadURL(panelUrl)
      if (child !== view || done || contents.isDestroyed()) return
      loaded = true
      if (options.createBackend) setAccess(allowed ? 'ready' : 'locked')
      place()
    } catch {
      setAccess('failed')
      unmount()
      console.error('星芒服务页初始化失败，请重新打开。')
    } finally {
      starting = false
    }
  }

  function readAccess(event: IpcMainInvokeEvent, ...args: unknown[]): WorkbenchAccess {
    if (done || args.length || !isOwner(event, owner, hostUrl)) throw new Error('此窗口无法读取登录状态。')
    if (!options.createBackend) {
      options.onAccessChanged?.(true)
      return 'ready'
    }
    guarding = true
    if (!child && !starting) {
      setAccess('locked')
      void mount()
    } else place()
    return access
  }

  function present(event: IpcMainEvent, input: unknown) {
    if (done || !isOwner(event, owner, hostUrl) || (guarding && access !== 'ready')) return
    request = resolvePlacement(input, parent.getContentBounds(), owner.getZoomFactor()) ? input : null
    if (request && !child && !starting) void mount()
    else place()
  }

  function hide() {
    request = null
    updateGuide(null)
    child?.setVisible(false)
  }

  function dispose() {
    if (done) return
    done = true
    if (!owner.isDestroyed()) {
      owner.ipc.removeListener(layoutChannel, present)
      owner.ipc.removeHandler(accessChannel)
      owner.ipc.removeHandler(guideChannels.summary)
      owner.ipc.removeHandler(guideChannels.meter)
      owner.ipc.removeHandler(guideChannels.usage)
      owner.ipc.removeListener(guideChannels.settings, presentSettings)
      owner.ipc.removeListener(guideChannels.present, presentGuide)
      owner.removeListener('zoom-changed', place)
      owner.removeListener('did-start-loading', hide)
      owner.removeListener('render-process-gone', hide)
    }
    parent.removeListener('resize', place)
    parent.removeListener('closed', dispose)
    unmount()
  }

  owner.ipc.on(layoutChannel, present)
  owner.ipc.handle(accessChannel, readAccess)
  owner.ipc.handle(guideChannels.summary, readSummary)
  owner.ipc.handle(guideChannels.meter, readMeter)
  owner.ipc.handle(guideChannels.usage, readUsage)
  owner.ipc.on(guideChannels.settings, presentSettings)
  owner.ipc.on(guideChannels.present, presentGuide)
  owner.on('zoom-changed', place)
  owner.on('did-start-loading', hide)
  owner.on('render-process-gone', hide)
  parent.on('resize', place)
  parent.once('closed', dispose)
  return dispose
}
