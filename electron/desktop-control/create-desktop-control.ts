import { spawn } from 'node:child_process'
import path from 'node:path'
import { app, BrowserWindow, globalShortcut, MessageChannelMain, powerMonitor, screen, shell, type Rectangle } from 'electron'
import type { UiAccountTicket } from '../bootstrap/ui-domains/types'
import { trustedCommandEnvironment } from '../command-runner'
import { resolveRelocatedPath } from '../relocated-folders'
import type { DesktopApp, DesktopSystemPermission } from '../ui-bridge/core/desktop-control-contract'
import { AgentError, startAgentProcess } from './agent-process'
import { openDesktopChatAccess, type DesktopChatAccess } from './chat-access'
import { createUnreleasedComponent, type DesktopComponent } from './component'
import { holdEscapeKey } from './escape-key'
import { openOperationBar } from './operation-bar-window'
import { createDesktopOperator, type OperatorParts } from './operator'
import { createPreferenceStore } from './preferences'
import type { ProgramIdentity } from './program-identity'
import type { AgentRect, AgentWindow } from './protocol'
import { displayScreenText } from './screen-text'
import { createDesktopControlHost, type DesktopControlHost, type DesktopControlHostParts } from './service'
import { desktopControlChoices } from './settings'

/**
 * 把电脑操控接到真的 Electron 上。整个目录里只有这个文件引用 Electron 的值，别的都能在用例里换掉。
 * 建的时候不联网、不起程序、不占快捷键，客户打开了、AI 请求了才做。
 */

export interface DesktopControlOptions {
  readonly platform: NodeJS.Platform
  /** 软件自己的数据目录，设置放在它下面的 desktop-control。 */
  readonly userDataDirectory: string
  readonly version: string
  readonly elevated: boolean
  readonly remote: DesktopControlHostParts['remote']
  captureAccount(): UiAccountTicket | null
  mainWindow(): BrowserWindow | null
  readonly log: DesktopControlHostParts['log']
  /** 会看屏幕、动鼠标键盘的那个程序。还没有放出来，不传就是用不了。 */
  readonly component?: DesktopComponent
}

export interface DesktopControl extends DesktopControlHost {
  /**
   * 给对话服务：每起一个命令行工具进程开一份，进程退了就关。这个系统上用不了给 null。
   * 怎么接见 docs/1.0/20 第 9 节。
   */
  openChatAccess(conversation: { readonly conversationId: string, readonly providerName: string }): Promise<DesktopChatAccess | null>
}

/** 助手只要这几样环境变量。别的软件留下的、客户的密钥都不带进去。 */
const agentVariables: ReadonlySet<string> = new Set(['systemroot', 'windir', 'systemdrive', 'temp', 'tmp', 'tmpdir', 'lang', 'lc_all'])

export function agentEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(trustedCommandEnvironment(environment)).filter(([name]) => agentVariables.has(name.toLowerCase())))
}

const permissionPages: Readonly<Record<DesktopSystemPermission, string>> = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screenRecording: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
}

/** 收到托盘里了。 */
function isPutAway(window: BrowserWindow): boolean {
  return !window.isVisible() && !window.isMinimized()
}

/**
 * 锁屏、睡眠、主窗口没了或者收到托盘，操控都直接停。最小化不算：客户点“查看桌面”就是把它最小化。
 * 现在就已经是这样的，当场叫。
 */
export function watchInterruptions(window: BrowserWindow | null, onInterrupted: () => void): () => void {
  if (!window || window.isDestroyed() || isPutAway(window) || powerMonitor.getSystemIdleState(60) === 'locked') {
    onInterrupted()
    return () => undefined
  }
  const shown = window
  const contents = window.webContents
  function navigated(details: { isMainFrame: boolean, isSameDocument: boolean }): void {
    if (details.isMainFrame && !details.isSameDocument) onInterrupted()
  }
  // Mac 上整个被别的窗口盖住也会叫 hide，那时窗口其实还开着。
  function hidden(): void {
    if (isPutAway(shown)) onInterrupted()
  }
  window.on('closed', onInterrupted)
  window.on('hide', hidden)
  contents.on('render-process-gone', onInterrupted)
  contents.on('did-start-navigation', navigated)
  powerMonitor.on('suspend', onInterrupted)
  powerMonitor.on('lock-screen', onInterrupted)
  return () => {
    powerMonitor.removeListener('suspend', onInterrupted)
    powerMonitor.removeListener('lock-screen', onInterrupted)
    if (window.isDestroyed()) return
    window.removeListener('closed', onInterrupted)
    window.removeListener('hide', hidden)
    contents.removeListener('render-process-gone', onInterrupted)
    contents.removeListener('did-start-navigation', navigated)
  }
}

/** 助手报的是屏幕上真实的点数，Windows 缩放时跟 Electron 用的不是一回事。 */
function findWorkArea(bounds: AgentRect, platform: NodeJS.Platform): Rectangle {
  return screen.getDisplayMatching(platform === 'win32' ? screen.screenToDipRect(null, { ...bounds }) : { ...bounds }).workArea
}

const maximumIconLength = 64 * 1024

/** 名字和图标从程序文件里读，不用 AI 报的，也不用窗口标题：标题随时会变，写什么都行。 */
async function describeApp(window: AgentWindow, { id, platform }: ProgramIdentity): Promise<DesktopApp> {
  const fileName = path.win32.basename(window.executablePath).replace(/\.exe$/i, '')
  const name = [window.description, window.productName, fileName].map((value) => displayScreenText(value ?? '', 40)).find(Boolean) ?? '未知软件'
  // Mac 上图标在整个包上，不在里面那个程序文件上。
  const [file, size] = platform === 'darwin' ? [window.executablePath.replace(/(\.app)\/.*$/i, '$1'), 'normal' as const] : [window.executablePath, 'large' as const]
  const icon = await app.getFileIcon(file, { size }).then((image) => image.toDataURL()).catch(() => '')
  return { id, name, ...(icon.startsWith('data:image/png;base64,') && icon.length <= maximumIconLength ? { iconUrl: icon } : {}) }
}

export function createDesktopControl(options: DesktopControlOptions): DesktopControl {
  const { platform, log } = options
  const component = options.component ?? createUnreleasedComponent()
  const toolPlatform = platform === 'win32' || platform === 'darwin' ? platform : null

  function createOperator(hooks: Pick<OperatorParts, 'isOn' | 'readPauseOnInput' | 'publish'>) {
    return createDesktopOperator({
      ...hooks,
      rules: {
        // 别的系统上 `isOn` 永远是 false，走不到这里。
        platform: toolPlatform ?? 'win32',
        own: { installDirectory: path.dirname(app.getPath('exe')), bundleIdPrefix: 'com.xingmang.' },
        browsers: desktopControlChoices.browsers,
      },
      async startAgent({ mode, ...events }) {
        const program = await component.executablePath().catch((error: unknown) => {
          throw new AgentError('agent_gone', error instanceof Error ? error.message : String(error))
        })
        return startAgentProcess({
          ...events,
          hostProcessId: process.pid,
          launch: () => spawn(program, mode === 'operate' ? ['--operate'] : [], {
            stdio: ['pipe', 'pipe', 'ignore'],
            env: agentEnvironment(process.env),
            // 不用当前目录和临时目录：别人能往那里放同名的库。
            cwd: path.dirname(program),
            windowsHide: true,
          }),
        })
      },
      openBar: (near, events) => openOperationBar({
        createWindow: (windowOptions) => new BrowserWindow(windowOptions),
        createChannel: () => new MessageChannelMain(),
        preloadPath: path.join(__dirname, 'operation-bar-preload.js'),
        platform,
      }, findWorkArea(near, platform), events),
      holdEscape: (onPress) => holdEscapeKey(globalShortcut, onPress),
      watchInterruptions: (onInterrupted) => watchInterruptions(options.mainWindow(), onInterrupted),
      describeApp,
      now: () => performance.now(),
      log,
    })
  }

  const host = createDesktopControlHost({
    platform,
    elevated: options.elevated,
    preferences: createPreferenceStore(path.join(resolveRelocatedPath(options.userDataDirectory), 'desktop-control')),
    component,
    remote: options.remote,
    captureAccount: options.captureAccount,
    createOperator,
    openPermission: (permission) => shell.openExternal(permissionPages[permission]),
    minimizeMainWindow: () => options.mainWindow()?.minimize(),
    log,
  })
  const accesses = new Set<DesktopChatAccess>()
  let disposed = false

  return {
    ...host,
    async openChatAccess(conversation) {
      if (!toolPlatform || disposed) return null
      const access = await openDesktopChatAccess({
        platform: toolPlatform, version: options.version, operator: host.operator, isOn: host.isOn, captureAccount: options.captureAccount, log,
      }, conversation)
      if (disposed) {
        await access.close()
        return null
      }
      const opened: DesktopChatAccess = {
        ...access,
        async close() {
          accesses.delete(opened)
          await access.close()
        },
      }
      accesses.add(opened)
      return opened
    },
    dispose() {
      disposed = true
      host.dispose()
      for (const access of accesses) void access.close()
      accesses.clear()
    },
  }
}
