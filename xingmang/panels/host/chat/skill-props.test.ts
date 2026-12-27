import { describe, expect, it } from 'vitest'
import type { ComposerProvider } from '../../pages/home/types'
import { describeSkillMenu, findSkillBlock, toComposerSkills, type SkillList } from './skill-props'

const report = { id: '周报整理', name: '周报整理', summary: '整理周报' }
const gone = { id: 'gone', name: 'gone', summary: '' }
const base: ComposerProvider = { id: 'codex', name: 'Codex', logo: 'openai', models: [], effortsByModel: {}, permissions: [], usesSkills: { max: 2 } }
const codex = base
const deepSeek: ComposerProvider = { ...base, id: 'dsh', name: 'DeepSeek', logo: 'deepseek', usesSkills: undefined }
const notInstalled: ComposerProvider = { ...base, unavailable: true, stateLabel: '未安装' }
const ready: SkillList = { status: 'ready', items: [report] }

describe('skills in the message box', () => {
  it('keeps a chosen skill visible and says why it cannot be used', () => {
    const notes = (provider: ComposerProvider, list: SkillList | undefined) => toComposerSkills({ provider, list, chosen: [report, gone] }).map(({ id, unavailable }) => [id, unavailable])
    expect(notes(codex, ready)).toEqual([['周报整理', undefined], ['gone', '找不到']])
    expect(notes(deepSeek, ready)).toEqual([['周报整理', 'DeepSeek 用不了'], ['gone', 'DeepSeek 用不了']])
    // Not read yet is not the same as gone.
    expect(notes(codex, undefined)).toEqual([['周报整理', undefined], ['gone', undefined]])
    expect(notes(codex, { status: 'failed', items: [] })).toEqual([['周报整理', undefined], ['gone', undefined]])
  })

  it('never lets a message leave without the skills that were chosen for it', () => {
    const block = (provider: ComposerProvider, chosen = [report]) => findSkillBlock({ provider, list: ready, chosen })
    expect(block(codex)).toBeUndefined()
    expect(block(deepSeek, [])).toBeUndefined()
    expect(block(deepSeek)).toBe('DeepSeek 暂不支持使用技能，请移除技能或更换 AI')
    expect(block(notInstalled)).toBe('Codex 就绪后才能使用技能，请先移除技能')
    expect(block(codex, [report, gone])).toBe('没有找到技能“gone”，请移除后再发送')
  })

  it('always has something to say in the menu', () => {
    const say = (provider: ComposerProvider, list?: SkillList, providers = [deepSeek, codex]) => {
      const { status, message, substitute } = describeSkillMenu({ provider, list, chosen: [] }, providers)
      return [status, message, substitute?.id]
    }
    expect(say(codex, ready)).toEqual(['ready', undefined, undefined])
    expect(say(codex, { status: 'loading', items: [report] })).toEqual(['ready', undefined, undefined])
    expect(say(codex)).toEqual(['loading', '正在读取技能', undefined])
    expect(say(codex, { status: 'ready', items: [] })).toEqual(['ready', 'Codex 还没有安装技能', undefined])
    expect(say(codex, { status: 'failed', items: [report], failedMessage: '没读到' })).toEqual(['failed', '没读到', undefined])
    expect(say(notInstalled, ready)).toEqual(['unavailable', 'Codex 就绪后才能使用技能', undefined])
    expect(say(deepSeek, ready)).toEqual(['unavailable', 'DeepSeek 暂不支持使用技能，可换用 Codex', 'codex'])
    expect(say(deepSeek, ready, [deepSeek])).toEqual(['unavailable', 'DeepSeek 暂不支持使用技能', undefined])
    expect(say(deepSeek, undefined, [])).toEqual(['loading', '正在读取可用的 AI', undefined])
  })
})
