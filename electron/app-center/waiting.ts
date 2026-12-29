import type { SourceMessages } from '../message-center/types'
import type { AppCenterAppId, AppCenterPendingApprovalSummary } from '../ui-bridge/core/app-center-contract'
import type { MessageSource } from '../ui-bridge/core/messages-contract'
import type { AppActivityReport } from './service'

/** 哪一块的消息算在哪个应用头上。对话、分工、公告在应用中心没有卡片。 */
const waitingApps: Readonly<Partial<Record<MessageSource, AppCenterAppId>>> = {
  bots: 'companion',
  groupChat: 'compare',
  automations: 'automation',
  mail: 'mail',
}

const readTimeoutMs = 3_000
const coalesceMs = 200

export interface AppWaitingOptions {
  /** 消息中心用的那一份。各领域都建完以后才问。 */
  readonly sources: () => ReadonlyMap<MessageSource, SourceMessages>
  readonly onReadFailed: (source: MessageSource, error: unknown) => void
  readonly onChange: (appId: AppCenterAppId) => void
}

export interface AppWaiting {
  /** 等客户处理的，跟消息中心“待处理”那一类是同一批。哪一块没读到就写在 failedDomainIds 里。 */
  read(): Promise<AppActivityReport>
  dispose(): void
}

async function readInTime(source: SourceMessages) {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      source.read(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('等得太久')), readTimeoutMs) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function createAppWaiting({ sources, onReadFailed, onChange }: AppWaitingOptions): AppWaiting {
  const timers = new Map<MessageSource, NodeJS.Timeout>()
  let connected: readonly { readonly id: MessageSource; readonly appId: AppCenterAppId; readonly source: SourceMessages }[] | null = null
  let unsubscribes: readonly (() => void)[] = []

  function connect() {
    if (!connected) {
      connected = [...sources()].flatMap(([id, source]) => {
        const appId = waitingApps[id]
        return appId ? [{ id, appId, source }] : []
      })
      unsubscribes = connected.map(({ id, appId, source }) => source.subscribe(() => {
        if (timers.has(id)) return
        const timer = setTimeout(() => {
          timers.delete(id)
          onChange(appId)
        }, coalesceMs)
        timer.unref?.()
        timers.set(id, timer)
      }))
    }
    return connected
  }

  return {
    async read() {
      const failedDomainIds: string[] = []
      const items = await Promise.all(connect().map(async ({ id, appId, source }) => {
        try {
          const messages = await readInTime(source)
          const approvals = messages.filter(({ category }) => category === 'waiting').map((message): AppCenterPendingApprovalSummary => ({
            approvalId: `${id}:${message.key}`,
            appId,
            // 邮件的待处理项是故障，卡片要用原有提示，不能拿件数当待回复封数。
            kind: 'question',
            title: message.title,
            summary: message.detail,
            stepLabel: message.detail,
            createdAt: message.at ?? new Date().toISOString(),
          }))
          const mailPendingReplyCount = id === 'mail'
            ? messages.find((message) => message.category === 'task' && message.mailPendingReplyCount !== undefined)?.mailPendingReplyCount
            : undefined
          return { approvals, mailPendingReplyCount }
        } catch (error) {
          failedDomainIds.push(id)
          onReadFailed(id, error)
          return {}
        }
      }))
      return { items, failedDomainIds }
    },
    dispose() {
      for (const unsubscribe of unsubscribes) unsubscribe()
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
    },
  }
}
