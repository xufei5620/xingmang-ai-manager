import type { DesktopOperationProgress, DesktopPauseReason } from '../ui-bridge/core/desktop-control-contract'
import { isRecord } from '../input-guards'
import type { ConfirmationText } from './risky-actions'

/**
 * 操作条：盖在客户桌面最上面的那一条。它只显示这里算好的字，只回四个动作，别的什么都没有。
 * 写法和颜色照界面稿 `xingmang/panels/pages/desktop-control/OperationOverlay.tsx`。
 */

export interface OperationBarView {
  readonly operationId: string
  readonly providerName: string
  readonly appName: string
  readonly progress: DesktopOperationProgress | null
  /** 没报进度时写正在做的那一步。 */
  readonly step: string | null
  readonly state:
    | { readonly status: 'running' }
    | { readonly status: 'paused', readonly reason: DesktopPauseReason | 'blocked', readonly message: string }
    | {
      readonly status: 'confirming'
      /** 每问一次换一个，回答时带回来，点到上一次的不算。 */
      readonly confirmationId: string
    } & ConfirmationText
}

export type OperationBarAction =
  | { readonly type: 'pause', readonly operationId: string }
  | { readonly type: 'resume', readonly operationId: string }
  | { readonly type: 'stop', readonly operationId: string }
  | { readonly type: 'confirm', readonly operationId: string, readonly confirmationId: string }

export interface OperationBarButton {
  readonly label: string
  readonly action: OperationBarAction
  readonly primary?: true
  /** 按钮旁边那个小框里的键名。 */
  readonly key?: string
  /** 放行一件事的按钮，刚换上来的头半秒不认：客户本来想点的是原来在那里的按钮。 */
  readonly settle?: true
}

export interface OperationBarDrawing {
  /** 跟上一次不一样，才算换了一句话、重新计那半秒。 */
  readonly key: string
  readonly tone: 'running' | 'paused' | 'confirming'
  readonly title: string
  readonly detail: string
  /** 0 到 1。 */
  readonly share: number
  readonly buttons: readonly OperationBarButton[]
  /** 一行写不下的全文。有它时操作条往下长出一块，能往下翻着看完。 */
  readonly fullText: string | null
}

function describeProgress({ verb, done, total, unit }: DesktopOperationProgress): string {
  return `${verb} ${done} / ${total} ${unit}`
}

export function drawOperationBar(view: OperationBarView): OperationBarDrawing {
  const { operationId, progress, state } = view
  const share = progress && progress.total > 0 ? Math.min(1, progress.done / progress.total) : 0
  const stop: OperationBarButton = { label: '停止', key: 'Esc', action: { type: 'stop', operationId } }
  if (state.status === 'confirming') {
    return {
      key: `confirming ${state.confirmationId}`, tone: 'confirming', title: state.question, detail: state.detail, share, fullText: state.fullText,
      buttons: [
        { label: state.accept, primary: true, settle: true, action: { type: 'confirm', operationId, confirmationId: state.confirmationId } },
        { label: state.refuse, action: { type: 'stop', operationId } },
      ],
    }
  }
  if (state.status === 'paused') {
    return {
      key: `paused ${state.reason}`, tone: 'paused', title: state.message, detail: progress ? describeProgress(progress) : '', share, fullText: null,
      buttons: [{ label: '继续', primary: true, settle: true, action: { type: 'resume', operationId } }, stop],
    }
  }
  return {
    key: 'running', tone: 'running', title: `${view.providerName} 正在操作${view.appName}`, detail: progress ? describeProgress(progress) : view.step ?? '', share, fullText: null,
    buttons: [{ label: '暂停', action: { type: 'pause', operationId } }, stop],
  }
}

const idPattern = /^[A-Za-z0-9-]{1,64}$/

function isId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value)
}

/** 操作条窗口发来的。它也算外来的：只认这四种，多一个字段都不收。 */
export function parseOperationBarAction(value: unknown): OperationBarAction | null {
  if (!isRecord(value) || !isId(value.operationId)) return null
  const { type, operationId, confirmationId } = value
  const count = Object.keys(value).length
  if (type === 'confirm') return count === 3 && isId(confirmationId) ? { type, operationId, confirmationId } : null
  return count === 2 && (type === 'pause' || type === 'resume' || type === 'stop') ? { type, operationId } : null
}

/** 问句和下面那一行小字各放得下几个最宽的字，字号不一样。真量过，见 operation-bar.browser.test.ts。 */
export const operationBarLine = { title: 25, detail: 29 } as const

export const operationBarSize = { width: 620, height: 60, fullTextHeight: 200, top: 14 } as const

/** 摆在那块屏幕上边的正中间。屏幕比它窄就跟着窄。 */
export function placeOperationBar(workArea: { readonly x: number, readonly y: number, readonly width: number }, hasFullText = false): { x: number, y: number, width: number, height: number } {
  const width = Math.min(operationBarSize.width, workArea.width - 28)
  return { x: Math.round(workArea.x + (workArea.width - width) / 2), y: workArea.y + operationBarSize.top, width, height: operationBarSize.height + (hasFullText ? operationBarSize.fullTextHeight : 0) }
}
