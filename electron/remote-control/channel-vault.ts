import { appendRecentMessageId, emptyChannelSettings, type CodexRemoteBoundPeer, type CodexRemoteSettings, type CodexRemoteStore } from '../codex-remote-store'
import type { RemoteChannelId } from '../codex-remote-channel'
import { nextApprovalNumber } from '../codex-remote-service'

export interface ChannelRecord {
  readonly boundPeer: CodexRemoteBoundPeer | null
  readonly recentMessageIds: readonly string[]
  readonly accountLabel: string | null
}

/**
 * `<userData>/codex-remote/` 里跟经典界面共用的那份：凭据和绑定的人。只经过现成的 CodexRemoteStore 读写，
 * 格式不变。经典界面那边也开着一份、还会记住读过的内容，所以这里每次都重新读盘，不拿自己记着的旧样子去改。
 */
export interface ChannelVault {
  persistence(): 'durable' | 'session-only' | 'unavailable'
  /** 读不出来时抛错，不当成没绑过。 */
  read(channel: RemoteChannelId): Promise<ChannelRecord>
  update(channel: RemoteChannelId, mutate: (record: { boundPeer: CodexRemoteBoundPeer | null; accountLabel: string | null }) => void): Promise<void>
  rememberMessage(channel: RemoteChannelId, messageId: string): Promise<void>
  /** 跟经典界面接着数：手机上还留着上次的「同意 3」，不能落到这次的第 3 条头上。 */
  takeApprovalNumber(): Promise<number>
  readCredential(channel: RemoteChannelId): Promise<string | null>
  writeCredential(channel: RemoteChannelId, value: string | null): Promise<void>
}

class ReadOnly extends Error {}

export function createChannelVault(openStore: () => CodexRemoteStore): ChannelVault {
  // 没有密钥环的 Linux 上凭据只留在这一份的内存里，所以凭据一直用同一份。
  const credentials = openStore()
  let queue: Promise<unknown> = Promise.resolve()

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation, operation)
    queue = next.catch(() => undefined)
    return next
  }

  /** readSettings 读不出来时给空的；借 updateSettings 来读，它读不出来会报错。最后总是抛错，所以不写盘。 */
  async function readSettings(): Promise<CodexRemoteSettings> {
    let settings: CodexRemoteSettings | null = null
    await openStore().updateSettings((current) => {
      settings = structuredClone(current)
      throw new ReadOnly()
    }).catch((error: unknown) => {
      if (!(error instanceof ReadOnly)) throw error
    })
    if (!settings) throw new Error('没有读到遥控设置')
    return settings
  }

  return {
    persistence: () => credentials.credentialPersistence(),
    read: (channel) => enqueue(async () => {
      const settings = (await readSettings()).channels[channel]
      return {
        boundPeer: settings?.boundPeer ?? null,
        recentMessageIds: settings?.recentMessageIds ?? [],
        accountLabel: settings?.accountLabel ?? null,
      }
    }),
    update: (channel, mutate) => enqueue(async () => {
      await openStore().updateSettings((settings) => {
        const current = settings.channels[channel] ?? emptyChannelSettings()
        const next = { boundPeer: current.boundPeer, accountLabel: current.accountLabel }
        mutate(next)
        settings.channels[channel] = { ...current, ...next }
      })
    }),
    rememberMessage: (channel, messageId) => enqueue(async () => {
      await openStore().updateSettings((settings) => {
        const current = settings.channels[channel] ?? emptyChannelSettings()
        settings.channels[channel] = { ...current, recentMessageIds: appendRecentMessageId(current.recentMessageIds, messageId) }
      })
    }),
    takeApprovalNumber: () => enqueue(async () => {
      let number = 1
      await openStore().updateSettings((settings) => {
        number = nextApprovalNumber(settings.lastApprovalNumber)
        settings.lastApprovalNumber = number
      })
      return number
    }),
    readCredential: (channel) => credentials.readCredential(channel),
    writeCredential: (channel, value) => credentials.writeCredential(channel, value),
  }
}
