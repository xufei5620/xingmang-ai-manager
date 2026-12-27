import { describe, expect, it } from 'vitest'
import { addSkillLine, isPlainSkillName, removeSkillLine } from './skill-names'

describe('skill names', () => {
  it('takes the names people give their skills, in any language', () => {
    for (const name of ['code-review', '周报整理', 'PDF 处理', 'skill.helper', '3d-model', 'a:b']) expect(isPlainSkillName(name), name).toBe(true)
  })

  it('refuses anything that is not one plain line, or that reads as a path, a mention or a switch', () => {
    for (const name of ['', ' a', 'a ', 'a\nb', 'a\tb', 'a\u202eb', 'a\u200bb', '../a', 'a/b', 'a\\b', 'a..b', '$a', '.a', '-a', 'x'.repeat(65), null, 3]) {
      expect(isPlainSkillName(name), JSON.stringify(name)).toBe(false)
    }
  })

  it('mentions only what Codex can read, and takes exactly that off again', () => {
    const skillIds = ['周报整理', 'code-review', 'PDF 处理', '3d-model', '报表（新）']
    expect(addSkillLine('整理', skillIds)).toBe('$周报整理 $code-review\n\n整理')
    expect(addSkillLine('整理', ['PDF 处理'])).toBe('整理')
    for (const text of ['整理', '整理\n\n$x', '$周报整理 $code-review\n\n整理', '$周报整理\n\n', '\n\n整理']) {
      for (const chosen of [skillIds, ['周报整理'], ['PDF 处理'], []]) expect(removeSkillLine(addSkillLine(text, chosen), chosen), JSON.stringify([text, chosen])).toBe(text)
    }
  })

  it('leaves words alone that do not begin with exactly that line', () => {
    for (const text of ['$PATH\n\n是什么', '$周报整理 帮我写\n\n谢谢', '整理\n\n$周报整理\n\n', '$周报整理\n整理', '$周报整理 $table\n\n整理']) expect(removeSkillLine(text, ['周报整理']), text).toBe(text)
  })
})
