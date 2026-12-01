import { readFileSync } from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isShippedXingmangAiSkillFile, xingmangAiSkillFileDigest } from './xingmang-ai-skill-history'

// Real files from the repository history (bundled-skills/xingmang-ai at 0a42790e, 266f5e8b, d3a38d1a and
// 47f70995), kept here because the CI checkout is too shallow to read them from git.
const historyRoot = path.join(__dirname, 'test-fixtures', 'xingmang-ai-skill-history')

function shipped(version: string, key: string): string {
  return readFileSync(path.join(historyRoot, version, ...key.split('/')), 'utf8')
}

const renamed = { from: '星芒AI', to: 'images' }

describe('xingmang-ai-skill-history', () => {
  it.each([
    ['2026-09-02', 'SKILL.md'],
    ['2026-09-02', 'references.md'],
    ['2026-09-02', 'scripts/generate.mjs'],
    ['2026-09-03', 'SKILL.md'],
    ['2026-09-03', 'references.md'],
    ['2026-09-03', 'scripts/generate.mjs'],
    ['2026-09-30', 'SKILL.md'],
    ['2026-09-30', 'scripts/mcp-server.mjs'],
    ['2026-11-12', 'SKILL.md'],
  ])('recognizes the %s %s as shipped', (version, key) => {
    expect(isShippedXingmangAiSkillFile(key, shipped(version, key))).toBe(true)
  })

  it('still recognizes a shipped file after its line endings became CRLF', () => {
    const windows = shipped('2026-09-03', 'scripts/generate.mjs').replace(/\n/g, '\r\n')
    expect(windows).toContain('\r\n')
    expect(isShippedXingmangAiSkillFile('scripts/generate.mjs', windows)).toBe(true)
  })

  it('recognizes a SKILL.md written under the old folder name only when told about the rename', () => {
    // Since the rename, the copy installed into an old-name folder carries the old name on its name line.
    const underOldName = shipped('2026-11-12', 'SKILL.md').replace(/^name: images$/m, 'name: 星芒AI')
    expect(underOldName).toContain('\nname: 星芒AI\n')

    expect(isShippedXingmangAiSkillFile('SKILL.md', underOldName, renamed)).toBe(true)
    expect(isShippedXingmangAiSkillFile('SKILL.md', underOldName)).toBe(false)
    // The versions from before the rename had the old name to begin with.
    expect(isShippedXingmangAiSkillFile('SKILL.md', shipped('2026-09-03', 'SKILL.md'), renamed)).toBe(true)
  })

  it('does not take one file for another, or know files it never shipped', () => {
    expect(isShippedXingmangAiSkillFile('references.md', shipped('2026-09-03', 'SKILL.md'))).toBe(false)
    expect(isShippedXingmangAiSkillFile('config.json', shipped('2026-09-03', 'SKILL.md'))).toBe(false)
    expect(isShippedXingmangAiSkillFile('scripts/generate.mjs', '')).toBe(false)
  })

  it('hashes the text as UTF-8', () => {
    expect(xingmangAiSkillFileDigest('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(xingmangAiSkillFileDigest('画图')).toBe('8ecb440e9860f01c7af43fc9c45d89e518285b81aefe975982b01ec046ab5cf3')
  })

  describe('with random inputs', () => {
    // 不管客户改了哪里、改成什么：只要内容不再是发过的原样（换行变成 CRLF 不算改），就不认。
    it('never recognizes a shipped file once anything in it was edited', () => {
      const original = shipped('2026-09-03', 'SKILL.md')
      const edit = fc.record({
        at: fc.nat({ max: original.length }),
        remove: fc.nat({ max: 20 }),
        insert: fc.string({ maxLength: 20 }),
      }).map(({ at, remove, insert }) => `${original.slice(0, at)}${insert}${original.slice(at + remove)}`)
        .filter((edited) => edited.replace(/\r\n/g, '\n') !== original)
      fc.assert(fc.property(edit, (edited) => {
        expect(isShippedXingmangAiSkillFile('SKILL.md', edited, renamed)).toBe(false)
      }))
    })
  })
})
