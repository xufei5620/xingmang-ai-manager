import { createRoot } from 'react-dom/client'
// 跟正式入口一样放在最前面：各页面的样式要盖得住它。
import '../styles/index.css'
import type { AgentsDomainEvent, AgentsSnapshot, AgentToolId } from '../../core/agents-contract'
import type { UiAccessChangedEvent } from '../../core/access-contract'
import type { ChatBridgeService, ChatConversationDetail, ChatConversationStatus, ChatConversationSummary, ChatDraft, ChatListProjectsInput, ChatMarkReadInput, ChatProviderOption, ChatSaveDraftInput, ChatOpenProjectFolderInput, ChatSendMessageInput, ChatToolColumnPreferences, ChatUpdateProjectInput, ChatUpdateToolColumnPreferencesInput } from '../../core/index'
import { applyChatProjectUpdate, buildChatProjectPage, groupChatProjects, type ChatProjectPreference } from '../../core/chat-contract'
import type { FeatureId } from '../app/features'
import { sampleTalks, toolNow, type SampleToolId } from '../fixtures/tool-talks'
import { createFakeBridge, createFakeCatalog, createFakeConversation, createFakeMessage, createFakeProvider, createFakeSession, fakeWindowState } from '../host/fake-bridge'
import { HostApp } from '../host/HostApp'
import type { XingmangUiBridgeApi } from '../host/bridge'
import type { HostPage } from '../host/pages/define'
import type { ToolConversation } from '../pages/tool-column/types'

// 用真的 HostApp、首页和对话页，主程序那一边是假的：叫过哪些事都记在 `calls` 里。
declare global {
  interface Window {
    homeHost: {
      calls: Array<readonly [name: string, input?: unknown]>
      nextPicture?: { attachmentId: string; name: string }
      /** 这台电脑上装着的技能。null 是读不出来。 */
      skills: ReadonlyArray<{ readonly id: string; readonly name: string; readonly summary: string }> | null
      /** “打开文件夹”没打开时的原因。null 是打开了。 */
      folderProblem: string | null
      /** 发送时主程序说技能用不了。 */
      refuseSkills: boolean
      /** 发送时主程序说没发出去。 */
      refuseSend: boolean
      /** 发送时主程序说这段对话里的图片或内容太多，再也发不出去。 */
      refuseTooMuch: boolean
      disabledChatKey: boolean
      sendBlock?: 'reinstall' | 'no-models' | 'reselect'
      modelRestriction?: string
      expiredCatalog: boolean
      /** 新建对话时主程序先不回话，叫它才回。 */
      holdCreate: boolean
      releaseCreate(): void
      /** 主程序还没回话。放开以前，正在发的那一句停在那里。 */
      holdSend: boolean
      /** 这个名字的文件夹在电脑上被移走了，里面的旧对话发不出去，现在用着它的项目也不可用。 */
      goneFolder: string | null
      /** 读一个工具的对话名单时主程序说读不出来。地址里写 `lists=refused` 就一打开就是这样。 */
      refuseLists: boolean
      /** 主程序说不出哪条看没看过、在不在原版里开着。 */
      refuseStatus: boolean
      /** 刷新正文时可以先挂起或让它失败，名单和未读状态仍正常。 */
      beforeRead?(): Promise<boolean>
      /** 退出期间做完的只留在存档里，重新登录后才读到。 */
      finish(conversationId: string, text?: string, whileAway?: boolean): void
      /** Mac 上进了、出了全屏。 */
      setFullScreen(fullScreen: boolean): void
      signIn(userId: number): void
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

let person = readStored<number | null>('person', 7)
let revision = 1

const sampleProviders: Readonly<Record<SampleToolId, string>> = { codex: 'codex', 'claude-code': 'claude', deepseek: 'dsh' }
const switchAccounts = new URLSearchParams(location.search).has('switchAccounts')

function toSampleConversation(providerId: string, { id, title, status, updatedAt, projectName }: ToolConversation, pinned: boolean): ChatConversationDetail {
  const stopped = { running: 'running', waiting: 'awaiting-answer', failed: 'failed' } as const
  return createFakeConversation(`${providerId}-${id}`, {
    providerId, title, pinned,
    // 示例里的时间是某一天的，挪到现在。
    updatedAt: new Date(Date.parse(updatedAt) + Date.now() - toolNow.getTime()).toISOString(),
    runState: status ? stopped[status] : 'idle',
    activeTurnId: switchAccounts && status === 'running' ? `active-${id}` : null,
    projectFolder: projectName === undefined ? { folderId: `workspace-${id}`, displayName: '默认工作区', isDefaultWorkspace: true } : { folderId: `folder-${id}`, displayName: projectName, isDefaultWorkspace: false },
    messages: [createFakeMessage(`ask-${id}`, `turn-${id}`, 'user', title), createFakeMessage(`answer-${id}`, `turn-${id}`, 'assistant', '已完成')],
    ...(status === 'waiting' ? { hasPendingRequest: true, pendingRequestKind: 'question' as const } : {}),
  })
}

interface Sample {
  readonly detail: ChatConversationDetail
  readonly status: TalkStatus
}

/** 主程序另外记着的：最后一次回答、什么时候看过、在不在原版里开着。 */
type TalkStatus = Pick<ChatConversationStatus, 'nativeState' | 'answeredAt' | 'readAt'>

/** 地址里写 `talks=sample` 时，一打开就有几个工具、十来个项目的对话。 */
function listSamples(): ReadonlyArray<Sample> {
  if (new URLSearchParams(location.search).get('talks') !== 'sample') return []
  return (Object.keys(sampleTalks) as SampleToolId[]).flatMap((tool) => {
    const { pinned, projects } = sampleTalks[tool]
    const draw = (talk: ToolConversation, isPinned: boolean): Sample => {
      const detail = toSampleConversation(sampleProviders[tool], talk, isPinned)
      return { detail, status: { nativeState: talk.openInNativeApp ? 'open' : 'unknown', answeredAt: talk.unread ? detail.updatedAt : null, readAt: null } }
    }
    return [...pinned.map((talk) => draw(talk, true)), ...projects.flatMap(({ conversations: talks }) => talks.map((talk) => draw(talk, false)))]
  })
}

/** 地址里写 `twins=1` 时，另有一个同名的项目，在别的文件夹底下。 */
function listTwins(): ReadonlyArray<ChatConversationDetail> {
  if (!new URLSearchParams(location.search).has('twins')) return []
  return ['核对去年的进货单', '导出去年的供应商'].map((title, index) => createFakeConversation(`codex-twin-${index}`, {
    title,
    updatedAt: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
    projectFolder: { folderId: `folder-twin-${index}~2025 年归档`, displayName: '进货表整理', isDefaultWorkspace: false },
    messages: [createFakeMessage(`ask-twin-${index}`, `twin-${index}`, 'user', title), createFakeMessage(`answer-twin-${index}`, `twin-${index}`, 'assistant', '已完成')],
  }))
}

function loadConversations() {
  return new Map(readStored<Array<[string, ChatConversationDetail]>>(`conversations:${person}`, [...listSamples().map(({ detail }) => detail), ...listTwins()].map((detail) => [detail.conversationId, detail])))
}

function loadStatuses() {
  return new Map(readStored<Array<[string, TalkStatus]>>(`statuses:${person}`, listSamples().map(({ detail, status }) => [detail.conversationId, status])))
}

let conversations = loadConversations()
let statuses = loadStatuses()

function keepStatus(id: string, change: Partial<TalkStatus>) {
  statuses.set(id, { nativeState: 'unknown', answeredAt: null, readAt: null, ...statuses.get(id), ...change })
  writeStored(`statuses:${person}`, [...statuses])
  fake.emit.chat({ type: 'conversation-status-changed', sessionRevision: revision, conversationId: id })
}

/** 编号里 `~` 后面的是上一层文件夹，平常都在“工作”底下。 */
function projectIdOf({ projectFolder }: Pick<ChatConversationSummary, 'projectFolder'>): string {
  const parent = projectFolder.folderId.split('~')[1]
  return projectFolder.isDefaultWorkspace ? 'loose' : `project-${projectFolder.displayName}${parent === undefined ? '' : `~${parent}`}`
}

function parentNameOf(projectId: string): string {
  return projectId.split('~')[1] ?? '工作'
}

/** 项目现在用着的文件夹。重新选过的是新选的那个，不是旧对话里的。 */
function findProjectFolder(projectId: string) {
  const settings = readProjectSettings()
  const first = groupChatProjects([...conversations.values()], projectIdOf, settings).get(projectId)?.[0]
  if (!first || first.projectFolder.isDefaultWorkspace) return null
  const displayName = settings[projectId]?.linked?.displayName ?? first.projectFolder.displayName
  return displayName === window.homeHost.goneFolder ? null : { ...first.projectFolder, displayName }
}

function readProjectSettings() {
  return readStored<Record<string, ChatProjectPreference>>(`projects:${person}`, {})
}

/** 选文件夹的窗口里选中的那个，每次都是新的一次选择。 */
function chooseFolder(displayName: string) {
  return { folderId: `folder-${displayName}`, displayName, isDefaultWorkspace: false }
}

function movedFolder(id: string) {
  const source = conversations.get(id)
  if (!source || source.projectFolder.displayName !== window.homeHost.goneFolder) return
  const linked = readProjectSettings()[projectIdOf(source)]?.linked
  return linked && chooseFolder(linked.displayName)
}

function keepConversation(detail: ChatConversationDetail) {
  conversations.set(detail.conversationId, detail)
  writeStored(`conversations:${person}`, [...conversations])
}

function changeConversation(id: string, change: Partial<ChatConversationDetail>) {
  const detail = conversations.get(id)
  if (!detail) return refused('CONVERSATION_NOT_FOUND', '对话已关闭，请重新打开。')
  const changed = { ...detail, ...change }
  keepConversation(changed)
  fake.emit.chat({ type: 'conversation-updated', sessionRevision: revision, conversation: changed })
  return ok(changed)
}

function currentSession() {
  const session = createFakeSession({ userId: person, revision })
  return { ...session, capabilities: { ...session.capabilities, supportsSavedAccountSwitch: switchAccounts } }
}

function changePerson(next: number | null) {
  person = next
  revision += 1
  writeStored('person', person)
  conversations = loadConversations()
  statuses = loadStatuses()
  fake.emit.account({ type: 'session-changed', sessionRevision: revision, session: currentSession() })
  if (person !== null) fake.emit.chat({ type: 'account-scope-reset', sessionRevision: revision, lease: { siteId: 'xm', userId: person, sessionRevision: revision } })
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
    getSession: async () => ok(currentSession()),
    listSavedAccounts: async () => ok([]),
    async logout() {
      changePerson(null)
      return ok({ loggedOut: true as const, sessionRevision: revision })
    },
  },
  chat: {
    listProviders: async () => {
      if (window.homeHost.expiredCatalog) return refused('UNAUTHENTICATED', '当前账号未登录或登录已过期，请重新登录后再试。')
      const unavailableReason = window.homeHost.modelRestriction
      if (!unavailableReason) return ok(catalog)
      return ok(createFakeCatalog([createFakeProvider('codex', { availability: 'not-configured', unavailableReason, models: [] })]))
    },
    getDefaults: async ({ providerId }: { providerId: string }) => ok({ providerId, modelId: `${providerId}-large`, reasoningEffort: 'medium', permissionMode: 'ask', interactionMode: 'default', fastMode: null, missingNotices: [] }),
    setDefaultProvider: async () => ok({}),
    async listConversations({ providerId, unfinishedOnly }: { readonly providerId?: string; readonly unfinishedOnly?: true } = {}) {
      if (unfinishedOnly) {
        const turn = readStored<{ conversationId: string; turnId: string } | null>(`unfinished:${person}`, null)
        const detail = turn && conversations.get(turn.conversationId)
        return ok({ items: detail ? [detail] : [], unfinishedTurnId: turn?.turnId, nextCursor: null, hasMore: false })
      }
      calls.push(['list', { providerId }])
      if (providerId !== undefined && window.homeHost.refuseLists) return refused('CONVERSATION_RECORDS_UNREADABLE', '对话列表读不出来')
      const items = [...conversations.values()].filter((detail) => providerId === undefined || detail.providerId === providerId)
      return ok({ items: items.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)), nextCursor: null })
    },
    listProjects: async (input: ChatListProjectsInput = {}) => ok(buildChatProjectPage([...conversations.values()], input, projectIdOf, readProjectSettings(), parentNameOf)),
    async getConversationStatus() {
      if (window.homeHost.refuseStatus) return refused('CONVERSATION_RECORDS_UNREADABLE', '对话状态读不出来')
      const items = [...conversations.values()].map(({ conversationId, providerId }) => {
        const { nativeState = 'unknown', answeredAt = null, readAt = null } = statuses.get(conversationId) ?? {}
        return { conversationId, readSessionId: `session-${revision}`, providerId, nativeState, canOpenInNativeApp: false, readAt, answeredAt, unread: answeredAt !== null && (readAt === null || answeredAt > readAt) }
      })
      return ok({ items, tools: [] })
    },
    async markConversationRead(input: ChatMarkReadInput) {
      calls.push(['read', input])
      if ((statuses.get(input.conversationId)?.answeredAt ?? null) !== input.answeredAt) return ok({ marked: false })
      keepStatus(input.conversationId, { readAt: new Date().toISOString() })
      return ok({ marked: true })
    },
    async updateProject(input: ChatUpdateProjectInput) {
      calls.push(['project', input])
      const settings = readProjectSettings()
      const members = groupChatProjects([...conversations.values()], projectIdOf, settings).get(input.projectId)
      if (!members || !applyChatProjectUpdate(settings, members, input)) return refused('INVALID_INPUT', '操作未完成，请重试。')
      writeStored(`projects:${person}`, settings)
      return ok({ updated: true as const })
    },
    async forkConversationToCli(input: { conversationId: string; replacementId: string }) {
      calls.push(['fork', input])
      const source = conversations.get(input.conversationId)
      const folder = movedFolder(input.conversationId)
      if (!source || !folder || folder.folderId !== input.replacementId) return refused('PROJECT_FOLDER_NOT_FOUND', '请重新选择文件夹')
      const detail = {
        ...source, conversationId: `copy-${source.conversationId}`, title: '接续 · ' + source.title, projectFolder: folder,
        updatedAt: new Date().toISOString(), pinned: false,
      }
      keepConversation(detail)
      fake.emit.chat({ type: 'conversation-created', sessionRevision: revision, conversation: detail })
      return ok({ forked: true, originalConversationId: source.conversationId, forkedSessionRef: detail.conversationId, originalUnchanged: true })
    },
    async reselectProjectFolder(input: { readonly projectId: string }) {
      calls.push(['reselect', input])
      const settings = readProjectSettings()
      // 跟主程序一样只认真的项目，没选过文件夹的那一组不算。
      const members = groupChatProjects([...conversations.values()], projectIdOf, settings).get(input.projectId)
      if (!members || members[0].projectFolder.isDefaultWorkspace) return refused('INVALID_INPUT', '操作未完成，请重试。')
      const folder = chooseFolder('进货表整理（新）')
      settings[input.projectId] = { ...settings[input.projectId], linked: { ids: [projectIdOf({ projectFolder: folder })], displayName: folder.displayName } }
      writeStored(`projects:${person}`, settings)
      return ok({ canceled: false, folder })
    },
    async updateConversation({ conversationId, dismissUnfinishedTurnId, ...change }: { readonly conversationId: string; readonly title?: string; readonly pinned?: boolean; readonly dismissUnfinishedTurnId?: string }) {
      if (dismissUnfinishedTurnId !== undefined) {
        const turn = readStored<{ conversationId: string; turnId: string } | null>(`unfinished:${person}`, null)
        if (turn?.conversationId !== conversationId || turn.turnId !== dismissUnfinishedTurnId) return refused('TURN_MISMATCH', '提示已变化')
        writeStored(`unfinished:${person}`, null)
        return ok(conversations.get(conversationId))
      }
      calls.push(['update', { conversationId, ...change }])
      return changeConversation(conversationId, change)
    },
    async removeConversation({ conversationId }: { readonly conversationId: string }) {
      calls.push(['remove', { conversationId }])
      conversations.delete(conversationId)
      writeStored(`conversations:${person}`, [...conversations])
      fake.emit.chat({ type: 'conversation-removed', sessionRevision: revision, conversationId })
      return ok({ removed: true })
    },
    async selectProjectFolder() {
      calls.push(['select-folder', {}])
      return ok({ canceled: false, folder: { folderId: 'folder-1', displayName: '网店', isDefaultWorkspace: false } })
    },
    async selectAttachments({ files }: Parameters<ChatBridgeService['selectAttachments']>[0] = {}) {
      calls.push(files ? ['drop', files.map(({ name, bytes }) => [name, bytes.length])] : ['select-attachments'])
      if (files) return ok({ canceled: false, added: files.map(({ name, sizeBytes }) => ({ attachmentId: name, name, kind: 'text', sizeBytes })), limits: catalog.attachmentLimits })
      const picture = window.homeHost.nextPicture ?? { attachmentId: 'picture-1', name: '订单.png' }
      delete window.homeHost.nextPicture
      return ok({ canceled: false, added: [{ ...picture, kind: 'image', sizeBytes: 42 }], limits: catalog.attachmentLimits })
    },
    async getProjectFolderStatus(input: Parameters<ChatBridgeService['getProjectFolderStatus']>[0]) {
      if ('conversationId' in input) {
        const folder = movedFolder(input.conversationId)
        return ok(folder ? { available: true, replacementId: folder.folderId } : { available: false })
      }
      calls.push(['folder-status', input])
      return ok({ available: findProjectFolder(input.projectId) !== null })
    },
    async getToolColumnPreferences({ providerId }: { readonly providerId: string }) {
      return ok(readStored<Record<string, ChatToolColumnPreferences>>(`columns:${person}`, {})[providerId] ?? { collapsed: false, order: 'project' })
    },
    async updateToolColumnPreferences({ providerId, ...change }: ChatUpdateToolColumnPreferencesInput) {
      calls.push(['column', { providerId, ...change }])
      const saved = readStored<Record<string, ChatToolColumnPreferences>>(`columns:${person}`, {})
      const next = { ...(saved[providerId] ?? { collapsed: false, order: 'project' as const }), ...change }
      writeStored(`columns:${person}`, { ...saved, [providerId]: next })
      return ok(next)
    },
    async openProjectFolder(input: ChatOpenProjectFolderInput) {
      calls.push(['open-folder', input])
      const { folderProblem } = window.homeHost
      if (input.projectId !== undefined && !findProjectFolder(input.projectId)) return refused('PROJECT_FOLDER_NOT_FOUND', '无法确认工作文件夹，请重新选择。')
      return folderProblem === null ? ok({ opened: true }) : refused('PROJECT_FOLDER_NOT_FOUND', folderProblem)
    },
    async createConversation(input: { readonly providerId: string; readonly title?: string; readonly projectFolderId?: string; readonly projectId?: string }) {
      calls.push(['create', input])
      if (window.homeHost.holdCreate) await new Promise<void>((resolve) => { window.homeHost.releaseCreate = resolve })
      const { providerId, title = '新对话', projectFolderId, projectId } = input
      if (projectId !== undefined && projectFolderId !== undefined) return refused('INVALID_INPUT', '操作未完成，请重试。')
      const inProject = projectId === undefined ? undefined : findProjectFolder(projectId)
      if (inProject === null) return refused('PROJECT_FOLDER_NOT_FOUND', '无法确认工作文件夹，请重新选择。')
      const now = new Date().toISOString()
      const detail = createFakeConversation(`chat-${conversations.size + 1}`, {
        providerId, title, createdAt: now, updatedAt: now,
        ...(inProject && { projectFolder: inProject }),
        ...(projectFolderId === undefined ? {} : { projectFolder: { folderId: projectFolderId, displayName: projectFolderId.startsWith('folder-1') ? '网店' : projectFolderId.slice('folder-'.length), isDefaultWorkspace: false } }),
      })
      keepConversation(detail)
      fake.emit.chat({ type: 'conversation-created', sessionRevision: revision, conversation: detail })
      return ok(detail)
    },
    async getConversation({ conversationId }: { conversationId: string }) {
      if (window.homeHost.beforeRead && !await window.homeHost.beforeRead()) return refused('CONVERSATION_RECORDS_UNREADABLE', '对话内容读不出来')
      return ok(conversations.get(conversationId))
    },
    async listDrafts() {
      if (person === null) return refused('UNAUTHENTICATED', '请先登录')
      const drafts = readStored<ChatDraft[]>(`drafts:${person}`, [])
      // 模拟选择框只有「网店」。先有过这个项目，再给重开的首页新的编号。
      const known = readStored<boolean>(`shopDraft:${person}`, false) && findProjectFolder('project-网店')
      const homeFolder = known ? { ...known, folderId: 'folder-1-reopened' } : null
      return ok({ owner: { siteId: 'xm', userId: person }, maxTextLength: 200, drafts, homeFolder })
    },
    async saveDraft(input: ChatSaveDraftInput) {
      calls.push(['draft', input])
      const { owner, homeFolderId, ...draft } = input
      if (owner.userId !== person) return refused('ACCOUNT_SWITCHED', '账号已切换')
      if (draft.conversationId === null) writeStored(`shopDraft:${person}`, !!homeFolderId?.startsWith('folder-1'))
      const others = readStored<ChatDraft[]>(`drafts:${person}`, []).filter(({ conversationId }) => conversationId !== draft.conversationId)
      writeStored(`drafts:${person}`, draft.text.trim() || draft.unconfirmedText ? [...others, draft] : others)
      return ok({ kept: true })
    },
    async sendMessage(input: ChatSendMessageInput) {
      calls.push(['send', input])
      if (window.homeHost.holdSend) return new Promise(() => undefined)
      const { goneFolder, refuseSend } = window.homeHost
      switch (window.homeHost.sendBlock) {
        case 'reinstall': return { ok: false, error: { code: 'PROVIDER_UNAVAILABLE', customerMessage: '请在星芒里重新安装 Codex。', actionHint: 'install-tool', retryable: false } }
        case 'no-models': return { ok: true, data: { accepted: false, blocked: { code: 'TOOL_NOT_CONFIGURED', customerMessage: '当前账号没有可供这个工具使用的模型。', actionHint: 'configure-tool' } } }
        case 'reselect': return refused('PROJECT_FOLDER_NOT_FOUND', '请重新选择这段对话的工作文件夹，再继续。')
      }
      if (window.homeHost.disabledChatKey) return refused('TOOL_NOT_CONFIGURED', '对话用的 API Key 被你停用了')
      if (goneFolder !== null && conversations.get(input.conversationId)?.projectFolder.displayName === goneFolder) return refused('PROJECT_FOLDER_NOT_FOUND', '找不到这段对话的工作文件夹，可能已改名、移走或删除。请恢复原来的文件夹，或新建对话。')
      if (window.homeHost.refuseTooMuch) return refused('ATTACHMENT_LIMIT_EXCEEDED', '这个对话里的图片或内容太多')
      if (refuseSend) return refused('SERVER_ERROR', '消息没有发送，请重试')
      if (input.skillIds?.length && window.homeHost.refuseSkills) return refused('SKILL_UNAVAILABLE', '没有找到所选的技能，可能已被移除、停用或改名。')
      const result = answer(input)
      if (result.ok && readStored(`unfinished:${person}`, null)) {
        const message = conversations.get(input.conversationId)?.messages.at(-2)
        if (message) fake.emit.chat({ type: 'turn-started', sessionRevision: revision, conversationId: input.conversationId, turnId: result.data.turnId, message })
      }
      return result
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

/** 这台电脑上装着 Codex 桌面端，别的原版都没装。 */
const agentsSnapshot = { accountLabel: '当前账号', tools: [{ id: 'codex-desktop', status: { kind: 'installed', version: '1.0', updateVersion: null } }] } as unknown as AgentsSnapshot
const agentListeners = new Set<(event: AgentsDomainEvent) => void>()
const agents = {
  getSnapshot: async () => ok(agentsSnapshot),
  async launch(input: { readonly toolId: AgentToolId; readonly conversationId?: string }) {
    calls.push(['launch', input])
    for (const listener of agentListeners) listener({ type: 'notice', action: 'launch', sessionRevision: revision, ...input, tone: 'success', message: '已打开原版' })
    return ok({ accepted: true })
  },
  subscribe(listener: (event: AgentsDomainEvent) => void) {
    agentListeners.add(listener)
    return () => { agentListeners.delete(listener) }
  },
}

/** 只看走没走到那一页，不搬整页过来。 */
function examplePage(id: FeatureId, title: string): HostPage {
  return { id, requires: [], render: () => <div className="page-surface"><h1>{title}</h1></div> }
}

/** 跟装好的星芒一样的左侧栏：少写一个，截出来的图就少一个入口，看图的人会当成软件里没有了。 */
const examplePages = [
  examplePage('apps', '应用中心页'),
  examplePage('automations', '自动任务页'),
  examplePage('skills', '技能插件页'),
  examplePage('coding', '智能编程页'),
  examplePage('canvas', '无限画布页'),
  examplePage('bots', 'Bot 页'),
  examplePage('group-chat', 'AI 群聊页'),
  examplePage('mail', '邮件汇报页'),
  examplePage('agents', 'AI 智能体页'),
]

window.homeHost = {
  calls,
  skills: [
    { id: '周报整理', name: '周报整理', summary: '把零散的记录整理成一份周报' },
    { id: 'sales-report', name: 'sales-report', summary: 'Turn an order export into a sales report with totals, trends and a short summary for every single store' },
  ],
  folderProblem: null,
  refuseSkills: false,
  refuseSend: false,
  refuseTooMuch: false,
  disabledChatKey: false,
  expiredCatalog: new URLSearchParams(location.search).get('catalog') === 'expired',
  holdCreate: false,
  releaseCreate: () => undefined,
  holdSend: false,
  goneFolder: null,
  refuseLists: new URLSearchParams(location.search).get('lists') === 'refused',
  refuseStatus: new URLSearchParams(location.search).get('status') === 'refused',
  finish(id, text = '全部做完了', whileAway = false) {
    const detail = conversations.get(id)
    if (!detail) return
    const turnId = detail.activeTurnId ?? `finished-${detail.messages.length}`
    const message = createFakeMessage(`answer-${turnId}`, turnId, 'assistant', text)
    const now = new Date().toISOString()
    const change = { messages: [...detail.messages, message], runState: 'idle' as const, activeTurnId: null, hasPendingRequest: false, pendingRequestKind: undefined, updatedAt: now }
    if (whileAway) {
      keepConversation({ ...detail, ...change })
      statuses.set(id, { nativeState: 'unknown', answeredAt: now, readAt: null })
      writeStored(`statuses:${person}`, [...statuses])
      return
    }
    fake.emit.chat({ type: 'turn-completed', sessionRevision: revision, conversationId: id, turnId, message, contextUsage: detail.contextUsage })
    changeConversation(id, change)
    keepStatus(id, { answeredAt: now })
  },
  setFullScreen(fullScreen) {
    fake.emit.window({ type: 'state-changed', state: { ...fakeWindowState, platform: 'macos', fullScreen } })
  },
  signIn: changePerson,
  setCodexInstalled(installed) {
    catalog = createFakeCatalog(listProviders(installed), 'dsh')
    fake.emit.chat({ type: 'providers-changed', sessionRevision: revision, snapshot: catalog })
  },
}

const accessListeners = new Set<(event: UiAccessChangedEvent) => void>()
const access = {
  async list() {
    return ok({
      entries: [{
        entryId: '3', name: '我的对话', tail: 'X123', usedAmount: 0, remainingAmount: 3, unlimited: false, expiresAt: null,
        status: window.homeHost.disabledChatKey ? 'disabled' : 'enabled', usage: { consumers: ['首页对话（GPT 模型）'], automatic: true },
      }],
      incomplete: false, canEnable: true, sessionRevision: revision,
      expandedGroups: { local: true, other: true, stopped: false },
    })
  },
  async enable(input: { readonly entryId: string }) {
    calls.push(['enable', input])
    window.homeHost.disabledChatKey = false
    for (const listener of accessListeners) listener({ type: 'access-changed', sessionRevision: revision })
    return ok({ enabled: true })
  },
  async saveGroups() {
    calls.push(['saveGroups'])
    return ok({ saved: true })
  },
  subscribe(listener: (event: UiAccessChangedEvent) => void) {
    accessListeners.add(listener)
    return () => { accessListeners.delete(listener) }
  },
}

const bridge = {
  ...fake.bridge,
  domains: { list: async () => ok({ ready: ['skills', 'agents', 'access'], failed: [] }), forSession: () => ({ skills, agents, access }) },
} as unknown as XingmangUiBridgeApi

createRoot(document.getElementById('root')!).render(<HostApp bridge={bridge} pages={examplePages} />)
