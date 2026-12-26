import { ipcMain as electronIpcMain, type BrowserWindow, type IpcMainInvokeEvent, type WebFrameMain } from 'electron'
import { staleAccountMessage, type AccountWorkGate } from '../account-work-gate'
import { isRecord } from '../input-guards'
import { createTrustedIpcRegistrar, type TrustedIpcRegistrar } from '../ipc/trusted-handler'
import { classifyNetworkFailure } from '../network-failure'
import { NewApiSessionChangedError } from '../new-api-client'
import { RealmAccountError } from '../realm-account'
import { requestDiagnosticsOf } from '../request-diagnostics'
import type { RuntimeLogStore } from '../runtime-log'
import { isTrustedIpcSenderUrl, type ApplicationUrlPolicy } from '../security'
import type { UiBridgeChannelPolicy } from './policy'

export interface UiBridgeTargetFrame {
  readonly url: string
  readonly detached?: boolean
  isDestroyed?(): boolean
  send(channel: string, payload: unknown): void
}

export interface UiBridgeMainWindow {
  isDestroyed(): boolean
  readonly webContents: {
    isDestroyed(): boolean
    getURL(): string
    readonly mainFrame: WebFrameMain | UiBridgeTargetFrame | null
  }
}

/** 1.0 隔离桥接到主窗口要用的那几样。四个最早的领域和 domains/ 里登记的领域用的是同一套检查。 */
export interface UiBridgeConnection {
  readonly mainWindow: () => BrowserWindow | UiBridgeMainWindow | null
  readonly isRendererReleased?: () => boolean
  readonly urlPolicy: ApplicationUrlPolicy
  readonly runtimeLog: Pick<RuntimeLogStore, 'log' | 'exception'>
  readonly accountWork?: Pick<AccountWorkGate, 'run'>
  readonly accountSessionReady?: Promise<void>
  readonly ipcMain?: Pick<typeof electronIpcMain, 'handle' | 'removeHandler'>
}

export type UiBridgeFailure = ReturnType<typeof bridgeFailure>

function isTrustedUiSender(
  event: IpcMainInvokeEvent,
  urlPolicy: ApplicationUrlPolicy,
  readMainWindow: () => BrowserWindow | UiBridgeMainWindow | null,
): boolean {
  const mainWindow = readMainWindow()
  if (!mainWindow || mainWindow.isDestroyed()) return false
  const contents = mainWindow.webContents
  if (contents.isDestroyed() || event.sender !== contents) return false
  const frame = event.senderFrame
  if (!frame || frame !== event.sender.mainFrame || frame.detached || frame.isDestroyed()) return false
  return isTrustedIpcSenderUrl(frame.url, urlPolicy)
}

function resultSummary(result: unknown): { readonly ok?: boolean; readonly errorCode?: string } {
  if (!isRecord(result) || typeof result.ok !== 'boolean') return {}
  if (result.ok) return { ok: true }
  const errorCode = isRecord(result.error) && typeof result.error.code === 'string' ? result.error.code : undefined
  return { ok: false, ...(errorCode ? { errorCode } : {}) }
}

export function isAccountSwitchedError(error: unknown): boolean {
  if (error instanceof RealmAccountError && (error.code === 'BUSY' || error.code === 'STALE')) return true
  if (error instanceof NewApiSessionChangedError) return true
  if (!(error instanceof Error)) return false
  return error.message === staleAccountMessage || error.message.includes('账号正在切换')
}

export function bridgeFailure(
  code: string,
  customerMessage: string,
): {
  readonly ok: false
  readonly error: {
    readonly code: string
    readonly customerMessage: string
    readonly retryable: false
    readonly actionHint: 'none'
  }
} {
  return {
    ok: false,
    error: {
      code,
      customerMessage,
      retryable: false,
      actionHint: 'none',
    },
  }
}

/** 只发给主窗口主框架；窗口没了、界面放掉了、页面不是自家的，都不发。 */
export function sendToUiMainFrame(
  options: Omit<UiBridgeConnection, 'accountWork' | 'accountSessionReady' | 'ipcMain'>,
  channel: string,
  payload: unknown,
): void {
  if (options.isRendererReleased?.()) return
  const mainWindow = options.mainWindow()
  if (!mainWindow || mainWindow.isDestroyed()) return
  const contents = mainWindow.webContents
  if (contents.isDestroyed()) return
  const frame = contents.mainFrame
  if (!frame || frame.detached || frame.isDestroyed?.()) return
  const frameUrl = frame.url || contents.getURL()
  if (!isTrustedIpcSenderUrl(frameUrl, options.urlPolicy)) return
  try {
    frame.send(channel, payload)
  } catch (error) {
    options.runtimeLog.exception('ipc', 'ui-bridge.event.send-failed', error, { channel })
  }
}

/** 查问题要知道是哪一种错；错误的正文可能带路径、带内容，不记。 */
function describeErrorKind(error: unknown): { readonly errorKind?: string } {
  if (!(error instanceof Error)) return {}
  const code = (error as NodeJS.ErrnoException).code
  const kind = typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : error.name
  return /^[A-Za-z0-9_]{1,41}$/.test(kind) ? { errorKind: kind } : {}
}

export function createUiBridgeRegistrar<Channel extends string>(
  options: UiBridgeConnection,
  policies: Readonly<Record<Channel, UiBridgeChannelPolicy>>,
  mapFailure: (channel: Channel, error: unknown) => UiBridgeFailure,
  /** 账号、充值、窗口跟经典界面一样把原因记下来，网址、密钥、路径由 runtimeLog 统一脱敏；各领域的不记。 */
  recordsReason = false,
): TrustedIpcRegistrar<Channel> {
  return createTrustedIpcRegistrar<Channel, UiBridgeChannelPolicy>({
    policies,
    urlPolicy: options.urlPolicy,
    ipcMain: options.ipcMain,
    isTrustedSender: (event, urlPolicy) => isTrustedUiSender(event, urlPolicy, options.mainWindow),
    accountWork: options.accountWork,
    accountSessionReady: options.accountSessionReady,
    awaitAccountSession: true,
    isAccountScoped: (policy) => policy.account !== 'none',
    shouldCheckRevision: (policy) => policy.account !== 'scoped-may-end-session',
    onDenied: (channel) => {
      options.runtimeLog.log('warn', 'security', 'ui-bridge.denied', '已拒绝非受信任主窗口的 1.0 通道请求', { channel })
    },
    onSuccess: (channel, policy, _args, result, startedAt) => {
      const durationMs = Date.now() - startedAt
      const summary = resultSummary(result)
      if (summary.ok === false) {
        options.runtimeLog.log('warn', 'ipc', channel, '1.0 通道返回失败结果', {
          durationMs,
          ...(summary.errorCode ? { errorCode: summary.errorCode } : {}),
        })
        return
      }
      if (policy.log !== 'normal') return
      options.runtimeLog.log('info', 'ipc', channel, '1.0 通道调用完成', {
        durationMs,
        ...summary,
      })
    },
    onFailure: (channel, policy, _args, error, startedAt) => {
      const durationMs = Date.now() - startedAt
      const errorCode = mapFailure(channel, error).error.code
      // 带密码、对话正文的通道，错误里可能有客户写的内容，只记错误码。
      if (policy.log === 'secret') {
        options.runtimeLog.log('error', 'ipc', channel, '1.0 通道调用异常', { durationMs, errorCode })
        return
      }
      if (!recordsReason) {
        options.runtimeLog.log('error', 'ipc', channel, '1.0 通道调用异常', { durationMs, errorCode, ...describeErrorKind(error) })
        return
      }
      const reason = error instanceof Error ? error.message : String(error)
      const networkFailure = classifyNetworkFailure(error)
      const request = requestDiagnosticsOf(error)
      options.runtimeLog.log('error', 'ipc', channel, `1.0 通道调用异常：${reason || '未知错误'}`, {
        durationMs,
        errorCode,
        error,
        ...(networkFailure ? { networkFailure } : {}),
        ...(request ? { request } : {}),
      })
    },
    mapError: (channel, _policy, _args, error) => mapFailure(channel, error),
  })
}
