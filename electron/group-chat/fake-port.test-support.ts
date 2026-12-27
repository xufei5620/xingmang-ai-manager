import fs from 'node:fs'
import path from 'node:path'
import type { ChatMessageAttachmentInput } from '../native-chat/types'
import type { GroupChatConversationInput, GroupChatFolderOwner, GroupChatFolderPort, GroupChatPort, GroupChatSendOutcome, GroupChatTurnEvent } from './port'
import type { GroupChatLease, GroupChatMemberOption, GroupChatPendingResponse } from './types'

/** 假的三家 AI：不连网、不花钱，什么时候出字、做完、断掉都由用例说了算。 */

type EventBody<TEvent> = TEvent extends unknown ? Omit<TEvent, 'conversationId' | 'turnId'> : never

export interface FakeSend {
  readonly lease: GroupChatLease
  readonly providerId: string
  readonly conversationId: string
  readonly clientRequestId: string
  readonly text: string
  readonly turnId: string
  readonly attachments: readonly ChatMessageAttachmentInput[]
}

export class FakeGroupChatPort implements GroupChatPort {
  readonly sends: FakeSend[] = []
  readonly stops: string[] = []
  readonly responses: GroupChatPendingResponse[] = []
  readonly folders = new Map<string, string>()
  readonly unavailable = new Set<string>()
  readonly storedAnswers = new Map<string, string>()
  readonly closes: string[] = []
  confirmStops = true
  confirmCloses = true
  beforeStopReturns: (() => Promise<void>) | null = null
  outcome: ((send: FakeSend) => GroupChatSendOutcome | Promise<GroupChatSendOutcome>) | null = null
  beforeOpen: ((providerId: string) => Promise<void>) | null = null
  private readonly listeners = new Set<(event: GroupChatTurnEvent) => void>()

  async listMembers(): Promise<GroupChatMemberOption[]> {
    return [['dsh', 'DeepSeek'], ['codex', 'Codex'], ['claude', 'Claude Code'], ['grok', 'Grok']].map(([providerId, displayName]) => ({
      providerId,
      displayName,
      available: !this.unavailable.has(providerId),
      unavailableReason: this.unavailable.has(providerId) ? '未安装' : null,
      billingSource: 'xingmang-account',
    }))
  }

  async openConversation(input: { providerId: string; folderPath: string }): Promise<{ conversationId: string }> {
    await this.beforeOpen?.(input.providerId)
    const conversationId = `${input.providerId}-${this.folders.size + 1}`
    this.folders.set(conversationId, input.folderPath)
    return { conversationId }
  }

  async send(input: GroupChatConversationInput & { clientRequestId: string; text: string; attachments: readonly ChatMessageAttachmentInput[] }): Promise<GroupChatSendOutcome> {
    const send = {
      lease: input.lease,
      providerId: input.conversationId.replace(/-\d+$/, ''),
      conversationId: input.conversationId,
      clientRequestId: input.clientRequestId,
      text: input.text,
      turnId: `turn-${this.sends.length + 1}`,
      attachments: input.attachments,
    }
    this.sends.push(send)
    return this.outcome ? this.outcome(send) : { status: 'accepted', turnId: send.turnId }
  }

  async stop({ conversationId }: { conversationId: string }): Promise<{ closed: boolean }> {
    this.stops.push(conversationId)
    if (this.confirmStops) this.emit(this.last(conversationId.replace(/-\d+$/, '')), { type: 'stopped', hasProgress: true })
    const closed = this.confirmStops
    await this.beforeStopReturns?.()
    return { closed }
  }

  async close({ conversationId }: { conversationId: string }): Promise<{ closed: boolean }> {
    this.closes.push(conversationId)
    return { closed: this.confirmCloses }
  }

  async respond({ response }: { response: GroupChatPendingResponse }): Promise<void> {
    this.responses.push(response)
  }

  async readAnswer({ conversationId }: GroupChatConversationInput): Promise<string | null> {
    return this.storedAnswers.get(conversationId) ?? null
  }

  subscribe(listener: (event: GroupChatTurnEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  last(providerId: string): FakeSend {
    const send = this.sends.filter((candidate) => candidate.providerId === providerId).at(-1)
    if (!send) throw new Error(`${providerId} was not sent anything`)
    return send
  }

  emit(send: Pick<FakeSend, 'conversationId' | 'turnId'>, body: EventBody<GroupChatTurnEvent>): void {
    const event = { ...body, conversationId: send.conversationId, turnId: send.turnId } as GroupChatTurnEvent
    for (const listener of this.listeners) listener(event)
  }

  /** 在这一家自己的文件夹里写几个文件，然后说做完了。 */
  finish(providerId: string, files: Record<string, string | null>, answer = '已完成'): void {
    const send = this.last(providerId)
    const folder = this.workFolder(providerId)
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(folder, name)
      if (content === null) fs.rmSync(file)
      else {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, content)
      }
    }
    this.emit(send, { type: 'completed', answer })
  }

  workFolder(providerId: string): string {
    const folder = this.folders.get(this.last(providerId).conversationId)
    if (!folder) throw new Error('conversation has no folder')
    return folder
  }
}

export class FakeFolders implements GroupChatFolderPort {
  readonly known = new Map<string, { name: string; path: string }>()
  readonly locked: string[] = []
  readonly makers: GroupChatFolderOwner[] = []

  constructor(private readonly root: string) {}

  add(folderId: string, files: Record<string, string>): string {
    const folder = path.join(this.root, folderId)
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(folder, name)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
    }
    this.known.set(folderId, { name: folderId, path: folder })
    return folder
  }

  async resolve(folderId: string) {
    return this.known.get(folderId) ?? null
  }

  async create(name: string, { siteId, userId }: GroupChatFolderOwner) {
    this.makers.push({ siteId, userId })
    const folderId = `made-${this.known.size + 1}`
    const folder = path.join(this.root, `${name}-${folderId}`)
    fs.mkdirSync(folder, { recursive: true })
    this.known.set(folderId, { name, path: folder })
    return { folderId, name, path: folder }
  }

  async withExclusiveWrite<TResult>(folderPath: string, work: () => Promise<TResult>): Promise<TResult> {
    this.locked.push(folderPath)
    return work()
  }
}
