import { createRoot } from 'react-dom/client'
// 跟正式入口一样放在最前面：各页面的样式要盖得住它。
import '../styles/index.css'
import type { ChatConversationDetail, ChatDraft, ChatProviderOption, ChatSaveDraftInput, ChatSendMessageInput } from '../../core/index'
import { createFakeBridge, createFakeCatalog, createFakeConversation, createFakeMessage, createFakeProvider, createFakeSession } from '../host/fake-bridge'
import { HostApp } from '../host/HostApp'
import type { XingmangUiBridgeApi } from '../host/bridge'
import type { HostPage } from '../host/pages/define'

// 用真的 HostApp、首页和对话页，主程序那一边是假的：叫过哪些事都记在 `calls` 里。
declare global {
  interface Window {
    homeHost: {
      calls: Array<readonly [name: string, input?: unknown]>
      /** 这台电脑上装着的技能。null 是读不出来。 */
      skills: ReadonlyArray<{ readonly id: string; readonly name: string; readonly summary: string }> | null
      /** “打开文件夹”没打开时的原因。null 是打开了。 */
      folderProblem: string | null
      /** 发送时主程序说技能用不了。 */
      refuseSkills: boolean
      /** 发送时主程序说没发出去。 */
      refuseSend: boolean
      /** 主程序还没回话。放开以前，正在发的那一句停在那里。 */
      holdSend: boolean
      signIn(userId: number | null): void
      /** 下次打开时登录还没恢复好，要等 `signIn` 才登上。 */
      restoreSlowly(): void
      /** 去登录页输错了一次密码那种：先说“换登录了”，过一会儿才说清还在恢复。 */
      stayRestoring(): void
      setCodexInstalled(installed: boolean): void
    }
  }
}

function ok<TData>(data: TData) {
  return { ok: true as const, data }
}

function refused(code: string, customerMessage: string) {
  return { ok: false as const, error: { code, customerMessage, retryable: true } }
}

const skillSupport = { supported: true, invocationPrefix: '$', maxSkillsPerMessage: 8 } as const
const calls: Window['homeHost']['calls'] = []
// 重新载入这一页就是关掉软件再打开，所以主程序那边的东西都放在页面外面，每个账号一份。
function readStored<T>(key: string, fallback: T): T {
  const saved = sessionStorage.getItem(`home-host:${key}`)
  return saved === null ? fallback : JSON.parse(saved) as T
}

function writeStored(key: string, value: unknown) {
  sessionStorage.setItem(`home-host:${key}`, JSON.stringify(value))
}

/** 正在恢复的是谁。 */
let restoring = readStored<number | null>('restoring', null)
writeStored('restoring', null)
let person = restoring === null ? readStored<number | null>('person', 7) : null
let revision = 1
let conversations = loadConversations()

function loadConversations() {
  return new Map(readStored<Array<[string, ChatConversationDetail]>>(`conversations:${person}`, []))
}

function keepConversation(detail: ChatConversationDetail) {
  conversations.set(detail.conversationId, detail)
  writeStored(`conversations:${person}`, [...conversations])
}

function changePerson(next: number | null) {
  person = next
  restoring = null
  revision += 1
  writeStored('person', person)
  conversations = loadConversations()
  const session = describeSession()
  fake.emit.account({ type: 'account-scope-reset', sessionRevision: revision, lease: session.lease })
  fake.emit.account({ type: 'session-changed', sessionRevision: revision, session })
}

function describeSession(retrying = false) {
  const customerMessage = retrying ? '暂时连不上账号服务，登录仍保留，正在重试恢复。' : '正在恢复上次登录，请稍候。'
  return createFakeSession({ userId: person, revision, restoring: person === null && restoring !== null ? { userId: restoring, retrying, customerMessage } : null })
}

function listProviders(codexInstalled: boolean): ChatProviderOption[] {
  return [
    createFakeProvider('dsh', { displayName: 'DeepSeek' }),
    codexInstalled ? createFakeProvider('codex', { skillSupport }) : createFakeProvider('codex', { availability: 'not-installed', models: [], skillSupport }),
    createFakeProvider('claude'),
  ]
}

let catalog = createFakeCatalog(listProviders(true), 'codex')

function answer({ conversationId, clientRequestId, text, skillIds }: ChatSendMessageInput) {
  const detail = conversations.get(conversationId)
  if (!detail) return refused('CONVERSATION_NOT_FOUND', '对话已关闭，请重新打开。')
  const asked = { ...createFakeMessage(`ask-${clientRequestId}`, clientRequestId, 'user', text), ...(skillIds ? { skillIds } : {}) }
  keepConversation({ ...detail, messages: [...detail.messages, asked, createFakeMessage(`answer-${clientRequestId}`, clientRequestId, 'assistant', '已完成')] })
  return ok({ accepted: true, conversationId, turnId: clientRequestId, userMessageId: asked.messageId })
}

const fake = createFakeBridge({
  account: {
    getSession: async () => ok(describeSession()),
    async logout() {
      changePerson(null)
      return ok({ loggedOut: true as const, sessionRevision: revision })
    },
  },
  chat: {
    listProviders: async () => person === null ? refused('UNAUTHENTICATED', '请先登录') : ok(catalog),
    getDefaults: async ({ providerId }: { providerId: string }) => ok({ providerId, modelId: `${providerId}-large`, reasoningEffort: 'medium', permissionMode: 'ask', interactionMode: 'default', fastMode: null, missingNotices: [] }),
    setDefaultProvider: async () => ok({}),
    listConversations: async () => ok({ items: [...conversations.values()], nextCursor: null }),
    selectProjectFolder: async () => ok({ canceled: false, folder: { folderId: 'folder-1', displayName: '网店', isDefaultWorkspace: false } }),
    async openProjectFolder(input: { readonly folderId: string }) {
      calls.push(['open-folder', input])
      const { folderProblem } = window.homeHost
      return folderProblem === null ? ok({ opened: true }) : refused('PROJECT_FOLDER_NOT_FOUND', folderProblem)
    },
    async createConversation(input: { readonly providerId: string }) {
      calls.push(['create', input])
      const detail = createFakeConversation(`chat-${conversations.size + 1}`, { providerId: input.providerId, title: '新对话' })
      keepConversation(detail)
      return ok(detail)
    },
    getConversation: async ({ conversationId }: { conversationId: string }) => ok(conversations.get(conversationId)),
    listDrafts: async () => person === null
      ? refused('UNAUTHENTICATED', '请先登录')
      : ok({ owner: { siteId: 'xm', userId: person }, maxTextLength: 200, drafts: readStored<ChatDraft[]>(`drafts:${person}`, []) }),
    async saveDraft({ owner, ...draft }: ChatSaveDraftInput) {
      calls.push(['draft', { owner, ...draft }])
      if (owner.userId !== person) return refused('ACCOUNT_SWITCHED', '账号已切换')
      const others = readStored<ChatDraft[]>(`drafts:${person}`, []).filter(({ conversationId }) => conversationId !== draft.conversationId)
      writeStored(`drafts:${person}`, draft.text.trim() || draft.unconfirmedText ? [...others, draft] : others)
      return ok({ kept: true })
    },
    async sendMessage(input: ChatSendMessageInput) {
      calls.push(['send', input])
      if (window.homeHost.holdSend) return new Promise(() => undefined)
      if (window.homeHost.refuseSend) return refused('SERVER_ERROR', '消息没有发送，请重试')
      if (input.skillIds?.length && window.homeHost.refuseSkills) return refused('SKILL_UNAVAILABLE', '没有找到所选的技能，可能已被移除、停用或改名。')
      return answer(input)
    },
  } as unknown as NonNullable<Parameters<typeof createFakeBridge>[0]>['chat'],
})

const skills = {
  async listForChat(input: { readonly providerId: string }) {
    calls.push(['skills', input])
    const installed = window.homeHost.skills
    return installed === null ? refused('FAILED', '技能没有读到，请稍后重试') : ok({ skills: installed })
  },
  subscribe: () => () => undefined,
}

/** 只看走没走到那一页，不搬整页过来。 */
function examplePage(id: 'agents' | 'skills', title: string): HostPage {
  return { id, requires: [], render: () => <div className="page-surface"><h1>{title}</h1></div> }
}

window.homeHost = {
  calls,
  skills: [
    { id: '周报整理', name: '周报整理', summary: '把零散的记录整理成一份周报' },
    { id: 'sales-report', name: 'sales-report', summary: 'Turn an order export into a sales report with totals, trends and a short summary for every single store' },
  ],
  folderProblem: null,
  refuseSkills: false,
  refuseSend: false,
  holdSend: false,
  signIn: changePerson,
  restoreSlowly: () => writeStored('restoring', person),
  stayRestoring() {
    revision += 1
    fake.emit.account({ type: 'account-scope-reset', sessionRevision: revision, lease: null })
    setTimeout(() => fake.emit.account({ type: 'session-changed', sessionRevision: revision, session: describeSession(true) }), 100)
  },
  setCodexInstalled(installed) {
    catalog = createFakeCatalog(listProviders(installed), 'dsh')
    fake.emit.chat({ type: 'providers-changed', sessionRevision: revision, snapshot: catalog })
  },
}

const bridge = {
  ...fake.bridge,
  domains: { list: async () => ok(['skills']), forSession: () => ({ skills }) },
} as unknown as XingmangUiBridgeApi

createRoot(document.getElementById('root')!).render(<HostApp bridge={bridge} pages={[examplePage('skills', '技能插件页'), examplePage('agents', 'AI 智能体页')]} />)
