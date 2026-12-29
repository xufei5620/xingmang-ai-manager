import { dialog } from 'electron'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { commitDataTransfer, type AppSettings } from '../../app-settings'
import { readBoundedFile } from '../../bounded-file'
import {
  buildDeviceTransferSettings, DATA_TRANSFER_FORMAT, DATA_TRANSFER_VERSION, dataTransferFileName, dataTransferReadFailureMessage,
  MAX_DATA_TRANSFER_BYTES, parseDataTransferFile, planDeviceTransferSettings,
} from '../../data-transfer'
import { PlatformSettingsStore } from '../../platform/settings-store'
import { platformSystemService } from '../../platform/system-service-bridge'
import { writeAtomicSafeUtf8File } from '../../safe-local-data'
import type { UiAccountLease, UiResult } from '../../ui-bridge/core/common'
import type { DeviceDataDomainService, UiDeviceDataErrorCode } from '../../ui-bridge/core/device-data-contract'
import { indexTexts, readTransferredTexts, stageTransferredTexts, transferOwner } from './device-transfer-archive'
import { collectTransferText, parseTransferText, TransferTextError, type TransferText } from './device-transfer-text'
import type { UiDomainEnvironment } from './types'

type TransferMethods = Pick<DeviceDataDomainService,
  'exportTransfer' | 'chooseTransfer' | 'importTransfer' | 'cancelTransfer' | 'listTransferred' | 'readTransferred'>
type TransferFile = ReturnType<typeof parseDataTransferFile>

interface Preview {
  token: string
  lease: UiAccountLease
  texts: TransferText[]
  settings: ReturnType<typeof planDeviceTransferSettings>
  baseline: ReturnType<typeof buildDeviceTransferSettings>
  timer: ReturnType<typeof setTimeout>
}

const fileFilter = { name: '星芒迁移文件', extensions: ['json'] }
const chooseAgain = '这次预览已失效，请重新选择要导入的文件。'
const changedSettings = '本机设置已经改变，请重新选择文件并核对要替换的设置。'

class TransferError extends Error {
  constructor(message: string, readonly code: UiDeviceDataErrorCode = 'TRANSFER_FAILED') {
    super(message)
  }
}

function sameLogin(current: UiAccountLease | null, original: UiAccountLease) {
  return current?.userId === original.userId && current.siteId === original.siteId && current.sessionRevision === original.sessionRevision
}

function excludedParts(file: TransferFile) {
  return [
    ...(file.conversations.some((chat) => chat.draft || chat.draftFiles || chat.draftImages) ? ['未发送的草稿'] : []),
    ...(file.works ? ['作品和画布项目'] : []),
    ...(file.videoProjects.length ? ['视频分镜'] : []),
    ...(file.phrases.length ? ['常用的话'] : []),
    ...(file.standingInstructions ? ['长期嘱咐'] : []),
    ...(file.settings.uiSkin ? ['旧版皮肤'] : []),
    ...(file.anonymousUsage !== undefined ? ['匿名使用统计'] : []),
    ...(file.settings.crashReporting !== undefined ? ['自动发送错误报告'] : []),
  ]
}

async function readTransferFile(file: string) {
  let bytes: Buffer
  try {
    bytes = await readBoundedFile(file, MAX_DATA_TRANSFER_BYTES, '星芒迁移文件')
  } catch (error) {
    throw new TransferError(dataTransferReadFailureMessage(error))
  }
  let raw: string
  try {
    raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new TransferError('文件文字已损坏，请从原电脑重新导出。')
  }
  try {
    return parseDataTransferFile(raw)
  } catch {
    throw new TransferError('文件损坏或版本不支持，请检查文件并确认星芒已更新。')
  }
}

export function createDeviceTransfer(environment: UiDomainEnvironment) {
  const { userDataDirectory: root, hostOptions, systemService } = environment
  let preview: Preview | undefined
  let busy = false
  let disposed = false
  let generation = 0

  function clear() {
    if (preview) clearTimeout(preview.timer)
    preview = undefined
  }

  function reset() {
    generation++
    clear()
  }

  // The bridge checks the caller's session. Native file pickers and disk I/O
  // can outlive that caller, so also check inside the final rename guard.
  async function run<T>(exclusive: boolean, work: (lease: UiAccountLease, check: () => void) => Promise<T>): Promise<UiResult<T, UiDeviceDataErrorCode>> {
    if (exclusive && busy) return { ok: false, error: { code: 'BUSY', customerMessage: '正在迁移，请稍候。', retryable: true } }
    if (exclusive) busy = true
    try {
      const ticket = environment.captureAccount()
      const revision = generation
      if (!ticket) throw new TransferError('请先登录账号。', 'ACCOUNT_SWITCHED')
      const lease = ticket.lease
      const check = () => {
        if (disposed || revision !== generation || !ticket.isCurrent() || !sameLogin(environment.readAccountLease(), lease)) {
          throw new TransferError('登录状态已变化，请重新打开数据隐私。', 'ACCOUNT_SWITCHED')
        }
      }
      check()
      const data = await work(lease, check)
      check()
      return { ok: true, data }
    } catch (error) {
      // Files and conversations are private. Do not log the exception, path,
      // preview token, or content, even for a rejected import.
      const known = error instanceof TransferError || error instanceof TransferTextError
      const code = error instanceof TransferError ? error.code : 'TRANSFER_FAILED'
      const customerMessage = known ? error.message : '迁移未完成，请检查文件和可用空间后重试。'
      return { ok: false, error: { code, customerMessage, retryable: true } }
    } finally {
      if (exclusive) busy = false
    }
  }

  function platform(stored: AppSettings) {
    return new PlatformSettingsStore(path.join(root, 'platform-settings.json'), stored.theme)
  }

  function preferences() {
    const stored = systemService.readStoredConfig()
    if (stored.settingsUnavailable) throw new TransferError('暂时读不到本机设置，请恢复后重试。')
    const theme = platform(stored).read().themePreference
    return { stored, theme, baseline: buildDeviceTransferSettings(stored, theme) }
  }

  const methods: TransferMethods = {
    exportTransfer: (input) => run(true, async (lease, check) => {
      const now = new Date()
      const name = dataTransferFileName(now)
      const save: Electron.SaveDialogOptions = {
        title: '导出到新电脑', filters: [fileFilter],
        defaultPath: path.join(hostOptions.downloadsDirectory?.() ?? '', name),
      }
      const window = environment.mainWindow()
      const result = window ? await dialog.showSaveDialog(window, save) : await dialog.showSaveDialog(save)
      check()
      if (result.canceled || !result.filePath) return null
      const relative = path.relative(root, result.filePath)
      if (!path.isAbsolute(result.filePath) || (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep))) {
        throw new TransferError('请将迁移文件保存到星芒数据目录以外。')
      }
      const texts: TransferText[] = []
      if (input.conversations) {
        const imported = await readTransferredTexts(root, transferOwner(lease))
        check()
        texts.push(...imported.texts.values(), ...await collectTransferText(environment, lease, check))
      }
      // The classic chat reader requires unique message ids even for a
      // transcript. Never reuse native session, request or tool identifiers.
      const conversations = [...indexTexts(texts)].map(([id, text]) => ({
        id, title: text.title,
        messages: text.messages.map((message, index) => ({ ...message, id: `${id}-${index}`, status: 'complete' })),
      }))
      if (!conversations.length && !input.settings) throw new TransferError('当前账号还没有可导出的对话。')
      const content = JSON.stringify({
        format: DATA_TRANSFER_FORMAT, version: DATA_TRANSFER_VERSION, exportedAt: now.toISOString(),
        settings: input.settings ? preferences().baseline : {}, conversations,
      })
      if (Buffer.byteLength(content) > MAX_DATA_TRANSFER_BYTES) throw new TransferTextError('large')
      check()
      await writeAtomicSafeUtf8File(result.filePath, content, '星芒迁移文件', { beforeReplace: check })
      return { conversations: conversations.length, settings: input.settings }
    }),

    chooseTransfer: () => run(true, async (lease, check) => {
      clear()
      const open: Electron.OpenDialogOptions = {
        title: '选择星芒导出的迁移文件', properties: ['openFile'], filters: [fileFilter],
      }
      const window = environment.mainWindow()
      const result = window ? await dialog.showOpenDialog(window, open) : await dialog.showOpenDialog(open)
      check()
      if (result.canceled || !result.filePaths[0]) return null
      const file = await readTransferFile(result.filePaths[0])
      check()
      const texts = file.conversations.flatMap((chat) => {
        if (Array.isArray(chat.messages) && !chat.messages.length && typeof chat.draft === 'string' && chat.draft) return []
        return [parseTransferText(chat)]
      })
      const { stored, theme, baseline } = preferences()
      const settings = planDeviceTransferSettings(stored, theme, file.settings, file.followSystemTheme)
      const token = randomUUID()
      const timer = setTimeout(clear, 10 * 60_000)
      timer.unref()
      preview = { token, lease, texts, settings, baseline, timer }
      return { token, conversations: texts.length, settings: settings.labels, excluded: excludedParts(file) }
    }),

    cancelTransfer: ({ token }) => run(false, async (lease) => {
      const canceled = preview?.token === token && sameLogin(lease, preview.lease)
      if (canceled) clear()
      return { canceled }
    }),

    importTransfer: ({ token, replaceSettings }) => run(true, async (lease, check) => {
      const pending = preview
      if (!pending || pending.token !== token || !sameLogin(lease, pending.lease)) throw new TransferError(chooseAgain)
      // Consume once, before awaiting anything. Never reopen a path supplied by
      // the renderer or import a different file placed at the old path.
      clear()
      const count = replaceSettings ? pending.settings.labels.length : 0
      if (!count && !pending.texts.length) throw new TransferError('没有要导入的对话或设置。')
      const owner = transferOwner(lease)
      const { archive, previous, added, verify, discard } = await stageTransferredTexts(root, owner, pending.texts, check)
      const update = count ? pending.settings.update : { version: 2 as const }
      const expected = pending.baseline
      const theme = expected.theme ?? 'system'
      const commit = (themeBatch?: string, verifyTheme?: () => void) => commitDataTransfer(path.join(root, 'settings.json'), {
        owner, previous, archive, themeBatch, update,
        check(current) {
          verify()
          verifyTheme?.()
          if (count && JSON.stringify(buildDeviceTransferSettings(current, theme)) !== JSON.stringify(expected)) throw new TransferError(changedSettings)
        },
      })
      try {
        check()
        if (count && pending.settings.theme) {
          const store = platform(systemService.readStoredConfig())
          if (store.read().themePreference !== theme) throw new TransferError(changedSettings)
          await store.commitTransferTheme(theme, pending.settings.theme, commit)
        } else if (count || added) {
          await commit()
        }
      } catch (error) {
        await discard?.().catch(() => undefined)
        throw error
      }
      if (count) {
        // Refresh failure cannot roll a completed import back or imply that
        // the customer needs to import the same file again.
        try {
          hostOptions.onSettingsChanged?.(update)
          await platformSystemService()?.refreshAfterTransfer()
        } catch {
          environment.runtimeLog.log('warn', 'ui', 'transfer.refresh', '迁移已完成，重新打开后设置生效')
        }
      }
      return { added, existing: pending.texts.length - added, settings: count }
    }),

    listTransferred: () => run(false, async (lease) => {
      const { texts } = await readTransferredTexts(root, transferOwner(lease))
      return { items: [...texts].map(([id, { title }]) => ({ id, title })) }
    }),
    readTransferred: ({ id }) => run(false, async (lease) => {
      const { texts } = await readTransferredTexts(root, transferOwner(lease))
      const text = texts.get(id)
      if (!text) throw new TransferError('没有找到这段对话，请重新打开列表。')
      return text
    }),
  }
  return { methods, reset, dispose() { disposed = true; reset() } }
}
