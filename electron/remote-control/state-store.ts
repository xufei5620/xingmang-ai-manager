import path from 'node:path'
import { isRemoteChannelId, type RemoteChannelId } from '../codex-remote-channel'
import { isRecord } from '../input-guards'
import { ensureSafeDataDirectory, readSafeUtf8File, writeAtomicSafeUtf8File } from '../safe-local-data'
import type { RemoteControlPreferences } from '../ui-bridge/core/remote-control-contract'
import type { HostedChatProviderId } from './hosted-chat-port'

// 手机遥控自己的那份本地数据：绑定属于哪个星芒账号、开关、每个账号在手机上选的对话、最近的发送编号。
// 凭据和绑定的人仍在 codex-remote/ 里，格式不变，换回经典界面不用重新连接。

const fileName = 'state.json'
const label = '手机遥控设置'
const maximumBytes = 512 * 1024
const maximumAccounts = 20
export const maximumConversations = 20
export const maximumSends = 100
const maximumTitleLength = 60
const maximumPathLength = 4096

export const stateUnreadableMessage = '暂时无法读取手机遥控设置，原有设置未改动。请稍后重试，仍不行请联系客服。'
export const stateNotSavedMessage = '暂时无法保存手机遥控设置，这次没有改动，请稍后重试。'

export type SendOutcome = 'sending' | 'accepted' | 'not-sent' | 'unknown'

/** 只有编号和结果，不存手机上说了什么。 */
export interface SendRecord {
  readonly number: string
  readonly conversationId: string
  readonly outcome: SendOutcome
  readonly at: number
}

export interface PhoneConversation {
  readonly id: string
  readonly providerId: HostedChatProviderId
  readonly title: string
  /** 完整位置，只在主进程里用，不发到手机，也不给界面。 */
  readonly projectPath: string | null
  readonly updatedAt: number
}

export interface AccountState {
  preferences: RemoteControlPreferences
  conversations: PhoneConversation[]
  currentConversationId: string | null
  sends: SendRecord[]
}

export interface ChannelOwner {
  /** `站点:用户编号`。 */
  readonly account: string
  /** 在电脑上点开时绑着的那个人在平台上的编号；还没配对是 null。换成了别人就不替他自动打开。 */
  readonly person: string | null
}

export interface RemoteControlState {
  version: 1
  /** 每个渠道的绑定属于哪个账号、绑的是谁。以前绑的没有记，谁先在电脑上打开算谁的。 */
  owners: Partial<Record<RemoteChannelId, ChannelOwner>>
  accounts: Record<string, AccountState>
}

export class RemoteStateError extends Error {}

export const defaultPreferences: RemoteControlPreferences = { notifyOnRequest: true, notifyOnComplete: true, viewOnly: false, autoStart: false }

function emptyState(): RemoteControlState {
  return { version: 1, owners: {}, accounts: {} }
}

export function emptyAccountState(): AccountState {
  return { preferences: defaultPreferences, conversations: [], currentConversationId: null, sends: [] }
}

function isBoundedString(value: unknown, maximum: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum
}

function isAccountKey(value: unknown): value is string {
  return typeof value === 'string' && /^(?:xm|api):[1-9]\d{0,15}$/.test(value)
}

function parseOwner(value: unknown): ChannelOwner | null {
  if (!isRecord(value)) return null
  const { account, person } = value
  return isAccountKey(account) && (person === null || isBoundedString(person, 256)) ? { account, person } : null
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parsePreferences(value: unknown): RemoteControlPreferences | null {
  if (!isRecord(value)) return null
  const { notifyOnRequest, notifyOnComplete, viewOnly, autoStart } = value
  if (typeof notifyOnRequest !== 'boolean' || typeof notifyOnComplete !== 'boolean') return null
  if (typeof viewOnly !== 'boolean' || typeof autoStart !== 'boolean') return null
  return { notifyOnRequest, notifyOnComplete, viewOnly, autoStart }
}

function parseConversation(value: unknown): PhoneConversation | null {
  if (!isRecord(value)) return null
  const { id, providerId, title, projectPath, updatedAt } = value
  if (!isBoundedString(id, 256) || !isBoundedString(title, maximumTitleLength) || !isTime(updatedAt)) return null
  if (providerId !== 'dsh' && providerId !== 'codex' && providerId !== 'claude') return null
  if (projectPath !== null && !(isBoundedString(projectPath, maximumPathLength) && path.isAbsolute(projectPath))) return null
  return { id, providerId, title, projectPath, updatedAt }
}

function parseSend(value: unknown): SendRecord | null {
  if (!isRecord(value)) return null
  const { number, conversationId, outcome, at } = value
  if (!isBoundedString(number, 64) || !isBoundedString(conversationId, 256) || !isTime(at)) return null
  if (outcome !== 'sending' && outcome !== 'accepted' && outcome !== 'not-sent' && outcome !== 'unknown') return null
  return { number, conversationId, outcome, at }
}

function parseList<T>(value: unknown, parse: (entry: unknown) => T | null, maximum: number): T[] | null {
  if (!Array.isArray(value)) return null
  const list: T[] = []
  for (const raw of value as readonly unknown[]) {
    const entry = parse(raw)
    if (entry === null) return null
    list.push(entry)
  }
  return list.slice(-maximum)
}

function parseAccount(value: unknown): AccountState | null {
  if (!isRecord(value)) return null
  const preferences = parsePreferences(value.preferences)
  const conversations = parseList(value.conversations, parseConversation, maximumConversations)
  const sends = parseList(value.sends, parseSend, maximumSends)
  const current = value.currentConversationId
  if (!preferences || !conversations || !sends || (current !== null && !isBoundedString(current, 256))) return null
  return { preferences, conversations, sends, currentConversationId: conversations.some(({ id }) => id === current) ? current : null }
}

/**
 * 认不出的一律算读不懂，不拿空的顶上：这里记着绑定属于谁、哪些消息已经发过，
 * 当成空的再存回去，就可能把别人的绑定算到自己头上，或者把发过的再发一遍。
 */
export function parseRemoteControlState(value: unknown): RemoteControlState | null {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.owners) || !isRecord(value.accounts)) return null
  const state = emptyState()
  for (const [channel, raw] of Object.entries(value.owners)) {
    const owner = parseOwner(raw)
    if (!isRemoteChannelId(channel) || !owner) return null
    state.owners[channel] = owner
  }
  for (const [key, raw] of Object.entries(value.accounts)) {
    const account = isAccountKey(key) ? parseAccount(raw) : null
    if (!account) return null
    state.accounts[key] = account
  }
  return state
}

/** 用过很多账号时只留最近的几个；正在改的那个和还绑着渠道的一定留着。 */
function trimAccounts(state: RemoteControlState, keep: string): void {
  const keys = Object.keys(state.accounts)
  const owners = new Set(Object.values(state.owners).map(({ account }) => account))
  const lastUsed = (key: string) => Math.max(0, ...state.accounts[key].sends.map(({ at }) => at), ...state.accounts[key].conversations.map(({ updatedAt }) => updatedAt))
  const removable = keys.filter((key) => key !== keep && !owners.has(key)).sort((left, right) => lastUsed(left) - lastUsed(right))
  for (const key of removable.slice(0, Math.max(0, keys.length - maximumAccounts))) delete state.accounts[key]
}

export interface RemoteControlStateStore {
  /** 还没有这份文件是空的；有但读不出来、读不懂抛 RemoteStateError。 */
  read(): Promise<Readonly<RemoteControlState>>
  /** 先写盘，写成了才算改了。`mutate` 里抛的错原样抛出，什么都不写。 */
  update(mutate: (state: RemoteControlState) => void, accountKey: string): Promise<Readonly<RemoteControlState>>
}

export function createRemoteControlStateStore(directory: string): RemoteControlStateStore {
  const file = path.join(directory, fileName)
  let known: RemoteControlState | null = null
  let queue: Promise<unknown> = Promise.resolve()

  async function load(): Promise<RemoteControlState> {
    if (known) return known
    let content: string | null
    try {
      content = await readSafeUtf8File(file, label, maximumBytes)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new RemoteStateError(stateUnreadableMessage)
      content = null
    }
    let state: RemoteControlState | null = null
    if (content === null) state = emptyState()
    else {
      try {
        state = parseRemoteControlState(JSON.parse(content))
      } catch {
        state = null
      }
    }
    if (!state) throw new RemoteStateError(stateUnreadableMessage)
    known = state
    return state
  }

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation, operation)
    queue = next.catch(() => undefined)
    return next
  }

  return {
    read: () => enqueue(load),
    update: (mutate, accountKey) => enqueue(async () => {
      const next = structuredClone(await load())
      next.accounts[accountKey] ??= emptyAccountState()
      mutate(next)
      for (const account of Object.values(next.accounts)) {
        account.conversations = account.conversations.slice(-maximumConversations)
        account.sends = account.sends.slice(-maximumSends)
      }
      trimAccounts(next, accountKey)
      const checked = parseRemoteControlState(next)
      if (!checked) throw new RemoteStateError(stateNotSavedMessage)
      try {
        ensureSafeDataDirectory(directory, label)
        await writeAtomicSafeUtf8File(file, `${JSON.stringify(checked)}\n`, label)
      } catch {
        // 系统的报错里带着路径，不往外传。
        throw new RemoteStateError(stateNotSavedMessage)
      }
      known = checked
      return checked
    }),
  }
}
