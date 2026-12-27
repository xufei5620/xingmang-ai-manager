import { describe, expect, it } from 'vitest'
import { isPlainSkillName, splitSkillMentions, toSkillMention } from './skill-names'

describe('skill names', () => {
  it('takes the names people give their skills, in any language', () => {
    for (const name of ['code-review', '周报整理', 'PDF 处理', 'skill.helper', '3d-model', 'a:b']) expect(isPlainSkillName(name), name).toBe(true)
  })

  it('refuses anything that is not one plain line, or that reads as a path, a mention or a switch', () => {
    for (const name of ['', ' a', 'a ', 'a\nb', 'a\tb', 'a\u202eb', 'a\u200bb', '../a', 'a/b', 'a\\b', 'a..b', '$a', '.a', '-a', 'x'.repeat(65), null, 3]) {
      expect(isPlainSkillName(name), JSON.stringify(name)).toBe(false)
    }
  })

  it('mentions only what Codex can read back, and takes exactly that off again', () => {
    expect(['周报整理', 'code-review', 'PDF 处理', '3d-model', '报表（新）'].map(toSkillMention)).toEqual(['$周报整理', '$code-review', null, null, null])
    expect(splitSkillMentions('$周报整理 $code-review\n\n整理\n\n$x')).toEqual({ text: '整理\n\n$x', skillIds: ['周报整理', 'code-review'] })
  })

  it('leaves the words of the customer alone', () => {
    for (const text of ['$100\n\n这是报价', '$周报整理 帮我写\n\n谢谢', '整理\n\n$周报整理\n\n', '$周报整理\n整理']) expect(splitSkillMentions(text), text).toEqual({ text, skillIds: [] })
  })
})
