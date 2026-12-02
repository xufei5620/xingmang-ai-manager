import { describe, expect, it } from 'vitest'
import {
  dismissImageSkillStale,
  imageSkillStaleDismissalKey,
  imageSkillStaleNoticeMark,
  imageSkillStaleText,
  imageSkillUpdateFailedText,
  imageSkillUpdatedText,
  parseImageSkillStaleMark,
  readImageSkillStaleDismissal,
  type ImageSkillStaleStorage,
} from './image-skill-stale'

const mark = '0123456789abcdef0123456789abcdef'
const other = 'fedcba9876543210fedcba9876543210'

function memoryStorage(initial?: string): ImageSkillStaleStorage & { values: Map<string, string> } {
  const values = new Map<string, string>()
  if (initial !== undefined) values.set(imageSkillStaleDismissalKey, initial)
  return { values, getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value) } }
}

describe('renderer-v2 stale picture skill notice', () => {
  it('shows the notice for a mark the customer has neither dismissed nor updated', () => {
    expect(imageSkillStaleNoticeMark(mark, null, null)).toBe(mark)
    expect(imageSkillStaleNoticeMark(mark, other, other)).toBe(mark)
  })

  it('stays quiet when the sync reported nothing', () => {
    expect(imageSkillStaleNoticeMark(undefined, null, null)).toBeNull()
    expect(imageSkillStaleNoticeMark('', null, null)).toBeNull()
  })

  it('does not come back for the mark the customer dismissed, and does for the next one', () => {
    const storage = memoryStorage()
    const dismissed = dismissImageSkillStale(storage, mark)
    expect(dismissed).toBe(mark)
    expect(readImageSkillStaleDismissal(storage)).toBe(mark)
    expect(imageSkillStaleNoticeMark(mark, readImageSkillStaleDismissal(storage), null)).toBeNull()
    // A later release of the skill, or another edited file, changes the mark: that is worth one more notice.
    expect(imageSkillStaleNoticeMark(other, readImageSkillStaleDismissal(storage), null)).toBe(other)
  })

  it('hides the notice for the rest of the session once the update went through', () => {
    expect(imageSkillStaleNoticeMark(mark, null, mark)).toBeNull()
  })

  it('treats anything that is not the 32 hex characters the main process sends as no mark at all', () => {
    for (const value of ['../etc', mark.toUpperCase(), mark.slice(1), `${mark}0`, ` ${mark}`, 7, null, undefined, { mark }]) {
      expect(parseImageSkillStaleMark(value)).toBeNull()
    }
    expect(parseImageSkillStaleMark(mark)).toBe(mark)
    expect(readImageSkillStaleDismissal(memoryStorage('<script>'))).toBeNull()
    expect(imageSkillStaleNoticeMark('not a mark', null, null)).toBeNull()
  })

  it('never lets local storage failures break the page', () => {
    const broken: ImageSkillStaleStorage = {
      getItem: () => { throw new Error('拒绝访问') },
      setItem: () => { throw new Error('拒绝访问') },
    }
    expect(readImageSkillStaleDismissal(broken)).toBeNull()
    expect(readImageSkillStaleDismissal(null)).toBeNull()
    // 写不进去也要当场消失，否则用户按了关闭却什么也没发生。
    expect(dismissImageSkillStale(broken, mark)).toBe(mark)
    expect(dismissImageSkillStale(null, mark)).toBe(mark)
  })

  it('words the notice and both outcomes in fixed sentences without paths or product names', () => {
    const sentences = [imageSkillStaleText, imageSkillUpdatedText, imageSkillUpdateFailedText(true), imageSkillUpdateFailedText(false), imageSkillUpdateFailedText(undefined)]
    expect(imageSkillStaleText).toBe('画图技能为旧版本，其中有修改过的文件，未自动更新。点击「更新」将替换为最新版本，修改过的文件另存为备份。')
    expect(imageSkillUpdatedText).toBe('画图技能已更新至最新版本，修改过的文件已另存为备份。')
    expect(imageSkillUpdateFailedText(true)).toBe('画图技能未能更新：文件正被其他程序占用。请关闭正在使用的 AI 工具后重试。')
    expect(imageSkillUpdateFailedText(false)).toBe('画图技能未能更新：部分文件未能替换。请稍后重试。')
    expect(imageSkillUpdateFailedText(undefined)).toBe(imageSkillUpdateFailedText(false))
    for (const sentence of sentences) expect(sentence).not.toMatch(/星芒|Skill|SKILL|[\\/]|https?:/)
  })
})
