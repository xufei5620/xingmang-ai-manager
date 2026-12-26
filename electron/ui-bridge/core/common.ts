// 不要改这里。这一份抄自 xingmang/core/common.ts，改那一份，再跑 node scripts/sync-ui-contracts.cjs
import type { WorkbenchAccountLease, WorkbenchSiteId } from './workbench-contract'

/**
 * 星芒 AI 1.0 界面与后端接口契约统一版本号。
 * 本目录严禁导入 Node 内置模块、Electron、渲染层或 vendor 源码。
 */
export const UI_BACKEND_CONTRACT_VERSION = 1 as const

export type UiSiteId = WorkbenchSiteId

export type UiPlatformId = 'windows' | 'macos' | 'linux'

export type UiAccountLease = WorkbenchAccountLease

export type UiClock = () => Date

export type UiActionHint =
  | 'sign-in'
  | 'topup'
  | 'install-tool'
  | 'configure-tool'
  | 'choose-other-payment'
  | 'retry'
  | 'continue'
  /** 要重新打开星芒才能接着用，界面给「重新打开星芒」。 */
  | 'restart-app'
  | 'none'

export interface UiDomainError<TCode extends string = string> {
  readonly code: TCode
  /** 仅返回给客户看得懂的中文原因，严禁包含内部路径、堆栈、技术词或任何凭据。 */
  readonly customerMessage: string
  /** 仅表示换个时间或网络恢复后有可能成功，严禁据此自动重发；对话页给出「继续」还是「重试」按钮以该轮的 `hasProgress` 为准。 */
  readonly retryable: boolean
  readonly actionHint?: UiActionHint
}

export type UiResult<TData, TCode extends string = string> =
  | { readonly ok: true; readonly data: TData }
  | { readonly ok: false; readonly error: UiDomainError<TCode> }

export type UiUnsubscribe = () => void

export type UiSupportLevel = 'supported' | 'unsupported' | 'unverified' | 'partial'

export interface UiCapabilityMatrixEntry {
  readonly sites: Readonly<Record<UiSiteId, UiSupportLevel>>
  readonly platforms: Readonly<Record<UiPlatformId, UiSupportLevel>>
  readonly note?: string
}

export function uiOk<TData>(data: TData): UiResult<TData, never> {
  return { ok: true, data }
}

export function uiErr<TCode extends string>(
  code: TCode,
  customerMessage: string,
  options?: { readonly retryable?: boolean; readonly actionHint?: UiActionHint },
): UiResult<never, TCode> {
  return {
    ok: false,
    error: {
      code,
      customerMessage,
      retryable: options?.retryable ?? false,
      ...(options?.actionHint !== undefined ? { actionHint: options.actionHint } : {}),
    },
  }
}
