import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Notification,
  protocol,
  webContents,
  type IpcMainInvokeEvent,
  type MessageBoxOptions,
  type OpenDialogOptions,
  type SaveDialogOptions,
  type WebContents,
} from 'electron'
import {
  canvasPackagedBaseUrl,
  canvasProtocolScheme,
  createCanvasProtocolHandler,
  isAllowedAppNavigationUrl,
  isTrustedIpcSenderUrl,
  type ApplicationUrlPolicy,
} from './canvas-protocol'
import { resolveAllowedExternalUrl } from './security'
import { BoundedFileSizeError, readBoundedUtf8File } from './bounded-file'
import { assertNoReparseComponents, writeAtomicSafeUtf8File } from './safe-local-data'
import type { RelayBackendClient } from './relay-backend'
import type { SystemService } from './system-service'
import type { AppTheme } from './app-settings'
import type { RuntimeLogStore } from './runtime-log'
import { createExternalShellLauncher, type ExternalShellLauncher } from './system-shell'
import { createRendererCrashRecovery, type RendererCrashRecovery } from './renderer-crash-recovery'
import { createWindowResponsivenessGuard, rendererProcessIsOwn } from './window-responsiveness'
import {
  canvasHostChannels,
  type CanvasAbortLocalExportResult,
  type CanvasAccountSummary,
  type CanvasAppearance,
  type CanvasBeginLocalExportResult,
  type CanvasGeneratedVideoAsset,
  type CanvasImageDownloadRetryResult,
  type CanvasPriceSnapshot,
  type CanvasProjectDeleteResult,
  type CanvasProjectImportResult,
  type CanvasReadMediaRangeResult,
  type CanvasWriteLocalExportChunkResult,
} from './canvas-contract'
import { BoundedOperationQueue } from './bounded-operation-queue'
import { isRecord } from './input-guards'
import {
  parseAiAudioRangeReadInput,
  parseAiVideoRangeReadInput,
  parseVideoStudioExportSessionId,
  parseVideoStudioWriteExportChunkInput,
  type AiAssetRangeReadInput,
} from './ipc/parsers/ai-video'
import { aiImageDownloadMessages } from './ai-image-download-messages'
import {
  createLinuxRendererSandboxGate,
  linuxRendererSandboxRefusalMessage,
  readLinuxProcessStatus,
  type LinuxRendererSandboxVerdict,
} from './linux-renderer-sandbox'
import {
  canvasNotificationText,
  canvasSaveFileName,
  parseCanvasAssetQuery,
  parseCanvasAssetId,
  parseCanvasCreateProjectContent,
  parseCanvasImageDownloadRetryInput,
  parseCanvasImageEditInput,
  parseCanvasImageGenerateInput,
  parseCanvasPromptPresetId,
  parseCanvasPromptPresetInput,
  parseCanvasPromptPresetUpdate,
  parseCanvasRenameAssetInput,
  parseCanvasUpdateAssetMetadataInput,
  parseCanvasStartRunInput,
  parseCanvasVideoGenerateInput,
  parseCanvasVideoTaskId,
  requiredCanvasString,
  requiredCanvasText,
} from './canvas-request-parser'
import type { ChatCredentialCoordinator } from './chat-credential-coordinator'
import type { AiImageService } from './ai-image-service'
import type { AiAssetStore } from './ai-asset-store'
import type { AiAudioAssetStore } from './ai-audio-asset-store'
import type { AiVideoAssetStore, AiVideoComposedWriteSession } from './ai-video-asset-store'
import type { AiVideoService } from './ai-video-service'
import type { AiMediaAssetService } from './ai-media-asset-service'
import type { CanvasRunService } from './canvas-run-service'
import { parseCanvasRunPreparationCompletion } from './canvas-run-preparations'
import type { CanvasPromptPresetStore } from './canvas-prompt-preset-store'
import { displayCanvasProjectName, findCanvasWorkflowAssetReferenceNodeIds, type CanvasProjectStore, type CanvasStoredProjectSummary } from './canvas-project-store'
import type { AiAssetsChangedEvent, CanvasProjectListEntry } from './ipc-contract'
import { claimCanvasDefaultProjectFolder, describeCanvasDefaultProjectFolderFailure, releaseCanvasDefaultProjectFolder, releaseCanvasDefaultProjectFolderTree } from './canvas-default-project-folder'
import { findCanvasRunAssetReferences } from './canvas-asset-references'
import type { CanvasProjectAssetContext, CanvasProjectAssetManager } from './canvas-project-asset-manager'
import { computeCanvasGraphRevision } from './canvas-fingerprint'
import { CanvasGenerationAdmission } from './canvas-generation-admission'
import { assertCanvasUploadedImage, CanvasByteUploadAdmission, parseCanvasUploadedImageBytes } from './canvas-byte-upload'
import {
  buildCanvasProjectPackage,
  createCanvasProjectPreviewId,
  maximumCanvasProjectBytes,
  parseCanvasProjectPackage,
  parseCanvasProjectWorkflow,
  readCanvasProjectAssetSources,
  remapCanvasProjectWorkflow,
  type ParsedCanvasProjectPackage,
} from './canvas-project-package'

// Narrow, hand-maintained channel names for the canvas window's own host
// bridge -- deliberately NOT part of ipc-contract.ts's XingmangInvokeContract
// (that contract is exclusively for the main app's window.xingmang bridge,
// consumed from src/). canvas-preload.ts cannot import these as values (I7:
// sandboxed preload scripts cannot require local runtime modules) so it
// duplicates the literals; keep both copies in sync by hand if these ever
// change.
export const canvasHostSaveFileChannel = canvasHostChannels.saveFile
export const canvasHostPickFileChannel = canvasHostChannels.pickFile
export const canvasHostNotifyChannel = canvasHostChannels.notify
export const canvasHostListGroupsChannel = canvasHostChannels.listGroups
export const canvasHostPrepareGroupChannel = canvasHostChannels.prepareGroup
export const canvasHostGenerateImageChannel = canvasHostChannels.generateImage
export const canvasHostEditImageChannel = canvasHostChannels.editImage
export const canvasHostGenerateVideoChannel = canvasHostChannels.generateVideo
export const canvasHostResumeVideoTaskChannel = canvasHostChannels.resumeVideoTask
export const canvasHostRetryImageDownloadChannel = canvasHostChannels.retryImageDownload
export const canvasHostCancelRequestChannel = canvasHostChannels.cancelRequest
export const canvasHostCopyAssetChannel = canvasHostChannels.copyAsset
export const canvasHostSaveAssetChannel = canvasHostChannels.saveAsset
export const canvasHostShowAssetMenuChannel = canvasHostChannels.showAssetMenu
export const canvasHostListAssetsChannel = canvasHostChannels.listAssets
export const canvasHostGetAssetDetailChannel = canvasHostChannels.getAssetDetail
export const canvasHostRenameAssetChannel = canvasHostChannels.renameAsset
export const canvasHostUpdateAssetMetadataChannel = canvasHostChannels.updateAssetMetadata
export const canvasHostMarkAssetUsedChannel = canvasHostChannels.markAssetUsed
export const canvasHostDeleteAssetChannel = canvasHostChannels.deleteAsset
export const canvasHostRestoreAssetChannel = canvasHostChannels.restoreAsset
export const canvasHostPurgeAssetChannel = canvasHostChannels.purgeAsset
export const canvasHostInspectAssetReferencesChannel = canvasHostChannels.inspectAssetReferences
export const canvasHostPickAssetChannel = canvasHostChannels.pickAsset
export const canvasHostImportAssetFileChannel = canvasHostChannels.importAssetFile
export const canvasHostImportAssetBytesChannel = canvasHostChannels.importAssetBytes
export const canvasHostCompleteRunPreparationChannel = canvasHostChannels.completeRunPreparation
export const canvasHostListPromptPresetsChannel = canvasHostChannels.listPromptPresets
export const canvasHostCreatePromptPresetChannel = canvasHostChannels.createPromptPreset
export const canvasHostUpdatePromptPresetChannel = canvasHostChannels.updatePromptPreset
export const canvasHostDeletePromptPresetChannel = canvasHostChannels.deletePromptPreset
export const canvasHostStartRunChannel = canvasHostChannels.startRun
export const canvasHostCancelRunChannel = canvasHostChannels.cancelRun
export const canvasHostListRunsChannel = canvasHostChannels.listRuns
export const canvasHostExportProjectChannel = canvasHostChannels.exportProject
export const canvasHostPreviewProjectChannel = canvasHostChannels.previewProject
export const canvasHostImportProjectChannel = canvasHostChannels.importProject
export const canvasHostListProjectsChannel = canvasHostChannels.listProjects
export const canvasHostCreateProjectChannel = canvasHostChannels.createProject
export const canvasHostOpenProjectChannel = canvasHostChannels.openProject
export const canvasHostSaveProjectChannel = canvasHostChannels.saveProject
export const canvasHostRenameProjectChannel = canvasHostChannels.renameProject
export const canvasHostDuplicateProjectChannel = canvasHostChannels.duplicateProject
export const canvasHostSetProjectArchivedChannel = canvasHostChannels.setProjectArchived
export const canvasHostCloseProjectChannel = canvasHostChannels.closeProject
export const canvasHostCreateProjectInDefaultFolderChannel = canvasHostChannels.createProjectInDefaultFolder
export const canvasHostRelinkProjectFolderChannel = canvasHostChannels.relinkProjectFolder
export const canvasHostDeleteProjectChannel = canvasHostChannels.deleteProject
export const canvasHostGetAccountSummaryChannel = canvasHostChannels.getAccountSummary
export const canvasHostGetPriceSnapshotChannel = canvasHostChannels.getPriceSnapshot
export const canvasHostReadMediaRangeChannel = canvasHostChannels.readMediaRange
export const canvasHostBeginLocalExportChannel = canvasHostChannels.beginLocalExport
export const canvasHostWriteLocalExportChunkChannel = canvasHostChannels.writeLocalExportChunk
export const canvasHostFinishLocalExportChannel = canvasHostChannels.finishLocalExport
export const canvasHostAbortLocalExportChannel = canvasHostChannels.abortLocalExport
export const canvasHostRunEventChannel = canvasHostChannels.runEvent
export const canvasHostAccountChangedChannel = canvasHostChannels.accountChanged
export const canvasHostThemeChangedChannel = canvasHostChannels.themeChanged
export const canvasHostAppearanceChangedChannel = canvasHostChannels.appearanceChanged
export const canvasHostShowAccountAssetsChannel = canvasHostChannels.showAccountAssets

const maximumSavedFileBytes = 20 * 1024 * 1024
const maximumPickedFileBytes = 20 * 1024 * 1024
const maximumTitleLength = 200
const maximumBodyLength = 2_000
const canvasNotificationIntervalMs = 5_000
const defaultCanvasProjectFileName = 'xingmang-project.xingcanvas'
const canvasProjectFileFilter = { name: '星芒画布项目', extensions: ['xingcanvas'] }
const maximumCanvasLocalExportSessions = 2
const maximumCanvasRangeReadActive = 8
const maximumCanvasRangeReadQueued = 64

interface ActiveCanvasLocalExport {
  sessionId: string
  senderId: number
  userId: number
  assertCurrent(): void
  context?: CanvasProjectAssetContext
  session: AiVideoComposedWriteSession
}

function parseCanvasReadMediaRangeInput(input: unknown): AiAssetRangeReadInput & { mediaType: 'video' | 'audio' } {
  if (!isRecord(input)) throw new Error('画布媒体分片读取请求格式错误')
  const { mediaType, ...rest } = input
  if (mediaType !== 'video' && mediaType !== 'audio') throw new Error('画布媒体分片读取类型错误')
  const parsed = mediaType === 'video' ? parseAiVideoRangeReadInput(rest) : parseAiAudioRangeReadInput(rest)
  return { mediaType, ...parsed }
}

function selectCanvasClosedRange(
  parsed: AiAssetRangeReadInput,
  totalBytes: number,
  mediaType: 'video' | 'audio',
): { start: number; end: number } | null {
  if (parsed.start === undefined || parsed.end === undefined) return null
  if (parsed.start >= totalBytes || parsed.end > totalBytes) {
    throw new Error(`读取${mediaType === 'video' ? '视频' : '音频'}失败，请重试`)
  }
  return { start: parsed.start, end: parsed.end - 1 }
}

interface PendingCanvasProjectImport {
  previewId: string
  userId: number
  parsed: ParsedCanvasProjectPackage
  /** Imported as a new project in the default folder, leaving the open one alone. */
  createsProject: boolean
  projectName: string
}

/**
 * The folder deleting a project may move to the trash: only a project's own
 * folder directly under the default projects folder, the kind creating and
 * importing make there. A folder the user picked elsewhere may hold their
 * own files next to the project, so it is never touched, and neither is a
 * link or anything that is not a directory.
 */
export function canvasProjectFolderToTrash(workspaceDirectory: string | null, defaultProjectsDirectory: string | undefined): string | null {
  if (!workspaceDirectory || !defaultProjectsDirectory) return null
  const folder = path.resolve(workspaceDirectory)
  if (path.dirname(folder) !== path.resolve(defaultProjectsDirectory)) return null
  try {
    return fs.lstatSync(folder).isDirectory() ? folder : null
  } catch {
    return null
  }
}

/** What the confirmation says happens to the files, in the words of each system's trash. */
export function canvasProjectDeleteDetail(folderToTrash: string | null, workspaceName: string | undefined, platform: NodeJS.Platform): string {
  const trash = platform === 'darwin' ? '废纸篓' : '回收站'
  if (folderToTrash) return `项目从列表里删掉，删了不能撤销。项目文件夹「星芒画布 › ${path.basename(folderToTrash)}」连同里面的图片、视频移到${trash}，还能从${trash}里拿回来。`
  return `项目从列表里删掉，删了不能撤销。电脑上的文件一个都不删${workspaceName ? `，项目文件夹「${workspaceName}」留在原处` : ''}。`
}

/**
 * The new project's name: the package's own workflow name, else the file's
 * name without its extension. The package comes from anyone, so control
 * characters become spaces here instead of failing the import at the very end.
 */
export function importedCanvasProjectName(workflowName: unknown, filePath: string): string {
  function cleaned(value: string): string {
    return value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 128).trim()
  }
  const named = typeof workflowName === 'string' ? cleaned(workflowName) : ''
  if (named) return named
  return cleaned(path.basename(filePath).replace(/\.xingcanvas$/i, '')) || '导入的项目'
}

// 主窗口「创作」那一列最多列这么多个画布项目：没归档的项目本来就封顶 100 个（canvas-project-store.ts）。
const maximumListedCanvasProjects = 100

/**
 * What the main window's 「创作」 list gets for the canvas projects: id, name,
 * last-changed time and the cover's asset id, newest first, archived ones
 * left out. Project files are written on the canvas page's behalf, so the
 * name is cut down to one line of plain text again here, the cover id is
 * checked against the asset id shape, and a time that does not parse sorts
 * last instead of failing the whole list.
 */
export function toCanvasProjectList(projects: readonly Pick<CanvasStoredProjectSummary, 'id' | 'name' | 'updatedAt' | 'archivedAt' | 'previewAsset'>[]): CanvasProjectListEntry[] {
  const listed: CanvasProjectListEntry[] = []
  for (const project of projects) {
    if (project.archivedAt || !/^[a-f0-9-]{36}$/.test(project.id)) continue
    const updatedAt = Date.parse(project.updatedAt)
    // 封面（融合第 5 步）：项目中心里那一张，只交出编号和是图片还是视频；音频没有画面，不当封面。
    const preview = project.previewAsset
    const cover = preview && (preview.kind === 'image' || preview.kind === 'video') && /^[A-Za-z0-9_-]{43}$/.test(preview.assetId)
      ? { assetId: preview.assetId, mediaType: preview.kind } : undefined
    listed.push({ id: project.id, name: displayCanvasProjectName(project.name), updatedAt: Number.isFinite(updatedAt) && updatedAt > 0 ? updatedAt : 0, ...(cover ? { cover } : {}) })
  }
  return listed.sort((left, right) => right.updatedAt - left.updatedAt).slice(0, maximumListedCanvasProjects)
}

/** The project id the main window names when it asks for a project to be opened (I5). */
export function parseCanvasProjectListId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value)) throw new Error('画布项目标识格式错误')
  return value
}

export interface CanvasWindowControllerOptions {
  accountWork?: import('./account-work-gate').AccountWorkGate
  /** Absolute path to the packaged infinite-canvas dist/ directory. */
  canvasDistRoot: string
  /** Exact-match (I12) external destinations for popups and navigations; never the main window's list. */
  externalUrlAllowlist: readonly string[]
  systemService: SystemService
  // Typed as the backend-agnostic RelayBackendClient (relay-backend.ts), not
  // new-api-client.ts's concrete type -- this window never needs to know
  // which relay backend minted its canvas key.
  accountService: RelayBackendClient
  previewOnboarding: boolean
  runtimeLog: RuntimeLogStore
  chatCredentials: ChatCredentialCoordinator
  imageService: AiImageService
  videoService: AiVideoService
  aiAssets: AiAssetStore
  videoAssets?: AiVideoAssetStore
  audioAssets?: AiAudioAssetStore
  mediaAssets: Pick<AiMediaAssetService, 'listOwnedPage' | 'readOwnedDetail' | 'copy' | 'saveAs' | 'contextMenu' | 'rename' | 'updateMetadata' | 'markUsed' | 'setSource' | 'softDelete' | 'restore' | 'purge'>
  promptPresets: CanvasPromptPresetStore
  canvasRuns: CanvasRunService
  projects?: CanvasProjectStore
  projectAssets?: CanvasProjectAssetManager
  /**
   * The folder new projects go into without a folder dialog (Documents/星芒画布).
   * Left out, creating in the default folder is refused and the canvas still
   * creates through the folder dialog.
   */
  defaultProjectsDirectory?: () => string
  /** Moves a deleted project's own folder to the system trash (shell.trashItem in production). */
  trashProjectFolder?: (directory: string) => Promise<void>
  /** Notifies the main window's works library after a local canvas export commits to disk. */
  onAssetsChanged?: (event: AiAssetsChangedEvent) => void
  /**
   * The balance chip's answer (createCanvasAccountSummaryReader in production).
   * Left out, the canvas is told nobody is signed in and shows no chip.
   */
  readAccountSummary?: () => Promise<CanvasAccountSummary | null>
  /**
   * The run preflight's price list (createCanvasPriceSnapshotReader in
   * production). Left out, the canvas is told there is none and says 价格暂未获取.
   */
  readPriceSnapshot?: () => Promise<CanvasPriceSnapshot | null>
  externalShell?: ExternalShellLauncher
  closeRequestTimeoutMs?: number
  /** How long quitting waits for the canvas page to answer at all before treating it as hung. Defaults to 4 seconds. */
  quitResponseTimeoutMs?: number
  /** Test seam; production starts a probe renderer on Linux and answers sandboxed elsewhere. */
  inspectRendererSandbox?: () => Promise<LinuxRendererSandboxVerdict>
}

/** What the first load of the canvas page opens on; a crash reload drops it and returns to the home page. */
interface CanvasLaunchRoute {
  projectId?: string
  assetLibrary?: boolean
}

export interface CanvasWindowController {
  /** Opens the canvas window, or focuses it if already open. Idempotent under rapid repeat calls (in-flight creation is reused, never doubled). */
  open(): Promise<void>
  /**
   * Opens a canvas project file the system handed to the main process (a
   * double-click on a .xingcanvas file, D92): imports it as a new project in
   * the default folder and shows the canvas on it. An open canvas goes through
   * its own close confirmation first; resolves false when the user stayed on
   * it, and rejects when the file cannot be opened. Calls run one at a time.
   */
  openProjectFile(filePath: string): Promise<boolean>
  /**
   * Shows the read-only account library on the canvas home page (the main
   * window's 「看全部作品」). A closed canvas opens with `?view=assets`; an open
   * one is focused and asked to show it, which the page ignores while a
   * project is open.
   */
  openAssetLibrary(): Promise<void>
  /**
   * The current account's projects for the main window's 「创作」 list: id, name
   * and last-changed time of the ones not archived, newest first. Nothing a
   * project contains leaves this process, and the canvas page learns nothing
   * from the call.
   */
  listProjects(): Promise<CanvasProjectListEntry[]>
  /**
   * Shows the canvas on one of the current account's projects (the main
   * window's 「打开画布」). The id comes from the main window and is only used
   * once it names a project of this account that is not archived. A canvas
   * already on that project is focused; one on anything else goes through its
   * own close confirmation first, and the call resolves false when the user
   * stayed there. Calls run one at a time, in line with openProjectFile().
   */
  openProject(projectId: unknown): Promise<boolean>
  /** Applies the global application theme without exposing the settings record to the canvas renderer. */
  setTheme(theme: AppTheme): void
  setAppearance(appearance: CanvasAppearance): void
  /** Invalidates renderer-owned account state when the main session changes. */
  setAccountUser(userId: number | null): void
  /** Resolves only after renderer confirmation and the native closed event. */
  requestClose(): Promise<boolean>
  /**
   * Gives up on a close confirmation that is still waiting for the canvas page.
   * An account switch calls this first: the main-window click that asked for the
   * close holds account work, and the switch waits for account work to drain.
   */
  cancelPendingClose(reason?: string): void
  /**
   * requestClose() for quitting the app: a canvas page that does not answer at
   * all is destroyed and counts as closed, so a hung canvas cannot hold the quit.
   */
  requestCloseForQuit(): Promise<boolean>
  /** Closes the canvas window if one is open; a no-op otherwise. */
  closeIfOpen(): void
  /**
   * Destroys the canvas window for an update installer that is about to end
   * the process, but keeps the host: the installer may still fail to start
   * (UAC declined, the package gone, the macOS handoff failing) and leave the
   * app running. Until resumeAfterAbortedQuit() the canvas cannot be opened
   * and a window opened in flight does not hold the installer's quit.
   */
  suspendForQuit(): void
  /** The quit suspendForQuit() stood aside for did not happen: the canvas opens again. */
  resumeAfterAbortedQuit(): void
  /** Whether any local streaming export session is currently open in the canvas window (G17 quit guard). */
  hasActiveLocalExports(): boolean
  /** Removes every IPC handler this controller registered. */
  dispose(): void
}

/**
 * Whether the page in `contents` still runs script. A page stuck in a loop
 * neither answers nor fails, so the timer decides; a page that answers with an
 * error is still alive and keeps the normal close handshake.
 */
export function canvasRendererAnswers(contents: Pick<WebContents, 'executeJavaScript'>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs)
    function answered(): void {
      clearTimeout(timer)
      resolve(true)
    }
    try {
      contents.executeJavaScript('1').then(answered, answered)
    } catch {
      // Thrown synchronously: the contents are gone, which requestClose() handles.
      answered()
    }
  })
}

function senderUrlOf(event: IpcMainInvokeEvent): string {
  return event.senderFrame?.url ?? event.sender.getURL()
}

function withCanvasProjectExtension(fileName: string): string {
  return fileName.toLowerCase().endsWith('.xingcanvas') ? fileName : `${fileName}.xingcanvas`
}

/**
 * The canvas renderer's isolation settings, shared with the Linux sandbox probe below so
 * the probe proves exactly the configuration the canvas runs with. No webview escape
 * hatch, and no drag-drop navigation out of the sandboxed origin -- matches the main
 * window's hardening exactly.
 */
export const canvasRendererIsolation = {
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  webviewTag: false,
  navigateOnDragDrop: false,
} as const

/**
 * A hidden first-party renderer with the canvas's isolation settings and no preload,
 * read before any third-party code is loaded into a real canvas renderer. The sandbox
 * is a property of how this Electron process was launched, so what holds for this
 * renderer holds for the canvas's.
 */
async function probeSandboxedRendererStatus(): Promise<string | null> {
  const probe = new BrowserWindow({ show: false, width: 64, height: 64, webPreferences: { ...canvasRendererIsolation, devTools: false } })
  try {
    await probe.loadURL('about:blank')
    return readLinuxProcessStatus(probe.webContents.getOSProcessId())
  } finally {
    probe.destroy()
  }
}

// The canvas's own background before it paints: the --bg of its palette in
// src/renderer-v2/styles/tokens.css (the data-host="desktop" pair, #1103).
export const canvasWindowBackgroundColor = '#1f2023'
export const canvasWindowLightBackgroundColor = '#e7e8eb'

export function canvasWindowBackgroundForTheme(theme: AppTheme): string {
  return theme === 'light' ? canvasWindowLightBackgroundColor : canvasWindowBackgroundColor
}

export function canvasWindowBackgroundForAppearance(appearance: CanvasAppearance): string {
  return canvasWindowBackgroundForTheme(appearance.theme)
}

/**
 * Builds and wires an isolated BrowserWindow for the bundled infinite-canvas
 * app, plus the narrow host bridge it talks to. See the task report for the
 * full isolation checklist; in short: separate BrowserWindow, separate
 * sandboxed preload, separate xingmang-canvas:// protocol restricted to
 * canvasDistRoot, separate IPC channel namespace validated against the
 * canvas window's own origin (never the main app's) -- the canvas page can
 * never reach window.xingmang or any ipcMain channel the main app owns.
 */
export function createCanvasWindowController(
  options: CanvasWindowControllerOptions,
): CanvasWindowController {
  const policy: ApplicationUrlPolicy = {
    rendererRoot: options.canvasDistRoot,
    packagedBaseUrl: canvasPackagedBaseUrl,
  }
  // 仅在打开画布时检查桌面构建的兼容标记。项目和启动网址不能开启导出。
  let timelineReady = false
  const externalShell = options.externalShell ?? createExternalShellLauncher()
  const inspectRendererSandbox = options.inspectRendererSandbox ?? createLinuxRendererSandboxGate({
    platform: process.platform,
    hasSwitch: (name) => app.commandLine.hasSwitch(name),
    env: process.env,
    readSandboxedRendererStatus: probeSandboxedRendererStatus,
  })
  // The popup / navigation hooks cannot await, and a browser that fails to
  // start (no default browser, association broken) must not surface as an
  // unhandled rejection. The link itself was already checked against the
  // allowlist, so the runtime log is the only record support needs.
  function openExternalInBackground(url: string): void {
    externalShell.openExternal(url).catch((error: unknown) => {
      options.runtimeLog.exception('canvas', 'external.open.failed', error)
    })
  }
  const handleChannels: string[] = []
  let canvasWindow: BrowserWindow | null = null
  let canvasCrashRecovery: RendererCrashRecovery | null = null
  let pendingOpen: Promise<void> | null = null
  const storedSettings = options.systemService.readStoredConfig()
  let currentTheme: AppTheme = storedSettings.theme
  // 画布跟主窗口一个颜色（#1103）：不再把存着的皮肤（老版本默认雾青 mist）交给画布，画布按深浅色自己选，
  // 浅色是主窗口那套、深色是黑金 obsidian（内核在桌面上不套网页的默认配色）。
  let currentAppearance: CanvasAppearance = {
    theme: currentTheme,
    reducedMotion: storedSettings.reducedMotion === true,
  }
  let currentAccountUserId: number | null | undefined
  let disposed = false
  // 更新安装前关掉画布用的（suspendForQuit）。不能像 dispose 那样拆掉宿主：安装程序没起来时星芒照常开着，
  // 拆掉了画布就再也打不开，只能重启星芒（11-18 复核 U02）。
  let suspendedForQuit = false
  // A renderer without its host preload, a failed main-frame load, or a gone
  // renderer process cannot answer the close handshake. Keep this separate
  // from `disposed`: disposal is an intentional app shutdown, while this flag
  // is a recoverable renderer failure that must fail-open on app quit.
  let rendererUnavailable = false
  let rendererReady = true
  let rendererReadinessGeneration = 0
  let pendingClose: {
    window: BrowserWindow; requestId: string; authorized: boolean
    promise: Promise<boolean>; resolve(result: boolean): void; timer: ReturnType<typeof setTimeout>
  } | null = null
  const pendingProjects = new Map<number, PendingCanvasProjectImport>()
  const activeProjects = new Map<number, { userId: number; projectId: string }>()
  const localExportSessions = new Map<string, ActiveCanvasLocalExport>()
  const pendingLocalExports = new Map<number, number>()
  const localRangeQueues = new Map<number, BoundedOperationQueue>()
  // 画布窗口每换上一张新页面（崩溃或卡死后的重新加载等）就加一，见 createWindow 里的 did-navigate。
  let canvasPageLoads = 0

  // Returning to the same project or user must not revive a read or staging file from a previous visit.
  const mediaScopes = new Map<number, object>()
  function localMediaGuard(sender: IpcMainInvokeEvent['sender'], userId: number): () => void {
    const owner = sender.id
    const site = options.accountService.getActiveSiteId?.()
    const scope = mediaScopes.get(owner) ?? {}
    mediaScopes.set(owner, scope)
    return () => {
      if (sender.isDestroyed() || hostClosed()) throw new Error('画布窗口已关闭，请重新导出')
      assertCanvasUserUnchanged(userId)
      if (mediaScopes.get(owner) !== scope || site !== options.accountService.getActiveSiteId?.()) {
        throw new Error('当前账号或画布项目已切换，请重新导出')
      }
    }
  }

  function abortLocalExportsForSender(senderId: number): void {
    localRangeQueues.get(senderId)?.shutdown()
    localRangeQueues.delete(senderId)
    invalidateProjectMedia(senderId)
  }

  function invalidateProjectMedia(senderId: number): void {
    // A project change cannot reset the per-window read budget. Older reads drain under the same limit.
    mediaScopes.delete(senderId)
    for (const [sessionId, entry] of localExportSessions) {
      if (entry.senderId !== senderId) continue
      localExportSessions.delete(sessionId)
      void entry.session.abort().catch(() => undefined)
    }
  }

  function abortAllLocalExports(): void {
    mediaScopes.clear()
    for (const queue of localRangeQueues.values()) queue.shutdown()
    localRangeQueues.clear()
    for (const [sessionId, entry] of localExportSessions) {
      localExportSessions.delete(sessionId)
      void entry.session.abort().catch(() => undefined)
    }
  }

  // Opening and committing are both in flight even when no writable session ID is exposed.
  function holdLocalExport(senderId: number): () => void {
    pendingLocalExports.set(senderId, (pendingLocalExports.get(senderId) ?? 0) + 1)
    return () => {
      const remaining = (pendingLocalExports.get(senderId) ?? 1) - 1
      if (remaining <= 0) pendingLocalExports.delete(senderId)
      else pendingLocalExports.set(senderId, remaining)
    }
  }

  function activeLocalExportCountForSender(senderId: number): number {
    let count = pendingLocalExports.get(senderId) ?? 0
    for (const entry of localExportSessions.values()) {
      if (entry.senderId === senderId) count += 1
    }
    return count
  }

  function hasActiveLocalExports(): boolean {
    if (localExportSessions.size > 0) return true
    for (const pending of pendingLocalExports.values()) {
      if (pending > 0) return true
    }
    return false
  }

  function runLocalRangeRead<T>(senderId: number, operation: () => Promise<T>): Promise<T> {
    let queue = localRangeQueues.get(senderId)
    if (!queue) {
      queue = new BoundedOperationQueue({ maxActive: maximumCanvasRangeReadActive, maxQueued: maximumCanvasRangeReadQueued })
      localRangeQueues.set(senderId, queue)
    }
    return queue.enqueue(operation).promise
  }
  const generationAdmission = new CanvasGenerationAdmission()
  const byteUploadAdmission = new CanvasByteUploadAdmission()
  let lastCanvasNotificationAt = Number.NEGATIVE_INFINITY

  function hostClosed(): boolean {
    return disposed || suspendedForQuit
  }

  function assertCanvasAccountId(userId: number | null): number | null {
    if (userId !== null && (!Number.isSafeInteger(userId) || userId <= 0)) {
      throw new Error('画布账号标识格式错误')
    }
    return userId
  }

  function setAccountUser(userIdInput: number | null): void {
    const userId = assertCanvasAccountId(userIdInput)
    if (currentAccountUserId === userId) return
    const previousUserId = currentAccountUserId ?? null
    currentAccountUserId = userId
    const window = canvasWindow
    if (!window || window.isDestroyed()) return
    const senderId = window.webContents.id
    // Account transitions are a hard ownership boundary. Cancel and release
    // every operation tied to this renderer before it is allowed to load the
    // next account's projects, groups, assets, or run history.
    try { options.imageService.cancelSender(senderId) } catch { /* best effort */ }
    try { options.videoService.cancelSender(senderId) } catch { /* best effort */ }
    try { options.canvasRuns.cancelOwner(senderId) } catch { /* best effort */ }
    abortLocalExportsForSender(senderId)
    generationAdmission.releaseOwner(senderId)
    pendingProjects.delete(senderId)
    activeProjects.delete(senderId)
    if (pendingClose?.window === window) finishPendingClose(false, '星芒账号已切换，已取消画布关闭确认')
    try {
      window.webContents.send(canvasHostAccountChangedChannel, { userId, previousUserId,
        ...(options.accountService.getActiveSiteId ? { siteId: options.accountService.getActiveSiteId() } : {}) })
    } catch (error) {
      options.runtimeLog.log('warn', 'canvas', 'account-change.notify-failed', '画布账号变更通知发送失败', {
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }

  function markRendererUnavailable(reason: string, error?: unknown, details: Record<string, unknown> = {}): void {
    rendererUnavailable = true
    options.runtimeLog.log('error', 'canvas', 'preload.failed', '画布宿主 preload 加载失败', {
      ...details,
      reason: error instanceof Error ? error.message : (error ? String(error) : reason),
    })
    if (pendingClose?.window === canvasWindow) {
      finishPendingClose(false, '画布宿主 preload 加载失败，无法确认项目保存')
    }
  }

  function finishPendingClose(result: boolean, reason?: string): void {
    const pending = pendingClose
    if (!pending) return
    pendingClose = null
    clearTimeout(pending.timer)
    if (!result && !hostClosed() && !pending.window.isDestroyed()) {
      try {
        pending.window.webContents.send(canvasHostChannels.closeCancelled, { requestId: pending.requestId })
        pending.window.show()
        pending.window.focus()
      } catch { /* A crashed renderer must not turn a failed close into success. */ }
    }
    if (reason) options.runtimeLog.log('warn', 'canvas', 'close.not-completed', reason)
    pending.resolve(result)
  }

  function requestClose(): Promise<boolean> {
    if (pendingClose) return pendingClose.promise
    if (!canvasWindow || canvasWindow.isDestroyed()) return Promise.resolve(true)
    if (disposed) return Promise.resolve(false)
    const window = canvasWindow
    if (rendererUnavailable || !rendererReady || window.webContents.isDestroyed()) {
      // There is no renderer capable of saving or acknowledging state. The
      // caller is already closing the application, so waiting for the normal
      // handshake would turn a broken canvas into a 60-second quit hang.
      try { window.destroy() } catch (error) {
        options.runtimeLog.log('warn', 'canvas', 'close.unavailable-destroy-failed', '失效画布窗口无法销毁', {
          reason: error instanceof Error ? error.message : String(error),
        })
      }
      return Promise.resolve(true)
    }
    const requestId = randomUUID()
    let resolve!: (result: boolean) => void
    const promise = new Promise<boolean>((done) => { resolve = done })
    const requestedTimeout = options.closeRequestTimeoutMs ?? 60_000
    const timeout = Number.isFinite(requestedTimeout) ? Math.max(100, Math.min(requestedTimeout, 120_000)) : 60_000
    const timer = setTimeout(() => finishPendingClose(false, '画布关闭确认超时，已保留窗口'), timeout)
    pendingClose = { window, requestId, promise, resolve, timer, authorized: false }
    try {
      window.show()
      window.webContents.send(canvasHostChannels.closeRequested, { requestId })
    } catch (error) {
      finishPendingClose(false, error instanceof Error ? error.message : '画布关闭请求发送失败')
    }
    return promise
  }

  // 退出软件时先看画布页面还回不回话。卡死但没崩的画布不会触发 render-process-gone，rendererReady 还是 true，
  // 关闭请求发过去没人回，要白等 60 秒再按取消算，软件就退不掉了（退出改成先关画布之前，这种画布至少能随软件直接销毁）。
  // 没回话就跟上面处理失效画布一样直接销毁、照常退出；回了话就照常走关闭确认，正弹着「还有进行中的任务」的框也一直等用户点。
  async function requestCloseForQuit(): Promise<boolean> {
    const window = canvasWindow
    if (pendingClose || disposed || !window || window.isDestroyed() || rendererUnavailable || !rendererReady || window.webContents.isDestroyed()) {
      return requestClose()
    }
    const requestedTimeout = options.quitResponseTimeoutMs ?? 4_000
    const timeout = Number.isFinite(requestedTimeout) ? Math.max(100, Math.min(requestedTimeout, 30_000)) : 4_000
    if (await canvasRendererAnswers(window.webContents, timeout)) return requestClose()
    if (window.isDestroyed()) return true
    options.runtimeLog.log('warn', 'canvas', 'close.unresponsive', '画布没响应，退出时直接关掉', { waitedMs: timeout })
    try { window.destroy() } catch (error) {
      options.runtimeLog.log('warn', 'canvas', 'close.unresponsive-destroy-failed', '没响应的画布窗口无法销毁', {
        reason: error instanceof Error ? error.message : String(error),
      })
    }
    return true
  }

  function activeProjectId(ownerId: number, userId: number): string | undefined {
    if (!options.projects) return undefined
    const active = activeProjects.get(ownerId)
    if (!active || active.userId !== userId) throw new Error('请先选择或新建一个画布项目')
    return active.projectId
  }

  // 打开、新建项目要等读盘或选文件夹，这中间画布崩了、换上了新页面的话，新页面停在项目中心，
  // 不能把旧页面开的项目记到它头上：只在发起时那张页面还在时才记。
  function rememberOpenProject(ownerId: number, pageLoad: number, userId: number, projectId: string): void {
    if (pageLoad !== canvasPageLoads) return
    const previous = activeProjects.get(ownerId)
    if (previous?.projectId !== projectId || previous.userId !== userId) invalidateProjectMedia(ownerId)
    activeProjects.set(ownerId, { userId, projectId })
  }

  function forgetActiveProject(ownerId: number): void {
    activeProjects.delete(ownerId)
    invalidateProjectMedia(ownerId)
  }

  async function activeAssetContext(ownerId: number, userId: number) {
    const projectId = activeProjectId(ownerId, userId)
    return projectId ? options.projectAssets?.forProject(userId, projectId) : undefined
  }

  // 项目中心（没打开项目）的素材库，yoyo 2026-11-10 亲手打的「素材库放开」：没开项目时只读聊天那个共享库里的
  // 图片，能列出、能看、能另存，不能改名、收藏、回收、删除。所以这里只放开列出和另存两件，而且只认图片、
  // 只看没进回收站的、不按运行或节点去找；别的素材操作照旧要先打开项目。打开着项目（哪怕是换号前那个
  // 账号的）不算项目中心，照旧走 activeProjectId 的拒绝。
  function projectCenterAssetLibrary(ownerId: number): boolean {
    return Boolean(options.projects) && !activeProjects.has(ownerId)
  }

  function assertProjectCenterAssetQuery(query: ReturnType<typeof parseCanvasAssetQuery>): void {
    if (query.mediaType !== 'image' || (query.view !== undefined && query.view !== 'all') || query.runId || query.nodeId || query.prompt) {
      throw new Error('没打开项目时只能查看素材库里的图片')
    }
  }

  async function assertProjectCenterImage(userId: number, assetId: string): Promise<void> {
    const asset = await options.mediaAssets.readOwnedDetail(userId, assetId)
    if (asset.mediaType !== 'image' || asset.deletedAt) throw new Error('没打开项目时只能另存素材库里的图片')
  }

  protocol.handle(canvasProtocolScheme, createCanvasProtocolHandler(policy))

  function assertTrustedCanvasSender(event: IpcMainInvokeEvent): void {
    const currentContents = canvasWindow && !canvasWindow.isDestroyed()
      ? canvasWindow.webContents
      : null
    const mainFrame = event.sender.mainFrame
    const isMainFrame = Boolean(mainFrame) && event.senderFrame === mainFrame
    if (
      !isTrustedIpcSenderUrl(senderUrlOf(event), policy)
      || !isMainFrame
      || currentContents === null
      || event.sender !== currentContents
    ) {
      throw new Error('已拒绝来自非画布页面的操作请求')
    }
  }

  function authenticatedCanvasUserId(): number {
    const session = options.accountService.getSessionState()
    const userId = session.authenticated ? session.account?.userId : undefined
    if (!Number.isSafeInteger(userId) || !userId || userId <= 0) throw new Error('请先登录星芒账号')
    return userId
  }

  function assertCanvasUserUnchanged(expectedUserId: number): void {
    if (authenticatedCanvasUserId() !== expectedUserId) {
      throw new Error('星芒账号已切换，请重新执行画布操作')
    }
  }

  function registerCanvasHandler(
    channel: string,
    handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown,
  ): void {
    handleChannels.push(channel)
    ipcMain.handle(channel, (event, ...args) => {
      assertTrustedCanvasSender(event)
      const operation = () => handler(event, ...args)
      return options.accountWork ? options.accountWork.run(operation) : operation()
    })
  }

  registerCanvasHandler(canvasHostChannels.finishClose, (event, requestIdInput, allowed) => {
    const requestId = requiredCanvasString(requestIdInput, '画布关闭请求标识', 64)
    if (typeof allowed !== 'boolean') throw new Error('画布关闭回执格式错误')
    const pending = pendingClose
    if (!pending || pending.requestId !== requestId || pending.window.webContents !== event.sender || pending.authorized) return false
    if (!allowed) { finishPendingClose(false); return true }
    pending.authorized = true
    try { pending.window.close() } catch (error) {
      finishPendingClose(false, error instanceof Error ? error.message : '画布窗口未能关闭')
      return false
    }
    return true
  })

  registerCanvasHandler(canvasHostChannels.cancelCloseTasks, (event, requestIdInput) => {
    const requestId = requiredCanvasString(requestIdInput, '画布关闭请求标识', 64)
    if (!pendingClose || pendingClose.requestId !== requestId || pendingClose.window.webContents !== event.sender || pendingClose.authorized) return false
    options.imageService.cancelSender(event.sender.id)
    options.videoService.cancelSender(event.sender.id)
    options.canvasRuns.cancelOwner(event.sender.id)
    abortLocalExportsForSender(event.sender.id)
    return true
  })

  registerCanvasHandler(canvasHostSaveFileChannel, async (event, suggestedNameInput, contentInput) => {
    const suggestedName = canvasSaveFileName(suggestedNameInput, '保存文件名', defaultCanvasProjectFileName)
    const content = requiredCanvasText(contentInput, '保存内容', maximumSavedFileBytes)
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined
    // The canvas also chooses the content, so a free extension would let a
    // poisoned build propose `readme.cmd` with a script body and have the user
    // save something that runs on a double-click. The canvas only ever saves
    // its own project file here, so the proposal is pinned to that type.
    const dialogOptions: SaveDialogOptions = {
      title: '画布：保存文件',
      defaultPath: withCanvasProjectExtension(suggestedName),
      filters: [canvasProjectFileFilter],
    }
    const result = parentWindow
      ? await dialog.showSaveDialog(parentWindow, dialogOptions)
      : await dialog.showSaveDialog(dialogOptions)
    if (result.canceled || !result.filePath) return null
    await writeAtomicSafeUtf8File(result.filePath, content, '画布导出文件')
    return { savedPath: result.filePath }
  })

  registerCanvasHandler(canvasHostPickFileChannel, async (event) => {
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const dialogOptions: OpenDialogOptions = {
      title: '画布：选择文件',
      properties: ['openFile'],
      filters: [{ name: '所有文件', extensions: ['*'] }],
    }
    const result = parentWindow
      ? await dialog.showOpenDialog(parentWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || !result.filePaths[0]) return null
    const filePath = result.filePaths[0]
    try {
      const content = await readBoundedUtf8File(filePath, maximumPickedFileBytes, '画布导入文件')
      return { name: path.basename(filePath), content }
    } catch (error) {
      // 普通打开会把全文发给画布。含图包只在「导入工作流」由主进程验包、预览和重映射，扩展名不授予扩大读取的权限。
      if (!(error instanceof BoundedFileSizeError) || path.extname(filePath).toLowerCase() !== '.xingcanvas') throw error
      if (error.size > BigInt(maximumCanvasProjectBytes)) throw new Error('文件超出 96 MiB 项目包上限，请精简素材后重新导出。')
      throw new Error('文件超过普通工作流的 20 MiB 上限。如果是含素材的项目包，请在「更多操作」中点击「导入工作流」，选择同一文件，核对预览后导入。')
    }
  })

  registerCanvasHandler(canvasHostNotifyChannel, (_event, titleInput, bodyInput) => {
    const title = canvasNotificationText(requiredCanvasString(titleInput, '通知标题', maximumTitleLength))
    const body = bodyInput === undefined ? '' : canvasNotificationText(requiredCanvasString(bodyInput, '通知内容', maximumBodyLength))
    if (!Notification.isSupported()) return false
    // A system notification is shown under this app's name, so an unthrottled
    // canvas could bury the desktop in text that reads as coming from us.
    const now = Date.now()
    if (!title || now - lastCanvasNotificationAt < canvasNotificationIntervalMs) return false
    lastCanvasNotificationAt = now
    new Notification({ title, body }).show()
    return true
  })

  registerCanvasHandler(canvasHostListGroupsChannel, async () => {
    const userId = authenticatedCanvasUserId()
    const groups = await options.chatCredentials.listGroups()
    assertCanvasUserUnchanged(userId)
    return groups.map(({ name, description, ratio }) => ({ name, description, ratio }))
  })

  registerCanvasHandler(canvasHostListProjectsChannel, async () => {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    const userId = authenticatedCanvasUserId()
    const projects = await options.projects.list(userId)
    assertCanvasUserUnchanged(userId)
    return projects
  })

  registerCanvasHandler(canvasHostCreateProjectChannel, async (event, nameInput, contentInput, optionsInput) => {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    const userId = authenticatedCanvasUserId()
    const pageLoad = canvasPageLoads
    // Checked before the folder dialog, so a malformed copy request does not
    // make the user pick a folder first and then fail.
    const initial = parseCanvasCreateProjectContent(contentInput, optionsInput)
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const dialogOptions: OpenDialogOptions = {
      title: '选择画布项目工作文件夹',
      buttonLabel: '使用此文件夹',
      properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
    }
    const result = parentWindow
      ? await dialog.showOpenDialog(parentWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || !result.filePaths[0]) return null
    assertCanvasUserUnchanged(userId)
    const name = requiredCanvasString(nameInput, '画布项目名称', 128)
    const created = initial
      ? await options.projects.createWithContent(userId, name, result.filePaths[0], initial.workflowContent, initial.sourceProjectId)
      : await options.projects.create(userId, name, result.filePaths[0])
    assertCanvasUserUnchanged(userId)
    rememberOpenProject(event.sender.id, pageLoad, userId, created.project.id)
    return created
  })

  registerCanvasHandler(canvasHostOpenProjectChannel, async (event, projectIdInput) => {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    const userId = authenticatedCanvasUserId()
    const pageLoad = canvasPageLoads
    const opened = await options.projects.open(userId, requiredCanvasString(projectIdInput, '画布项目标识', 64))
    assertCanvasUserUnchanged(userId)
    rememberOpenProject(event.sender.id, pageLoad, userId, opened.project.id)
    return opened
  })

  registerCanvasHandler(canvasHostSaveProjectChannel, async (_event, projectIdInput, contentInput) => {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    const userId = authenticatedCanvasUserId()
    const projectId = requiredCanvasString(projectIdInput, '画布项目标识', 64)
    if (activeProjectId(_event.sender.id, userId) !== projectId) throw new Error('只能保存当前打开的画布项目')
    const content = requiredCanvasText(contentInput, '画布项目内容', maximumSavedFileBytes)
    const saved = await options.projects.save(userId, projectId, content)
    assertCanvasUserUnchanged(userId)
    return saved
  })

  registerCanvasHandler(canvasHostRenameProjectChannel, async (_event, projectIdInput, nameInput) => {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    const userId = authenticatedCanvasUserId()
    const renamed = await options.projects.rename(
      userId,
      requiredCanvasString(projectIdInput, '画布项目标识', 64),
      requiredCanvasString(nameInput, '画布项目名称', 128),
    )
    assertCanvasUserUnchanged(userId)
    return renamed
  })

  registerCanvasHandler(canvasHostDuplicateProjectChannel, async (event, projectIdInput, nameInput) => {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    const userId = authenticatedCanvasUserId()
    const projectId = requiredCanvasString(projectIdInput, '画布项目标识', 64)
    const name = requiredCanvasString(nameInput, '画布项目名称', 128)
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const dialogOptions: OpenDialogOptions = {
      title: '选择项目副本的工作文件夹',
      buttonLabel: '复制到此文件夹',
      properties: ['openDirectory', 'createDirectory', 'promptToCreate'],
    }
    const result = parentWindow
      ? await dialog.showOpenDialog(parentWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || !result.filePaths[0]) return null
    assertCanvasUserUnchanged(userId)
    const duplicated = await options.projects.duplicate(userId, projectId, name, result.filePaths[0])
    assertCanvasUserUnchanged(userId)
    return duplicated
  })

  // 新建项目默认放进「文档 › 星芒画布」，不弹选文件夹的框。画布只给一个名字：文件夹建在哪由主进程定，
  // 文件夹名由主进程从名字里去掉不能进文件名的字符，每次新建一个，已经在的文件夹不用（canvas-default-project-folder.ts）。
  registerCanvasHandler(canvasHostCreateProjectInDefaultFolderChannel, async (event, nameInput) => {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    if (!options.defaultProjectsDirectory) throw new Error('默认项目文件夹不可用，请点击「换个位置创建…」自行选择文件夹')
    const userId = authenticatedCanvasUserId()
    const pageLoad = canvasPageLoads
    const name = requiredCanvasString(nameInput, '画布项目名称', 128)
    let directory: string
    try {
      directory = claimCanvasDefaultProjectFolder(options.defaultProjectsDirectory(), name)
    } catch (error) {
      throw new Error(`无法在「星芒画布」文件夹中创建项目（${describeCanvasDefaultProjectFolderFailure(error)}），您可点击「换个位置创建…」自行选择文件夹`)
    }
    let created: Awaited<ReturnType<CanvasProjectStore['create']>>
    try {
      created = await options.projects.create(userId, name, directory)
    } catch (error) {
      releaseCanvasDefaultProjectFolder(directory)
      throw error
    }
    assertCanvasUserUnchanged(userId)
    rememberOpenProject(event.sender.id, pageLoad, userId, created.project.id)
    return created
  })

  // 项目文件夹被挪走、改了名，重新选它现在在哪。和新建、复制一样由客户在系统对话框里选，画布只给项目标识；
  // 只有文件夹已经找不到的项目能换（先查一遍，store 里再查一遍），画布没法把好好的项目改指到别处。
  registerCanvasHandler(canvasHostRelinkProjectFolderChannel, async (event, projectIdInput) => {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    const userId = authenticatedCanvasUserId()
    const projectId = requiredCanvasString(projectIdInput, '画布项目标识', 64)
    const project = (await options.projects.list(userId)).find((entry) => entry.id === projectId)
    if (!project) throw new Error('画布项目不存在')
    if (project.workspaceStatus !== 'missing') throw new Error('项目的工作文件夹仍然存在，无需重新选择')
    assertCanvasUserUnchanged(userId)
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const dialogOptions: OpenDialogOptions = {
      title: `重新选择「${project.name}」的工作文件夹`,
      buttonLabel: '使用此文件夹',
      properties: ['openDirectory'],
    }
    const result = parentWindow
      ? await dialog.showOpenDialog(parentWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || !result.filePaths[0]) return null
    assertCanvasUserUnchanged(userId)
    const relinked = await options.projects.relinkWorkspace(userId, projectId, result.filePaths[0])
    assertCanvasUserUnchanged(userId)
    options.projectAssets?.forgetProject(userId, projectId)
    return relinked
  })

  // 余额条（画布完善第 2b 条）：不收画布任何参数，画布只能问「现在是什么」。读不读站点、多久读一次由
  // createCanvasAccountSummaryReader 管，画布点得再勤也最多 15 秒读一次。
  registerCanvasHandler(canvasHostGetAccountSummaryChannel, async (): Promise<CanvasAccountSummary | null> => {
    return options.readAccountSummary ? options.readAccountSummary() : null
  })

  // 运行前检查的「预计约 $x」（第 2b 条第 2 步）：同样不收参数。价目由 createCanvasPriceSnapshotReader 读、缓存
  // 十分钟，读失败一分钟内不再读；扣费照旧由主进程和站点算，不看画布算出来的数。
  registerCanvasHandler(canvasHostGetPriceSnapshotChannel, async (): Promise<CanvasPriceSnapshot | null> => {
    return options.readPriceSnapshot ? options.readPriceSnapshot() : null
  })

  // 删除项目（画布完善第 14 条）：只删已归档的，主进程弹系统确认框，客户点了「删除」才删；画布只给项目标识，
  // 给不了路径，也绕不过这个框。删的是项目记录；文件夹只有「星芒画布」下面直接那一层（新建、导入时主进程建的）
  // 才移到回收站，客户自己选的文件夹里可能还有别的东西，一律不动。
  registerCanvasHandler(canvasHostDeleteProjectChannel, async (event, projectIdInput): Promise<CanvasProjectDeleteResult | null> => {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    const userId = authenticatedCanvasUserId()
    const projectId = requiredCanvasString(projectIdInput, '画布项目标识', 64)
    const project = (await options.projects.list(userId)).find((entry) => entry.id === projectId)
    if (!project) throw new Error('画布项目不存在')
    if (!project.archivedAt) throw new Error('请先归档此项目，再进行删除')
    const folderToTrash = options.trashProjectFolder
      ? canvasProjectFolderToTrash(await options.projects.getWorkspaceDirectory(userId, projectId), options.defaultProjectsDirectory?.())
      : null
    assertCanvasUserUnchanged(userId)
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const messageOptions: MessageBoxOptions = {
      type: 'warning',
      title: '删除项目',
      message: `删除「${project.name}」？`,
      detail: canvasProjectDeleteDetail(folderToTrash, project.workspaceName, process.platform),
      buttons: ['删除', '取消'],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    }
    const answer = parentWindow
      ? await dialog.showMessageBox(parentWindow, messageOptions)
      : await dialog.showMessageBox(messageOptions)
    if (answer.response !== 0) return null
    assertCanvasUserUnchanged(userId)
    await options.projects.remove(userId, projectId)
    options.projectAssets?.forgetProject(userId, projectId)
    for (const [senderId, active] of activeProjects) {
      if (active.userId === userId && active.projectId === projectId) forgetActiveProject(senderId)
    }
    // The dialog may have stayed open a long time: look again, so a folder swapped for a link meanwhile is left alone.
    const confirmedFolder = folderToTrash ? canvasProjectFolderToTrash(folderToTrash, options.defaultProjectsDirectory?.()) : null
    let folderMovedToTrash = false
    if (confirmedFolder && options.trashProjectFolder) {
      try {
        await options.trashProjectFolder(confirmedFolder)
        folderMovedToTrash = true
      } catch (error) {
        options.runtimeLog.log('warn', 'canvas', 'project.folder.trash.failed', '项目已删除，但项目文件夹没能移到回收站', {
          reason: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { projectId, folderMovedToTrash }
  })

  registerCanvasHandler(canvasHostSetProjectArchivedChannel, async (event, projectIdInput, archivedInput) => {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    if (typeof archivedInput !== 'boolean') throw new Error('画布项目归档状态无效')
    const userId = authenticatedCanvasUserId()
    const projectId = requiredCanvasString(projectIdInput, '画布项目标识', 64)
    const updated = await options.projects.setArchived(userId, projectId, archivedInput)
    assertCanvasUserUnchanged(userId)
    const active = activeProjects.get(event.sender.id)
    if (archivedInput && active?.userId === userId && active.projectId === projectId) forgetActiveProject(event.sender.id)
    return updated
  })

  // 画布回到项目中心（Mac 验收 R3）：内核存完最后一次、项目中心出来之前说一声，这里就不再记着这个窗口开着那个项目。
  // 不清的话 projectCenterAssetLibrary 还当项目开着，主窗口「看做过的图」叫出来的素材库列的是刚离开那个项目的素材。
  // 只收项目标识，只清这个窗口自己记着的、正是当前账号这个项目的那一条，别的一律不动、回 false；清之前不 await，
  // 紧跟着发来的打开项目一定排在它后面。被投毒的画布拿它只能让主进程忘掉自己开着的项目：之后项目里的素材、运行、
  // 保存都要先重新打开项目；没开项目时那份只读图片，刚打开画布时本来就能看（「素材库放开」），没多给任何东西。
  registerCanvasHandler(canvasHostCloseProjectChannel, (event, projectIdInput) => {
    const userId = authenticatedCanvasUserId()
    const projectId = requiredCanvasString(projectIdInput, '画布项目标识', 64)
    const active = activeProjects.get(event.sender.id)
    if (!active || active.userId !== userId || active.projectId !== projectId) return false
    forgetActiveProject(event.sender.id)
    return true
  })

  registerCanvasHandler(canvasHostPrepareGroupChannel, async (_event, groupInput) => {
    const userId = authenticatedCanvasUserId()
    const prepared = await options.chatCredentials.prepareGroup(requiredCanvasString(groupInput, '画布生图分组', 128))
    assertCanvasUserUnchanged(userId)
    return prepared
  })

  registerCanvasHandler(canvasHostGenerateImageChannel, (event, input) => {
    const userId = authenticatedCanvasUserId()
    const projectId = activeProjectId(event.sender.id, userId)
    return generationAdmission.run(event.sender.id, () => options.imageService.generate(event.sender.id, {
      ...parseCanvasImageGenerateInput(input),
      expectedUserId: userId,
      ...(projectId ? { projectId } : {}),
    }))
  })

  registerCanvasHandler(canvasHostEditImageChannel, (event, input) => {
    const userId = authenticatedCanvasUserId()
    const projectId = activeProjectId(event.sender.id, userId)
    return generationAdmission.run(event.sender.id, () => options.imageService.edit(event.sender.id, {
      ...parseCanvasImageEditInput(input),
      expectedUserId: userId,
      ...(projectId ? { projectId } : {}),
    }))
  })

  registerCanvasHandler(canvasHostGenerateVideoChannel, (event, input) => {
    const userId = authenticatedCanvasUserId()
    const projectId = activeProjectId(event.sender.id, userId)
    return generationAdmission.run(event.sender.id, () => options.videoService.generate(event.sender.id, {
      ...parseCanvasVideoGenerateInput(input),
      expectedUserId: userId,
      ...(projectId ? { projectId } : {}),
    }))
  })

  registerCanvasHandler(canvasHostResumeVideoTaskChannel, async (event, taskIdInput) => {
    const userId = authenticatedCanvasUserId()
    const projectId = activeProjectId(event.sender.id, userId)
    const taskId = parseCanvasVideoTaskId(taskIdInput)
    const asset = projectId
      ? await options.videoService.resumeVideoTask(event.sender.id, userId, taskId, projectId)
      : await options.videoService.resumeVideoTask(event.sender.id, userId, taskId)
    assertCanvasUserUnchanged(userId)
    return asset
  })

  // 「重新下载」：出图扣过费却没下下来的那张，照主进程记着的链接再下一次，补进那次运行的记录。不发生图请求，
  // 不扣费；画布只给运行和节点编号，链接和项目都不经过它（I15）。画布照结果重新读一次运行记录就看到图。
  registerCanvasHandler(canvasHostRetryImageDownloadChannel, async (event, input) => {
    const { runId, nodeId } = parseCanvasImageDownloadRetryInput(input)
    const userId = authenticatedCanvasUserId()
    const projectId = activeProjectId(event.sender.id, userId)
    const result = await options.canvasRuns.recoverImageDownload({
      userId,
      ownerId: event.sender.id,
      ...(projectId ? { projectId } : {}),
      runId,
      nodeId,
    })
    // 下载期间换了账号：说定好的那句话、把按钮拿掉。链接按账号记着，这个账号点不了；图要是已经补回来，存在原账号的素材库和运行记录里。
    const session = options.accountService.getSessionState()
    if (!session.authenticated || session.account?.userId !== userId) {
      return { outcome: 'failed', message: aiImageDownloadMessages.accountChanged, retryable: false } satisfies CanvasImageDownloadRetryResult
    }
    return result
  })

  registerCanvasHandler(canvasHostCancelRequestChannel, (event, requestIdInput) => {
    const userId = authenticatedCanvasUserId()
    const requestId = requiredCanvasString(requestIdInput, '画布生成请求标识', 160)
    const image = options.imageService.cancel(event.sender.id, requestId, userId)
    const video = options.videoService.cancel(event.sender.id, requestId, userId)
    assertCanvasUserUnchanged(userId)
    return image.canceled ? image : video
  })

  registerCanvasHandler(canvasHostListPromptPresetsChannel, async () => {
    const userId = authenticatedCanvasUserId()
    const presets = await options.promptPresets.list(userId)
    assertCanvasUserUnchanged(userId)
    return presets
  })

  registerCanvasHandler(canvasHostCreatePromptPresetChannel, async (_event, input) => {
    const userId = authenticatedCanvasUserId()
    const result = await options.promptPresets.create(userId, parseCanvasPromptPresetInput(input))
    assertCanvasUserUnchanged(userId)
    return result
  })

  registerCanvasHandler(canvasHostUpdatePromptPresetChannel, async (_event, input) => {
    const userId = authenticatedCanvasUserId()
    const result = await options.promptPresets.update(userId, parseCanvasPromptPresetUpdate(input))
    assertCanvasUserUnchanged(userId)
    return result
  })

  registerCanvasHandler(canvasHostDeletePromptPresetChannel, async (_event, idInput) => {
    const userId = authenticatedCanvasUserId()
    const result = await options.promptPresets.delete(userId, parseCanvasPromptPresetId(idInput))
    assertCanvasUserUnchanged(userId)
    return result
  })

  registerCanvasHandler(canvasHostCopyAssetChannel, async (event, assetIdInput) => {
    const userId = authenticatedCanvasUserId()
    const context = await activeAssetContext(event.sender.id, userId)
    await (context?.media ?? options.mediaAssets).copy(
      userId,
      parseCanvasAssetId(assetIdInput),
      () => assertCanvasUserUnchanged(userId),
    )
  })

  registerCanvasHandler(canvasHostSaveAssetChannel, async (event, assetIdInput) => {
    const userId = authenticatedCanvasUserId()
    if (projectCenterAssetLibrary(event.sender.id)) {
      const assetId = parseCanvasAssetId(assetIdInput)
      await assertProjectCenterImage(userId, assetId)
      assertCanvasUserUnchanged(userId)
      const saved = await options.mediaAssets.saveAs(userId, assetId, () => assertCanvasUserUnchanged(userId))
      return { saved }
    }
    const context = await activeAssetContext(event.sender.id, userId)
    const saved = await (context?.media ?? options.mediaAssets).saveAs(
      userId,
      parseCanvasAssetId(assetIdInput),
      () => assertCanvasUserUnchanged(userId),
    )
    return { saved }
  })

  registerCanvasHandler(canvasHostShowAssetMenuChannel, async (event, assetIdInput) => {
    const userId = authenticatedCanvasUserId()
    const assetId = parseCanvasAssetId(assetIdInput)
    const context = await activeAssetContext(event.sender.id, userId)
    await (context?.media ?? options.mediaAssets).contextMenu(userId, assetId, () => {
      if (authenticatedCanvasUserId() !== userId) throw new Error('星芒账号已切换，已停止图片操作')
    })
  })

  registerCanvasHandler(canvasHostListAssetsChannel, async (event, queryInput) => {
    const userId = authenticatedCanvasUserId()
    if (projectCenterAssetLibrary(event.sender.id)) {
      const query = parseCanvasAssetQuery(queryInput)
      assertProjectCenterAssetQuery(query)
      // No lineage here: which run or node made a picture is canvas project
      // history, and the home page library only shows and saves pictures.
      const assets = await options.mediaAssets.listOwnedPage(userId, { ...query, mediaType: 'image', view: 'all' })
      assertCanvasUserUnchanged(userId)
      return assets
    }
    const context = await activeAssetContext(event.sender.id, userId)
    const { runId, nodeId, ...query } = parseCanvasAssetQuery(queryInput)
    // "Same run" and "same source node" are facts the run store owns, so they
    // are resolved to identifiers here and handed to the library as a
    // restriction. Filtering a page after the fact would make the total lie.
    const restriction = runId || nodeId
      ? await options.canvasRuns.listAssetIdsByLineage(userId, {
        ...(runId ? { runId } : {}),
        ...(nodeId ? { nodeId } : {}),
      })
      : null
    const assets = await (context?.media ?? options.mediaAssets).listOwnedPage(userId, {
      ...query,
      ...(restriction ? { assetIds: restriction } : {}),
    })
    const lineage = await options.canvasRuns.getAssetLineage(userId, assets.items.map((asset) => asset.assetId))
    assertCanvasUserUnchanged(userId)
    return {
      ...assets,
      items: assets.items.map((asset) => ({
        ...asset,
        ...(lineage[asset.assetId] ? { lineage: lineage[asset.assetId] } : {}),
      })),
    }
  })

  // One asset, read the way the library page lists it (same scope, same
  // lineage). The kernel checks an output, a picked frame or a reference
  // against it before placing it; nothing is written.
  registerCanvasHandler(canvasHostGetAssetDetailChannel, async (event, assetIdInput) => {
    const userId = authenticatedCanvasUserId()
    const context = await activeAssetContext(event.sender.id, userId)
    const asset = await (context?.media ?? options.mediaAssets).readOwnedDetail(userId, parseCanvasAssetId(assetIdInput))
    const lineage = await options.canvasRuns.getAssetLineage(userId, [asset.assetId])
    assertCanvasUserUnchanged(userId)
    return { ...asset, ...(lineage[asset.assetId] ? { lineage: lineage[asset.assetId] } : {}) }
  })

  registerCanvasHandler(canvasHostRenameAssetChannel, async (event, input) => {
    const userId = authenticatedCanvasUserId()
    const { assetId, displayName } = parseCanvasRenameAssetInput(input)
    const context = await activeAssetContext(event.sender.id, userId)
    const renamed = await (context?.media ?? options.mediaAssets).rename(userId, assetId, displayName)
    assertCanvasUserUnchanged(userId)
    return renamed
  })

  registerCanvasHandler(canvasHostUpdateAssetMetadataChannel, async (event, input) => {
    const userId = authenticatedCanvasUserId()
    const { assetId, ...metadata } = parseCanvasUpdateAssetMetadataInput(input)
    const context = await activeAssetContext(event.sender.id, userId)
    const updated = await (context?.media ?? options.mediaAssets).updateMetadata(userId, assetId, metadata)
    assertCanvasUserUnchanged(userId)
    return updated
  })

  registerCanvasHandler(canvasHostMarkAssetUsedChannel, async (event, assetIdInput) => {
    const userId = authenticatedCanvasUserId()
    const context = await activeAssetContext(event.sender.id, userId)
    const updated = await (context?.media ?? options.mediaAssets).markUsed(userId, parseCanvasAssetId(assetIdInput))
    assertCanvasUserUnchanged(userId)
    return updated
  })

  async function assetReferenceReport(senderId: number, userId: number, assetIdInput: unknown, currentProjectContentInput: unknown) {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    const projectId = activeProjectId(senderId, userId)
    if (!projectId) throw new Error('请先选择或新建一个画布项目')
    const assetId = parseCanvasAssetId(assetIdInput)
    const currentProjectContent = requiredCanvasText(currentProjectContentInput, '当前画布项目内容', maximumSavedFileBytes)
    const currentWorkflow = parseCanvasProjectWorkflow(currentProjectContent).workflow
    const [projects, runs, summaries] = await Promise.all([
      options.projects.findAssetReferences(userId, assetId),
      options.canvasRuns.listRuns(userId),
      options.projects.list(userId),
    ])
    assertCanvasUserUnchanged(userId)
    // The stored copy of the active project is the authority here. The canvas
    // also sends what it currently has on screen, because edits made since the
    // last autosave are real references, but a canvas that under-reports its
    // own content must not be able to talk the purge into deleting an asset
    // that is still wired into the project on disk.
    const storedActive = projects.find((entry) => entry.projectId === projectId)
    const currentNodeIds = [...new Set([
      ...(storedActive?.nodeIds ?? []),
      ...findCanvasWorkflowAssetReferenceNodeIds(currentWorkflow, assetId),
    ])]
    const runReferences = findCanvasRunAssetReferences(runs, assetId)
    return {
      assetId,
      inUse: currentNodeIds.length > 0 || projects.length > 0 || runReferences.length > 0,
      currentProject: {
        projectId,
        projectName: summaries.find((entry) => entry.id === projectId)?.name ?? String(currentWorkflow.name),
        nodeIds: currentNodeIds,
      },
      projects,
      runs: runReferences,
    }
  }

  registerCanvasHandler(canvasHostDeleteAssetChannel, async (event, assetIdInput) => {
    const userId = authenticatedCanvasUserId()
    const context = await activeAssetContext(event.sender.id, userId)
    // Deliberately not reference-checked: assets are referenced because they
    // were used, so blocking here would make the bin unreachable for exactly
    // the assets a library needs to shed. Nothing leaves the disk yet.
    const deleted = await (context?.media ?? options.mediaAssets).softDelete(userId, parseCanvasAssetId(assetIdInput))
    assertCanvasUserUnchanged(userId)
    return deleted
  })

  registerCanvasHandler(canvasHostRestoreAssetChannel, async (event, assetIdInput) => {
    const userId = authenticatedCanvasUserId()
    const context = await activeAssetContext(event.sender.id, userId)
    const restored = await (context?.media ?? options.mediaAssets).restore(userId, parseCanvasAssetId(assetIdInput))
    assertCanvasUserUnchanged(userId)
    return restored
  })

  registerCanvasHandler(canvasHostPurgeAssetChannel, async (event, assetIdInput, currentProjectContentInput) => {
    const userId = authenticatedCanvasUserId()
    const assetId = parseCanvasAssetId(assetIdInput)
    const context = await activeAssetContext(event.sender.id, userId)
    // The reference check runs here, at the point of no return: a workflow that
    // loses an input it still points at cannot be repaired by an undo.
    const purged = await (context?.media ?? options.mediaAssets).purge(
      userId,
      assetId,
      () => assetReferenceReport(event.sender.id, userId, assetId, currentProjectContentInput),
    )
    assertCanvasUserUnchanged(userId)
    return purged
  })

  registerCanvasHandler(canvasHostInspectAssetReferencesChannel, async (event, assetIdInput, currentProjectContentInput) => {
    const userId = authenticatedCanvasUserId()
    return assetReferenceReport(event.sender.id, userId, assetIdInput, currentProjectContentInput)
  })

  async function importCanvasAsset(ownerId: number, userId: number, filePath: string) {
    if (!path.isAbsolute(filePath) || filePath.includes('\0')) throw new Error('本地媒体路径无效')
    assertNoReparseComponents(filePath, '画布导入媒体')
    const source = await fs.promises.lstat(filePath, { bigint: true })
    if (!source.isFile() || source.isSymbolicLink() || source.nlink !== 1n) throw new Error('本地媒体文件不安全')
    const extension = path.extname(filePath).toLowerCase()
    const kind = ['.png', '.jpg', '.jpeg', '.webp'].includes(extension)
      ? 'image'
      : ['.mp3', '.wav', '.ogg', '.m4a'].includes(extension)
        ? 'audio'
        : extension === '.mp4'
          ? 'video'
          : null
    if (!kind) throw new Error('本地媒体格式不支持，仅支持 PNG、JPEG、WebP、MP4、MP3、WAV、OGG 或 M4A')
    const context = await activeAssetContext(ownerId, userId)
    const audioStore = context?.audios ?? options.audioAssets
    const videoStore = context?.videos ?? options.videoAssets
    const imageStore = context?.images ?? options.aiAssets
    if (kind === 'audio' && !audioStore) throw new Error('当前版本不支持音频素材')
    if (kind === 'video' && !videoStore) throw new Error('当前版本不支持视频素材')
    const asset = kind === 'audio'
      ? await audioStore!.storeLocalFile(userId, filePath)
      : kind === 'video'
        ? await videoStore!.storeLocalFile(userId, filePath)
        : await imageStore.storeLocalFile(userId, filePath)
    const removeImported = kind === 'audio'
      ? (assetId: string) => audioStore!.removeOwned(userId, assetId)
      : kind === 'video'
        ? (assetId: string) => videoStore!.removeOwned(userId, assetId)
        : (assetId: string) => imageStore.removeOwned(userId, assetId)
    try {
      assertCanvasUserUnchanged(userId)
      await (context?.media ?? options.mediaAssets).setSource(userId, asset.assetId, 'imported').catch((error) => {
        options.runtimeLog.log('warn', 'canvas', 'asset.source.persist.failed', '素材已导入，但来源信息保存失败', {
          assetId: asset.assetId,
          reason: error instanceof Error ? error.message : String(error),
        })
      })
      assertCanvasUserUnchanged(userId)
      return kind === 'image' ? asset : { ...asset, mediaType: kind }
    } catch (error) {
      await removeImported(asset.assetId).catch(() => undefined)
      throw error
    }
  }

  /**
   * A picture the page drew itself (#1397 step one: the mask editor's PNG).
   * It lands where a dropped picture would: the open project's library, or
   * the account library for a project without its own folder. No path goes
   * in or out. Unlike a dropped file this is not rolled back when the account
   * changes after the write: the store is content-addressed, so the asset it
   * returns may be a copy the user already had, and the account gate makes an
   * account change wait for this handler anyway.
   */
  async function importCanvasImageBytes(ownerId: number, userId: number, bytes: Buffer) {
    assertCanvasUploadedImage(bytes)
    const context = await activeAssetContext(ownerId, userId)
    assertCanvasUserUnchanged(userId)
    const asset = await (context?.images ?? options.aiAssets).storeLocalBytes(userId, bytes)
    assertCanvasUserUnchanged(userId)
    await (context?.media ?? options.mediaAssets).setSource(userId, asset.assetId, 'imported').catch((error) => {
      options.runtimeLog.log('warn', 'canvas', 'asset.source.persist.failed', '素材已保存，但来源信息保存失败', {
        assetId: asset.assetId,
        reason: error instanceof Error ? error.message : String(error),
      })
    })
    assertCanvasUserUnchanged(userId)
    return asset
  }

  registerCanvasHandler(canvasHostPickAssetChannel, async (event) => {
    const userId = authenticatedCanvasUserId()
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const dialogOptions: OpenDialogOptions = {
      title: '画布：选择媒体素材',
      properties: ['openFile'],
      filters: [
        { name: '媒体素材', extensions: ['png', 'jpg', 'jpeg', 'webp', 'mp4', 'mp3', 'wav', 'ogg', 'm4a'] },
        { name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] },
        { name: '视频', extensions: ['mp4'] },
        { name: '音频', extensions: ['mp3', 'wav', 'ogg', 'm4a'] },
      ],
    }
    const result = parentWindow
      ? await dialog.showOpenDialog(parentWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || !result.filePaths[0]) return null
    return importCanvasAsset(event.sender.id, userId, result.filePaths[0])
  })

  registerCanvasHandler(canvasHostImportAssetFileChannel, async (event, filePathInput) => {
    const userId = authenticatedCanvasUserId()
    const filePath = requiredCanvasString(filePathInput, '本地媒体路径', 32_768)
    if (!path.isAbsolute(filePath)) throw new Error('本地媒体路径无效')
    return importCanvasAsset(event.sender.id, userId, filePath)
  })

  registerCanvasHandler(canvasHostImportAssetBytesChannel, async (event, bytesInput) => {
    const userId = authenticatedCanvasUserId()
    const bytes = parseCanvasUploadedImageBytes(bytesInput)
    return byteUploadAdmission.run(event.sender.id, bytes.length, () => importCanvasImageBytes(event.sender.id, userId, bytes))
  })

  // 画布完善第 7 条第二步：页面替抽帧节点抽好的那一帧。只认这个窗口自己开的、还在跑的运行里主进程发出去的编号，
  // 一个编号只收一次（canvas-run-service.ts completePreparation 与 canvas-run-preparations.ts）。
  registerCanvasHandler(canvasHostCompleteRunPreparationChannel, async (event, input) => {
    const userId = authenticatedCanvasUserId()
    const completion = parseCanvasRunPreparationCompletion(input)
    await options.canvasRuns.completePreparation(userId, event.sender.id, completion)
    assertCanvasUserUnchanged(userId)
  })

  registerCanvasHandler(canvasHostStartRunChannel, async (event, input) => {
    const { graph, scope } = parseCanvasStartRunInput(input)
    const userId = authenticatedCanvasUserId()
    const projectId = activeProjectId(event.sender.id, userId)
    // A run is paid generation just like the three direct channels, so its
    // start counts against the same per-window frequency limit; otherwise a
    // poisoned canvas could keep submitting runs and drain the balance.
    const handle = await generationAdmission.run(event.sender.id, () => options.canvasRuns.start({
      userId,
      ownerId: event.sender.id,
      ...(projectId ? { projectId } : {}),
      graphRevision: computeCanvasGraphRevision(graph),
      graph,
      scope,
    }))
    try {
      assertCanvasUserUnchanged(userId)
    } catch (error) {
      // A run admitted just before the account transition must not remain
      // ownerable by the old renderer while its response is being rejected.
      handle.cancel()
      throw error
    }
    void handle.promise.catch((error) => options.runtimeLog.exception('canvas', 'run.failed', error))
    return { runId: handle.runId, graphRevision: handle.graphRevision }
  })

  registerCanvasHandler(canvasHostCancelRunChannel, (event, runIdInput) => {
    const userId = authenticatedCanvasUserId()
    const result = options.canvasRuns.cancel(requiredCanvasString(runIdInput, '画布运行标识', 256), event.sender.id, userId)
    assertCanvasUserUnchanged(userId)
    return result
  })

  registerCanvasHandler(canvasHostListRunsChannel, async (event) => {
    const userId = authenticatedCanvasUserId()
    const projectId = activeProjectId(event.sender.id, userId)
    const runs = await options.canvasRuns.listRuns(userId, projectId)
    assertCanvasUserUnchanged(userId)
    return runs
  })

  // 契约 2：画布本地流式媒体分片读与流式成片导出桥（I15 零路径，复用 Phase 3 受控 store 校验）。
  registerCanvasHandler(canvasHostReadMediaRangeChannel, async (event, input): Promise<CanvasReadMediaRangeResult> => {
    const parsed = parseCanvasReadMediaRangeInput(input)
    const userId = authenticatedCanvasUserId()
    const assertCurrent = localMediaGuard(event.sender, userId)
    return runLocalRangeRead(event.sender.id, async () => {
      assertCurrent()
      const active = activeProjects.get(event.sender.id)
      const currentContext = active && active.userId === userId
        ? await options.projectAssets?.forProject(userId, active.projectId)
        : undefined
      assertCurrent()

      const readFromContext = async (context: CanvasProjectAssetContext): Promise<CanvasReadMediaRangeResult> => {
        if (parsed.mediaType === 'video') {
          const result = await context.videos.readOwnedRange(userId, parsed.assetId, (totalBytes) => selectCanvasClosedRange(parsed, totalBytes, 'video'))
          return { totalBytes: result.totalBytes, mimeType: result.asset.mimeType, bytes: result.bytes }
        }
        const result = await context.audios.readOwnedRange(userId, parsed.assetId, (totalBytes) => selectCanvasClosedRange(parsed, totalBytes, 'audio'))
        return { totalBytes: result.totalBytes, mimeType: result.asset.mimeType, bytes: result.bytes }
      }

      if (currentContext) {
        try {
          const result = await readFromContext(currentContext)
          assertCurrent()
          return result
        } catch {
          assertCurrent()
          // 迁入工坊的视频或全局配乐可能位于账号全局作品库或其他项目，回落按当前账号定位。
        }
      }

      if (options.projectAssets) {
        const holder = await options.projectAssets.holderOf(userId, parsed.mediaType, parsed.assetId)
        assertCurrent()
        const result = await readFromContext(holder)
        assertCurrent()
        return result
      }

      if (parsed.mediaType === 'video') {
        if (!options.videoAssets) throw new Error('画布视频资产库未就绪')
        const result = await options.videoAssets.readOwnedRange(userId, parsed.assetId, (totalBytes) => selectCanvasClosedRange(parsed, totalBytes, 'video'))
        assertCurrent()
        return { totalBytes: result.totalBytes, mimeType: result.asset.mimeType, bytes: result.bytes }
      }
      if (!options.audioAssets) throw new Error('画布音频资产库未就绪')
      const result = await options.audioAssets.readOwnedRange(userId, parsed.assetId, (totalBytes) => selectCanvasClosedRange(parsed, totalBytes, 'audio'))
      assertCurrent()
      return { totalBytes: result.totalBytes, mimeType: result.asset.mimeType, bytes: result.bytes }
    })
  })

  registerCanvasHandler(canvasHostBeginLocalExportChannel, async (event): Promise<CanvasBeginLocalExportResult> => {
    const userId = authenticatedCanvasUserId()
    if (!timelineReady) throw new Error('当前工坊不支持合成，请回到「分镜视频」剪辑和合成')
    const projectId = activeProjectId(event.sender.id, userId)
    const assertCurrent = localMediaGuard(event.sender, userId)
    const context = projectId ? await options.projectAssets?.forProject(userId, projectId) : undefined
    assertCurrent()
    const store = context?.videos ?? options.videoAssets
    if (!store) throw new Error('画布视频导出库未就绪')
    if (activeLocalExportCountForSender(event.sender.id) >= maximumCanvasLocalExportSessions) {
      throw new Error('同时进行的画布导出任务过多，请等待完成后重试')
    }
    const release = holdLocalExport(event.sender.id)
    let session: AiVideoComposedWriteSession
    try {
      session = await store.beginComposedWrite(userId)
    } finally {
      release()
    }
    try {
      assertCurrent()
    } catch (error) {
      await session.abort().catch(() => undefined)
      throw error
    }
    const sessionId = randomUUID()
    localExportSessions.set(sessionId, { sessionId, senderId: event.sender.id, userId, assertCurrent, context, session })
    return {
      sessionId,
      maximumBytes: session.maximumBytes,
      maximumChunkBytes: session.maximumChunkBytes,
    }
  })

  registerCanvasHandler(canvasHostWriteLocalExportChunkChannel, async (event, input): Promise<CanvasWriteLocalExportChunkResult> => {
    const parsed = parseVideoStudioWriteExportChunkInput(input)
    const active = localExportSessions.get(parsed.sessionId)
    if (!active || active.senderId !== event.sender.id) throw new Error('本次导出已结束，请重新导出')
    try {
      active.assertCurrent()
      const receipt = await active.session.writeChunk(parsed.position, parsed.bytes)
      active.assertCurrent()
      return receipt
    } catch (error) {
      if (localExportSessions.delete(parsed.sessionId)) await active.session.abort().catch(() => undefined)
      throw error
    }
  })

  registerCanvasHandler(canvasHostFinishLocalExportChannel, async (event, sessionIdInput): Promise<CanvasGeneratedVideoAsset> => {
    const sessionId = parseVideoStudioExportSessionId(sessionIdInput)
    const active = localExportSessions.get(sessionId)
    if (!active || active.senderId !== event.sender.id) throw new Error('本次导出已结束，请重新导出')
    localExportSessions.delete(sessionId)
    try {
      active.assertCurrent()
    } catch (error) {
      await active.session.abort().catch(() => undefined)
      throw error
    }
    const release = holdLocalExport(event.sender.id)
    try {
      const asset = await active.session.finish(active.assertCurrent)
      active.assertCurrent()
      if (active.context) {
        await active.context.media.setSource(active.userId, asset.assetId, 'generated', undefined, { notify: false }).catch((error: unknown) => {
          options.runtimeLog.log('warn', 'canvas', 'asset.source.persist.failed', '本地导出成片已保存，但来源信息保存失败', {
            assetId: asset.assetId,
            reason: error instanceof Error ? error.message : String(error),
          })
        })
      }
      active.assertCurrent()
      options.projectAssets?.invalidateLibrarySnapshots(active.userId)
      try {
        options.onAssetsChanged?.({ mediaType: 'video', reason: 'created', assetId: asset.assetId })
      } catch {
        // 通知失败不得中断已原子落盘的成片返回。
      }
      return {
        assetId: asset.assetId,
        localUrl: asset.localUrl,
        mimeType: asset.mimeType,
        fileName: asset.fileName,
        taskId: `local-export:${sessionId}`,
        ...(asset.width !== undefined ? { width: asset.width } : {}),
        ...(asset.height !== undefined ? { height: asset.height } : {}),
        ...(asset.durationSeconds !== undefined ? { durationSeconds: asset.durationSeconds } : {}),
      }
    } finally {
      release()
    }
  })

  registerCanvasHandler(canvasHostAbortLocalExportChannel, async (event, sessionIdInput): Promise<CanvasAbortLocalExportResult> => {
    const sessionId = parseVideoStudioExportSessionId(sessionIdInput)
    const active = localExportSessions.get(sessionId)
    if (!active || active.senderId !== event.sender.id) return { aborted: false }
    localExportSessions.delete(sessionId)
    await active.session.abort()
    return { aborted: true }
  })

  registerCanvasHandler(canvasHostExportProjectChannel, async (event, suggestedNameInput, contentInput) => {
    const userId = authenticatedCanvasUserId()
    const suggestedName = canvasSaveFileName(suggestedNameInput, '画布项目文件名', defaultCanvasProjectFileName)
    const workflowContent = requiredCanvasText(contentInput, '画布项目工作流', maximumSavedFileBytes)
    const parsed = parseCanvasProjectWorkflow(workflowContent)
    const context = await activeAssetContext(event.sender.id, userId)
    // #1368 第 14 条：先问存到哪里再读图。原来先把项目里的图全读进内存、打成包才弹保存框，
    // 图多的项目点了「导出」要干等一会儿才有反应，点了取消也白读一遍。
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const dialogOptions: SaveDialogOptions = {
      title: '画布：导出项目', defaultPath: withCanvasProjectExtension(suggestedName),
      filters: [canvasProjectFileFilter],
    }
    const result = parentWindow ? await dialog.showSaveDialog(parentWindow, dialogOptions) : await dialog.showSaveDialog(dialogOptions)
    if (result.canceled || !result.filePath) return null
    assertCanvasUserUnchanged(userId)
    const imageStore = context?.images ?? options.aiAssets
    const sources = await readCanvasProjectAssetSources(parsed.assetIds, (assetId) => imageStore.readOwned(userId, assetId))
    assertCanvasUserUnchanged(userId)
    const projectContent = buildCanvasProjectPackage(workflowContent, sources)
    await writeAtomicSafeUtf8File(result.filePath, projectContent, '画布项目导出文件')
    return { savedPath: result.filePath }
  })

  registerCanvasHandler(canvasHostPreviewProjectChannel, async (event) => {
    const userId = authenticatedCanvasUserId()
    const parentWindow = BrowserWindow.fromWebContents(event.sender) ?? undefined
    const dialogOptions: OpenDialogOptions = {
      title: '画布：导入项目', properties: ['openFile'],
      filters: [{ name: '星芒画布项目', extensions: ['xingcanvas'] }],
    }
    const result = parentWindow ? await dialog.showOpenDialog(parentWindow, dialogOptions) : await dialog.showOpenDialog(dialogOptions)
    if (result.canceled || !result.filePaths[0]) return null
    assertCanvasUserUnchanged(userId)
    const filePath = result.filePaths[0]
    const parsed = parseCanvasProjectPackage(await readBoundedUtf8File(filePath, maximumCanvasProjectBytes, '画布项目导入文件'))
    assertCanvasUserUnchanged(userId)
    const previewId = createCanvasProjectPreviewId()
    // 有默认项目文件夹时导入成一个新项目（画布完善第 16 条），现在打开的项目不动；没有时照旧换掉当前画布。
    const createsProject = Boolean(options.projects && options.projectAssets && options.defaultProjectsDirectory)
    pendingProjects.set(event.sender.id, { previewId, userId, parsed, createsProject, projectName: importedCanvasProjectName(parsed.workflow.name, filePath) })
    return {
      previewId, name: path.basename(filePath), workflowName: String(parsed.workflow.name),
      nodeCount: (parsed.workflow.nodes as unknown[]).length,
      edgeCount: (parsed.workflow.edges as unknown[]).length,
      assetCount: parsed.assets.length,
      warnings: parsed.warnings,
      ...(createsProject ? { createsProject: true } : {}),
    }
  })

  registerCanvasHandler(canvasHostImportProjectChannel, async (event, previewIdInput) => {
    const userId = authenticatedCanvasUserId()
    const previewId = requiredCanvasString(previewIdInput, '画布项目预览标识', 128)
    const pending = pendingProjects.get(event.sender.id)
    if (!pending || pending.previewId !== previewId) throw new Error('画布项目预览已失效，请重新选择文件')
    pendingProjects.delete(event.sender.id)
    if (pending.userId !== userId) throw new Error('星芒账号已切换，请重新选择画布项目')
    if (pending.createsProject) return importAsNewProject(userId, pending)
    const imported: string[] = []
    const mappings = new Map<string, string>()
    const context = await activeAssetContext(event.sender.id, userId)
    const imageStore = context?.images ?? options.aiAssets
    const media = context?.media ?? options.mediaAssets
    try {
      for (const entry of pending.parsed.assets) {
        assertCanvasUserUnchanged(userId)
        const asset = await imageStore.storeBase64(userId, `data:${entry.mimeType};base64,${entry.bytes.toString('base64')}`)
        imported.push(asset.assetId)
        await media.setSource(userId, asset.assetId, 'imported').catch((error) => {
          options.runtimeLog.log('warn', 'canvas', 'asset.source.persist.failed', '项目素材已导入，但来源信息保存失败', {
            assetId: asset.assetId,
            reason: error instanceof Error ? error.message : String(error),
          })
        })
        mappings.set(entry.assetId, asset.assetId)
      }
      assertCanvasUserUnchanged(userId)
    } catch (error) {
      await Promise.all(imported.map((assetId) => imageStore.removeOwned(userId, assetId).catch(() => undefined)))
      throw error
    }
    return {
      content: remapCanvasProjectWorkflow(pending.parsed.workflow, mappings),
      warnings: pending.parsed.warnings,
      importedAssetCount: imported.length,
    }
  })

  // 导入成新项目：文件夹跟「创建」一样建在「文档 › 星芒画布」下面（不带 recursive、同名加「 (2)」，不会用已经在的文件夹），
  // 素材先放进新文件夹，最后才登记项目；中途出错就删掉刚放进去的素材和空文件夹，项目中心里不会多出一个半成品。
  // 这里不换当前项目：画布拿到 projectId 以后自己走「打开项目」，打不开时原来那个项目照旧能保存。
  async function importAsNewProject(userId: number, pending: Pick<PendingCanvasProjectImport, 'parsed' | 'projectName'>): Promise<CanvasProjectImportResult> {
    const projects = options.projects
    const projectAssets = options.projectAssets
    const projectsDirectory = options.defaultProjectsDirectory
    if (!projects || !projectAssets || !projectsDirectory) throw new Error('导入成新项目暂时不可用，请重新选择文件')
    let directory: string
    try {
      directory = claimCanvasDefaultProjectFolder(projectsDirectory(), pending.projectName)
    } catch (error) {
      throw new Error(`无法在「星芒画布」文件夹中创建项目（${describeCanvasDefaultProjectFolderFailure(error)}），本次未导入`)
    }
    const imported: string[] = []
    const mappings = new Map<string, string>()
    let context: CanvasProjectAssetContext | undefined
    let created: Awaited<ReturnType<CanvasProjectStore['createImported']>>
    try {
      context = projectAssets.forNewWorkspace(directory)
      for (const entry of pending.parsed.assets) {
        assertCanvasUserUnchanged(userId)
        const asset = await context.images.storeBase64(userId, `data:${entry.mimeType};base64,${entry.bytes.toString('base64')}`)
        imported.push(asset.assetId)
        await context.media.setSource(userId, asset.assetId, 'imported').catch((error) => {
          options.runtimeLog.log('warn', 'canvas', 'asset.source.persist.failed', '项目素材已导入，但来源信息保存失败', {
            assetId: asset.assetId,
            reason: error instanceof Error ? error.message : String(error),
          })
        })
        mappings.set(entry.assetId, asset.assetId)
      }
      assertCanvasUserUnchanged(userId)
      created = await projects.createImported(userId, pending.projectName, directory, remapCanvasProjectWorkflow(pending.parsed.workflow, mappings))
    } catch (error) {
      const images = context?.images
      if (images) await Promise.all(imported.map((assetId) => images.removeOwned(userId, assetId).catch(() => undefined)))
      releaseCanvasDefaultProjectFolderTree(directory)
      throw error
    }
    assertCanvasUserUnchanged(userId)
    return {
      content: created.content,
      warnings: pending.parsed.warnings,
      importedAssetCount: imported.length,
      projectId: created.project.id,
    }
  }

  // 双击打开的画布项目文件（D92）。路径是系统交给主进程的，从没经过画布页面，所以这不是 I15 说的由渲染层给路径的通道；
  // 读之前照拖放进来的素材那样严查（绝对路径、路径上没有链接和联接、单链接普通文件），readBoundedUtf8File 读的时候再以 open + fstat 复核。
  async function readLaunchedCanvasProjectFile(filePath: string): Promise<ParsedCanvasProjectPackage> {
    if (!path.isAbsolute(filePath) || filePath.includes('\0') || path.extname(filePath).toLowerCase() !== '.xingcanvas') {
      throw new Error('画布项目文件路径无效')
    }
    assertNoReparseComponents(filePath, '画布项目导入文件')
    const source = await fs.promises.lstat(filePath, { bigint: true })
    if (!source.isFile() || source.isSymbolicLink() || source.nlink !== 1n) throw new Error('画布项目文件不安全')
    return parseCanvasProjectPackage(await readBoundedUtf8File(filePath, maximumCanvasProjectBytes, '画布项目导入文件'))
  }

  // 跟画布里「导入工作流」一样导入成新项目（同一个 importAsNewProject），再把画布开在这个项目上。
  // 文件先读、先查，坏文件不会让开着的画布关掉。画布开着就先走它自己的关闭确认：有任务在跑会问，
  // 没有就存好直接关，换项目不丢正在画的东西；用户在那里点了取消，就留在原来的项目上，这个文件不导入。
  async function openLaunchedProjectFile(filePath: string): Promise<boolean> {
    if (hostClosed()) throw new Error('画布宿主已关闭')
    const userId = authenticatedCanvasUserId()
    if (!options.projects || !options.projectAssets || !options.defaultProjectsDirectory) throw new Error('导入成新项目暂时不可用，请重新选择文件')
    const parsed = await readLaunchedCanvasProjectFile(filePath)
    assertCanvasUserUnchanged(userId)
    if (pendingOpen) await pendingOpen.catch(() => undefined)
    if (canvasWindow && !canvasWindow.isDestroyed() && !await requestClose()) {
      if (canvasWindow && !canvasWindow.isDestroyed()) await open()
      return false
    }
    if (hostClosed()) return false
    assertCanvasUserUnchanged(userId)
    const pending = { parsed, projectName: importedCanvasProjectName(parsed.workflow.name, filePath) }
    const imported = options.accountWork
      ? await options.accountWork.run(() => importAsNewProject(userId, pending))
      : await importAsNewProject(userId, pending)
    if (hostClosed()) return false
    if (pendingOpen) await pendingOpen.catch(() => undefined)
    if (canvasWindow && !canvasWindow.isDestroyed()) {
      // 导入这一会儿里又从主窗口打开了画布：不再关它，新项目就在项目中心里。
      await open()
      return true
    }
    pendingOpen = createWindow({ projectId: imported.projectId }).finally(() => {
      pendingOpen = null
    })
    await pendingOpen
    return true
  }

  let projectFileQueue: Promise<unknown> = Promise.resolve()

  function openProjectFile(filePath: string): Promise<boolean> {
    const next = projectFileQueue.then(() => openLaunchedProjectFile(filePath))
    projectFileQueue = next.catch(() => undefined)
    return next
  }

  // 主窗口「创作」左边那一列（融合第 1 步）。只交出编号、名字和最后改动的时间：名字是画布页面写的，
  // 存的时候已经卡过长度、不许有控制字符（canvas-project-store.ts 的 normalizedProjectName），这里再收一遍，
  // 主窗口只把它当文字显示。归档的不列，跟项目中心首页一样；条数照没归档项目的上限封顶。
  async function listProjects(): Promise<CanvasProjectListEntry[]> {
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    const userId = authenticatedCanvasUserId()
    const projects = await options.projects.list(userId)
    assertCanvasUserUnchanged(userId)
    return toCanvasProjectList(projects)
  }

  // 主窗口点了某个项目的「打开画布」。画布这边一个新能力都不加：没开着就带 ?project= 开（双击项目文件走的同一条），
  // 开着的正是这个项目就把窗口拿到前面，开着别的（或者停在项目中心）先走它自己的关闭确认再重新开。
  // 编号是主窗口给的，先在这个账号的项目表里找到、而且没归档才用（I5）；找不到就报错，不带着它去开窗口。
  async function openStoredProject(projectIdInput: unknown): Promise<boolean> {
    if (hostClosed()) throw new Error('画布宿主已关闭')
    if (!options.projects) throw new Error('项目自动保存能力不可用')
    const projectId = parseCanvasProjectListId(projectIdInput)
    const userId = authenticatedCanvasUserId()
    const known = (await options.projects.list(userId)).some((project) => project.id === projectId && !project.archivedAt)
    assertCanvasUserUnchanged(userId)
    if (!known) throw new Error('未找到该画布项目，可能已在画布中删除或归档')
    if (pendingOpen) await pendingOpen.catch(() => undefined)
    if (canvasWindow && !canvasWindow.isDestroyed()) {
      const active = activeProjects.get(canvasWindow.webContents.id)
      if (active?.userId === userId && active.projectId === projectId) {
        await open()
        return true
      }
      if (!await requestClose()) {
        if (canvasWindow && !canvasWindow.isDestroyed()) await open()
        return false
      }
    }
    if (hostClosed()) return false
    assertCanvasUserUnchanged(userId)
    if (pendingOpen) await pendingOpen.catch(() => undefined)
    if (canvasWindow && !canvasWindow.isDestroyed()) {
      // 关掉那一会儿里又从别处打开了画布：不再关它一次，项目就在项目中心里。
      await open()
      return true
    }
    pendingOpen = createWindow({ projectId }).finally(() => {
      pendingOpen = null
    })
    await pendingOpen
    return true
  }

  function openProject(projectId: unknown): Promise<boolean> {
    const next = projectFileQueue.then(() => openStoredProject(projectId))
    projectFileQueue = next.catch(() => undefined)
    return next
  }

  const unsubscribeRunEvents = options.canvasRuns.subscribe(({ event, userId, ownerId }) => {
    if (!canvasWindow || canvasWindow.isDestroyed()) return
    if (canvasWindow.webContents.id !== ownerId) return
    try {
      if (authenticatedCanvasUserId() !== userId) return
    } catch {
      return
    }
    canvasWindow.webContents.send(canvasHostRunEventChannel, event)
  })

  function assertCanvasDistPresent(): void {
    const indexPath = path.join(options.canvasDistRoot, 'index.html')
    if (!fs.existsSync(indexPath)) {
      throw new Error('画布资源未找到，请重新安装应用')
    }
  }

  function canvasEntryUrl(launch: CanvasLaunchRoute = {}): string {
    // Load the bare protocol root (pathname '/'), not '/index.html'. The canvas
    // SPA uses createBrowserRouter and only registers '/', so a '/index.html'
    // path 404s in its router; the protocol handler's catch-all still serves
    // index.html for '/', letting the app boot on its home route.
    const canvasUrl = new URL(canvasPackagedBaseUrl)
    canvasUrl.searchParams.set('theme', currentTheme)
    if (options.accountService.getActiveSiteId) canvasUrl.searchParams.set('siteId', options.accountService.getActiveSiteId())
    if (currentAppearance.reducedMotion) canvasUrl.searchParams.set('reducedMotion', '1')
    if (currentAppearance.highContrast) canvasUrl.searchParams.set('hc', '1')
    if (currentAppearance.largeText) canvasUrl.searchParams.set('largeText', '1')
    // 内核开机时读 ?project= 直接打开这个项目（canvas-v2 App.tsx 的 initialRoute），双击项目文件就靠它。
    if (launch.projectId) canvasUrl.searchParams.set('project', launch.projectId)
    // 内核在项目中心直接弹出只读素材库（主窗口「看全部作品」）；带了项目时内核按项目开，不看它。
    else if (launch.assetLibrary) canvasUrl.searchParams.set('view', 'assets')
    return canvasUrl.href
  }

  async function createWindow(launch: CanvasLaunchRoute = {}): Promise<void> {
    assertCanvasDistPresent()
    try {
      const marker = fs.lstatSync(path.join(options.canvasDistRoot, 'desktop-timeline-v1'), { throwIfNoEntry: false })
      timelineReady = marker?.isFile() === true && marker.size === 0
    } catch {
      timelineReady = false
    }
    const sandbox = await inspectRendererSandbox()
    if (sandbox.kind !== 'sandboxed') {
      options.runtimeLog.log('error', 'canvas', 'sandbox.refused', '画布所需的系统沙箱没有生效，已拒绝打开', {
        verdict: sandbox.kind,
        reason: sandbox.reason,
      })
      throw new Error(linuxRendererSandboxRefusalMessage(sandbox))
    }
    rendererUnavailable = false
    rendererReady = true
    rendererReadinessGeneration += 1

    const window = new BrowserWindow({
      width: 1360,
      height: 860,
      minWidth: 960,
      minHeight: 620,
      backgroundColor: canvasWindowBackgroundForAppearance(currentAppearance),
      show: false,
      title: '无限画布 - 星芒AI管理工具',
      icon: path.join(app.getAppPath(), 'assets', 'brand', 'v3', 'app-icon.png'),
      webPreferences: {
        preload: path.join(__dirname, 'canvas-preload.js'),
        additionalArguments: timelineReady ? ['--xm-canvas-timeline-v1'] : [],
        ...canvasRendererIsolation,
        devTools: !app.isPackaged,
      },
    })
    canvasWindow = window
    const senderId = window.webContents.id
    let preloadCheckGeneration = 0
    // 画布界面进程崩了以后只记日志的话，窗口一直是空白的。没有询问框（不加新字）：
    // 一分钟里自动重载两次，再崩就停在那里，用户再点「打开画布」时重载。
    const crashRecovery = createRendererCrashRecovery({
      // The page reads theme, skin and account site from its URL only at boot,
      // so rebuild the entry URL from the current values instead of reload().
      reload: () => {
        void window.loadURL(canvasEntryUrl()).catch((error) => {
          options.runtimeLog.exception('canvas', 'process.gone.recover-failed', error)
        })
      },
      log: (event) => {
        if (event === 'reload.auto') { options.runtimeLog.log('warn', 'canvas', 'process.gone.reload', '画布界面进程退出后自动重新加载'); return }
        if (event === 'reload.limit') { options.runtimeLog.log('warn', 'canvas', 'process.gone.reload-limit', '画布界面接连退出，不再自动重新加载'); return }
        if (event === 'reload.reopen') options.runtimeLog.log('info', 'canvas', 'process.gone.reopen-reload', '重新打开画布时重新加载界面')
      },
      onError: (cause) => { options.runtimeLog.exception('canvas', 'process.gone.recover-failed', cause) },
    })
    canvasCrashRecovery = crashRecovery
    // 画布卡死（页面死循环、长任务）不会崩，render-process-gone 不来，窗口只是不动，点 × 也只是白等关闭确认。
    // 跟主窗口一样弹「界面无响应」，字是 yoyo 2026-11-11 照决定单第六节批的（崩溃恢复.md KR-2）。
    // 选「重新加载」先结束卡住的进程：只换地址的话，新页面还得那个卡住的进程来接（Electron 文档
    // forcefullyCrashRenderer 一节）。进程没了走下面的 render-process-gone，在那里重新加载，
    // 不记成画布崩了一次，也不占自动重载的次数。
    let endedForHangReload = false
    const responsiveness = createWindowResponsivenessGuard({
      prompt: async (signal) => {
        const result = await dialog.showMessageBox(window, {
          type: 'warning', title: '界面无响应', message: '无限画布暂时无响应。',
          detail: '可稍候片刻，画布通常会自动恢复。重新加载仅会重启画布，正在进行的安装、下载和已保存的设置均不受影响，但画布上尚未保存的改动将丢失。',
          buttons: ['继续等待', '重新加载'], defaultId: 0, cancelId: 0, signal,
        })
        return result.response === 1 ? 'reload' : 'wait'
      },
      reload: () => {
        if (window.isDestroyed()) return
        const contents = window.webContents
        if (rendererProcessIsOwn(contents, webContents.getAllWebContents())) {
          // Set first: the process may be reported gone before the call returns.
          endedForHangReload = true
          try {
            contents.forcefullyCrashRenderer()
            return
          } catch (error) {
            endedForHangReload = false
            options.runtimeLog.exception('canvas', 'window.unresponsive.end-failed', error)
          }
        }
        // 结束不了（进程已经没了，或者跟别的页面共用）就只换地址重新加载。
        void window.loadURL(canvasEntryUrl()).catch((error) => {
          options.runtimeLog.exception('canvas', 'window.unresponsive.reload-failed', error)
        })
      },
      log: (event) => {
        if (event === 'prompt.shown') { options.runtimeLog.log('warn', 'canvas', 'window.unresponsive.prompted', '已提示用户画布无响应'); return }
        if (event === 'prompt.reload') { options.runtimeLog.log('warn', 'canvas', 'window.unresponsive.reload', '用户选择重新加载画布'); return }
        if (event === 'prompt.wait') { options.runtimeLog.log('info', 'canvas', 'window.unresponsive.wait', '用户选择继续等待画布'); return }
        options.runtimeLog.log('info', 'canvas', 'window.unresponsive.dismissed', '画布已恢复，提示自动关闭')
      },
      onError: (cause) => { options.runtimeLog.exception('canvas', 'window.unresponsive.failed', cause) },
    })
    window.on('unresponsive', () => {
      options.runtimeLog.log('warn', 'canvas', 'window.unresponsive', '画布窗口暂时无响应')
      if (!disposed) responsiveness.handleUnresponsive()
    })
    window.on('responsive', () => { responsiveness.handleResponsive() })
    // The canvas shares the default session with the main window. A download
    // started by the canvas page opens the system Save As dialog and writes
    // wherever it is pointed, bypassing the native-dialog-plus-atomic-write
    // save channels (I15). The desktop canvas saves only through those
    // channels, so refuse every download it starts and leave other windows'
    // downloads alone.
    const canvasSession = window.webContents.session
    const refuseCanvasDownload = (event: Electron.Event, _item: Electron.DownloadItem, source: Electron.WebContents) => {
      if (source.id !== senderId) return
      event.preventDefault()
      options.runtimeLog.log('warn', 'canvas', 'download.refused', '已拦下画布页面发起的下载')
    }
    canvasSession.on('will-download', refuseCanvasDownload)

    window.once('ready-to-show', () => {
      window.center()
      window.show()
    })
    window.on('close', (event) => {
      // There is no bridge available to verify/save state after a preload
      // failure. Let Electron close the isolated window instead of trapping
      // the user behind a timeout and an unusable browser-demo surface.
      if (hostClosed() || rendererUnavailable || !rendererReady || (pendingClose?.window === window && pendingClose.authorized)) return
      event.preventDefault()
      void requestClose()
    })
    window.on('closed', () => {
      canvasSession.removeListener('will-download', refuseCanvasDownload)
      if (pendingClose?.window === window) finishPendingClose(pendingClose.authorized)
      options.imageService.cancelSender(senderId)
      options.videoService.cancelSender(senderId)
      options.canvasRuns.cancelOwner(senderId)
      abortLocalExportsForSender(senderId)
      generationAdmission.releaseOwner(senderId)
      byteUploadAdmission.releaseOwner(senderId)
      pendingProjects.delete(senderId)
      activeProjects.delete(senderId)
      crashRecovery.dispose()
      responsiveness.dispose()
      if (canvasCrashRecovery === crashRecovery) canvasCrashRecovery = null
      if (canvasWindow === window) canvasWindow = null
    })
    // Every popup request is denied. A link the canvas opens with
    // window.open or target="_blank" reaches the OS browser only when it is
    // an exact match on the canvas's own allowlist (main.ts), and that list is
    // empty: the synced kernel links to no fixed external page, and
    // scripts/verify-canvas-external-links.test.cjs fails if an entry is added
    // that the kernel source does not contain.
    window.webContents.setWindowOpenHandler(({ url }) => {
      const allowedUrl = resolveAllowedExternalUrl(url, options.externalUrlAllowlist)
      if (allowedUrl !== null) openExternalInBackground(allowedUrl)
      return { action: 'deny' }
    })
    window.webContents.on('will-navigate', (event, targetUrl) => {
      if (isAllowedAppNavigationUrl(targetUrl, policy)) return
      event.preventDefault()
      const allowedUrl = resolveAllowedExternalUrl(targetUrl, options.externalUrlAllowlist)
      if (allowedUrl !== null) openExternalInBackground(allowedUrl)
    })
    // Electron emits this when the sandboxed preload cannot be read or
    // executes before exposing the host bridge. Without an explicit record the
    // canvas silently falls back to its browser demo bridge: group lists are
    // empty and a native close request waits until its 60s timeout. Keep the
    // failure visible in the runtime log so the startup prebuild/path issue is
    // diagnosable from the packaged log alone.
    window.webContents.on('preload-error', (_event, preloadPath, error) => {
      markRendererUnavailable(`preload: ${preloadPath}`, error, { preloadPath })
    })
    window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return
      rendererReady = false
      markRendererUnavailable(
        `main-frame load failed: ${validatedURL} (${errorCode})`,
        new Error(errorDescription || `画布主页面加载失败（${errorCode}）`),
      )
    })
    window.webContents.on('did-finish-load', () => {
      // A missing bridge can also result from a preload that was skipped by
      // the runtime rather than throwing. Check the isolated page after its
      // own scripts have loaded so that this path is observable and closable.
      const generation = preloadCheckGeneration
      void window.webContents.executeJavaScript('Boolean(window.xingmangCanvasHost)', true)
        .then((available) => {
          if (available || window.isDestroyed() || generation !== preloadCheckGeneration) return
          markRendererUnavailable('画布页面未发现宿主桥接', new Error('画布页面未发现宿主桥接'))
        })
        .catch((error) => {
          if (!window.isDestroyed() && generation === preloadCheckGeneration) {
            markRendererUnavailable('画布宿主桥接检查失败', error)
          }
        })
      const readinessGeneration = ++rendererReadinessGeneration
      const probeRendererReady = (attempt = 0): void => {
        if (window.isDestroyed() || readinessGeneration !== rendererReadinessGeneration || generation !== preloadCheckGeneration) return
        void window.webContents.executeJavaScript(
          'document.documentElement?.dataset.canvasReady === "true"',
          true,
        ).then((ready) => {
          if (window.isDestroyed() || readinessGeneration !== rendererReadinessGeneration || generation !== preloadCheckGeneration) return
          if (ready) {
            rendererReady = true
            return
          }
          if (attempt < 200) setTimeout(() => probeRendererReady(attempt + 1), 25)
        }).catch(() => undefined)
      }
      rendererReady = false
      probeRendererReady()
    })
    window.webContents.on('render-process-gone', (_event, details) => {
      rendererReady = false
      rendererUnavailable = true
      if (pendingClose?.window === window) finishPendingClose(false, '画布渲染进程已退出，无法确认项目保存')
      if (endedForHangReload) {
        // 用户在「界面无响应」里点了重新加载，进程是这边结束的，不是崩溃。
        endedForHangReload = false
        options.runtimeLog.log('warn', 'canvas', 'process.ended-for-reload', '已结束卡住的画布界面进程，重新加载', {
          reason: details.reason,
          exitCode: details.exitCode,
        })
        if (disposed || window.isDestroyed()) return
        void window.loadURL(canvasEntryUrl()).catch((error) => {
          options.runtimeLog.exception('canvas', 'window.unresponsive.reload-failed', error)
        })
        return
      }
      options.runtimeLog.log('error', 'canvas', 'process.gone', '画布渲染进程异常退出', {
        reason: details.reason,
        exitCode: details.exitCode,
      })
      if (!disposed && !window.isDestroyed()) crashRecovery.handleGone(details.reason)
    })
    window.webContents.on('did-start-loading', () => {
      // A full navigation gets a fresh preload. Do not let a failed previous
      // attempt permanently disable the close guard after a later successful
      // reload.
      preloadCheckGeneration += 1
      rendererReadinessGeneration += 1
      rendererReady = false
      rendererUnavailable = false
      if (pendingClose?.window === window) finishPendingClose(false, '画布页面已重新加载，请重新确认关闭')
    })
    // 画布崩溃或卡死后重新加载出来的是一张新页面，停在项目中心，还没开任何项目。不清这个窗口记着的项目的话，
    // projectCenterAssetLibrary 还当旧页面那个项目开着，主窗口「看做过的图」叫出来的素材库列的是旧项目的素材。
    // did-navigate fires only once a new document has committed in the main
    // frame; same-document route changes (the kernel's history router) do not
    // emit it, and a custom-scheme page never comes back from the back/forward
    // cache. did-start-loading would be wrong here: it fires as a navigation
    // begins (and for subframe loads), while the page that opened the project
    // may still be the one that stays, and forgetting its project would make
    // every autosave after that refused.
    window.webContents.on('did-navigate', () => {
      canvasPageLoads += 1
      activeProjects.delete(senderId)
      abortLocalExportsForSender(senderId)
    })

    try {
      // Only the first load opens the project; a crash reload above rebuilds the URL without it.
      await window.loadURL(canvasEntryUrl(launch))
    } catch (error) {
      rendererReady = false
      markRendererUnavailable('画布主页面加载失败', error)
      try { window.destroy() } catch { /* the rejected load is already terminal */ }
      throw error
    }
  }

  async function open(): Promise<void> {
    if (hostClosed()) throw new Error('画布宿主已关闭')
    if (canvasWindow && !canvasWindow.isDestroyed()) {
      if (canvasWindow.isMinimized()) canvasWindow.restore()
      canvasWindow.show()
      canvasWindow.focus()
      canvasCrashRecovery?.handleReopen(canvasWindow.webContents.isCrashed())
      return
    }
    if (!pendingOpen) {
      pendingOpen = createWindow().finally(() => {
        pendingOpen = null
      })
    }
    await pendingOpen
  }

  async function openAssetLibrary(): Promise<void> {
    if (hostClosed()) throw new Error('画布宿主已关闭')
    if (pendingOpen) await pendingOpen.catch(() => undefined)
    if (canvasWindow && !canvasWindow.isDestroyed()) {
      await open()
      if (canvasWindow && !canvasWindow.isDestroyed()) canvasWindow.webContents.send(canvasHostShowAccountAssetsChannel)
      return
    }
    pendingOpen = createWindow({ assetLibrary: true }).finally(() => {
      pendingOpen = null
    })
    await pendingOpen
  }

  return {
    open,
    openProjectFile,
    openAssetLibrary,
    listProjects,
    openProject,
    setTheme(theme) {
      currentTheme = theme
      currentAppearance = { ...currentAppearance, theme }
      if (!canvasWindow || canvasWindow.isDestroyed()) return
      canvasWindow.setBackgroundColor(canvasWindowBackgroundForAppearance(currentAppearance))
      canvasWindow.webContents.send(canvasHostThemeChangedChannel, theme)
    },
    setAppearance(appearance) {
      currentTheme = appearance.theme
      currentAppearance = {
        theme: appearance.theme,
        reducedMotion: appearance.reducedMotion === true,
        ...(appearance.highContrast ? { highContrast: true } : {}),
        ...(appearance.largeText ? { largeText: true } : {}),
      }
      if (!canvasWindow || canvasWindow.isDestroyed()) return
      canvasWindow.setBackgroundColor(canvasWindowBackgroundForAppearance(currentAppearance))
      canvasWindow.webContents.send(canvasHostAppearanceChangedChannel, currentAppearance)
    },
    setAccountUser,
    requestClose,
    cancelPendingClose(reason) {
      if (pendingClose) finishPendingClose(false, reason ?? '星芒账号正在切换，已取消画布关闭确认')
    },
    requestCloseForQuit,
    closeIfOpen() {
      void requestClose()
    },
    suspendForQuit() {
      if (disposed) return
      suspendedForQuit = true
      finishPendingClose(false)
      abortAllLocalExports()
      if (canvasWindow && !canvasWindow.isDestroyed()) canvasWindow.destroy()
      canvasWindow = null
    },
    resumeAfterAbortedQuit() {
      suspendedForQuit = false
    },
    hasActiveLocalExports,
    dispose() {
      const wasDisposed = disposed
      disposed = true
      finishPendingClose(false)
      abortAllLocalExports()
      if (canvasWindow && !canvasWindow.isDestroyed()) canvasWindow.destroy()
      canvasWindow = null
      for (const channel of handleChannels) ipcMain.removeHandler(channel)
      if (!wasDisposed) protocol.unhandle(canvasProtocolScheme)
      unsubscribeRunEvents()
    },
  }
}
