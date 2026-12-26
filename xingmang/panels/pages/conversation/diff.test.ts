import { describe, expect, it } from 'vitest'
import { countDiffLines, parseDiff } from './diff'

describe('reading a unified diff', () => {
  it('numbers lines from the hunk header and separates hunks', () => {
    const rows = parseDiff('--- a/x\n+++ b/x\n@@ -41,2 +41,2 @@\n 一\n-二\n+贰\n@@ -90 +90 @@\n+九\n\\ No newline at end of file\n')
    expect(rows.map(({ kind, line, text }) => [kind, line, text])).toEqual([['context', 41, '一'], ['removed', 42, '二'], ['added', 42, '贰'], ['gap', null, ''], ['added', 90, '九']])
  })

  it('does not mistake changed lines for file headers', () => {
    expect(countDiffLines('@@ -1,2 +1,2 @@\n--- 旧的分隔线\n+++ 新的分隔线\n')).toEqual({ added: 1, removed: 1, isNewFile: false })
  })

  it('recognises a new file', () => {
    expect(countDiffLines('--- /dev/null\r\n+++ b/x\r\n@@ -0,0 +1 @@\r\n+一\r\n')).toEqual({ added: 1, removed: 0, isNewFile: true })
  })
})
