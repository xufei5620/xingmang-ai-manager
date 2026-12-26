import type { BlockedAppKind, ConfirmationKind, DesktopOperation, MissingRow, OperationProgress } from './types'

const confirmationLabels: Readonly<Record<ConfirmationKind, { accept: string; refuse: string }>> = {
  submit: { accept: '提交', refuse: '不提交' },
  pay: { accept: '付款', refuse: '不付款' },
  delete: { accept: '删除', refuse: '不删除' },
}

const blockedReasons: Readonly<Record<BlockedAppKind, string>> = {
  payment: '支付、网银和密码类应用始终禁止操作，请手动完成付款。',
  password: '支付、网银和密码类应用始终禁止操作，请手动填写。',
  system: '系统安全设置始终禁止操作，请手动完成。',
}

export function describeProgress({ verb, done, total, unit }: OperationProgress): string {
  return `${verb} ${done} / ${total} ${unit}`
}

/** 0 到 1。总数是 0 或报错了数时不画满，也不倒着画。 */
export function progressShare(progress: OperationProgress | undefined): number {
  if (!progress || !(progress.total > 0) || !(progress.done > 0)) return 0
  return Math.min(1, progress.done / progress.total)
}

export interface OperationBarText {
  title: string
  detail: string | undefined
}

export function describeOperation(operation: DesktopOperation, providerName: string, appName: string): OperationBarText {
  if (operation.status === 'confirming') return { title: operation.question, detail: operation.consequence }
  const detail = operation.progress ? describeProgress(operation.progress) : operation.step
  return { title: operation.status === 'paused' ? '您正在操作，已暂停' : `${providerName} 正在操作${appName}`, detail }
}

export function describeConfirmation(kind: ConfirmationKind): { accept: string; refuse: string } {
  return confirmationLabels[kind]
}

export function describeBlockedApp(kind: BlockedAppKind): string {
  return blockedReasons[kind]
}

/** 停下来以后写的那句，和从哪一项接着做。没报过总数时说不出剩多少，只写“已停止”。 */
export function describeStopped(progress: OperationProgress | undefined): { text: string; resume: string } {
  if (!progress) return { text: '已停止。已完成的操作已保留。', resume: '继续' }
  const { verb, done, total, unit } = progress
  const rest = Math.max(0, total - done)
  const action = verb.replace(/^已/, '')
  if (rest === 0) return { text: `已停止。${verb} ${done} ${unit}。`, resume: '继续' }
  return { text: `已停止。${verb} ${done} ${unit}，剩余 ${rest} ${unit}未${action}。`, resume: `从第 ${done + 1} ${unit}继续` }
}

/** 只交客户真的填了的，没填的留着下次再补。 */
export function collectFilledValues(rows: ReadonlyArray<MissingRow>, values: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return Object.fromEntries(rows.flatMap(({ id, filled }) => {
    const value = values[id]?.trim()
    return filled || !value ? [] : [[id, value]]
  }))
}

/** 按钮换上来的头半秒里点击不算：客户本来想点的是原来在那个位置的按钮。 */
export const clickSettleMs = 500

export function isClickSettled(shownAt: number, now: number): boolean {
  return now - shownAt >= clickSettleMs
}
