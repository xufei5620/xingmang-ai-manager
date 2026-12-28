import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, vi } from 'vitest'
import { createAiChatHistoryStore, type AiChatHistoryStore } from './ai-chat-history-store'
import { createNativeChatHistoryReader } from './native-chat/history'
import { ProviderSessionsService } from './provider-sessions'
import { accountRealms } from './realm-account'
import { inspectVaultConversations, readVaultConversation } from './vault-conversations'

type Phase = 'upgrade' | 'classic' | 'reopen'

// 经典版 storage.ts 会经 state.ts 引入 TSX。只在 Vitest 里加载，主进程 tsconfig 不编译界面。
interface ClassicChat {
  loadChatHistory(api: { readHistory: AiChatHistoryStore['read'] }, storage: StoragePort, scope: string): Promise<{
    state: unknown
    saved: unknown
    afterFirstSave?: () => void
    warning?: string
  }>
  createHistoryWriter(api: { writeHistory: AiChatHistoryStore['write'] }, saved: unknown, afterFirstSave?: () => void): {
    save(state: unknown): Promise<void>
  }
}
type StoragePort = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export async function seedHistory(root: string, version: '0.2.9' | '0.2.19' | '0.2.27') {
  const chatRoot = path.join(root, 'chat-history')
  const checkClaude = await seedClaude(path.join(root, '..', 'home'))
  const local = new Map<string, string>()
  const storage: StoragePort = {
    getItem: (key) => local.get(key) ?? null,
    setItem: (key, value) => local.set(key, value),
    removeItem: (key) => local.delete(key),
  }
  const checks: Array<(phase: Phase) => Promise<void>> = []
  for (const realmId of ['xm-account', 'api-account'] as const) {
    const { siteId, origin: accountOrigin } = accountRealms[realmId]
    const owner = realmId + ':17'
    const identity = { siteId, accountOrigin, realmId, userId: '17', sessionRevision: 1 }
    const context = { identity, userData: root, legacyOutputRoot: root, assertCurrent() {} }
    const settings = { mode: 'text', group: '', model: '', systemPrompt: '', parameters: {}, size: '1024x1024', quality: 'low', imageResolution: '1K' }
    const draftConversation = { id: 'draft', title: '新对话', createdAt: 1, updatedAt: 2, draft: '还没发出', settings, messages: [] }
    const messages = [
      { id: 'q', role: 'user', content: '写一首春天的诗', reasoning: '', status: 'complete', createdAt: 3 },
      { id: 'a', role: 'assistant', content: '春风吹过小桥', reasoning: '', status: 'complete', createdAt: 4 },
    ]
    const conversation = { ...draftConversation, id: 'spring', title: version + ' ' + realmId, draft: '再写一句', updatedAt: 5, messages }
    const selection = { owner, activeId: conversation.id, draftConversation, ...(version === '0.2.27' ? { phrases: ['继续写'] } : {}) }
    const state = { version: 2, ...selection, conversations: [conversation] }
    const key = 'xingmang-ui-v2:chat:' + encodeURIComponent(owner)
    const file = { version: 3, owner, conversation }
    // 固定旧版写出的路径和格式，不能用被测版本的写入器造出恰好能读的新记录。
    if (version === '0.2.9') {
      local.set(key, JSON.stringify(state))
    } else {
      const directory = path.join(chatRoot, createHash('sha256').update(owner).digest('hex').slice(0, 32))
      const index = { version: 3, ...selection, conversations: [{ id: conversation.id, key: conversation.id }] }
      await mkdir(directory, { recursive: true })
      await writeFile(path.join(directory, 'index.json'), JSON.stringify(index))
      await writeFile(path.join(directory, 'c-spring.json'), JSON.stringify(file))
    }
    checks.push(async (phase: Phase) => {
      if (phase === 'classic') {
        const classic = await vi.importActual<ClassicChat>('../src/renderer-v2/features/chat/storage')
        const store = createAiChatHistoryStore({ root: chatRoot })
        const loaded = await classic.loadChatHistory({ readHistory: store.read }, storage, owner)
        expect(loaded.warning).toBeUndefined()
        expect(loaded.state).toEqual(state)
        if (version === '0.2.9') {
          expect(local.get(key)).toBe(JSON.stringify(state))
          await classic.createHistoryWriter({ writeHistory: store.write }, loaded.saved, loaded.afterFirstSave).save(loaded.state)
          expect(local.has(key)).toBe(false)
        }
        return
      }
      const entries = await inspectVaultConversations(context)
      // 1.0 的保险箱只看索引。0.2.9 要先回经典版保存一次才有文件可读。
      if (version === '0.2.9' && phase === 'upgrade') {
        expect(entries).toEqual([])
        expect(local.get(key)).toBe(JSON.stringify(state))
        return
      }
      expect(entries).toMatchObject([{ kind: 'conversation', state: 'ready', title: conversation.title, preview: messages[0].content }])
      const source = await readVaultConversation(context, entries[0].id)
      expect(source && JSON.parse(source.content)).toEqual(file)
      // 草稿和常用语只在索引里，读通对话正文并不能证明它们也留下了。
      const { index } = await createAiChatHistoryStore({ root: chatRoot }).read(owner)
      expect(index && JSON.parse(index)).toMatchObject({ version: 3, ...selection })
    })
  }
  return async (phase: Phase) => {
    for (const check of checks) await check(phase)
    await checkClaude(phase)
  }
}

// 三版的 provider-sessions.ts 都从工具自己的目录读 Claude Code，跟星芒账号的聊天目录分开。
async function seedClaude(home: string) {
  const claudeProjectsRoot = path.join(home, '.claude', 'projects')
  const cwd = path.join(home, '示例工程')
  const sessionId = '11111111-2222-4333-8444-555555555555'
  const file = path.join(claudeProjectsRoot, 'project', sessionId + '.jsonl')
  const messages = [{ role: 'user', content: '检查目录' }, { role: 'assistant', content: '目录为空' }]
  const raw = messages.map(({ role, content }) => JSON.stringify({
    sessionId, cwd, type: role, uuid: 'row-' + role, timestamp: '2026-08-01T00:00:00Z',
    message: { role, content: [{ type: 'text', text: content }] },
  })).join('\n') + '\n'
  await mkdir(cwd, { recursive: true })
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, raw)
  return async (phase: Phase) => {
    if (phase === 'classic') {
      const sessions = new ProviderSessionsService({
        claudeProjectsRoot, codexHome: path.join(home, '.codex'),
        geminiTmpRoot: path.join(home, '.gemini', 'tmp'), grokSessionsRoot: path.join(home, '.grok', 'sessions'),
      })
      const { items } = await sessions.list({ provider: 'claude' })
      expect(items).toMatchObject([{ nativeId: sessionId, cwd }])
      const detail = await sessions.detail(items[0].id)
      expect(detail.messages.map(({ role, text }) => ({ role, content: text }))).toEqual(messages)
    } else {
      const reader = createNativeChatHistoryReader({ claude: { env: {}, userHome: home } })
      const result = await reader.read({ providerId: 'claude', nativeSessionId: sessionId, projectFolder: cwd })
      expect(result).toMatchObject({ ok: true, data: { incomplete: false, messages } })
    }
    expect(await readFile(file, 'utf8')).toBe(raw)
  }
}
