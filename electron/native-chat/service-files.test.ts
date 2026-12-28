import fs from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CHAT_FILE_CHANGE_SCAN_LIMITS } from '../ui-bridge/core/chat-contract'
import { createClaudeTranscriptParser } from './history/claude'
import { readCodexTurn } from './history/codex'
import { createDeepSeekTranscriptParser } from './history/deepseek'
import { readChangePreview } from './history/transcript'
import type { NativeChatHistory } from './service-rooms'
import { take } from './service-scope'
import { account, cleanUpServices, fixture } from './service.test-support'

afterEach(cleanUpServices)

function fileHost() {
  return {
    openFolder: vi.fn(async (_: string) => {}),
    openFile: vi.fn(async (_: string) => {}),
    revealFile: vi.fn(async (_: string) => {}),
  }
}

async function reopened() {
  const host = fileHost()
  const f = fixture()
  const conversationId = await f.create()
  await f.store.update(account, draft => { draft.conversations[0].nativeSessionId = 'historical' })
  const { projectPath, projectFolder } = (await f.store.read(account)).conversations[0]
  const target = path.join(projectPath, '文 档.txt')
  fs.writeFileSync(target, 'newer than the answer')
  const history: NativeChatHistory = async () => {
    const { messages } = readCodexTurn({
      id: 'past', status: 'completed', items: [
        { type: 'fileChange', id: 'change', status: 'completed', changes: [
          { path: target, kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-before\n+after\n' },
          { path: 'build.cmd', kind: { type: 'add' } },
          { path: 'removed.txt', kind: { type: 'delete' } },
          { path: path.join(f.root, 'outside.txt'), kind: { type: 'add' }, diff: 'outside' },
          { path: 'sub/note.md', kind: { type: 'update' } },
          { path: 'photo.png', kind: { type: 'add' } },
        ] },
        { type: 'agentMessage', id: 'done', text: '完成' },
      ],
    }, { projectFolders: [projectPath], userHomes: [] })
    return { ok: true, data: { messages, hasEarlier: false, nextBeforeMessageId: null, incomplete: false, title: null, modelId: null, updatedAt: null } }
  }
  const chat = f.build({ ...host, history })
  const detail = take(await chat.getConversation({ conversationId }))
  const items = detail.messages.at(-1)!.fileChanges!.items
  const refs = items.map(({ changeId }) => ({ conversationId, changeId }))
  return { host, chat, f, refs, items, detail, target, projectPath, folderId: projectFolder.folderId }
}

describe('files changed by a home conversation', () => {
  it('gets the original edit from the history only on request, without reading back newer file contents', async () => {
    const { chat, refs, detail, items } = await reopened()
    expect(JSON.stringify(detail)).not.toContain('-before')
    expect(await chat.getFileChangeDiff(refs[0])).toMatchObject({
      ok: true, data: { ...refs[0], relativePath: '文 档.txt', diffText: '@@ -1 +1 @@\n-before\n+after', truncated: false },
    })
    expect(items[0].diffAvailable).toBe(true)
    expect(items[3].diffAvailable).toBe(false)
    expect(await chat.getFileChangeDiff(refs[4])).toMatchObject({ error: { code: 'FILE_CHANGE_DIFF_UNAVAILABLE' } })
    expect(await chat.getFileChangeDiff(refs[5])).toMatchObject({ error: { code: 'FILE_CHANGE_NOT_TEXT' } })
  })

  it('opens allowed documents, reveals programs and opens the bound default directory by id', async () => {
    const { chat, host, target, projectPath, refs, folderId } = await reopened()
    const script = path.join(projectPath, 'build.cmd')
    fs.writeFileSync(script, '')
    expect(take(await chat.openFileChangeInSystemApp(refs[0]))).toEqual({ ...refs[0], action: 'opened-in-system-app' })
    expect(take(await chat.openFileChangeInSystemApp(refs[1]))).toMatchObject({ ...refs[1], action: 'revealed-in-folder' })
    expect(take(await chat.revealFileChangeInFolder(refs[0]))).toEqual({ ...refs[0], revealed: true })
    expect(take(await chat.openProjectFolder({ folderId }))).toEqual({ opened: true })
    expect(host.openFile.mock.calls).toEqual([[target]])
    expect(host.revealFile.mock.calls).toEqual([[script], [target]])
    expect(host.openFolder.mock.calls).toEqual([[projectPath]])
  })

  it('opens a chosen folder after it has been bound and checks that it is still the same directory', async () => {
    const host = fileHost()
    const f = fixture()
    const project = path.join(f.root, 'chosen')
    fs.mkdirSync(project)
    const chat = f.build({ ...host, chooseFolder: async () => project })
    const { folderId } = take(await chat.selectProjectFolder()).folder!
    take(await chat.createConversation({ providerId: 'codex', permissionMode: 'ask', projectFolderId: folderId }))
    expect(await chat.openProjectFolder({ folderId })).toEqual({ ok: true, data: { opened: true } })
    fs.renameSync(project, project + '-moved')
    fs.mkdirSync(project)
    expect(await chat.openProjectFolder({ folderId })).toMatchObject({ ok: false, error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    expect(host.openFolder.mock.calls).toEqual([[project]])
  })

  it('rejects a supplied path, unknown change, outside name, deleted record and switched account', async () => {
    const { chat, host, f, refs, projectPath, target } = await reopened()
    fs.writeFileSync(path.join(projectPath, 'outside.txt'), 'other')
    fs.writeFileSync(path.join(projectPath, 'removed.txt'), 'replacement')
    const untrusted = { ...refs[0], path: target }
    expect(await chat.openFileChangeInSystemApp(untrusted)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    expect(await chat.revealFileChangeInFolder({ ...refs[0], changeId: 'unknown' })).toMatchObject({ error: { code: 'FILE_CHANGE_NOT_FOUND' } })
    expect(await chat.openFileChangeInSystemApp(refs[2])).toMatchObject({ error: { code: 'FILE_CHANGE_DELETED' } })
    expect(await chat.revealFileChangeInFolder(refs[3])).toMatchObject({ ok: false })
    await f.switchTo({ ...account, userId: account.userId + 1, sessionRevision: account.sessionRevision + 1 })
    expect(await chat.getFileChangeDiff(refs[0])).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    await chat.accountSwitched()
    expect(await chat.openFileChangeInSystemApp(refs[0])).toMatchObject({ error: { code: 'CONVERSATION_NOT_FOUND' } })
    expect(host.openFile).not.toHaveBeenCalled()
    expect(host.revealFile).not.toHaveBeenCalled()
  })

  it('reports a missing or moved file and never returns the original system error', async () => {
    const { chat, host, target, refs } = await reopened()
    host.openFile.mockRejectedValueOnce(new Error(target))
    const result = await chat.openFileChangeInSystemApp(refs[0])
    expect(result).toMatchObject({ ok: false, error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(JSON.stringify(result)).not.toContain(target)
    fs.renameSync(target, target + '.moved')
    expect(await chat.openFileChangeInSystemApp(refs[0])).toMatchObject({ error: { code: 'FILE_CHANGE_NOT_FOUND', customerMessage: expect.stringMatching(/移动|移走/) } })
    expect(await chat.revealFileChangeInFolder(refs[0])).toMatchObject({ error: { code: 'FILE_CHANGE_NOT_FOUND' } })
    expect(host.openFile).toHaveBeenCalledTimes(1)
    expect(host.revealFile).not.toHaveBeenCalled()
  })

  it('does not recreate a missing workspace just to show it after a restart', async () => {
    const { chat, host, projectPath, folderId } = await reopened()
    fs.renameSync(projectPath, projectPath + '-moved')
    expect(await chat.openProjectFolder({ folderId })).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    expect(fs.existsSync(projectPath)).toBe(false)
    expect(host.openFolder).not.toHaveBeenCalled()
  })

  it('refuses to open or select a file replaced by a hard link after listing it', async () => {
    const { chat, host, target, refs } = await reopened()
    fs.linkSync(target, target + '.linked')
    expect(await chat.openFileChangeInSystemApp(refs[0])).toMatchObject({ error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(await chat.revealFileChangeInFolder(refs[0])).toMatchObject({ ok: false })
    expect(host.openFile).not.toHaveBeenCalled()
    expect(host.revealFile).not.toHaveBeenCalled()
  })

  it('checks every directory again when a change is clicked', async () => {
    const { chat, host, f, refs, projectPath } = await reopened()
    const outside = path.join(f.root, 'elsewhere')
    fs.mkdirSync(outside)
    fs.writeFileSync(path.join(outside, 'note.md'), '')
    fs.symlinkSync(outside, path.join(projectPath, 'sub'), 'junction')
    expect(await chat.openFileChangeInSystemApp(refs[4])).toMatchObject({ error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(await chat.revealFileChangeInFolder(refs[4])).toMatchObject({ ok: false })
    expect(host.openFile).not.toHaveBeenCalled()
    expect(host.revealFile).not.toHaveBeenCalled()
  })

  it('does not launch when the account changes while looking up a listed file', async () => {
    const { chat, host, f, refs } = await reopened()
    const read = f.store.read.bind(f.store)
    vi.spyOn(f.store, 'read').mockImplementationOnce(async lease => {
      const index = await read(lease)
      await f.switchTo({ ...account, siteId: 'api' })
      return index
    })
    expect(await chat.openFileChangeInSystemApp(refs[0])).toMatchObject({ error: { code: 'ACCOUNT_SWITCHED' } })
    expect(host.openFile).not.toHaveBeenCalled()
  })

  it('never uses a caller-supplied location or a change id from a different conversation', async () => {
    const { chat, host, refs } = await reopened()
    const { conversationId } = take(await chat.createConversation({ providerId: 'codex', permissionMode: 'ask' }))
    expect(await chat.openFileChangeInSystemApp({ ...refs[0], conversationId })).toMatchObject({ error: { code: 'FILE_CHANGE_NOT_FOUND' } })
    await fc.assert(fc.asyncProperty(fc.string(), async location => {
      const input = { ...refs[0], relativePath: location }
      expect(await chat.revealFileChangeInFolder(input)).toMatchObject({ error: { code: 'INVALID_INPUT' } })
    }))
    expect(host.openFile).not.toHaveBeenCalled()
    expect(host.revealFile).not.toHaveBeenCalled()
  })

  it.each(['codex', 'claude', 'dsh'] as const)('lists only completed changes from %s and can expand them before restarting', async provider => {
    const host = fileHost()
    const name = 'note.txt'
    const action = provider === 'codex'
      ? { actionType: 'file_change', toolName: 'fileChange', arguments: { changes: [{ path: name, kind: { type: 'update' }, diff: '-old\n+new\n' }] } }
      : { actionType: 'tool', toolName: provider === 'claude' ? 'Edit' : 'edit', arguments: { file_path: name, old_string: 'old', new_string: 'new' } }
    const f = fixture({ defaultScript: { actions: [
      { actionId: 'a', title: 'edit', ...action },
      { actionId: 'b', title: 'other', actionType: 'tool', toolName: 'Write', arguments: { file_path: 'no.txt' }, status: 'failed' },
    ] } }, host)
    const conversationId = await f.create(provider)
    const { projectPath } = (await f.store.read(account)).conversations[0]
    const file = path.join(projectPath, name)
    fs.writeFileSync(file, 'new')
    take(await f.send(conversationId))
    await f.idle()
    const done = f.events.find(event => event.type === 'turn-completed')
    const changes = (await f.read(conversationId)).messages.find(message => message.fileChanges)?.fileChanges
    expect(changes?.items).toEqual([expect.objectContaining({ relativePath: name, diffAvailable: true })])
    expect(done?.message.fileChanges).toEqual(changes)
    const ref = { conversationId, changeId: changes!.items[0].changeId }
    expect(take(await f.chat.getFileChangeDiff(ref)).diffText).toBe('-old\n+new')
    take(await f.chat.openFileChangeInSystemApp(ref))
    expect(host.openFile.mock.calls).toEqual([[file]])
  })
})

describe('change previews retained only in the main process', () => {
  const paths = { projectFolders: [path.resolve('project')], userHomes: [] }

  it('uses the saved hunks for Claude and the recorded creation for DeepSeek', () => {
    const claude = createClaudeTranscriptParser(() => paths)
    claude.row({ type: 'user', message: { content: '改' } })
    claude.row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c', name: 'Edit', input: { file_path: 'note.md' } }] } })
    claude.row({
      type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c' }] },
      toolUseResult: { filePath: 'note.md', structuredPatch: [{ oldStart: 9, newStart: 9, lines: ['-之前', '+后来'] }] },
    })
    claude.row({ type: 'assistant', message: { content: '好了' } })
    const edit = claude.finish().messages.at(-1)!.fileChanges!.items[0]
    expect(readChangePreview(edit)).toEqual({ diffText: '@@ -9 +9 @@\n-之前\n+后来', truncated: false })
    expect(readChangePreview(structuredClone(edit))).toBeUndefined()
    const deepseek = createDeepSeekTranscriptParser(paths)
    deepseek.row({ type: 'turn/start', data: { turn: 1 } })
    deepseek.row({ type: 'tool/call', data: { callId: 'c', name: 'write', arguments: { file_path: 'new.md', content: '一\n二\n' } } })
    deepseek.row({ type: 'tool/result', data: { message: { toolCallId: 'c' }, meta: { operation: 'create', path: 'new.md' } } })
    deepseek.row({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    const added = deepseek.finish().messages.at(-1)!.fileChanges!.items[0]
    expect(readChangePreview(added)).toEqual({ diffText: '+一\n+二', truncated: false })
  })

  it('keeps different change ids when a temporary file was removed and never presents only the last edit', () => {
    const { messages } = readCodexTurn({
      id: 'past', status: 'completed', items: [
        { type: 'fileChange', id: 'edit', status: 'completed', changes: [
          { path: 'temp', kind: { type: 'add' }, diff: 'one' },
          { path: 'keep.txt', kind: { type: 'add' }, diff: 'two' },
          { path: 'temp', kind: { type: 'delete' } },
          { path: 'more.txt', kind: { type: 'add' }, diff: 'three' },
          { path: 'keep.txt', kind: { type: 'update' }, diff: '-two\n+four' },
        ] },
      ],
    }, paths)
    const items = messages.at(-1)!.fileChanges!.items
    expect(items.map(item => item.relativePath)).toEqual(['keep.txt', 'more.txt'])
    expect(items[0].changeId).not.toBe(items[1].changeId)
    expect(items[0].diffAvailable).toBe(false)
    expect(readChangePreview(items[1])?.diffText).toBe('+three')
  })

  it('bounds the redacted preview by lines and UTF-8 bytes without returning paths', () => {
    const { maxDiffPreviewLines, maxDiffPreviewBytes } = CHAT_FILE_CHANGE_SCAN_LIMITS
    const { messages } = readCodexTurn({
      id: 'past', status: 'completed', items: [
        { type: 'fileChange', id: 'edit', status: 'completed', changes: [
          { path: 'a.txt', kind: { type: 'add' }, diff: path.join(paths.projectFolders[0], 'file') + '\n' + 'line\n'.repeat(maxDiffPreviewLines) },
          { path: 'b.txt', kind: { type: 'update' }, diff: '+中文'.repeat(maxDiffPreviewBytes / 4) },
        ] },
      ],
    }, paths)
    const [a, b] = messages.at(-1)!.fileChanges!.items.map(readChangePreview)
    expect(a?.truncated).toBe(true)
    expect(a?.diffText.startsWith('+file\n')).toBe(true)
    expect(a?.diffText.split('\n')).toHaveLength(maxDiffPreviewLines)
    expect(b?.truncated).toBe(true)
    expect(b!.diffText).not.toContain('\ufffd')
    expect(Buffer.byteLength(b!.diffText)).toBeLessThanOrEqual(maxDiffPreviewBytes)
  })
})
