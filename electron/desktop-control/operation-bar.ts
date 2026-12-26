import type { DesktopConfirmationKind, DesktopOperationProgress, DesktopPauseReason } from '../ui-bridge/core/desktop-control-contract'
import { isRecord } from '../input-guards'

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
      readonly kind: DesktopConfirmationKind
      readonly question: string
      readonly consequence: string | null
    }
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
}

const confirmationLabels: Readonly<Record<DesktopConfirmationKind, readonly [string, string]>> = {
  submit: ['提交', '不提交'],
  delete: ['删除', '不删除'],
  unrecognized: ['点', '不点'],
}

function describeProgress({ verb, done, total, unit }: DesktopOperationProgress): string {
  return `${verb} ${done} / ${total} ${unit}`
}

export function drawOperationBar(view: OperationBarView): OperationBarDrawing {
  const { operationId, progress, state } = view
  const share = progress && progress.total > 0 ? Math.min(1, progress.done / progress.total) : 0
  const stop: OperationBarButton = { label: '停止', key: 'Esc', action: { type: 'stop', operationId } }
  if (state.status === 'confirming') {
    const [accept, refuse] = confirmationLabels[state.kind]
    return {
      key: `confirming ${state.confirmationId}`, tone: 'confirming', title: state.question, detail: state.consequence ?? '', share,
      buttons: [
        { label: accept, primary: true, settle: true, action: { type: 'confirm', operationId, confirmationId: state.confirmationId } },
        { label: refuse, action: { type: 'stop', operationId } },
      ],
    }
  }
  if (state.status === 'paused') {
    return {
      key: `paused ${state.reason}`, tone: 'paused', title: state.message, detail: progress ? describeProgress(progress) : '', share,
      buttons: [{ label: '继续', primary: true, settle: true, action: { type: 'resume', operationId } }, stop],
    }
  }
  return {
    key: 'running', tone: 'running', title: `${view.providerName} 正在操作${view.appName}`, detail: progress ? describeProgress(progress) : view.step ?? '', share,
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

export const operationBarSize = { width: 620, height: 60, top: 14 } as const

/** 摆在那块屏幕上边的正中间。屏幕比它窄就跟着窄。 */
export function placeOperationBar(workArea: { readonly x: number, readonly y: number, readonly width: number }): { x: number, y: number, width: number, height: number } {
  const width = Math.min(operationBarSize.width, workArea.width - 28)
  return { x: Math.round(workArea.x + (workArea.width - width) / 2), y: workArea.y + operationBarSize.top, width, height: operationBarSize.height }
}
