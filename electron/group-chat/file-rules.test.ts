import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { buildCopyPath, classifyDirectory, deriveGroupTitle, isSafeRelativePath, looksLikeSecretFile, resolveInside } from './file-rules'

describe('group chat file rules', () => {
  it('leaves out version control and reinstallable folders but keeps likely results', () => {
    expect(classifyDirectory('.git', true)).toBe('version-control')
    expect(classifyDirectory('Node_Modules', false)).toBe('dependencies')
    expect(classifyDirectory('dist', true)).toBeNull()
    expect(classifyDirectory('_xingmang_reference', true)).toBe('reference')
    expect(classifyDirectory('_xingmang_reference', false)).toBeNull()
  })

  it.each([['.env', 10], ['.env.local', 10], ['id_rsa', 10], ['server.pem', 10], ['tls.key', 3000], ['service-account-1.json', 10]])('treats %s as a possible secret', (name, size) => {
    expect(looksLikeSecretFile(name, size)).toBe(true)
  })

  it.each([['.env.example', 10], ['slides.key', 5_000_000], ['keyboard.html', 10]])('does not treat %s as a secret', (name, size) => {
    expect(looksLikeSecretFile(name, size)).toBe(false)
  })

  it('rejects names Windows would redirect to another file', () => {
    for (const name of ['a:b', 'con', 'aux.txt', 'x/nul.txt', 'a.', 'a ', 'a\\b', 'C:/x', '//server/x', '/x']) expect(isSafeRelativePath(name, 'win32')).toBe(false)
    expect(isSafeRelativePath('图片/封面.png', 'win32')).toBe(true)
  })

  it('never resolves outside the root with random inputs', () => {
    const root = path.resolve('/data/work')
    fc.assert(fc.property(fc.oneof(fc.string(), fc.array(fc.constantFrom('..', '.', '', 'a', 'b\\..', '/')).map((parts) => parts.join('/'))), (name) => {
      if (!isSafeRelativePath(name)) return
      expect(resolveInside(root, name).startsWith(root + path.sep)).toBe(true)
    }))
  })

  it('names the kept copy after the AI and numbers later ones', () => {
    expect(buildCopyPath('表/价目表.xlsx', 'Codex', 1)).toBe('表/价目表（Codex）.xlsx')
    expect(buildCopyPath('价目表.xlsx', 'Codex', 2)).toBe('价目表（Codex 2）.xlsx')
  })

  it.each(['linux', 'darwin', 'win32'] as const)('shortens a long name on %s so the copy still fits, keeping the extension and whole characters', (platform) => {
    const size = (name: string) => platform === 'win32' ? name.length : Buffer.byteLength(name)
    const family = '👨‍👩‍👧'
    for (const [letter, ext] of [['a', '.html'], ['测', '.xlsx'], [family, '.tar.gz'], ['e\u0301', ''], ['a', `.${'b'.repeat(60)}`]]) {
      const name = letter.repeat(Math.floor((255 - ext.length) / size(letter))) + ext
      for (const index of [1, 2, 1000]) {
        const copy = buildCopyPath(`表/${name}`, 'Claude Code', index, platform)
        const file = copy.slice('表/'.length)
        expect(copy.startsWith('表/')).toBe(true)
        expect(size(file)).toBeLessThanOrEqual(255)
        const [kept, rest] = file.split('（')
        expect(kept.length).toBeGreaterThan(0)
        // 留下的正好是开头整几个字。
        const characters = Array.from(new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(name), ({ segment }) => segment)
        expect(characters.slice(0, Array.from(new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(kept)).length).join('')).toBe(kept)
        if (ext.length < 32) expect(rest.endsWith(ext === '.tar.gz' ? '.gz' : ext)).toBe(true)
      }
    }
    expect(size(buildCopyPath('a.txt', '很'.repeat(300), 1, platform))).toBeLessThanOrEqual(255)
  })

  it('derives a folder-safe title from the first clause', () => {
    expect(deriveGroupTitle('为花店制作官网，使用附件照片')).toBe('花店官网')
    expect(deriveGroupTitle('为花店做一个网页')).toBe('花店网页')
    expect(deriveGroupTitle('为什么天空是蓝的')).toBe('为什么天空是蓝的')
    expect(deriveGroupTitle('CON')).toBe('新建群聊')
    expect(deriveGroupTitle('../..')).toBe('新建群聊')
  })
})
