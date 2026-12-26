import { EventEmitter } from 'node:events'
import type { BrowserWindow, BrowserWindowConstructorOptions, MessageChannelMain, Rectangle } from 'electron'

/** 假窗口、假消息口：长得像 Electron 的，什么都不真的打开。 */

type Handler = (...values: never[]) => unknown

export class FakePort extends EventEmitter {
  readonly sent: unknown[] = []
  closed = 0
  start(): void { /* 用例直接发事件。 */ }
  close(): void { this.closed += 1 }
  postMessage(message: unknown): void { this.sent.push(message) }
}

export interface FakeChannel {
  readonly port1: FakePort
  readonly port2: FakePort
}

export function createFakeChannel(): FakeChannel {
  return { port1: new FakePort(), port2: new FakePort() }
}

export function asChannel(channel: FakeChannel): MessageChannelMain {
  return channel as unknown as MessageChannelMain
}

export type FakeWindow = ReturnType<typeof createFakeWindow>

export function createFakeWindow(options: BrowserWindowConstructorOptions = {}, loadURL: (url: string) => Promise<void> = async () => undefined) {
  const handlers: Record<string, Handler> = {}
  const state = { destroyed: false, visible: false, minimized: false }
  /** 叫过什么、按什么顺序。 */
  const calls: string[] = []
  const bounds: Rectangle[] = []
  const session = Object.assign(new EventEmitter(), {
    protocol: { handle: (scheme: string, handler: Handler) => { handlers[scheme] = handler } },
    webRequest: { onBeforeRequest: (handler: Handler) => { handlers.request = handler } },
    setPermissionRequestHandler: (handler: Handler) => { handlers.permission = handler },
    setPermissionCheckHandler: (handler: Handler) => { handlers.check = handler },
    setDevicePermissionHandler: (handler: Handler) => { handlers.device = handler },
    setDisplayMediaRequestHandler: (handler: unknown) => { calls.push(`display-media ${String(handler)}`) },
  })
  const posted: Array<{ readonly channel: string, readonly message: unknown, readonly ports: readonly unknown[] }> = []
  const webContents = Object.assign(new EventEmitter(), {
    session,
    setWindowOpenHandler: (handler: Handler) => { handlers.open = handler },
    postMessage: (channel: string, message: unknown, ports: readonly unknown[]) => { posted.push({ channel, message, ports }) },
  })
  const window = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => state.destroyed,
    isVisible: () => state.visible,
    isMinimized: () => state.minimized,
    minimize() { state.minimized = true },
    destroy() {
      if (state.destroyed) return
      state.destroyed = true
      window.emit('closed')
    },
    showInactive() { calls.push('show-inactive'); state.visible = true },
    setContentProtection(on: boolean) { calls.push(`content-protection ${on}`) },
    setAlwaysOnTop(on: boolean, level: string) { calls.push(`on-top ${on} ${level}`) },
    setVisibleOnAllWorkspaces(on: boolean) { calls.push(`all-workspaces ${on}`) },
    setBounds(next: Rectangle) { bounds.push(next) },
    loadURL,
  })
  return { window, options, handlers, state, calls, bounds, session, posted, asWindow: () => window as unknown as BrowserWindow }
}

export function callHandler(handler: Handler | undefined, ...values: unknown[]): unknown {
  if (!handler) throw new Error('nothing was registered')
  return (handler as (...values: unknown[]) => unknown)(...values)
}
