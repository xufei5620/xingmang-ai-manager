import fs from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildWhitelistedAdapterEvent, createStreamBuffers, readLiveCodexFileChanges } from '../events'
import { createNativeChatGuard } from '../guard'
import { readCodexTurn } from '../history/codex'
import { readChangePreview } from '../history/transcript'
import { createLiveFileChanges } from '../service-files'
import type { NativeChatActionCompletedEvent, NativeChatActionStartedEvent } from '../types'
import { createCodexNativeChatAdapter } from './adapter'
import { createTempWorkDir, writeFakeCodexCliScript } from './fake-codex-app-server.test-support'

const cleanups: (() => Promise<unknown> | void)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

function change(id: string, status: string | undefined, changes?: unknown[]) {
  return { type: 'fileChange', id, status, changes }
}

async function runFiles(home: 'user' | 'codex', items: (folder: string) => ReturnType<typeof change>[]) {
  const root = createTempWorkDir('xm-codex-files-')
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))
  const userHome = path.join(root, 'private-home')
  const codexHome = path.join(root, 'private-codex')
  const project = path.join(home === 'user' ? userHome : codexHome, 'data', 'workspace')
  fs.mkdirSync(project, { recursive: true })
  const script = writeFakeCodexCliScript(root, path.join(root, 'log.jsonl'), {
    approvalSequence: [{
      // The fixture sends arbitrary app-server notifications before a request.
      // This unrelated thread is always declined without a prompt.
      method: 'item/commandExecution/requestApproval', params: { threadId: 'other' },
      notificationsBefore: items(project).map(item => ({
        method: item.status === 'inProgress' ? 'item/started' : 'item/completed', params: { item },
      })),
    }],
  })
  const log = vi.fn()
  const adapter = createCodexNativeChatAdapter({
    userHome, isPackaged: true, closeGraceMs: 200, log,
    env: { PATH: process.env.PATH, CODEX_HOME: codexHome },
    resolveCommand: async () => ({ executable: process.execPath, argv: [script] }),
    resolveUpstream: async () => ({ baseUrl: 'https://api.example.com/v1', apiKey: 'fixture-secret' }),
    getSensitiveValues: () => ['fixture-secret'],
  })
  const guard = createNativeChatGuard(adapter, { userHome, codexHome, log, sensitiveValues: ['guard-secret'] })
  cleanups.push(() => guard.close())
  const actions: (NativeChatActionStartedEvent | NativeChatActionCompletedEvent)[] = []
  const done = new Promise<void>((resolve, reject) => {
    guard.subscribe(event => {
      if (event.type === 'action-started' || event.type === 'action-completed') actions.push(event)
      if (event.type === 'turn-completed') resolve()
      if (event.type === 'turn-failed' || event.type === 'disconnected') reject(new Error(event.type))
    })
  })
  const opened = await guard.openOrResumeSession({ projectFolder: project, permissionMode: 'ask' })
  if (!opened.ok) throw new Error(opened.error.code)
  const { nativeSessionId } = opened.data
  expect(await guard.sendMessage({ nativeSessionId, requestId: 'files', text: 'edit' })).toMatchObject({ ok: true })
  await done
  const live = createLiveFileChanges(project, 'files')
  for (const event of actions) live.accept(event)
  const files = live.finish()
  expect(JSON.stringify([actions, log.mock.calls, files])).not.toMatch(/private-home|private-codex|fixture-secret|guard-secret/)
  return { actions, files, project }
}

describe('Codex file changes through the adapter and guard', () => {
  it.each(['user', 'codex'] as const)('matches the project below the %s home without exposing the original paths', async home => {
    const { files, actions, project } = await runFiles(home, folder => [
      change('move', 'inProgress', [{
        path: path.join(folder, 'old.md'), kind: { type: 'update', move_path: path.join(folder, 'sub', 'new.md') },
        diff: '-before\n+after fixture-secret guard-secret\n',
      }]),
      change('move', 'completed'),
    ])
    expect(readLiveCodexFileChanges(actions[0]!)).toMatchObject([{
      path: path.join(project, 'sub', 'new.md'), previousPath: path.join(project, 'old.md'),
    }])
    expect(readLiveCodexFileChanges(structuredClone(actions[0]!))).toBeUndefined()
    expect(files?.items).toMatchObject([{
      relativePath: 'sub/new.md', previousRelativePath: 'old.md', kind: 'renamed', outsideProjectFolder: false,
    }])
    expect(readChangePreview(files!.items[0]!)?.diffText).toBe('-before\n+after [REDACTED] [REDACTED]')
  })

  it('uses only confirmed completed changes, including revised and completion-only lists', async () => {
    const { files } = await runFiles('user', folder => {
      const add = (name: string) => [{ path: path.join(folder, name), kind: { type: 'add' }, diff: 'new' }]
      return [
        change('failed', 'inProgress', add('failed.md')), change('failed', 'failed'),
        change('unknown', 'inProgress', add('unknown.md')), change('unknown', undefined),
        change('empty', 'inProgress', add('empty.md')), change('empty', 'completed', []),
        change('error', 'inProgress', add('error.md')), { ...change('error', 'completed'), error: { message: 'failed' } },
        change('revised', 'inProgress', add('draft.md')), change('revised', 'completed', add('result.md')),
        change('only', 'completed', add('only.md')),
        change('private', 'completed', add('guard-secret.md')),
      ]
    })
    expect(files?.items.map(file => file.relativePath)).toEqual(['result.md', 'only.md'])
  })

  it('retains both names in history and ignores unknown change kinds', () => {
    const folder = process.cwd()
    const { messages } = readCodexTurn({ id: 'past', status: 'completed', items: [
      change('move', 'completed', [
        { path: 'a.md', kind: { type: 'update', movePath: 'b.md' }, diff: '' },
        { path: 'ignored.md', kind: { type: 'unknown' } },
        { path: 'ambiguous.md', kind: { type: 'update', movePath: 'b.md', move_path: 'c.md' } },
      ]),
      change('failed', 'failed', [{ path: 'failed.md', kind: { type: 'add' } }]),
      { ...change('error', 'completed', [{ path: 'error.md', kind: { type: 'add' } }]), error: { message: 'failed' } },
    ] }, { projectFolders: [folder], userHomes: [] })
    expect(messages.at(-1)?.fileChanges?.items).toMatchObject([
      { relativePath: 'b.md', previousRelativePath: 'a.md', kind: 'renamed' },
    ])
  })

  it('leaves no result after adding, moving and deleting the same file, live and replayed', async () => {
    const items = (folder: string) => [
      change('new', 'completed', [{ path: path.join(folder, 'a.md'), kind: { type: 'add' }, diff: 'created' }]),
      change('move', 'completed', [{ path: 'a.md', kind: { type: 'update', move_path: path.join(folder, 'b.md') } }]),
      change('delete', 'completed', [{ path: 'b.md', kind: { type: 'delete' } }]),
    ]
    const { files, project, actions } = await runFiles('user', items)
    expect(actions.map(event => readLiveCodexFileChanges(event)?.[0]?.kind)).toEqual(['added', 'renamed', 'deleted'])
    expect(files).toBeUndefined()
    const { messages } = readCodexTurn({ id: 'past', status: 'completed', items: items(project) },
      { projectFolders: [project], userHomes: [] })
    expect(messages.some(message => message.fileChanges)).toBe(false)
  })

  it('never treats a partial list as complete or an outside path as a project file', async () => {
    const { files, actions } = await runFiles('user', folder => {
      const partial = Array.from({ length: 513 }, (_, i) => ({ path: String(i) + '.txt', kind: { type: 'add' } }))
      return [
        change('partial', 'inProgress', partial), change('partial', 'completed'),
        change('revised', 'inProgress', [{ path: 'draft.md', kind: { type: 'add' } }]), change('revised', 'completed', partial),
        change('outside', 'completed', [{ path: path.join(folder, '..', 'outside.md'), kind: { type: 'add' }, diff: 'private' }]),
      ]
    })
    expect(actions[0]?.detailsTruncated).toBe(true)
    expect(actions[3]?.detailsTruncated).toBe(true)
    expect(files).toMatchObject({
      complete: false, items: [{ relativePath: 'outside.md', outsideProjectFolder: true, diffAvailable: false }],
    })
  })

  it('never binds a secret-bearing filename to its redacted alias with random inputs', () => {
    const ctx = { userHome: process.cwd(), getSensitiveValues: () => ['private-marker'], logFailure: vi.fn() }
    const action: NativeChatActionCompletedEvent = {
      type: 'action-completed', nativeSessionId: 'session', turnId: 'turn', actionId: 'action',
      actionType: 'file_change', toolName: 'fileChange', status: 'completed',
    }
    fc.assert(fc.property(fc.string(), fc.boolean(), (prefix, reverse) => {
      const unsafe = prefix + 'private-marker.txt'
      const event = buildWhitelistedAdapterEvent(action, createStreamBuffers(), ctx, [{
        path: reverse ? 'safe.md' : unsafe, previousPath: reverse ? unsafe : 'safe.md', kind: 'renamed',
      }])
      if (event?.type !== 'action-completed') throw new Error('Expected file action')
      expect(readLiveCodexFileChanges(event)).toEqual([])
      expect(JSON.stringify(event)).not.toContain('private-marker')
    }))
  })
})
