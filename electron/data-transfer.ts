import path from 'node:path'
import type { AppSettings, AppSettingsUpdate } from './app-settings'
import type { ChatConversationExportInput, DataTransferExportInput, DataTransferImportPreview, DataTransferWorksSummary, VideoStudioProjectFile } from './ipc-contract'
import { MAX_CHAT_HISTORY_CONVERSATIONS } from './ai-chat-history-store'
import { AI_CHAT_PHRASE_LIMITS } from './ai-chat-protocol'
import { MAX_VIDEO_STUDIO_PROJECT_FILE_BYTES, MAX_VIDEO_STUDIO_PROJECTS, videoStudioProjectKeyPattern } from './video-studio-project-store'
import { MAX_TRANSFERRED_WORKS, WORKS_FOLDER_NAME } from './data-transfer-works'
import { MAX_TRANSFERRED_CANVAS_PROJECTS } from './data-transfer-canvas'
import { withoutByteOrderMark } from './config-files-context'
import { isRecord } from './input-guards'
import { validateStandingInstructions } from './standing-instructions'

// 「迁移到新电脑」的文件：当前账号的聊天对话、「创作」里的视频（分镜）+ 几项跟着人走的软件设置。刻意不放任何
// 能花钱或能登录的东西（Key、密码、登录状态、保存的账号），也不放命令行工具的配置、
// 这台电脑自己的东西（工作文件夹、窗口位置、显卡加速、Codex 调试端口的同意）。新电脑
// 上登录后，工具照常重新配好。作品库里的作品太大，不放进这份文件：选了带作品时放在旁边的「作品」文件夹里，
// 画布项目放在旁边的「画布项目」文件夹里，这里只记一共多少（data-transfer-works.ts、data-transfer-canvas.ts）。
export const DATA_TRANSFER_FORMAT = 'xingmang-data-transfer'
export const DATA_TRANSFER_VERSION = 1
// 图片、视频不随文件走，剩下的都是文字；200 个对话、200 条视频碰到这个上限已经远超正常使用。
export const MAX_DATA_TRANSFER_BYTES = 64 * 1024 * 1024
export const MAX_CONVERSATION_TEXT_BYTES = 16 * 1024 * 1024
const MAX_TITLE_LENGTH = 200

export const dataTransferInvalidMessage = '该文件并非由星芒导出或已损坏，未导入任何内容。'
// yoyo 2026-11-13 批的字（设置 X-7）。
export const dataTransferBusyMessage = '该文件暂时无法读取，可能已被其他程序打开。请关闭相关程序后再次点击「导入」。'
const dataTransferNewerMessage = '该文件由更高版本的星芒导出，请先将软件更新至最新版本后再导入。'
const dataTransferTooLargeMessage = '聊天记录超过 64 MB，无法保存为单个文件。'

/** 能带到新电脑上的设置，每项都是明确的值（缺省也写成「自动 / 每次询问」这样的值）。 */
export interface PortableSettings {
  theme: AppSettings['theme']
  uiSkin: NonNullable<AppSettings['uiSkin']> | 'auto'
  uiScale: NonNullable<AppSettingsUpdate['uiScale']>
  largeText: boolean
  reducedMotion: boolean
  closeBehavior: NonNullable<AppSettingsUpdate['closeBehavior']>
  checkUpdatesOnStartup: boolean
  autoUpdate: boolean
  runDiagnosticsOnStartup: boolean
  alwaysInstallLatestCli: boolean
  mirrorPolicy: NonNullable<AppSettingsUpdate['mirrorPolicy']>
  desktopNotifications: boolean
  crashReporting: boolean
}
type PortableKey = keyof PortableSettings

// 设置页上的叫法，询问框里原样列出来。null 的那项设置页上已经没有了（v4 界面只剩深浅两套配色，
// 皮肤不再给用户选），列出来用户也认不出是什么，所以不问：这台电脑没改过就照文件换，改过就留着。
const portableLabels: Record<PortableKey, string | null> = {
  theme: '主题',
  uiSkin: null,
  uiScale: '界面缩放',
  largeText: '大字',
  reducedMotion: '减少动画',
  closeBehavior: '点击关闭按钮时',
  checkUpdatesOnStartup: '启动时检查新版本',
  autoUpdate: '自动更新',
  runDiagnosticsOnStartup: '启动时检查环境',
  alwaysInstallLatestCli: '命令行工具始终安装最新版本',
  mirrorPolicy: '下载来源',
  desktopNotifications: '桌面通知',
  crashReporting: '自动发送错误报告',
}
const portableKeys = Object.keys(portableLabels) as PortableKey[]

// 新装的软件在每一项上的样子。这台电脑上某项还是这个值，就当用户没改过，直接换成
// 文件里的；改过了才问。界面皮肤新装时写的是 mist，老版本没写（跟着主题走），两种都算没改过。
const untouched: { [Key in PortableKey]: readonly PortableSettings[Key][] } = {
  theme: ['light'],
  uiSkin: ['mist', 'auto'],
  uiScale: ['auto'],
  largeText: [false],
  reducedMotion: [false],
  closeBehavior: ['ask'],
  checkUpdatesOnStartup: [true],
  autoUpdate: [true],
  runDiagnosticsOnStartup: [false],
  alwaysInstallLatestCli: [false],
  mirrorPolicy: ['auto'],
  desktopNotifications: [true],
  crashReporting: [true],
}

const allowed: { [Key in PortableKey]: readonly PortableSettings[Key][] } = {
  theme: ['light', 'dark'],
  uiSkin: ['dawn', 'obsidian', 'mist', 'aurora', 'auto'],
  uiScale: ['auto', '90', '100', '110', '125'],
  largeText: [true, false],
  reducedMotion: [true, false],
  closeBehavior: ['ask', 'tray', 'quit'],
  checkUpdatesOnStartup: [true, false],
  autoUpdate: [true, false],
  runDiagnosticsOnStartup: [true, false],
  alwaysInstallLatestCli: [true, false],
  mirrorPolicy: ['auto', 'mirror-first', 'official-first'],
  desktopNotifications: [true, false],
  crashReporting: [true, false],
}

export function buildPortableSettings(settings: AppSettings): PortableSettings {
  return {
    theme: settings.theme,
    uiSkin: settings.uiSkin ?? 'auto',
    uiScale: settings.uiScale ?? 'auto',
    largeText: settings.largeText === true,
    reducedMotion: settings.reducedMotion === true,
    closeBehavior: settings.closeBehavior ?? 'ask',
    checkUpdatesOnStartup: settings.checkUpdatesOnStartup,
    autoUpdate: settings.autoUpdate !== false,
    runDiagnosticsOnStartup: settings.runDiagnosticsOnStartup,
    alwaysInstallLatestCli: settings.alwaysInstallLatestCli === true,
    mirrorPolicy: settings.mirrorPolicy ?? 'auto',
    desktopNotifications: settings.desktopNotifications !== false,
    crashReporting: settings.crashReporting !== false,
  }
}

// The new client owns a different set of preferences. Never export a prompt,
// transfer consent to reporting, or apply a field that the preview didn't list.
const deviceKeys = [
  'uiScale', 'largeText', 'reducedMotion', 'closeBehavior', 'checkUpdatesOnStartup', 'autoUpdate',
  'runDiagnosticsOnStartup', 'alwaysInstallLatestCli', 'mirrorPolicy', 'desktopNotifications',
] as const satisfies readonly PortableKey[]

export function buildDeviceTransferSettings(stored: AppSettings, theme: AppSettings['theme'] | 'system') {
  const values = buildPortableSettings(stored)
  const result: Partial<PortableSettings> = {}
  for (const key of deviceKeys) Object.assign(result, { [key]: values[key] })
  return { ...result, ...(theme === 'system' ? { followSystemTheme: true } : { theme }) }
}

export function planDeviceTransferSettings(
  current: AppSettings, theme: AppSettings['theme'] | 'system', incoming: Partial<PortableSettings>, followSystemTheme = false,
) {
  const here = buildPortableSettings(current)
  const update: AppSettingsUpdate = { version: 2 }
  const labels: string[] = []
  const nextTheme: AppSettings['theme'] | 'system' | undefined = followSystemTheme ? 'system' : incoming.theme
  if (nextTheme && nextTheme !== theme) {
    labels.push('主题')
    if (nextTheme !== 'system') update.theme = nextTheme
  }
  for (const key of deviceKeys) {
    if (incoming[key] === undefined || here[key] === incoming[key]) continue
    labels.push(portableLabels[key]!)
    Object.assign(update, { [key]: incoming[key] })
  }
  return { update, labels, theme: nextTheme !== theme ? nextTheme : undefined } as const
}

function parseConversations(value: unknown, message: string): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > MAX_CHAT_HISTORY_CONVERSATIONS) throw new Error(message)
  return value.map((entry) => {
    if (!isRecord(entry)) throw new Error(message)
    return entry
  })
}

// 聊天页「常用的话」：没有这一项的旧文件、旧请求当作没存过；有就必须是一串不超长的字，
// 条数不超过聊天页能存的上限。空白的那几条由聊天页合并时丢掉。
function parsePhrases(value: unknown, message: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > AI_CHAT_PHRASE_LIMITS.count) throw new Error(message)
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.length > AI_CHAT_PHRASE_LIMITS.length) throw new Error(message)
    return entry
  })
}

// 「创作」里的视频，一条一个文件（video-studio-project-store.ts）：内容主进程不看，由渲染层自己认；这里只卡
// 编号、大小和条数，跟那边存的时候一样。没有这一项的旧文件、旧请求当作没有视频。
function parseVideoProjects(value: unknown, message: string): VideoStudioProjectFile[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_VIDEO_STUDIO_PROJECTS) throw new Error(message)
  const keys = new Set<string>()
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.key !== 'string' || !videoStudioProjectKeyPattern.test(entry.key) || keys.has(entry.key)
      || typeof entry.content !== 'string' || Buffer.byteLength(entry.content, 'utf8') > MAX_VIDEO_STUDIO_PROJECT_FILE_BYTES) {
      throw new Error(message)
    }
    keys.add(entry.key)
    return { key: entry.key, content: entry.content }
  })
}

// 文件里记的作品一共多少（带画布项目时连同项目几个）：只拿来在导入前报数，真正导哪些看「作品」「画布项目」文件夹里的清单。文件夹名字写死，
// 不照文件里写的去找（文件不能把导入指到这台电脑的别处）。
function parseWorksSummary(value: unknown): DataTransferWorksSummary | undefined {
  if (value === undefined) return undefined
  const count = (field: unknown, maximum: number): number => {
    if (typeof field !== 'number' || !Number.isSafeInteger(field) || field < 0 || field > maximum) throw new Error(dataTransferInvalidMessage)
    return field
  }
  if (!isRecord(value) || value.folder !== WORKS_FOLDER_NAME) throw new Error(dataTransferInvalidMessage)
  const canvasProjects = value.canvasProjects === undefined ? 0 : count(value.canvasProjects, MAX_TRANSFERRED_CANVAS_PROJECTS)
  return {
    images: count(value.images, MAX_TRANSFERRED_WORKS),
    videos: count(value.videos, MAX_TRANSFERRED_WORKS),
    audios: count(value.audios, MAX_TRANSFERRED_WORKS),
    bytes: count(value.bytes, Number.MAX_SAFE_INTEGER),
    ...(canvasProjects ? { canvasProjects } : {}),
  }
}

export function parseDataTransferExportInput(value: unknown): DataTransferExportInput {
  if (!isRecord(value)) throw new Error('导出请求格式无效')
  if (value.includeWorks !== undefined && typeof value.includeWorks !== 'boolean') throw new Error('导出请求格式无效')
  return {
    conversations: parseConversations(value.conversations, '导出的聊天对话格式无效'),
    phrases: parsePhrases(value.phrases, '导出的常用的话格式无效'),
    videoProjects: parseVideoProjects(value.videoProjects, '导出的视频格式无效'),
    ...(value.includeWorks ? { includeWorks: true } : {}),
  }
}

// 「隐私数据」里的「匿名使用统计」不在 settings.json，存在系统界面设置那份文件里（privacy.anonymousUsage，
// 没碰过 = 开），所以不进 PortableSettings 那一套：导出时由主进程另外读出来放进文件的 settings 里，导入时
// 不走 settings:save，由设置页走和那个开关同一条路（setPrivacyPreference）写（X-3）。规矩和上面几项一样：
// 这台还是新装的「开」就照文件换，关过了才问，所以导入只会直接把它关掉，要打开一定先问过客户。
const anonymousUsageLabel = '匿名使用统计'
const anonymousUsageUntouched = true

// 「给 AI 的长期嘱咐」（第三轮复查第 7 条）也不进 PortableSettings：它是客户自己写的一段话，导入时要写进三家工具的
// 说明文件，由设置页走保存嘱咐那一条（config:save-standing-instructions）。这台电脑上还没写过就照文件换，写过另一段
// 才问。文件里的那段跟设置页保存时一样查一遍（I5），查不过整份拒收；导出时这台存着的那段查不过（手改坏了）就不带，
// 免得导出一份新电脑拒收的文件。
const standingInstructionsLabel = '给 AI 的长期嘱咐'

function portableStandingInstructions(settings: AppSettings): string | undefined {
  try {
    return validateStandingInstructions(settings.standingInstructions ?? '') || undefined
  } catch {
    return undefined
  }
}

/**
 * anonymousUsage 是导出那台电脑上「匿名使用统计」存着的样子（没碰过 = 开）；系统界面设置读不出来时给 null，
 * 文件里就不写这一项：不知道客户选的是什么，不替客户定，新电脑那边照旧不动。works 是旁边「作品」文件夹里
 * 一共多少，不带作品时不写。旧版本的星芒读这份文件时不认识的两项不管，对话和设置照样导。
 */
export function buildDataTransferFile(
  settings: AppSettings,
  input: DataTransferExportInput,
  exportedAt: Date,
  anonymousUsage?: boolean | null,
  works?: DataTransferWorksSummary,
): string {
  const standingInstructions = portableStandingInstructions(settings)
  const content = JSON.stringify({
    format: DATA_TRANSFER_FORMAT,
    version: DATA_TRANSFER_VERSION,
    exportedAt: exportedAt.toISOString(),
    settings: {
      ...buildPortableSettings(settings),
      ...(typeof anonymousUsage === 'boolean' ? { anonymousUsage } : {}),
      ...(standingInstructions ? { standingInstructions } : {}),
    },
    conversations: input.conversations,
    ...(input.phrases?.length ? { phrases: input.phrases } : {}),
    ...(input.videoProjects?.length ? { videoProjects: input.videoProjects } : {}),
    ...(works ? { works: { folder: WORKS_FOLDER_NAME, ...works } } : {}),
  })
  if (Buffer.byteLength(content, 'utf8') > MAX_DATA_TRANSFER_BYTES) throw new Error(dataTransferTooLargeMessage)
  return content
}

// 这几种是「这会儿打不开」，文件本身没问题（X-7）：Windows 上被别的程序独占着（杀毒软件正扫着、别的软件
// 开着它）报 EBUSY，没权限读报 EPERM / EACCES。太大、是链接这些是文件本身不能导，照旧说不是星芒导出的。
const dataTransferBusyCodes = new Set(['EBUSY', 'EPERM', 'EACCES'])

/** 选好的文件读不出来时上屏那句。 */
export function dataTransferReadFailureMessage(error: unknown): string {
  const code = isRecord(error) ? error.code : undefined
  return typeof code === 'string' && dataTransferBusyCodes.has(code) ? dataTransferBusyMessage : dataTransferInvalidMessage
}

// The file comes from wherever the user picked it, so it is hostile input
// (I5): every setting is checked against its allowed values, and anything off
// rejects the whole file rather than importing the part that looked fine.
// Unknown keys are ignored so a newer same-version file still imports.
export function parseDataTransferFile(raw: string): {
  settings: Partial<PortableSettings>
  followSystemTheme?: boolean
  /** 旧版本导出的文件没有这一项。 */
  anonymousUsage?: boolean
  /** 旧版本导出的、导出那台没写过的都没有这一项。 */
  standingInstructions?: string
  conversations: Record<string, unknown>[]
  phrases: string[]
  videoProjects: VideoStudioProjectFile[]
  /** 导出时带了作品才有。 */
  works?: DataTransferWorksSummary
} {
  let parsed: unknown
  // 老记事本「另存为 UTF-8」会在开头加一个看不见的字节顺序标记，客户打开看过又点了保存，整份就
  // 被当成坏文件（X-7）。
  try { parsed = JSON.parse(withoutByteOrderMark(raw)) } catch { throw new Error(dataTransferInvalidMessage) }
  if (!isRecord(parsed) || parsed.format !== DATA_TRANSFER_FORMAT || typeof parsed.version !== 'number' || !Number.isInteger(parsed.version) || parsed.version < 1) {
    throw new Error(dataTransferInvalidMessage)
  }
  if (parsed.version > DATA_TRANSFER_VERSION) throw new Error(dataTransferNewerMessage)
  if (!isRecord(parsed.settings)) throw new Error(dataTransferInvalidMessage)
  const settings: Partial<PortableSettings> = {}
  for (const key of portableKeys) {
    const value = parsed.settings[key]
    if (value === undefined) continue
    if (!(allowed[key] as readonly unknown[]).includes(value)) throw new Error(dataTransferInvalidMessage)
    Object.assign(settings, { [key]: value })
  }
  const anonymousUsage = parsed.settings.anonymousUsage
  const followSystemTheme = parsed.settings.followSystemTheme
  if (followSystemTheme !== undefined && (typeof followSystemTheme !== 'boolean' || (followSystemTheme && settings.theme !== undefined))) throw new Error(dataTransferInvalidMessage)
  if (anonymousUsage !== undefined && typeof anonymousUsage !== 'boolean') throw new Error(dataTransferInvalidMessage)
  const standingInstructions = parseFileStandingInstructions(parsed.settings.standingInstructions)
  const works = parseWorksSummary(parsed.works)
  return {
    settings,
    ...(followSystemTheme ? { followSystemTheme } : {}),
    ...(anonymousUsage === undefined ? {} : { anonymousUsage }),
    ...(standingInstructions ? { standingInstructions } : {}),
    conversations: parseConversations(parsed.conversations, dataTransferInvalidMessage),
    phrases: parsePhrases(parsed.phrases, dataTransferInvalidMessage),
    videoProjects: parseVideoProjects(parsed.videoProjects, dataTransferInvalidMessage),
    ...(works ? { works } : {}),
  }
}

// 空字符串也当没带：导出那边没写过就不写这一项，有人手写一个空的进来，也不能借导入把这台的嘱咐清掉。
function parseFileStandingInstructions(value: unknown): string | undefined {
  if (value === undefined) return undefined
  try {
    return validateStandingInstructions(value) || undefined
  } catch {
    throw new Error(dataTransferInvalidMessage)
  }
}

/**
 * Splits the imported settings into what can be applied as is (this computer
 * still has the fresh-install value) and what would overwrite a choice the user
 * already made here, which the renderer asks about first.
 *
 * anonymousUsage carries the usage-stats switch, which lives outside
 * settings.json: `here` is what this computer has stored (null when that file
 * cannot be read, in which case the file's value is left alone). Because the
 * fresh-install value is on, an import can only switch it off silently;
 * switching it back on always goes through the question.
 */
export function planPortableSettingsImport(
  current: AppSettings,
  incoming: Partial<PortableSettings>,
  anonymousUsage?: { here: boolean | null; incoming?: boolean },
  standingInstructions?: { here: string; incoming?: string },
): Pick<DataTransferImportPreview,
  'settings' | 'conflictingSettings' | 'conflictLabels' | 'anonymousUsage' | 'conflictingAnonymousUsage' | 'standingInstructions' | 'conflictingStandingInstructions'> {
  const here = buildPortableSettings(current)
  const settings: AppSettingsUpdate = { version: 2 }
  const conflictingSettings: AppSettingsUpdate = { version: 2 }
  const conflictLabels: string[] = []
  for (const key of portableKeys) {
    const value = incoming[key]
    if (value === undefined || value === here[key]) continue
    const label = portableLabels[key]
    if ((untouched[key] as readonly unknown[]).includes(here[key])) {
      Object.assign(settings, { [key]: value })
    } else if (label !== null) {
      Object.assign(conflictingSettings, { [key]: value })
      conflictLabels.push(label)
    }
  }
  const plan: ReturnType<typeof planPortableSettingsImport> = { settings, conflictingSettings, conflictLabels }
  const usage = anonymousUsage?.incoming
  const usageHere = anonymousUsage?.here
  if (usage !== undefined && usageHere !== null && usageHere !== undefined && usage !== usageHere) {
    if (usageHere === anonymousUsageUntouched) plan.anonymousUsage = usage
    else {
      conflictLabels.push(anonymousUsageLabel)
      plan.conflictingAnonymousUsage = usage
    }
  }
  const instructions = standingInstructions?.incoming
  const instructionsHere = standingInstructions?.here ?? ''
  if (instructions && instructions !== instructionsHere) {
    if (!instructionsHere) plan.standingInstructions = instructions
    else {
      conflictLabels.push(standingInstructionsLabel)
      plan.conflictingStandingInstructions = instructions
    }
  }
  return plan
}

function dateStamp(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

export function dataTransferFileName(now: Date): string {
  return `星芒聊天记录与设置-${dateStamp(now)}.json`
}

/** 带作品导出时新建的那个文件夹（「搬作品改」批的名字）。 */
export function dataTransferFolderName(now: Date): string {
  return `星芒数据导出-${dateStamp(now)}`
}

export function parseChatConversationExport(value: unknown): ChatConversationExportInput {
  if (!isRecord(value) || typeof value.title !== 'string' || typeof value.text !== 'string') throw new Error('导出对话请求格式无效')
  if (Buffer.byteLength(value.text, 'utf8') > MAX_CONVERSATION_TEXT_BYTES) throw new Error('该对话超过 16 MB，无法导出为单个文件')
  return { title: value.title.slice(0, MAX_TITLE_LENGTH), text: value.text }
}

// Only a default name for the save dialog; the dialog itself decides the path.
// Still strip anything Windows refuses in a file name, and the separators, so
// a title can never smuggle a different directory into the default.
export function conversationFileName(title: string): string {
  const cleaned = title
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 60)
    .trim()
  return `${path.basename(cleaned) || '星芒聊天记录'}.txt`
}
