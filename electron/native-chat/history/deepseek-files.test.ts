import path from 'node:path'
import zlib from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { collectChanges } from '../../../xingmang/panels/pages/conversation/work-panel'
import { createDeepSeekTranscriptParser } from './deepseek'
import { forEachJsonLine } from './history-files'
import { readChangePreview, readHistoryChangeAction } from './transcript'
import { decompressZstdFrames } from './zstd-frames'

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

  describe('incomplete follow-up edits', () => {
    const scope = { projectFolders: [path.resolve('project')], userHomes: [] }
    const end = { type: 'turn/end', data: { reason: { kind: 'completed' } } }
    const initial = [
      { type: 'turn/start', data: { turn: 1 } },
      { type: 'tool/call', data: { callId: 'first', name: 'apply_patch', arguments: {} } },
      { type: 'tool/result', data: { message: { toolCallId: 'first' }, meta: { diffs: [
        { path: 'note.txt', oldText: 'before', newText: 'middle' },
        { path: 'other.txt', oldText: 'one', newText: 'two' },
      ] } } },
    ]
    const second = { type: 'tool/call', data: { callId: 'second', name: 'edit', arguments: {
      file_path: './note.txt', old_string: 'middle', new_string: 'proposed',
    } } }
    const message = { toolCallId: 'second', isError: false }
    const target = path.resolve('project', 'note.txt')

    function replayRows(rows: readonly unknown[]) {
      const parser = createDeepSeekTranscriptParser(scope)
      for (const row of rows) parser.row(row)
      return parser.finish().messages
    }

    it.each([
      { label: 'missing diffs', tail: [{ type: 'tool/result', data: { message, meta: { path: target } } }] },
      { label: 'empty diffs', tail: [{ type: 'tool/result', data: { message, meta: { path: target, diffs: [] } } }] },
      { label: 'missing metadata', tail: [{ type: 'tool/result', data: { message } }] },
      { label: 'missing result', tail: [] },
    ])('withdraws the intermediate preview only for the affected file with $label', ({ tail }) => {
      const messages = replayRows([...initial, second, ...tail, end])
      const files = messages.at(-1)!.fileChanges!
      expect(files).toMatchObject({
        complete: false, totalCount: 2,
        items: [{ relativePath: 'note.txt', diffAvailable: false }, { relativePath: 'other.txt', diffAvailable: true }],
      })
      expect(files.items[0]).not.toHaveProperty('linesAdded')
      expect(files.items[0]).not.toHaveProperty('linesRemoved')
      expect(files.items.map(readChangePreview)).toEqual([undefined, { diffText: '-one\n+two', truncated: false }])
      expect(collectChanges(structuredClone(messages))).toEqual({ complete: false, items: files.items })
    })

    it('withdraws the intermediate preview when the last result frame is torn', async () => {
      const result = { type: 'tool/result', data: { message, meta: { diffs: [{ path: 'note.txt', oldText: 'middle', newText: 'after' }] } } }
      const frames = [...initial, second, result].map(row => zlib.zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n')))
      const record = await decompressZstdFrames(Buffer.concat(frames).subarray(0, -4), 64 * 1024)
      expect(record.truncated).toBe(true)
      const parser = createDeepSeekTranscriptParser(scope)
      await forEachJsonLine(record.content, { maximumLineBytes: 4096 }, parser.row)
      const files = parser.finish().messages.at(-1)!.fileChanges!
      expect(files).toMatchObject({ complete: false, items: [{ diffAvailable: false }, { diffAvailable: true }] })
      expect(files.items.map(readChangePreview)).toEqual([undefined, { diffText: '-one\n+two', truncated: false }])
    })

    const nextTurn = { type: 'turn/start', data: { turn: 2 } }
    const patch = (files: string[]) => ({
      type: 'tool/call', data: { callId: 'second', name: 'apply_patch', arguments: {
        input: ['*** Begin Patch', ...files.map(file => '*** Update File: ' + file + '\n@@\n-middle\n+final'), '*** End Patch'].join('\n'),
      } },
    })

    it.each(['note.txt', 'appendix.txt'])('checks every patch target independently of the primary path %s', primary => {
      const call = patch(['./note.txt', 'appendix.txt'])
      const appendix = { path: 'appendix.txt', oldText: 'middle', newText: 'final' }
      const result = { type: 'tool/result', data: { message, meta: { path: primary, diffs: [appendix] } } }
      for (const split of [false, true]) {
        const messages = replayRows([...initial, ...(split ? [end, nextTurn] : []), call, result, end])
        const last = messages.at(-1)!.fileChanges!
        expect(last.complete).toBe(false)
        expect(readChangePreview(last.items.find(item => item.relativePath === 'appendix.txt')!)?.diffText).toBe('-middle\n+final')
        const panel = collectChanges(structuredClone(messages))
        expect(panel.complete).toBe(false)
        const note = panel.items.find(item => item.relativePath === 'note.txt')!
        expect(note.diffAvailable).toBe(false)
        expect(note).not.toHaveProperty('linesAdded')
        expect(note).not.toHaveProperty('linesRemoved')
        expect(panel.items.filter(item => item.diffAvailable).map(item => item.relativePath).sort()).toEqual(['appendix.txt', 'other.txt'])
        const original = messages.find(row => row.fileChanges)!.fileChanges!.items[0]
        expect(readChangePreview(original)?.diffText).toBe(split ? '-before\n+middle' : undefined)
      }
      const full = { ...result, data: { message, meta: { path: primary, diffs: [appendix, { ...appendix, path: target }] } } }
      const restored = replayRows([...initial, end, nextTurn, call, full, end]).at(-1)!.fileChanges!
      expect(restored.complete).toBe(true)
      expect(restored.items.map(item => readChangePreview(item)?.diffText)).toEqual(['-middle\n+final', '-middle\n+final'])
    })

    it.each([
      { label: 'a blank path', meta: { path: '   ', diffs: [] } },
      { label: 'an unnamed fragment', meta: { path: target, diffs: [{ oldText: 'middle' }] } },
      { label: 'a primary file missing from the result', meta: { path: target, diffs: [{ path: 'new.txt', oldText: 'a', newText: 'b' }] } },
    ])('uses the known target to retire old comparisons for $label', ({ meta }) => {
      for (const split of [false, true]) {
        const rows = [...initial, ...(split ? [end, nextTurn] : []), second, { type: 'tool/result', data: { message, meta } }, end]
        const panel = collectChanges(structuredClone(replayRows(rows)))
        expect(panel.complete).toBe(false)
        expect(panel.items.find(item => item.relativePath === 'note.txt')?.diffAvailable).toBe(false)
        expect(panel.items.find(item => item.relativePath === 'other.txt')?.diffAvailable).toBe(true)
      }
    })

    it('checks the actual tool call when the earlier announcement did not list the targets', () => {
      const part = { type: 'tool-call', id: 'second', name: 'apply_patch', arguments: {} }
      const announcement = { type: 'assistant/message', data: { message: { content: [part] } } }
      const meta = { path: 'appendix.txt', diffs: [{ path: 'appendix.txt', oldText: 'middle', newText: 'final' }] }
      const call = patch(['note.txt', 'appendix.txt'])
      const messages = replayRows([...initial, end, nextTurn, announcement, call, { type: 'tool/result', data: { message, meta } }, end])
      const panel = collectChanges(structuredClone(messages))
      expect(panel.complete).toBe(false)
      expect(panel.items.map(item => item.diffAvailable)).toEqual([true, false, true])
    })

    it('uses the patch targets after a torn result without changing the earlier transcript', async () => {
      const result = { type: 'tool/result', data: { message, meta: { diffs: [{ path: target, oldText: 'middle', newText: 'final' }] } } }
      const frames = [...initial, end, nextTurn, patch(['note.txt']), result]
        .map(row => zlib.zstdCompressSync(Buffer.from(JSON.stringify(row) + '\n')))
      const record = await decompressZstdFrames(Buffer.concat(frames).subarray(0, -4), 64 * 1024)
      expect(record.truncated).toBe(true)
      const parser = createDeepSeekTranscriptParser(scope)
      await forEachJsonLine(record.content, { maximumLineBytes: 4096 }, parser.row)
      const { messages } = parser.finish()
      expect(messages.at(-1)?.fileChanges).toMatchObject({ complete: false, items: [] })
      const old = messages.find(row => row.fileChanges)!.fileChanges!
      expect(readChangePreview(old.items[0])?.diffText).toBe('-before\n+middle')
      expect(collectChanges(structuredClone(messages)).items.map(item => item.diffAvailable)).toEqual([false, true])
    })

    it('withdraws earlier sidebar comparisons if no file can be identified at all', () => {
      const unknown = { type: 'tool/call', data: { callId: 'second', name: 'apply_patch', arguments: {} } }
      const messages = replayRows([...initial, end, nextTurn, unknown, end])
      expect(collectChanges(structuredClone(messages))).toMatchObject({
        complete: false, items: [{ relativePath: 'note.txt', diffAvailable: false }, { relativePath: 'other.txt', diffAvailable: false }],
      })
      expect(messages.find(row => row.fileChanges)!.fileChanges!.items.every(item => readChangePreview(item))).toBe(true)
    })

    it('leaves a confirmed preview intact after a failed or rejected edit', () => {
      for (const tail of [
        [{ type: 'tool/result', data: { message: { ...message, isError: true } } }],
        [{ type: 'tool/result', data: { message, error: { code: 'WRITE_FAILED' } } }],
        [{ type: 'approval/asked', data: { id: 'ask', callId: 'second' } }, { type: 'approval/decided', data: { id: 'ask', outcome: 'rejected' } }],
      ]) {
        const files = replayRows([...initial, second, ...tail, end]).at(-1)!.fileChanges!
        expect(files.complete).toBe(true)
        expect(readChangePreview(files.items[0])?.diffText).toBe('-before\n+middle')
      }
    })

    it('reports a last turn with only a partial result without inventing a confirmed file', () => {
      const partial = { type: 'tool/result', data: { message, meta: { diffs: [{ path: target, oldText: 'middle' }] } } }
      const last = [{ type: 'turn/start', data: { turn: 2 } }, second, partial, end]
      const messages = replayRows([...initial, end, ...last])
      expect(messages.at(-1)?.fileChanges).toMatchObject({ turnId: 'turn-2', complete: false, totalCount: 0, items: [] })
      const changes = collectChanges(structuredClone(messages))
      expect(changes.complete).toBe(false)
      expect(changes.items.find(item => item.relativePath === 'note.txt')).toMatchObject({ diffAvailable: false })
      expect(changes.items.find(item => item.relativePath === 'other.txt')?.diffAvailable).toBe(true)
      const old = messages.find(message => message.turnId === 'turn-1' && message.fileChanges)!.fileChanges!
      expect(readChangePreview(old.items[0])?.diffText).toBe('-before\n+middle')
      expect(collectChanges(structuredClone(replayRows(last)))).toEqual({ complete: false, items: [] })
    })

    it('matches earlier edits by project location without changing their native action or exposing a path', () => {
      const first = { ...initial[1], seq: 12 }
      const start = [{ type: 'session', version: 4, id: sessionId }, initial[0], first, initial[2], end]
      const location = process.platform === 'win32' ? target.toUpperCase() : target
      const partial = { type: 'tool/result', data: { message, meta: { path: location } } }
      const messages = replayRows([...start, { type: 'turn/start', data: { turn: 2 } }, second, partial, end])
      const files = messages.find(message => message.fileChanges)!.fileChanges!
      expect(files.items[0]).toMatchObject({ hasLaterUnconfirmedEdit: true, diffAvailable: true })
      expect(readHistoryChangeAction(files.items[0])).toBe('dsh-modern:' + sessionId + ':event:12:tool')
      expect(readChangePreview(files.items[0])?.diffText).toBe('-before\n+middle')
      expect(files.items[1]).not.toHaveProperty('hasLaterUnconfirmedEdit')
      expect(JSON.stringify(messages)).not.toContain(JSON.stringify(location).slice(1, -1))
      const outside = { type: 'tool/result', data: { message, meta: { path: '../elsewhere/note.txt' } } }
      const isolated = replayRows([...start, { type: 'turn/start', data: { turn: 2 } }, second, outside, end])
      expect(collectChanges(isolated).items[0].diffAvailable).toBe(true)
    })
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
