import { isRecord } from '../input-guards'
import type { DesktopOperationProgress } from '../ui-bridge/core/desktop-control-contract'
import { resolveDesktopKey, type DesktopKey } from './keys'
import type { AgentPlace, AgentScrollDirection } from './protocol'
import { displayScreenText } from './screen-text'

/**
 * AI 调工具时给的参数。逐个字段核对，多一个字段都不收：它写的东西可能是照屏幕上别人写的字来的。
 * 报错的话是给 AI 看的，说清楚哪里不对，它好改了再来。
 */

export class DesktopToolInputError extends Error {}

export const desktopInputLimits = {
  /** 一次填的字。再长分几次填，客户才看得见它在填什么。 */
  textLength: 2_000,
  scrollAmount: 10,
  taskLength: 60,
  noteLength: 60,
} as const

export interface DesktopProgressInput {
  readonly progress: DesktopOperationProgress | null
  readonly note: string | null
}

export type DesktopToolAction =
  | { readonly type: 'list' }
  | { readonly type: 'open', readonly appId: string, readonly task: string }
  | { readonly type: 'look', readonly picture: boolean }
  | { readonly type: 'click', readonly at: AgentPlace, readonly count: 1 | 2 } & DesktopProgressInput
  | { readonly type: 'type', readonly at: AgentPlace, readonly text: string, readonly replace: boolean } & DesktopProgressInput
  | { readonly type: 'key', readonly key: DesktopKey } & DesktopProgressInput
  | { readonly type: 'scroll', readonly at: AgentPlace | null, readonly direction: AgentScrollDirection, readonly amount: number }
  | { readonly type: 'finish' }

export type DesktopToolName = DesktopToolAction['type']

function fail(message: string): never {
  throw new DesktopToolInputError(message)
}

function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) fail('参数要写成一个对象。')
  const unknownField = Object.keys(value).find((name) => !allowed.includes(name))
  if (unknownField !== undefined) fail(`没有“${displayScreenText(unknownField, 30)}”这个参数，可以用的是：${allowed.join('、')}。`)
  return value
}

const refPattern = /^[a-z][0-9]{1,6}$/
const snapshotPattern = /^[A-Za-z0-9-]{1,40}$/
const appIdPattern = /^app-[a-f0-9]{32}$/
const placeFields = ['snapshot', 'ref', 'x', 'y'] as const
const progressFields = ['progress', 'note'] as const

function place(input: Record<string, unknown>): AgentPlace | null {
  const { snapshot, ref, x, y } = input
  if (snapshot === undefined && ref === undefined && x === undefined && y === undefined) return null
  if (typeof snapshot !== 'string' || !snapshotPattern.test(snapshot)) fail('snapshot 要写最近一次看到的画面编号。')
  if (ref !== undefined) {
    if (x !== undefined || y !== undefined) fail('ref 和 x、y 只写一种。')
    if (typeof ref !== 'string' || !refPattern.test(ref)) fail('ref 不对，用最近一次看到的控件编号。')
    return { snapshotId: snapshot, ref }
  }
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isSafeInteger(x) || !Number.isSafeInteger(y) || x < 0 || y < 0 || x > 1_600 || y > 1_600) {
    fail('要写 ref，或者图里的 x 和 y，从左上角算起的整数。')
  }
  return { snapshotId: snapshot, x, y }
}

function shortText(value: unknown, maximum: number, name: string): string | null {
  if (value === undefined) return null
  if (typeof value !== 'string') fail(`${name} 要写成文字。`)
  return displayScreenText(value, maximum) || null
}

function count(value: unknown, maximum: number, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > maximum) fail(`${name} 要写 0 到 ${maximum} 的整数。`)
  return value
}

function progress(input: Record<string, unknown>): DesktopProgressInput {
  const note = shortText(input.note, desktopInputLimits.noteLength, 'note')
  if (input.progress === undefined) return { progress: null, note }
  const found = fields(input.progress, ['verb', 'done', 'total', 'unit'])
  const total = count(found.total, 1_000_000, 'total')
  return {
    note,
    progress: {
      verb: shortText(found.verb, 8, 'verb') ?? '已完成',
      done: Math.min(count(found.done, 1_000_000, 'done'), total),
      total,
      unit: shortText(found.unit, 4, 'unit') ?? '项',
    },
  }
}

function flag(value: unknown, name: string): boolean {
  if (value === undefined) return false
  if (typeof value !== 'boolean') fail(`${name} 只能写 true 或 false。`)
  return value
}

function requirePlace(input: Record<string, unknown>): AgentPlace {
  return place(input) ?? fail('要写点哪里：snapshot 加 ref，或者 snapshot 加 x、y。')
}

function typedText(value: unknown): string {
  if (typeof value !== 'string' || !value) fail('text 要写要填的字。')
  if ([...value].length > desktopInputLimits.textLength) fail(`一次最多填 ${desktopInputLimits.textLength} 个字，分几次填。`)
  // Tab、回车这些混在字里就等于绕过了按键的放行表和提交前的确认；换行由助手直接写进多行的框里，不当按键敲。
  if (/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) fail('text 里只能有文字和换行。要换格子、要提交，用按键或者点按钮。')
  return value
}

const scrollDirections: ReadonlySet<string> = new Set<AgentScrollDirection>(['up', 'down', 'left', 'right'])

function isScrollDirection(value: unknown): value is AgentScrollDirection {
  return typeof value === 'string' && scrollDirections.has(value)
}

export function parseDesktopToolInput(name: DesktopToolName, value: unknown, platform: 'win32' | 'darwin'): DesktopToolAction {
  switch (name) {
    case 'list':
    case 'finish':
      fields(value, [])
      return { type: name }
    case 'open': {
      const input = fields(value, ['app', 'task'])
      if (typeof input.app !== 'string' || !appIdPattern.test(input.app)) fail('app 要写列表里给的编号。')
      return { type: 'open', appId: input.app, task: shortText(input.task, desktopInputLimits.taskLength, 'task') ?? fail('task 要写清楚要做什么，客户会看到。') }
    }
    case 'look':
      return { type: 'look', picture: flag(fields(value, ['picture']).picture, 'picture') }
    case 'click': {
      const input = fields(value, [...placeFields, 'double', ...progressFields])
      return { type: 'click', at: requirePlace(input), count: flag(input.double, 'double') ? 2 : 1, ...progress(input) }
    }
    case 'type': {
      const input = fields(value, [...placeFields, 'text', 'replace', ...progressFields])
      return { type: 'type', at: requirePlace(input), text: typedText(input.text), replace: flag(input.replace, 'replace'), ...progress(input) }
    }
    case 'key': {
      const input = fields(value, ['key', ...progressFields])
      const key = typeof input.key === 'string' ? resolveDesktopKey(input.key, platform) : null
      if (!key) fail('这个键不能按。')
      return { type: 'key', key, ...progress(input) }
    }
    case 'scroll': {
      const input = fields(value, [...placeFields, 'direction', 'amount'])
      if (!isScrollDirection(input.direction)) fail('direction 只能写 up、down、left、right。')
      const amount = input.amount === undefined ? 3 : count(input.amount, desktopInputLimits.scrollAmount, 'amount')
      return { type: 'scroll', at: place(input), direction: input.direction, amount: Math.max(1, amount) }
    }
  }
}
