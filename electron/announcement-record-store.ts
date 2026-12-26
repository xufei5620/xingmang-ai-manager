import path from 'node:path'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from './safe-local-data'

const fileLabel = '公告提醒记录'
const maximumBytes = 96 * 1024
const maximumIds = 200
const maximumPromos = 50
const idPattern = /^[A-Za-z0-9._:-]{1,128}$/
const dayPattern = /^\d{8}$/
const siteIdPattern = /^[a-z]{1,16}$/

/** 一个账号在这台电脑上：哪几条提醒过、读过，活动哪天提过、选过不再提。 */
export interface AnnouncementRecord {
  /** 时间线、系统公告第一次读到时眼前那些只记下、不提醒。两种来源各记各的：有一种那次没读到也不会漏。 */
  readonly timelineKnown: boolean
  readonly noticeKnown: boolean
  /** 弹过窗、发过系统通知，或者第一次读到时就在的。 */
  readonly reminded: readonly string[]
  readonly read: readonly string[]
  /** 活动最后一次提醒的日子。 */
  readonly promoDays: Readonly<Record<string, string>>
  /** 活动选了「今天不再提醒」的日子。 */
  readonly promoSnoozed: Readonly<Record<string, string>>
  /** 活动选了「不再提醒」。 */
  readonly promoMuted: readonly string[]
}

export interface AnnouncementRecordOwner {
  readonly siteId: string
  readonly userId: number
}

export interface AnnouncementRecordStore {
  /** 没有给空的一份；文件坏了抛错，原文件不动。 */
  read(owner: AnnouncementRecordOwner): Promise<AnnouncementRecord>
  write(owner: AnnouncementRecordOwner, record: AnnouncementRecord): Promise<void>
}

export const emptyAnnouncementRecord: AnnouncementRecord = {
  timelineKnown: false, noticeKnown: false, reminded: [], read: [], promoDays: {}, promoSnoozed: {}, promoMuted: [],
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > maximumIds) throw new Error('invalid ids')
  return value.map((id: unknown) => {
    if (typeof id !== 'string' || !idPattern.test(id)) throw new Error('invalid id')
    return id
  })
}

function parseDays(value: unknown): Record<string, string> {
  if (!isRecord(value) || Object.keys(value).length > maximumPromos) throw new Error('invalid days')
  return Object.fromEntries(Object.entries(value).map(([id, day]) => {
    if (!idPattern.test(id) || typeof day !== 'string' || !dayPattern.test(day)) throw new Error('invalid day')
    return [id, day]
  }))
}

function parseRecord(content: string): AnnouncementRecord {
  try {
    const value: unknown = JSON.parse(content)
    if (!isRecord(value) || value.version !== 1) throw new Error('invalid version')
    return {
      timelineKnown: value.timelineKnown === true,
      noticeKnown: value.noticeKnown === true,
      reminded: parseIds(value.reminded),
      read: parseIds(value.read),
      promoDays: parseDays(value.promoDays),
      promoSnoozed: parseDays(value.promoSnoozed),
      promoMuted: parseIds(value.promoMuted),
    }
  } catch {
    // 换成空的一份会把旧公告全部重弹一遍，所以坏了就说坏了，原文件留着。
    throw new Error(`${fileLabel}损坏或格式不兼容，原文件已保留`)
  }
}

export function mergeAnnouncementIds(previous: readonly string[], added: readonly string[]): string[] {
  const known = new Set(previous)
  return [...previous, ...new Set(added.filter((id) => !known.has(id)))].slice(-maximumIds)
}

export function setPromoDay(days: Readonly<Record<string, string>>, id: string, day: string): Record<string, string> {
  const kept = Object.entries(days).filter(([key]) => key !== id)
  return Object.fromEntries([...kept, [id, day]].slice(-maximumPromos))
}

export function createAnnouncementRecordStore(directory: string): AnnouncementRecordStore {
  function filePath({ siteId, userId }: AnnouncementRecordOwner): string {
    if (!siteIdPattern.test(siteId) || !Number.isSafeInteger(userId) || userId < 1) throw new Error('公告账号标识格式错误')
    return path.join(directory, `${siteId}-${userId}.json`)
  }
  return {
    async read(owner) {
      const content = await readSafeUtf8File(filePath(owner), fileLabel, maximumBytes)
      return content === null ? emptyAnnouncementRecord : parseRecord(content)
    },
    async write(owner, record) {
      const target = filePath(owner)
      ensureSafeDataDirectory(directory, fileLabel)
      await writeAtomicSafeUtf8File(target, `${JSON.stringify({ version: 1, ...record })}\n`, fileLabel)
    },
  }
}
