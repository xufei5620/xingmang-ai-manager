import fs from 'node:fs'
import path from 'node:path'
import { app, BrowserWindow, MessageChannelMain, powerMonitor, shell, systemPreferences, utilityProcess, type MessagePortMain } from 'electron'
import { trustedCommandEnvironment } from '../command-runner'
import type { UiAccountLease, UiPlatformId } from '../ui-bridge/core/common'
import { findSpeechEngine, speechEngineDirectories } from './engine-package'
import { createMicrophoneAccess, describesMicrophoneUse } from './microphone-access'
import { speechDetectorModel, speechModelBucketDirectory, speechModelFiles, speechVoiceModel } from './model-files'
import { createSpeechModelStore } from './model-store'
import { createRecognizerProcess } from './recognizer-process'
import { openRecorder } from './recorder-window'
import { createSpeechServiceFromParts, type SpeechOwnerChange, type SpeechService } from './service'

/**
 * 把听写接到真的 Electron 上。整个目录里只有这个文件引用 Electron 的值，别的都能在用例里换掉。
 * 建的时候不联网、不起进程、不碰麦克风，真用到再做。
 */
export interface SpeechServiceOptions {
  /** 软件自己的数据目录。语音包放在它下面的 speech-models。 */
  readonly userDataPath: string
  currentLease(): UiAccountLease | null
  /** 听写只在这个窗口看得见时进行。 */
  mainWindow(): BrowserWindow | null
  /** 下载语音包用的那条网络，跟装工具用同一条。 */
  readonly fetch: typeof fetch
  readonly log: (level: 'info' | 'warn', event: string, message: string, detail?: string) => void
}

function uiPlatform(platform: NodeJS.Platform): UiPlatformId {
  return platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux'
}

/**
 * 识别进程里跑第三方的本机库，环境只给这几样。识别库自己会读环境变量决定从哪加载后端，
 * 别的软件留下的、客户的密钥都不带进去。
 */
const recognizerVariables: ReadonlySet<string> = new Set(['systemroot', 'windir', 'systemdrive', 'path', 'temp', 'tmp', 'tmpdir', 'lang', 'lc_all'])

export function recognizerEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(trustedCommandEnvironment(environment))
    .filter(([name]) => recognizerVariables.has(name.toLowerCase())))
}

function describesMicrophone(platform: NodeJS.Platform): boolean {
  if (platform !== 'darwin') return true
  try {
    return describesMicrophoneUse(fs.readFileSync(path.join(process.resourcesPath, '..', 'Info.plist'), 'latin1'))
  } catch {
    return false
  }
}

/** Windows 上收到任务栏的窗口也算 visible，要连着最小化一起看。 */
export function isMainWindowVisible(window: BrowserWindow | null): boolean {
  return window !== null && !window.isDestroyed() && window.isVisible() && !window.isMinimized()
}

export function watchMainWindow(window: BrowserWindow | null, listener: (change: SpeechOwnerChange) => void): () => void {
  if (!window || window.isDestroyed()) {
    listener('gone')
    return () => undefined
  }
  const contents = window.webContents
  function gone(): void { listener('gone') }
  function away(): void { listener('away') }
  function navigated(details: { isMainFrame: boolean, isSameDocument: boolean }): void {
    if (details.isMainFrame && !details.isSameDocument) gone()
  }
  window.on('closed', gone)
  window.on('hide', away)
  window.on('minimize', away)
  contents.on('render-process-gone', gone)
  contents.on('did-start-navigation', navigated)
  powerMonitor.on('suspend', away)
  powerMonitor.on('lock-screen', away)
  return () => {
    powerMonitor.removeListener('suspend', away)
    powerMonitor.removeListener('lock-screen', away)
    if (window.isDestroyed()) return
    window.removeListener('closed', gone)
    window.removeListener('hide', away)
    window.removeListener('minimize', away)
    contents.removeListener('render-process-gone', gone)
    contents.removeListener('did-start-navigation', navigated)
  }
}

export function createSpeechService(options: SpeechServiceOptions): SpeechService {
  const { platform, arch } = process
  const directory = path.join(options.userDataPath, 'speech-models')
  const engineDirectory = findSpeechEngine(speechEngineDirectories({
    isPackaged: app.isPackaged, resourcesPath: process.resourcesPath, appPath: app.getAppPath(),
  }), platform, arch)
  const open = engineDirectory !== null && speechModelBucketDirectory !== null && describesMicrophone(platform)
  options.log('info', 'speech.availability', open ? '语音听写可以用' : '语音听写没开放',
    `识别库${engineDirectory ? '在' : '不在'}，语音包地址${speechModelBucketDirectory ? '已定' : '待定'}`)

  return createSpeechServiceFromParts<MessagePortMain>({
    open,
    platform: uiPlatform(platform),
    currentLease: options.currentLease,
    models: createSpeechModelStore({ directory, files: speechModelFiles, bucketDirectory: speechModelBucketDirectory, fetch: options.fetch }),
    recognizer: createRecognizerProcess({
      fork: () => utilityProcess.fork(path.join(__dirname, 'recognizer-worker.js'), [], {
        serviceName: 'Speech recognizer',
        env: recognizerEnvironment(process.env),
        execArgv: [],
        // 不用当前目录和临时目录：别人能往那里放同名的库。
        cwd: path.dirname(app.getPath('exe')),
        stdio: 'ignore',
      }),
      engine: {
        modulesDirectory: engineDirectory ?? '',
        modelPath: path.join(directory, speechVoiceModel.name),
        detectorPath: path.join(directory, speechDetectorModel.name),
      },
      files: speechModelFiles.map((file) => ({ path: path.join(directory, file.name), bytes: file.bytes, sha256: file.sha256 })),
      log: options.log,
    }),
    microphone: createMicrophoneAccess({
      platform: uiPlatform(platform),
      mediaStatus: () => systemPreferences.getMediaAccessStatus('microphone'),
      askSystem: () => systemPreferences.askForMediaAccess('microphone'),
      openAddress: (address) => shell.openExternal(address),
    }),
    isOwnerVisible: () => isMainWindowVisible(options.mainWindow()),
    createAudioChannel() {
      const { port1, port2 } = new MessageChannelMain()
      return { recorder: port1, recognizer: port2 }
    },
    openRecorder: (audio, events) => openRecorder({
      createWindow: (windowOptions) => new BrowserWindow(windowOptions),
      createChannel: () => new MessageChannelMain(),
      preloadPath: path.join(__dirname, 'recorder-preload.js'),
    }, audio, events),
    watchOwner: (listener) => watchMainWindow(options.mainWindow(), listener),
    log: options.log,
  })
}
