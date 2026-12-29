import path from 'node:path'
import fc from 'fast-check'
import { describe, expect, it, vi } from 'vitest'
import { collectChanges } from '../../../xingmang/panels/pages/conversation/work-panel'
import * as redaction from '../../redaction-patterns'
import { CHAT_FILE_CHANGE_SCAN_LIMITS } from '../../ui-bridge/core/chat-contract'
import {
  countDiffLines, countLines, createHistoryTurn, describeReplacement, mergeFileChange, readChangePreview, readHistoryChangeAction,
  type HistoryFileChangeInput,
} from './transcript'
import type { HistoryFileChangeItem } from './types'

const project = path.resolve('workspace')
const relocated = path.resolve('relocated')
const scope = { projectFolders: [project, relocated], userHomes: [] }

function collect(...inputs: HistoryFileChangeInput[]) {
  const changes = new Map<string, HistoryFileChangeItem>()
  for (const input of inputs) mergeFileChange(changes, input, scope)
  return [...changes.values()]
}

function edit(file: string): HistoryFileChangeInput {
  return { path: file, kind: 'modified', diff: '-old\n+new', linesRemoved: 1, linesAdded: 1 }
}

function move(previousPath: string, file: string): HistoryFileChangeInput {
  return { ...edit(file), previousPath, kind: 'renamed' }
}

describe('file history within one turn', () => {
  it('merges equivalent relative, absolute and relocated locations without a partial comparison', () => {
    const changes = new Map<string, HistoryFileChangeItem>()
    const first = mergeFileChange(changes, edit('./sub/a.txt'), scope)
    mergeFileChange(changes, edit(path.join(project, 'sub', 'a.txt')), scope)
    const last = mergeFileChange(changes, edit(path.join(relocated, 'sub', 'a.txt')), scope)
    expect([...changes.values()]).toMatchObject([{ relativePath: 'sub/a.txt', diffAvailable: false }])
    expect(first?.changeId).toBe(last?.changeId)
    expect(last).toBe([...changes.values()][0])
    expect(last).not.toHaveProperty('linesAdded')
    expect(last).not.toHaveProperty('linesRemoved')
    expect(readChangePreview(last!)).toBeUndefined()
  })

  it.runIf(process.platform === 'win32')('accepts only local verbatim paths and folds case for Windows identities', () => {
    const absolute = path.toNamespacedPath(path.join(project, 'sub', 'A.TXT'))
    expect(collect(edit('Sub\\a.txt'), edit(absolute))).toMatchObject([
      { relativePath: 'sub/A.TXT', outsideProjectFolder: false, diffAvailable: false },
    ])
    for (const input of [project.slice(2) + '\\a.txt', project.slice(0, 2) + 'a.txt', '\\\\?\\UNC\\share\\dir\\a.txt']) {
      expect(collect(edit(input))).toMatchObject([{ outsideProjectFolder: true, systemOpenable: false }])
    }
  })

  it.runIf(process.platform !== 'win32')('retains distinct case and refuses Windows paths on POSIX', () => {
    expect(collect(edit('A.txt'), edit('a.txt'))).toHaveLength(2)
    expect(collect(edit('D:\\folder\\a.txt'), edit('sub\\a.txt'))).toMatchObject([
      { outsideProjectFolder: true, systemOpenable: false }, { outsideProjectFolder: true, systemOpenable: false },
    ])
  })

  it('never grants an ambiguous path or merges an outside basename with a project entry', () => {
    const files = collect(edit('a.txt'), edit('../other/a.txt'), edit('../another/a.txt'))
    expect(files).toMatchObject([
      { relativePath: 'a.txt', outsideProjectFolder: false, systemOpenable: true },
      { relativePath: 'a.txt', outsideProjectFolder: true, systemOpenable: false },
      { relativePath: 'a.txt', outsideProjectFolder: true, systemOpenable: false },
    ])
    expect(JSON.stringify(files)).not.toContain('other')
    for (const file of [
      '~/a.txt', '[CODEX_HOME]/a.txt', '%USERPROFILE%/a.txt', '[REDACTED]/a.txt', 'dir/../a.txt',
      'a.txt:other.txt', 'NUL.txt', 'a.txt ', 'a.txt/', 'a.txt/.', 'a\u0000.txt', 'a\u202e.txt', 'file:///project/a.txt',
    ]) {
      const [item] = collect(edit(file))
      expect(item, file).toMatchObject({ outsideProjectFolder: true, systemOpenable: false, diffAvailable: false })
    }
  })

  it('keeps rejected paths separate from real files for random names', () => {
    fc.assert(fc.property(fc.stringMatching(/^[a-z]{1,12}$/), stem => {
      const file = 'note-' + stem + '.txt'
      const changes = collect(edit(file), edit('../outside/' + file), edit('[REDACTED]/' + file))
      expect(changes.map(item => item.systemOpenable)).toEqual([true, false, false])
    }))
  })

  it('moves an addition to its final name and drops it entirely after deletion', () => {
    const changes = new Map<string, HistoryFileChangeItem>()
    mergeFileChange(changes, { path: 'temp.md', kind: 'added', diff: 'draft' }, scope)
    mergeFileChange(changes, move(path.join(project, 'temp.md'), 'ready.md'), scope)
    expect([...changes.values()]).toMatchObject([{ relativePath: 'ready.md', kind: 'added', diffAvailable: false }])
    expect(mergeFileChange(changes, { path: './ready.md', kind: 'deleted' }, scope)).toBeUndefined()
    expect(changes.size).toBe(0)
  })

  it('shows all final paths in the sidebar after replaying moves and a new file at the old name', () => {
    const turn = createHistoryTurn('t', scope)
    const added = { path: 'a.md', kind: 'added', diff: 'new' } as const
    for (const [index, change] of [move('a.md', 'b.md'), added, move('b.md', 'c.md')].entries()) {
      const id = 'edit-' + index
      turn.step({ id, kind: 'edit-file', at: '', toolName: 'edit' })
      turn.settleStep(id, { status: 'completed', fileChanges: [change] })
    }
    const messages = structuredClone(turn.finish({ kind: 'completed' }))
    const files = messages.at(-1)?.fileChanges
    expect(files?.items).toMatchObject([
      { relativePath: 'a.md', kind: 'added' },
      { relativePath: 'c.md', kind: 'renamed', previousRelativePath: 'a.md' },
    ])
    expect(collectChanges(messages)).toEqual({ items: files?.items, complete: true })
  })

  it('retains the initial local path across moves, edits and deletion', () => {
    const chain = [edit('a.md'), move('./a.md', 'b.md'), move('b.md', 'c.md'), edit('c.md')]
    expect(collect(...chain)).toMatchObject([{
      relativePath: 'c.md', previousRelativePath: 'a.md', kind: 'renamed', diffAvailable: false,
    }])
    expect(collect(...chain, { path: 'c.md', kind: 'deleted' })).toMatchObject([{
      relativePath: 'c.md', previousRelativePath: 'a.md', kind: 'deleted', systemOpenable: false,
    }])
    const [movedIn] = collect(move('../outside/private.md', 'inside.md'))
    expect(movedIn).not.toHaveProperty('previousRelativePath')
    expect(movedIn.diffAvailable).toBe(false)
  })

  it('only credits completed edit steps and binds their original tool id to the retained object', () => {
    const turn = createHistoryTurn('t', scope)
    for (const kind of ['read-file', 'command', 'connector', 'edit-file'] as const) {
      turn.step({ id: 'id-' + kind, kind, at: '', toolName: kind })
      turn.settleStep('id-' + kind, { status: 'completed', fileChanges: [edit(kind + '.txt')] })
    }
    const files = turn.finish({ kind: 'completed' }).at(-1)?.fileChanges
    expect(files?.items).toMatchObject([{ relativePath: 'edit-file.txt' }])
    const item = files!.items[0]
    expect(readHistoryChangeAction(item)).toBe('id-edit-file')
    expect(readHistoryChangeAction(structuredClone(item))).toBeUndefined()
    expect(JSON.stringify(files)).not.toContain('id-edit-file')
  })

  it('uses the last native action id when the transcript step has a different id', () => {
    const turn = createHistoryTurn('t', scope)
    for (const id of ['first', 'last']) {
      turn.step({ id, kind: 'edit-file', at: '', toolName: 'edit' })
      turn.settleStep(id, { status: 'completed', fileActionId: 'native-' + id, fileChanges: [edit('a.md')] })
    }
    const files = turn.finish({ kind: 'completed' }).at(-1)?.fileChanges
    expect(readHistoryChangeAction(files!.items[0])).toBe('native-last')
    expect(JSON.stringify(files)).not.toContain('native-last')
  })

  it('cannot use a transcript step id as a substitute for a missing native action', () => {
    const turn = createHistoryTurn('t', scope)
    turn.step({ id: 'unverified', kind: 'edit-file', at: '', toolName: 'edit' })
    turn.settleStep('unverified', { status: 'completed', fileActionId: '', fileChanges: [edit('a.md')] })
    const files = turn.finish({ kind: 'completed' }).at(-1)?.fileChanges
    expect(readHistoryChangeAction(files!.items[0])).toBeUndefined()
  })
})

describe('safe file change previews', () => {
  it('counts the whole patch without treating changed separator lines as filenames', () => {
    const count = CHAT_FILE_CHANGE_SCAN_LIMITS.maxDiffPreviewLines * 3
    expect(countLines('a\r\nb\rc\n')).toBe(3)
    expect(countLines('\r\n'.repeat(count))).toBe(count)
    const separators = '--- old\n+++ new\n'
    const header = '--- a/x\r\n+++ b/x\r\n'
    expect(countDiffLines(header + '-a\n+b')).toEqual({ linesRemoved: 1, linesAdded: 1 })
    expect(countDiffLines(separators)).toEqual({ linesRemoved: 1, linesAdded: 1 })
    expect(countDiffLines(header + '@@ -1 +1 @@\n' + separators.repeat(count))).toEqual({ linesRemoved: count, linesAdded: count })
  })

  it('strips common lines without assigning made-up line numbers to fragments', () => {
    const diff = describeReplacement({ old_string: 'a\r\nb\r\nc\r\n', new_string: 'a\nB\nnew\nc\n' })
    expect(diff).toBe('-b\n+B\n+new')
    expect(countDiffLines(diff!)).toEqual({ linesRemoved: 1, linesAdded: 2 })
    expect(describeReplacement({ old_string: 'a\r\nb\r\n', new_string: 'a\nb\n' })).toBeUndefined()
    expect(describeReplacement({ old_string: 'a\nb', new_string: 'a\nb\n' })).toBeUndefined()
    expect(describeReplacement({ old_string: 'a\nc', new_string: 'a\nb\nc' })).toBe('+b')
    expect(describeReplacement({ old_string: 'a\nb\nc', new_string: 'a\nc' })).toBe('-b')
    expect(describeReplacement({ old_string: 'a', new_string: 'b', replace_all: true })).toBeUndefined()
    for (const patch of [diff!, '@@ -15,2 +21 @@\n-a\n-b\n+c']) {
      const [item] = collect({ ...edit('a.txt'), diff: patch })
      expect(readChangePreview(item)).toEqual({ diffText: patch, truncated: false })
    }
  })

  it('distinguishes binary files from documents that the system may open', () => {
    for (const extension of ['avi', 'mov', 'WAV', 'webm', 'heic', 'ico', 'bmp', 'odt', 'ods', 'pptx', '7z', 'dll', 'bin']) {
      expect(collect(edit('a.' + extension))).toMatchObject([{ isText: false, diffAvailable: false }])
    }
    expect(collect(edit('photo.png'), edit('run.cmd'), { ...edit('a.txt'), diff: 'a\0b' })).toMatchObject([
      { isText: false, systemOpenable: true }, { isText: true, systemOpenable: false }, { isText: false, diffAvailable: false },
    ])
  })

  it('bounds raw work before redaction and discards partial credentials at the cut', () => {
    const { maxDiffPreviewBytes, maxDiffPreviewLines } = CHAT_FILE_CHANGE_SCAN_LIMITS
    const redact = vi.spyOn(redaction, 'redactSecretPatterns')
    try {
      const diff = '+safe\n' + '+https://user:' + 'q'.repeat(maxDiffPreviewBytes * 5) + '@example.test'
      const [huge, many] = collect({ ...edit('a.txt'), diff }, { ...edit('b.txt'), diff: '+line\n'.repeat(maxDiffPreviewLines * 12) })
      expect(readChangePreview(huge)?.diffText).not.toContain('user:')
      expect(readChangePreview(huge)).toMatchObject({ truncated: true })
      expect(readChangePreview(many)?.diffText.split('\n')).toHaveLength(maxDiffPreviewLines)
      expect(readChangePreview(many)?.truncated).toBe(true)
      expect(redact.mock.calls.every(([text]) => text.length <= maxDiffPreviewBytes * 2 && text.split('\n').length <= maxDiffPreviewLines + 1)).toBe(true)
    } finally {
      redact.mockRestore()
    }
  })

  it('redacts multiline values when the end of the quoted field falls past the preview', () => {
    const { maxDiffPreviewLines } = CHAT_FILE_CHANGE_SCAN_LIMITS
    const diff = '+kept\n+"password": "hidden-first\n' + '+hidden-next\n'.repeat(maxDiffPreviewLines) + 'end"'
    const [item] = collect({ ...edit('a.txt'), diff })
    const preview = readChangePreview(item)
    expect(preview?.truncated).toBe(true)
    expect(preview?.diffText.startsWith('+kept')).toBe(true)
    expect(preview?.diffText.includes('hidden')).toBe(false)
  })

  it('does not strip away the markers needed to redact a multiline replacement', () => {
    const block = (body: string) => '-----BEGIN PRIVATE KEY-----\n' + body + '\n-----END PRIVATE KEY-----'
    const diff = describeReplacement({ old_string: block('fixture-before'), new_string: block('fixture-after') })
    const [item] = collect({ ...edit('a.txt'), diff })
    expect(readChangePreview(item)?.diffText ?? '').not.toContain('fixture-')
  })
})
