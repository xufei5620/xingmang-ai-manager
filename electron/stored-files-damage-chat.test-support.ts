import { createHash } from 'node:crypto'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect } from 'vitest'
import { createFirstRunUnsentStore } from './first-run/unsent-store'
import { createNativeChatDrafts } from './native-chat/service-drafts'
import { createNativeChatIndexStore } from './native-chat/service-index'
import { createNativeChatQuestionLog } from './native-chat/service-question-log'
import { createChatScope } from './native-chat/service-scope'
import { damageFile, damageSuite, knownOverwrite, type Damage } from './stored-files-damage-fixtures.test-support'
import type { ChatDraft, ChatMessageRecord } from './ui-bridge/core/chat-contract'
import type { UiAccountLease } from './ui-bridge/core/common'

const owner: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const other: UiAccountLease = { ...owner, siteId: 'api' }
const home: ChatDraft = { conversationId: null, text: '首页草稿', unconfirmedText: '首页上一句' }
const talk: ChatDraft = { conversationId: 'one', text: '单聊草稿', unconfirmedText: '单聊上一句' }

function chatFile(root: string, ...names: string[]): string {
  return path.join(root, 'native-chat', 'v1', owner.siteId, 'user-' + owner.userId, ...names)
}

function note(id: string): ChatMessageRecord {
  return {
    messageId: id, turnId: 'turn-' + id, createdAt: '2026-12-25T10:00:00.000Z', role: 'system', status: 'completed', content: '',
    question: { requestId: 'ask-' + id, state: 'answered', items: [{ question: '选择哪一项？', selected: [id] }] },
  }
}

async function saveDrafts(root: string): Promise<void> {
  const writer = createNativeChatDrafts(root)
  await Promise.all([home, talk].map(async draft => {
    expect(await writer.save(owner, draft)).toEqual({ kept: true })
  }))
  expect((await createNativeChatDrafts(root).read(owner)).drafts).toEqual(expect.arrayContaining([home, talk]))
}

// If the original was in use, putAside bound the second file to exactly
// these bytes. Exercise recovery without relying on a Windows file lock.
async function readAside(root: string, kind: Damage, original: ChatDraft, fileName: string) {
  await saveDrafts(root)
  const file = chatFile(root, 'drafts', fileName)
  const aside = chatFile(root, 'drafts', 'after-' + fileName)
  const instead = createHash('sha256').update(await readFile(file)).digest('hex')
  const next = { ...original, text: '补写的草稿' }
  await writeFile(aside, JSON.stringify({ version: 1, draft: next, instead }) + '\n')
  const bytes = await damageFile(aside, kind)
  const drafts = createNativeChatDrafts(root)
  try {
    const found = await drafts.read(owner)
    expect(found.drafts).toHaveLength(2)
    expect(found.drafts).toContainEqual(kind === 'unknown' ? next : original)
    expect(found.drafts).toContainEqual(original === home ? talk : home)
  } finally {
    await drafts.flush()
  }
  const retained = (await readdir(path.dirname(file))).includes(path.basename(aside))
  const reopened = await createNativeChatDrafts(root).read(owner)
  expect(reopened.drafts).toContainEqual(kind === 'unknown' ? next : original)
  return retained && (await readFile(aside)).equals(bytes)
}

export function registerChatTests(): void {
  for (const backup of [false, true]) {
    damageSuite(backup ? 'native chat index backup' : 'native chat index', async (root, kind) => {
      const store = createNativeChatIndexStore(root)
      const file = chatFile(root, 'index.json')
      const scope = createChatScope(() => owner)
      await store.update(other, draft => { draft.defaultProviderId = 'dsh' })
      await store.update(owner, draft => { draft.defaultProviderId = 'codex' })
      const original = await readFile(file)
      await store.update(owner, draft => { draft.defaultProviderId = 'claude' })
      expect((await store.read(owner)).defaultProviderId).toBe('claude')
      expect(await readFile(file + '.bak')).toEqual(original)

      const current = await readFile(file)
      const damaged = await damageFile(backup ? file + '.bak' : file, kind)
      const unreadable = { ok: false, error: { code: 'CONVERSATION_RECORDS_UNREADABLE', customerMessage: expect.stringContaining('保留旧文件') } }
      const read = await scope.scoped(lease => store.read(lease))
      expect(read).toMatchObject(backup ? { ok: true, data: { defaultProviderId: 'claude' } } : unreadable)
      const changed = await scope.scoped(lease => store.update(lease, draft => { draft.defaultProviderId = 'dsh' }))
      expect(changed).toMatchObject(unreadable)
      expect(await readFile(file)).toEqual(backup ? current : damaged)
      expect(await readFile(file + '.bak')).toEqual(backup ? damaged : original)
      expect((await store.read(other)).defaultProviderId).toBe('dsh')

      // Only an explicit restart of the list may move the records out of the way.
      if (backup) return
      expect(await store.reset(owner)).toBe(true)
      const names = await readdir(path.dirname(file))
      const moved = names.find(name => name.startsWith('index.json.unreadable-'))
      if (!moved) throw new Error('Missing archived conversation index')
      expect(await readFile(chatFile(root, moved))).toEqual(damaged)
      expect(await readFile(chatFile(root, moved.replace('index.json.', 'index.json.bak.')))).toEqual(original)
      expect(await store.read(owner)).toEqual({ defaultProviderId: null, defaults: {}, conversations: [] })
    })
  }

  for (const [name, fileName, sibling] of [['home', 'home.json', talk], ['conversation', 'talk-one.json', home]] as const) {
    const original = sibling === talk ? home : talk
    damageSuite('native chat ' + name + ' secondary draft', async (root, kind) => {
      await readAside(root, kind, original, fileName)
    })
    damageSuite('native chat ' + name + ' draft', async (root, kind) => {
      await saveDrafts(root)
      const file = chatFile(root, 'drafts', fileName)
      const damaged = await damageFile(file, kind)
      const reopened = createNativeChatDrafts(root)
      const found = await reopened.read(owner)
      expect(found.unread).toBeUndefined()
      expect(found.drafts).toEqual(kind === 'unknown' ? expect.arrayContaining([home, talk]) : [sibling])
      expect((await reopened.read(other)).drafts).toEqual([])
      expect(await readFile(file)).toEqual(damaged)
      if (kind === 'future') {
        await reopened.flush()
        expect(await readFile(file)).toEqual(damaged)
      }
    })
  }

  knownOverwrite('automatic cleanup of a secondary draft', root => readAside(root, 'future', home, 'home.json'))

  damageSuite('native chat question notes', async (root, kind) => {
    const log = createNativeChatQuestionLog(root)
    await log.append(owner, 'one', note('first'))
    await log.append(owner, 'two', note('second'))
    expect(await log.read(owner, 'one')).toEqual([note('first')])
    const file = chatFile(root, 'questions', 'one.json')
    const damaged = await damageFile(file, kind)
    expect(await log.read(owner, 'one')).toEqual(kind === 'unknown' ? [note('first')] : [])
    expect(await log.read(owner, 'two')).toEqual([note('second')])
    expect(await readFile(file)).toEqual(damaged)
  })

  damageSuite('first-run messages waiting for installation', async (root, kind) => {
    const first = { id: 'pending-11111111-1111-4111-8111-111111111111', text: '第一句', skillIds: ['周报'], folderId: 'folder-1' }
    const second = { ...first, id: 'pending-22222222-2222-4222-8222-222222222222', text: '另一句' }
    const writer = createFirstRunUnsentStore(root)
    for (const message of [first, second]) await writer.keep(owner, message.id, message)
    expect(await createFirstRunUnsentStore(root).read(owner)).toEqual(expect.arrayContaining([first, second]))
    const file = path.join(root, 'first-run', 'unsent', owner.siteId, 'user-' + owner.userId, first.id + '.json')
    const damaged = await damageFile(file, kind)
    const reopened = createFirstRunUnsentStore(root)
    expect(await reopened.read(owner)).toEqual(kind === 'unknown' ? expect.arrayContaining([first, second]) : [second])
    expect(await reopened.read(other)).toEqual([])
    await reopened.flush()
    expect(await readFile(file)).toEqual(damaged)
  })

  knownOverwrite('keeps a newer question log when another answer arrives', async root => {
    const log = createNativeChatQuestionLog(root)
    await log.append(owner, 'one', note('first'))
    expect(await log.read(owner, 'one')).toEqual([note('first')])
    const file = chatFile(root, 'questions', 'one.json')
    const damaged = await damageFile(file, 'future')
    expect(await log.read(owner, 'one')).toEqual([])
    await log.append(owner, 'one', note('next'))
    return (await readFile(file)).equals(damaged)
  })

  knownOverwrite('keeps a newer draft when the customer writes again', async root => {
    await saveDrafts(root)
    const file = chatFile(root, 'drafts', 'home.json')
    const damaged = await damageFile(file, 'future')
    const reopened = createNativeChatDrafts(root)
    expect(await reopened.read(owner)).toEqual({ drafts: [talk] })
    await reopened.save(owner, { conversationId: null, text: '重新输入' })
    await reopened.flush()
    expect((await reopened.read(owner)).drafts).toContainEqual(talk)
    return (await readFile(file)).equals(damaged)
  })
}
