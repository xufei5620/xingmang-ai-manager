import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createDeepSeekTranscriptParser } from './deepseek'
import { readChangePreview, readHistoryChangeAction } from './transcript'

function replay(name: string, args: object, meta: object, result: object = {}) {
  const parser = createDeepSeekTranscriptParser({ projectFolders: [path.resolve('project')], userHomes: [] })
  parser.row({ type: 'turn/start', data: { turn: 1 } })
  parser.row({ type: 'tool/call', data: { callId: 'call', name, arguments: JSON.stringify(args) } })
  parser.row({ type: 'tool/result', data: { message: { toolCallId: 'call', isError: false }, meta, ...result } })
  parser.row({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
  const { messages } = parser.finish()
  return { activity: messages[0]?.activity, changes: messages.at(-1)?.fileChanges }
}

describe('DeepSeek recorded file changes', () => {
  const sessionId = 'session-11111111-2222-4333-8444-555555555555'

  function replayAction(id: string, seq: unknown, announce: boolean, duplicate = false) {
    const parser = createDeepSeekTranscriptParser({ projectFolders: [path.resolve('project')], userHomes: [] })
    parser.row({ type: 'session', version: 4, id })
    parser.row({ type: 'turn/start', seq: 4, data: { turn: 1 } })
    const tool = { name: 'write', arguments: JSON.stringify({ file_path: 'note.txt', content: 'one' }) }
    if (announce) {
      const content = [{ type: 'tool-call', id: 'call', ...tool }]
      parser.row({ type: 'assistant/message', seq: 5, data: { message: { content } } })
    }
    parser.row({ type: 'tool/call', seq, data: { callId: 'call', ...tool } })
    if (duplicate) parser.row({ type: 'tool/call', seq: 7, data: { callId: 'call', ...tool } })
    parser.row({ type: 'tool/result', seq: 8, data: { message: { toolCallId: 'call' }, meta: { operation: 'create', path: 'note.txt' } } })
    parser.row({ type: 'turn/end', seq: 9, data: { reason: { kind: 'completed' } } })
    const { messages } = parser.finish()
    return { messages, item: messages.at(-1)!.fileChanges!.items[0] }
  }

  it.each([true, false])('matches the live action by its tool/call sequence without changing the displayed step (announced: %s)', announce => {
    const { messages, item } = replayAction(sessionId, 6, announce)
    expect(readHistoryChangeAction(item)).toBe('dsh-modern:' + sessionId + ':event:6:tool')
    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({ messageId: 'turn-1:call', activity: { activityId: 'turn-1:call', fileNames: ['note.txt'] } })
    expect(readChangePreview(item)?.diffText).toBe('+one')
    expect(readHistoryChangeAction(structuredClone(item))).toBeUndefined()
    expect(JSON.stringify(messages)).not.toContain(sessionId)
  })

  it('never falls back to a model call id for a missing or invalid native action identity', () => {
    for (const seq of [undefined, '6', -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(readHistoryChangeAction(replayAction(sessionId, seq, true).item)).toBeUndefined()
    }
    expect(readHistoryChangeAction(replayAction('wrong-session', 6, false).item)).toBeUndefined()
  })

  it('keeps a recorded result visible without associating an ambiguous duplicate call', () => {
    const { item } = replayAction(sessionId, 6, true, true)
    expect(readChangePreview(item)?.diffText).toBe('+one')
    expect(readHistoryChangeAction(item)).toBeUndefined()
  })

  it('uses every committed fragment even when the operation names the first file', () => {
    const { changes } = replay('apply_patch', {}, {
      path: 'first.md',
      operation: 'create',
      diffs: [
        { path: 'first.md', oldText: null, newText: 'one\ntwo\n' },
        { path: 'other.md', oldText: 'before\r\n', newText: 'after\r\nmore\r\n' },
        { path: 'gone.md', oldText: 'first\nlast', newText: null },
      ],
    })
    expect(changes?.items).toMatchObject([
      { relativePath: 'first.md', kind: 'added', linesAdded: 2, linesRemoved: 0 },
      { relativePath: 'other.md', kind: 'modified', linesAdded: 2, linesRemoved: 1 },
      { relativePath: 'gone.md', kind: 'deleted', linesAdded: 0, linesRemoved: 2, diffAvailable: false },
    ])
    expect(changes?.items.map(readChangePreview)).toEqual([
      { diffText: '+one\n+two', truncated: false },
      { diffText: '-before\n+after\n+more', truncated: false },
      undefined,
    ])
    expect(JSON.stringify(changes)).not.toContain('before')
  })

  it('prefers recorded text over proposed edits and distinguishes empty files from absent files', () => {
    const { changes } = replay('edit', { old_string: 'proposal', new_string: 'ignored' }, {
      path: 'a.txt',
      diffs: [
        { path: 'a.txt', oldText: '', newText: 'inserted' },
        { path: 'b.txt', oldText: 'removed', newText: '' },
        { path: 'c.txt', oldText: 'same', newText: 'same' },
      ],
    })
    expect(changes?.items).toMatchObject([
      { relativePath: 'a.txt', kind: 'modified', linesAdded: 1, linesRemoved: 0 },
      { relativePath: 'b.txt', kind: 'modified', linesAdded: 0, linesRemoved: 1 },
    ])
    expect(changes?.items.map(item => readChangePreview(item)?.diffText)).toEqual(['+inserted', '-removed'])
  })

  it('keeps a separate explicit deletion without duplicating an absolute and relative name', () => {
    const meta = { path: path.resolve('project', 'gone.txt'), operation: 'delete' }
    const edit = { path: 'other.txt', oldText: 'before', newText: 'after' }
    const removed = { path: 'gone.txt', oldText: 'removed', newText: null }
    for (const diffs of [[edit], [removed, edit]]) {
      const { changes } = replay('apply_patch', {}, { ...meta, diffs })
      expect(changes?.items).toMatchObject([
        { relativePath: 'gone.txt', kind: 'deleted' },
        { relativePath: 'other.txt', kind: 'modified', diffAvailable: true },
      ])
    }
  })

  it('never offers just the last edit or a malformed fragment as a complete preview', () => {
    const { changes } = replay('apply_patch', {}, {
      diffs: [
        { path: 'note.txt', oldText: 'before', newText: 'middle' },
        { path: 'note.txt', oldText: 'middle', newText: 'after' },
        { path: 'bad.txt', oldText: {}, newText: null },
        { path: 'missing.txt', oldText: null, newText: null },
      ],
    })
    expect(changes?.items).toMatchObject([{ relativePath: 'note.txt', diffAvailable: false }])
    expect(changes?.items[0]).not.toHaveProperty('linesAdded')
  })

  it('withdraws a partial preview and its counts without hiding other confirmed changes', () => {
    const first = { path: 'note.txt', oldText: 'before', newText: 'middle' }
    const partial = { path: path.resolve('project', 'note.txt'), oldText: 'middle' }
    const other = { path: 'other.txt', oldText: 'one', newText: 'two' }
    for (const diffs of [[first, partial, other], [partial, first, other]]) {
      const { changes } = replay('apply_patch', {}, { diffs })
      expect(changes).toMatchObject({
        complete: false, totalCount: 2,
        items: [{ relativePath: 'note.txt', diffAvailable: false }, { relativePath: 'other.txt', diffAvailable: true }],
      })
      expect(changes!.items[0]).not.toHaveProperty('linesAdded')
      expect(changes!.items[0]).not.toHaveProperty('linesRemoved')
      expect(changes!.items.map(readChangePreview)).toEqual([undefined, { diffText: '-one\n+two', truncated: false }])
    }
    const { changes } = replay('apply_patch', {}, { diffs: [first, { ...partial, newText: 'after' }] })
    expect(changes).toMatchObject({ complete: true, items: [{ relativePath: 'note.txt', diffAvailable: false }] })
  })

  it('tracks a broken edit across steps but never across turns', () => {
    const parser = createDeepSeekTranscriptParser({ projectFolders: [path.resolve('project')], userHomes: [] })
    function patch(callId: string, fragment: object) {
      parser.row({ type: 'tool/call', data: { callId, name: 'apply_patch', arguments: '{}' } })
      parser.row({ type: 'tool/result', data: { message: { toolCallId: callId }, meta: { diffs: [fragment] } } })
    }
    parser.row({ type: 'turn/start', data: { turn: 1 } })
    patch('one', { path: 'note.txt', oldText: 'before', newText: 'middle' })
    patch('two', { path: './note.txt', oldText: 'middle' })
    parser.row({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    parser.row({ type: 'turn/start', data: { turn: 2 } })
    patch('three', { path: 'note.txt', oldText: 'later', newText: 'final' })
    parser.row({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    const files = parser.finish().messages.flatMap(message => message.fileChanges ?? [])
    expect(files).toMatchObject([
      { complete: false, items: [{ relativePath: 'note.txt', diffAvailable: false }] },
      { complete: true, items: [{ relativePath: 'note.txt', diffAvailable: true }] },
    ])
    expect(files.map(turn => readChangePreview(turn.items[0])?.diffText)).toEqual([undefined, '-later\n+final'])
  })

  it('cannot vouch for a preview when a damaged fragment is missing its filename', () => {
    const first = { path: 'note.txt', oldText: 'before', newText: 'middle' }
    for (const damaged of [null, { oldText: 'middle' }]) {
      const { changes } = replay('apply_patch', {}, { diffs: [first, damaged] })
      expect(changes).toMatchObject({ complete: false, items: [{ relativePath: 'note.txt', diffAvailable: false }] })
      expect(changes!.items.map(readChangePreview)).toEqual([undefined])
    }
  })

  it('counts a single legacy replacement but never copies its preview across files', () => {
    const args = { file_path: 'a.txt', old_string: 'old\nlines', new_string: 'new' }
    const { changes } = replay('edit', args, { diffs: [{ path: 'a.txt' }] })
    expect(changes?.items).toMatchObject([{ relativePath: 'a.txt', linesAdded: 1, linesRemoved: 2 }])
    expect(changes?.items.map(item => readChangePreview(item)?.diffText)).toEqual(['-old\n-lines\n+new'])
    const many = replay('edit', args, { path: 'a.txt', diffs: [{ path: 'a.txt' }, { path: 'b.txt' }] })
    expect(many.changes?.items).toMatchObject([
      { relativePath: 'a.txt', diffAvailable: false },
      { relativePath: 'b.txt', diffAvailable: false },
    ])
  })

  it('does not credit a result with a separate execution error or an invalid error flag', () => {
    const meta = { operation: 'create', path: 'note.txt' }
    const failed = replay('write', {}, meta, { error: { code: 'WRITE_FAILED' } })
    expect(failed.activity?.status).toBe('failed')
    expect(failed.changes).toBeUndefined()
    for (const isError of [true, 'false']) {
      expect(replay('write', {}, meta, { message: { toolCallId: 'call', isError } }).changes).toBeUndefined()
    }
  })

  it('does not credit a reader, connector or ambiguous editor operation with a write', () => {
    const meta = { diffs: [{ path: 'note.txt', oldText: 'a', newText: 'b' }] }
    for (const name of ['read', 'mcp__files__edit', 'unknown']) {
      expect(replay(name, {}, meta).changes).toBeUndefined()
    }
    for (const command of ['view', 'unknown', undefined]) {
      const result = replay('str_replace_editor', { command, path: 'note.txt' }, meta)
      expect(result.changes).toBeUndefined()
      if (command === 'view') expect(result.activity?.kind).toBe('read-file')
    }
    expect(replay('str_replace_editor', { command: 'str_replace' }, meta).changes?.totalCount).toBe(1)
  })
})
