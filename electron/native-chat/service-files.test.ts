import fs from 'node:fs'
import path from 'node:path'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as safeLocal from '../safe-local-data'
import { CHAT_FILE_CHANGE_SCAN_LIMITS } from '../ui-bridge/core/chat-contract'
import { createClaudeTranscriptParser } from './history/claude'
import { readCodexTurn } from './history/codex'
import { createDeepSeekTranscriptParser } from './history/deepseek'
import { readChangePreview } from './history/transcript'
import { createLiveFileChanges } from './service-files'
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

async function reopened(legacy = false, historyTurnId = 'past') {
  const host = fileHost()
  const f = fixture({ defaultScript: { turnId: 'past', actions: [{
    actionId: 'change', actionType: 'file_change', toolName: 'fileChange', title: 'edit',
    arguments: { changes: [{ path: '文 档.txt', kind: { type: 'update' } }, { path: 'build.cmd', kind: { type: 'add' } }] },
  }] } })
  const conversationId = await f.create()
  if (legacy) await f.store.update(account, draft => { draft.conversations[0].nativeSessionId = 'historical' })
  const { projectPath, projectFolder } = (await f.store.read(account)).conversations[0]
  const target = path.join(projectPath, '文 档.txt')
  fs.writeFileSync(target, 'newer than the answer')
  fs.writeFileSync(path.join(projectPath, 'build.cmd'), '')
  if (!legacy) {
    take(await f.send(conversationId))
    await f.idle()
  }
  const history: NativeChatHistory = async () => {
    const { messages } = readCodexTurn({
      id: historyTurnId, status: 'completed', items: [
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
  return { host, chat, f, refs, items, detail, history, target, projectPath, folderId: projectFolder.folderId }
}

describe('files changed by a home conversation', () => {
  it.each(['xm', 'api'] as const)('confirms only the requested %s conversation when two legacy chats share a workspace', async siteId => {
    const host = fileHost()
    const f = fixture()
    const lease = { ...account, siteId }
    await f.switchTo(lease)
    const first = await f.create()
    const second = await f.create()
    const { projectFolder: { folderId }, projectPath } = await f.store.update(lease, draft => {
      for (const entry of draft.conversations) entry.folderIdentity = null
      return draft.conversations[0]
    })
    const chooseFolder = vi.fn(async () => projectPath)
    const chat = f.build({ ...host, chooseFolder })
    const [other, selected] = siteId === 'xm' ? [first, second] : [second, first]
    for (const conversationId of [other, selected]) {
      expect(take(await chat.getConversation({ conversationId })).projectFolder.folderId).toBe(folderId)
    }
    const current = { conversationId: selected, folderId }
    take(await chat.openProjectFolder(current))
    const saved = (await f.store.read(lease)).conversations
    expect(saved.find(item => item.conversationId === selected)?.folderIdentity).toEqual(expect.any(String))
    expect(saved.find(item => item.conversationId === other)?.folderIdentity).toBeNull()
    expect(chooseFolder).toHaveBeenCalledTimes(1)

    const restarted = f.build({ ...host, chooseFolder })
    for (const conversationId of [selected, other]) take(await restarted.getConversation({ conversationId }))
    take(await restarted.openProjectFolder(current))
    expect(chooseFolder).toHaveBeenCalledTimes(1)
    const sibling = { folderId, conversationId: other }
    take(await restarted.openProjectFolder(sibling))
    expect(chooseFolder).toHaveBeenCalledTimes(2)
    expect(host.openFolder.mock.calls).toEqual([[projectPath], [projectPath], [projectPath]])
  })

  it('never guesses a conversation from a shared folder id even with only one room loaded', async () => {
    const host = fileHost()
    const f = fixture()
    const conversationId = await f.create()
    const unopened = await f.create()
    const { projectPath, projectFolder: { folderId } } = await f.store.update(account, draft => {
      for (const entry of draft.conversations) entry.folderIdentity = null
      return draft.conversations[0]
    })
    const chooseFolder = vi.fn(async () => projectPath)
    const chat = f.build({ ...host, chooseFolder })
    take(await chat.getConversation({ conversationId }))
    for (const input of [{ folderId }, { folderId, conversationId: unopened }, { folderId: 'different', conversationId }]) {
      expect(await chat.openProjectFolder(input)).toMatchObject({ ok: false })
    }
    expect(chooseFolder).not.toHaveBeenCalled()
    expect(host.openFolder).not.toHaveBeenCalled()
    expect((await f.store.read(account)).conversations.map(entry => entry.folderIdentity)).toEqual([null, null])
  })

  it.each(['xm', 'api'] as const)('confirms the original %s workspace on the first open after an upgrade', async siteId => {
    const host = fileHost()
    const f = fixture({ defaultScript: { turnId: 'new-turn', actions: [{
      actionId: 'new-file', actionType: 'file_change', toolName: 'fileChange', title: 'write',
      arguments: { changes: [{ path: '新文档.txt', kind: { type: 'add' }, diff: '内容' }] },
    }] } })
    const lease = { ...account, siteId }
    await f.switchTo(lease)
    const conversationId = await f.create()
    const { projectPath, projectFolder } = await f.store.update(lease, draft => {
      const item = draft.conversations[0]
      item.nativeSessionId = 'original-session'
      item.folderIdentity = null
      return item
    })
    const chooseFolder = vi.fn(async (_?: string) => projectPath)
    const chat = f.build({ ...host, chooseFolder })
    const target = path.join(projectPath, '新文档.txt')
    fs.writeFileSync(target, '内容')
    const settled = new Promise<void>(resolve => {
      const unsubscribe = chat.subscribe(event => {
        if (event.type !== 'conversation-updated' || event.conversation.conversationId !== conversationId
          || chat.getActiveTurnCount() !== 0) return
        unsubscribe()
        resolve()
      })
    })
    take(await chat.sendMessage(f.input(conversationId)))
    await settled
    expect(f.resumedIds).toContain('original-session')
    const detail = take(await chat.getConversation({ conversationId }))
    const item = detail.messages.find(message => message.fileChanges)!.fileChanges!.items[0]
    const ref = { conversationId, changeId: item.changeId }
    expect(take(await chat.getFileChangeDiff(ref)).diffText).toBe('+内容')
    expect(chooseFolder).not.toHaveBeenCalled()
    expect(await chat.openFileChangeInSystemApp(ref)).toMatchObject({ ok: true, data: { action: 'opened-in-system-app' } })
    expect(chooseFolder.mock.calls).toEqual([[projectPath]])
    take(await chat.revealFileChangeInFolder(ref))
    const restarted = f.build({ ...host, chooseFolder })
    take(await restarted.getConversation({ conversationId }))
    take(await restarted.openProjectFolder({ folderId: projectFolder.folderId }))
    expect(chooseFolder).toHaveBeenCalledTimes(1)
    expect(host.openFile.mock.calls).toEqual([[target]])
    expect(host.revealFile.mock.calls).toEqual([[target]])
    expect(host.openFolder.mock.calls).toEqual([[projectPath]])
  })

  it('lets a customer confirm a legacy workspace from the folder button without granting old changes', async () => {
    const { f, host, history, projectPath, folderId, refs } = await reopened(true)
    const { conversationId } = refs[0]
    await f.store.update(account, draft => { draft.conversations[0].folderIdentity = null })
    const chooseFolder = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce(null).mockResolvedValueOnce(f.root).mockResolvedValue(projectPath)
    const chat = f.build({ ...host, chooseFolder, history })
    const detail = take(await chat.getConversation({ conversationId }))
    expect(await chat.openProjectFolder({ folderId })).toMatchObject({ ok: false })
    expect(await chat.openProjectFolder({ folderId })).toMatchObject({ ok: false })
    expect(host.openFolder).not.toHaveBeenCalled()
    expect((await f.store.read(account)).conversations[0].folderIdentity).toBeNull()
    expect(await chat.openProjectFolder({ folderId })).toMatchObject({ ok: true })
    expect(host.openFolder.mock.calls).toEqual([[projectPath]])
    const changeId = detail.messages.at(-1)!.fileChanges!.items[0].changeId
    expect(await chat.openFileChangeInSystemApp({ conversationId, changeId })).toMatchObject({ error: { code: 'BACKEND_GUARD_BLOCKED' } })
    expect(host.openFile).not.toHaveBeenCalled()
    expect(chooseFolder).toHaveBeenCalledTimes(3)
  })

  it('does not transfer a Codex file grant to a different turn with the same item id', async () => {
    const { chat, host, refs } = await reopened(false, 'different-turn')
    expect(await chat.revealFileChangeInFolder(refs[0])).toMatchObject({ ok: false })
    expect(host.revealFile).not.toHaveBeenCalled()
  })

  it('reports a missing file when an intermediate directory is no longer a directory', async () => {
    const { chat, host, refs, projectPath } = await reopened()
    fs.writeFileSync(path.join(projectPath, 'sub'), 'replaced')
    expect(await chat.revealFileChangeInFolder(refs[4])).toMatchObject({ error: { code: 'FILE_CHANGE_NOT_FOUND' } })
    expect(host.revealFile).not.toHaveBeenCalled()
  })

  it('keeps previews but never grants a newly seen file from a legacy record', async () => {
    const { chat, host, refs } = await reopened(true)
    expect(await chat.openFileChangeInSystemApp(refs[0])).toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('核对') } })
    expect(await chat.revealFileChangeInFolder(refs[0])).toMatchObject({ ok: false })
    expect(take(await chat.getFileChangeDiff(refs[0])).diffText).toContain('-before')
    expect(host.openFile).not.toHaveBeenCalled()
    expect(host.revealFile).not.toHaveBeenCalled()
  })

  it('does not offer file actions for legacy history with no recorded file proofs', async () => {
    const { items } = await reopened(true)
    expect(items[0]).toMatchObject({ diffAvailable: true, fileActionUnavailable: true })
    expect(items[1]).toMatchObject({ diffAvailable: false, fileActionUnavailable: true })
  })

  it('keeps the live preview but omits the open action when no file was observed', () => {
    const live = createLiveFileChanges(path.resolve('missing-project'), 'turn-1')
    const action = { nativeSessionId: 's', turnId: 'turn-1', actionType: 'toolExecution', actionId: 'edit', toolName: 'edit' }
    const args = { file_path: 'note.txt', old_string: 'before', new_string: 'after' }
    live.accept({ ...action, type: 'action-started', title: 'edit', arguments: args })
    live.accept({ ...action, type: 'action-completed', status: 'completed' })
    const item = live.finish()!.items[0]
    expect(item).toMatchObject({ diffAvailable: true, fileActionUnavailable: true })
    expect(readChangePreview(item)?.diffText).toBe('-before\n+after')
  })

  it.each(['live', 'reopened'] as const)('keeps the original file identity with a %s change', async state => {
    const host = fileHost()
    const changes = [{ path: '结果.txt', kind: { type: 'add' }, diff: '原文' }]
    const f = fixture({ defaultScript: { turnId: 'native-turn', actions: [
      { actionId: 'write-1', title: 'write', actionType: 'file_change', toolName: 'fileChange', arguments: { changes } },
    ] } }, host)
    const conversationId = await f.create()
    const { projectPath } = (await f.store.read(account)).conversations[0]
    const target = path.join(projectPath, '结果.txt')
    fs.writeFileSync(target, '原文')
    take(await f.send(conversationId))
    await f.idle()
    const history: NativeChatHistory = async () => {
      const { messages } = readCodexTurn({
        id: 'native-turn', status: 'completed', items: [{ type: 'fileChange', id: 'write-1', status: 'completed', changes }],
      }, { projectFolders: [projectPath], userHomes: [] })
      return { ok: true, data: { messages, hasEarlier: false, nextBeforeMessageId: null, incomplete: false, title: null, modelId: null, updatedAt: null } }
    }
    async function reference(chat: typeof f.chat) {
      const detail = take(await chat.getConversation({ conversationId }))
      const item = detail.messages.find(message => message.fileChanges)!.fileChanges!.items[0]
      return { conversationId, changeId: item.changeId }
    }
    const original = state === 'live' ? f.chat : f.build({ history })
    const ref = await reference(original)
    take(await original.openFileChangeInSystemApp(ref))
    fs.renameSync(target, target + '.original')
    fs.writeFileSync(target, '原文')
    const chat = state === 'live' ? original : f.build({ history })
    const after = await reference(chat)
    expect(await chat.openFileChangeInSystemApp(after)).toMatchObject({ ok: false, error: { customerMessage: expect.stringContaining('核对') } })
    expect(await chat.revealFileChangeInFolder(after)).toMatchObject({ ok: false })
    expect(take(await chat.getFileChangeDiff(after)).diffText).toBe('+原文')
    expect(host.openFile.mock.calls).toEqual([[target]])
    expect(host.revealFile).not.toHaveBeenCalled()
    expect(JSON.stringify(await f.store.read(account))).not.toContain('结果.txt')
  })

  it('never grants a workspace replacement the original default folder id after a restart', async () => {
    const { f, projectPath, folderId, host, refs } = await reopened()
    fs.renameSync(projectPath, projectPath + '.original')
    fs.mkdirSync(projectPath)
    const restarted = f.build(host)
    take(await restarted.getConversation({ conversationId: refs[0].conversationId }))
    expect(await restarted.openProjectFolder({ folderId })).toMatchObject({ error: { code: 'PROJECT_FOLDER_NOT_FOUND' } })
    expect(host.openFolder).not.toHaveBeenCalled()
  })

  it('does not grant an open when a file was absent at the time of the change', async () => {
    const { chat, projectPath, refs, host } = await reopened()
    fs.mkdirSync(path.join(projectPath, 'sub'))
    fs.writeFileSync(path.join(projectPath, 'sub', 'note.md'), 'later')
    expect(await chat.openFileChangeInSystemApp(refs[4])).toMatchObject({ ok: false })
    expect(host.openFile).not.toHaveBeenCalled()
  })

  it('checks that the conversation still belongs to the account before returning the saved preview', async () => {
    const { chat, f, refs } = await reopened()
    await f.store.update(account, index => { index.conversations = [] })
    expect(await chat.getFileChangeDiff(refs[0])).toMatchObject({ error: { code: 'CONVERSATION_NOT_FOUND' } })
  })

  it('previews a new write without treating a whole-file overwrite as a creation', async () => {
    const f = fixture()
    await f.create()
    const { projectPath } = (await f.store.read(account)).conversations[0]
    const live = createLiveFileChanges(projectPath, 'turn-1')
    fs.writeFileSync(path.join(projectPath, 'old.md'), 'original')
    for (const file of ['old.md', 'new.md']) {
      const common = { nativeSessionId: 's', turnId: 't', actionType: 'write', actionId: file, toolName: 'Write' }
      const args = { file_path: file, content: 'one\ntwo\n' }
      live.accept({ ...common, type: 'action-started', title: 'write', arguments: args })
      fs.writeFileSync(path.join(projectPath, file), args.content)
      live.accept({ ...common, type: 'action-completed', status: 'completed' })
    }
    const items = live.finish()?.items
    expect(items).toMatchObject([
      { relativePath: 'old.md', kind: 'modified', diffAvailable: false },
      { relativePath: 'new.md', kind: 'added', diffAvailable: true, linesAdded: 2, linesRemoved: 0 },
    ])
    expect(readChangePreview(items![1])?.diffText).toBe('+one\n+two')
  })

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
    const { chat, host, target, projectPath, refs, folderId, items } = await reopened()
    expect(items[0]).not.toHaveProperty('fileActionUnavailable')
    expect(items[1]).not.toHaveProperty('fileActionUnavailable')
    const script = path.join(projectPath, 'build.cmd')
    expect(take(await chat.openFileChangeInSystemApp(refs[0]))).toEqual({ ...refs[0], action: 'opened-in-system-app' })
    expect(take(await chat.openFileChangeInSystemApp(refs[1]))).toMatchObject({ ...refs[1], action: 'revealed-in-folder' })
    expect(take(await chat.revealFileChangeInFolder(refs[0]))).toEqual({ ...refs[0], revealed: true })
    expect(take(await chat.openProjectFolder({ folderId }))).toEqual({ opened: true })
    expect(host.openFile.mock.calls).toEqual([[target]])
    expect(host.revealFile.mock.calls).toEqual([[script], [target]])
    expect(host.openFolder.mock.calls).toEqual([[projectPath]])
  })

  it.runIf(process.platform === 'win32')('checks the native Windows document name in a temporary workspace', async () => {
    const host = fileHost()
    const names = ['MONTHL~1.XLS', 'Monthly balance.xlsx']
    const changes = names.map(name => ({ path: name, kind: { type: 'update' } }))
    const f = fixture({ defaultScript: { actions: [{
      actionId: 'docs', title: 'documents', actionType: 'file_change', toolName: 'fileChange', arguments: { changes },
    }] } }, host)
    const conversationId = await f.create()
    const { projectPath } = (await f.store.read(account)).conversations[0]
    const files = names.map(name => path.join(projectPath, name))
    fs.writeFileSync(files[1], 'sample')
    // On a volume without short names these are two independent, ordinary documents.
    const alias = fs.existsSync(files[0])
    if (!alias) fs.writeFileSync(files[0], 'second sample')
    expect(path.basename(fs.realpathSync.native(files[0]))).toBe(alias ? names[1] : names[0])
    take(await f.send(conversationId))
    await f.idle()
    const items = (await f.read(conversationId)).messages.find(message => message.fileChanges)!.fileChanges!.items
    const refs = items.map(({ changeId }) => ({ conversationId, changeId }))
    expect(items.map(item => item.relativePath)).toEqual(names)
    expect(take(await f.chat.openFileChangeInSystemApp(refs[0])).action).toBe(alias ? 'revealed-in-folder' : 'opened-in-system-app')
    expect(take(await f.chat.openFileChangeInSystemApp(refs[1])).action).toBe('opened-in-system-app')
    expect(host.revealFile.mock.calls).toEqual(alias ? [[files[0]]] : [])
    expect(host.openFile.mock.calls).toEqual(alias ? [[files[1]]] : [[files[0]], [files[1]]])
  })

  it.runIf(process.platform === 'win32')('only reveals a verified document when its Windows name is different or unavailable', async () => {
    const { chat, host, target, projectPath, refs } = await reopened()
    const check = safeLocal.assertSafeDataFile
    const native = fs.realpathSync.native
    const otherName = fc.option(fc.stringMatching(/^[a-z]{1,12}\.(txt|md|pdf|dat)$/))
    await fc.assert(fc.asyncProperty(otherName, async actualName => {
      // Let the path guard verify the real file before simulating just the final lookup.
      let verified = false
      const guard = vi.spyOn(safeLocal, 'assertSafeDataFile').mockImplementation((file, label) => {
        const safe = check(file, label)
        if (file === target && safe) verified = true
        return safe
      })
      const lookup = vi.spyOn(fs.realpathSync, 'native').mockImplementation(file => {
        if (!verified || file !== target) return native(file)
        if (actualName === null) throw new Error(target)
        return path.join(projectPath, actualName)
      })
      try {
        host.revealFile.mockClear()
        const result = take(await chat.openFileChangeInSystemApp(refs[0]))
        expect(result).toMatchObject({ ...refs[0], action: 'revealed-in-folder' })
        expect(result.customerMessage).not.toContain(target)
        expect(host.openFile).not.toHaveBeenCalled()
        expect(host.revealFile.mock.calls).toEqual([[target]])
      } finally {
        lookup.mockRestore()
        guard.mockRestore()
      }
    }), { numRuns: 10, examples: [['文 档.md'], ['另一份.txt'], [null]] })
    expect(take(await chat.openFileChangeInSystemApp(refs[0])).action).toBe('opened-in-system-app')
    expect(host.openFile.mock.calls).toEqual([[target]])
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

  function completedTools(tools: Array<[string, string, unknown]>) {
    const live = createLiveFileChanges(paths.projectFolders[0], 'turn-1')
    for (const [index, [actionType, toolName, args]] of tools.entries()) {
      const common = { actionType, toolName, actionId: String(index), nativeSessionId: 's', turnId: 't' }
      live.accept({ ...common, type: 'action-started', title: toolName, arguments: args })
      live.accept({ ...common, type: 'action-completed', status: 'completed' })
    }
    return live.finish()
  }

  it('only includes confirmed edits and never a view or a tool name without write arguments', () => {
    const result = completedTools([
      ['toolExecution', 'str_replace_editor', { command: 'view', path: 'read.md' }],
      ['toolExecution', 'str_replace_editor', { path: 'unknown.md' }],
      ['tool', 'Edit', { file_path: 'missing.txt' }],
      ['tool', 'Write', { file_path: 'no-content.txt' }],
      ['tool', 'NotebookEdit', { notebook_path: 'notebook.ipynb', new_source: 'hello' }],
      ['toolExecution', 'str_replace_editor', { command: 'str_replace', path: 'yes.md', old_str: 'a', new_str: 'b' }],
    ])
    expect(result?.items.map(item => item.relativePath)).toEqual(['notebook.ipynb', 'yes.md'])
  })

  it.each(['bash', 'pwsh', 'PowerShell'])('counts a successful patch but cannot account for changes made by %s', command => {
    const result = completedTools([
      ['toolExecution', 'apply_patch', { input: '*** Begin Patch\n*** Add File: a.txt\n+ok\n*** Update File: b.txt\n@@\n-old\n+new\n*** End Patch' }],
      [command === 'PowerShell' ? 'tool' : 'toolExecution', command, { command: 'echo' }],
    ])
    expect(result?.items.map(item => [item.relativePath, item.kind])).toEqual([['a.txt', 'added'], ['b.txt', 'modified']])
    expect(result?.items.map(item => readChangePreview(item)?.diffText)).toEqual(['+ok', '@@\n-old\n+new'])
    expect(result?.complete).toBe(false)
  })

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
