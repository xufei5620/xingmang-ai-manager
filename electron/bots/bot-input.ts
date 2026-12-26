import { isAutomationSchedule } from '../automations/schedule'
import { modelFamilies } from '../unattended-model/families'
import { BotRequestError } from './bot-errors'
import type { CompanionAiFamily, CompanionSchedule } from './contract'

type Fields = Readonly<Record<string, unknown>>

/** 界面传来的一律当作不可信。只收一个对象。 */
export function readFields(input: unknown): Fields {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw invalid()
  return input as Fields
}

export function invalid(message = '这一步没有完成，请重新打开 Bot 再试'): BotRequestError {
  return new BotRequestError('INVALID_INPUT', message)
}

export function readId(fields: Fields, name: string): string {
  const value = fields[name]
  if (typeof value !== 'string' || !/^[\w-]{1,80}$/.test(value)) throw invalid()
  return value
}

export function readRevision(fields: Fields): number {
  const value = fields.revision
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw invalid()
  return value
}

/** 一行文字：去掉看不见的字符，换行变空格。 */
export function cleanLine(value: string): string {
  return value.normalize('NFC').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim()
}

export function readLine(fields: Fields, name: string, maximum: number, subject: string): string {
  const value = fields[name]
  if (typeof value !== 'string' || value.length > maximum * 4) throw invalid(`${subject}最多 ${maximum} 个字`)
  const text = cleanLine(value)
  if (text === '') throw invalid(`请填写${subject}`)
  if (text.length > maximum) throw invalid(`${subject}最多 ${maximum} 个字`)
  return text
}

export function readIds(value: unknown, maximum: number): readonly string[] {
  if (!Array.isArray(value) || value.length > maximum) throw invalid()
  return [...new Set(value.map((id) => readId({ id }, 'id')))]
}

export function readSchedule(value: unknown): CompanionSchedule {
  if (!isAutomationSchedule(value)) throw invalid('请重新选择运行时间')
  return value
}

export function readFamily(value: unknown): CompanionAiFamily {
  const family = modelFamilies.find((name) => name === value)
  if (!family) throw invalid('请重新选择使用的 AI')
  return family
}

export function readSwitch(value: unknown): boolean {
  if (typeof value !== 'boolean') throw invalid()
  return value
}
