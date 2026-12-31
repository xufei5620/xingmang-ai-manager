import { createUnattendedRateLimiter, type UnattendedRateLimiter } from '../../automations/unattended-rate-limiter'
import type { RealmAccountSiteId } from '../../realm-account-service'
import { isOffOnceRead } from '../../remote-feature-gate'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import { createUnattendedModelClient, type UnattendedModelClient } from '../../unattended-model/client'
import type { UiAccountTicket, UiDomainEnvironment } from './types'

export interface UnattendedParts {
  readonly model: UnattendedModelClient
  readonly limiter: UnattendedRateLimiter
}

const shared = new WeakMap<UiDomainEnvironment, UnattendedParts>()

export function resolveAccountSiteId({ siteId }: UiAccountLease): RealmAccountSiteId {
  return siteId === 'xm' ? 'solov' : 'solov-api'
}

/**
 * 没人看着时用 AI 的几个领域（Bot、邮件、自动任务）共用一个 60 秒计数器、一个模型入口。
 * 各建各的，加起来就会超过每分钟的上限。
 */
export function resolveUnattendedParts(environment: UiDomainEnvironment): UnattendedParts {
  const known = shared.get(environment)
  if (known) return known
  let epoch = 0
  let ticket: UiAccountTicket | null = null
  let person: string | null = null
  const parts: UnattendedParts = {
    limiter: createUnattendedRateLimiter(),
    model: createUnattendedModelClient({
      chat: {
        completeOnce(input) {
          const sending = environment.captureAccount()
          if (!sending) throw new Error('账号正在切换')
          return environment.currentBusiness().chatService.completeOnce({
            ...input,
            async beforeSend() {
              await input.beforeSend?.()
              // 交接写盘后仍须是刚才的账号。旧账号换走再换回，原来的票也已经作废。
              if (!sending.isCurrent()) throw new Error('账号正在切换')
            },
          })
        },
      },
      listGroups: () => environment.currentBusiness().chatCredentials.listGroups(),
      async listModels(group) {
        return (await environment.currentBusiness().chatCredentials.prepareGroup(group)).models
      },
      isDeepSeekOff: () => isOffOnceRead(environment.remoteFeatures, 'deepseek-models'),
      loadGroupHints: async () => await environment.hostOptions.accountGroupHints?.() ?? null,
      siteId() {
        const lease = environment.readAccountLease()
        return lease ? resolveAccountSiteId(lease) : undefined
      },
      currentAccount() {
        const lease = environment.readAccountLease()
        if (!lease) {
          person = null
          return null
        }
        const next = `${lease.siteId}:${lease.userId}`
        const latest = environment.captureAccount()
        // 退出过、换过别人的，就算又换回来，原来那张也不再有效，编号跟着加一。
        if (latest && (person !== next || !ticket?.isCurrent())) {
          epoch += 1
          person = next
          ticket = latest
        }
        if (!latest && person !== next) return null
        return { userId: lease.userId, epoch, transitioning: !latest }
      },
    }),
  }
  shared.set(environment, parts)
  return parts
}
