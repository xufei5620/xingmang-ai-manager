import { describe, expect, it } from 'vitest'
import { countDiffLines, parseDiff } from './diff'

describe('reading a unified diff', () => {
  it('numbers lines from the hunk header and separates hunks', () => {
    const rows = parseDiff('--- a/x\n+++ b/x\n@@ -41,2 +41,2 @@\n 一\n-二\n+贰\n@@ -90 +90 @@\n+九\n\\ No newline at end of file\n')
    expect(rows.map(({ kind, line, text }) => [kind, line, text])).toEqual([['context', 41, '一'], ['removed', 42, '二'], ['added', 42, '贰'], ['gap', null, ''], ['added', 90, '九']])
  })

  it('does not invent positions for replacements without hunk headers', () => {
    expect(parseDiff('-旧值\r\n+新值\r\n 保留').map(({ line }) => line)).toEqual([null, null, null])
    expect(parseDiff('--- 分隔线\n+++ 分隔线').map(({ text }) => text)).toEqual(['-- 分隔线', '++ 分隔线'])
  })

  it('numbers a new file from one and honours separate old and new offsets', () => {
    expect(parseDiff('+第一行\n+第二行', true).map(({ line }) => line)).toEqual([1, 2])
    expect(parseDiff('@@ -120,2 +135,2 @@ title\n 前一行\n-旧\n+新').map(({ line }) => line)).toEqual([135, 121, 136])
  })

  it('does not count a recognizable file header as an edit when the hunk header is missing', () => {
    expect(parseDiff('--- /dev/null\r\n+++ b/x\r\n+第一行\r\n', true)).toEqual([{ kind: 'added', line: 1, text: '第一行' }])
    expect(parseDiff('--- a/x\n+++ b/x\n-前\n+后').map(({ line }) => line)).toEqual([null, null])
  })

  it('does not label a changed line with a zero or an unrepresentable offset', () => {
    expect(parseDiff('@@ -0 +9007199254740992 @@\n-前\n+后').map(({ line }) => line)).toEqual([null, null])
  })

  it('does not mistake changed lines for file headers', () => {
    expect(countDiffLines('@@ -1,2 +1,2 @@\n--- 旧的分隔线\n+++ 新的分隔线\n')).toEqual({ added: 1, removed: 1, isNewFile: false })
  })

  it('recognises a new file', () => {
    expect(countDiffLines('--- /dev/null\r\n+++ b/x\r\n@@ -0,0 +1 @@\r\n+一\r\n')).toEqual({ added: 1, removed: 0, isNewFile: true })
  })
})
