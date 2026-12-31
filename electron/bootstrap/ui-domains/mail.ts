import { safeStorage } from 'electron'
import { parseDayText } from '../../mail/mail-dates'
import { createMailService, type MailService, type MailServiceOptions } from '../../mail/mail-service'
import { buildMailMessages } from '../../mail/mail-notices'
import { createMailStore } from '../../mail/mail-store'
import type { RealmAccountService } from '../../realm-account-service'
import { mailWebUrls } from '../../mail/providers'
import type { OpenMailSocket } from '../../mail/imap-session'
import { requestUiPage } from '../../platform/renderer-delivery-bridge'
import { mailDigestOffMessage } from '../../remote-features'
import { resolveAllowedExternalUrl } from '../../security'
import { createExternalShellLauncher } from '../../system-shell'
import type { UiAccountLease } from '../../ui-bridge/core/common'
import type { MailDomainService } from '../../ui-bridge/core/mail-contract'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'
import { resolveUnattendedParts } from './unattended'

/** 模型入口和 60 秒计数器跟 Bot、自动任务共用一份，邮件自己不发请求。 */
export interface MailRuntimeParts extends Pick<MailServiceOptions, 'model' | 'limiter'> {
  /** 只给用例换成本机假邮箱。 */
  readonly openSocket?: OpenMailSocket
}

export interface MailRuntimeEnvironment extends Pick<UiDomainEnvironment, 'userDataDirectory' | 'runtimeLog' | 'accountSessionReady' | 'captureAccount' | 'notifyCustomer' | 'notifyWhenAway'> {
  readonly hostOptions: Pick<UiDomainEnvironment['hostOptions'], 'remoteFeatures' | 'externalShell'> & {
    readonly realmAccounts?: Pick<RealmAccountService, 'onSessionExpired'>
  }
}

function startTimer(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs)
  return () => { clearTimeout(timer) }
}

/** 系统通知会在锁屏上显示，系统自己也存一份没加密的，所以不写是谁来的信、信里说了什么。 */
export function describeReminder(dueDate: string): string {
  const day = parseDayText(dueDate)
  if (day === null) return '有一封邮件即将到期'
  const date = new Date(day * 86_400_000)
  return `有一封邮件将于 ${date.getUTCMonth() + 1} 月 ${date.getUTCDate()} 日到期`
}

export function createMailRuntime(environment: MailRuntimeEnvironment, parts: MailRuntimeParts): UiDomainRuntime<MailDomainService> {
  const { runtimeLog, hostOptions } = environment
  const externalShell = hostOptions.externalShell ?? createExternalShellLauncher()
  let disposed = false
  /** 准备退出以后，到退出、或者没退成为止：谁来叫都不重新打开。 */
  let suspended = false
  let transitioning = false
  let expired: UiAccountLease | null = null

  async function openUrl(url: string): Promise<boolean> {
    const allowed = resolveAllowedExternalUrl(url, mailWebUrls)
    if (allowed === null) return false
    try {
      await externalShell.openExternal(allowed)
      return true
    } catch {
      return false
    }
  }

  async function readFeatureOff(): Promise<string | null> {
    try {
      await hostOptions.remoteFeatures?.assertOn('mail-digest', mailDigestOffMessage)
      return null
    } catch {
      return mailDigestOffMessage
    }
  }

  const service: MailService = createMailService({
    createStore: (owner, isCurrent) => createMailStore({ userDataDirectory: environment.userDataDirectory, storage: safeStorage, owner, isCurrent }),
    model: parts.model,
    limiter: parts.limiter,
    now: () => new Date(),
    setTimer: startTimer,
    readFeatureOff,
    openUrl,
    notifyReminder({ reminderId, dueDate }, viewingMail) {
      const account = environment.captureAccount()
      if (!account) return
      // 只有前台邮件页会显示页内提醒，正看其他页面或已最小化时仍需系统提醒。
      const notify = viewingMail ? environment.notifyWhenAway : environment.notifyCustomer
      notify({
        // 这封信是客户自己点了「提前一天提醒」的，仍受桌面通知总开关控制。
        key: `mail:${reminderId}`, title: '邮件提醒', body: describeReminder(dueDate),
        onClick: () => { requestUiPage('mail', account.isCurrent) },
      })
    },
    // 只记出了什么类型的错：报错原文里可能带着路径、地址或信里的字（I13）。
    onError: (error) => { runtimeLog.log('error', 'main', 'mail.failed', '每日邮件有一步没有完成', { name: error instanceof Error ? error.name : typeof error }) },
    onRunFinished: (counts) => { runtimeLog.log('info', 'main', 'mail.run-finished', '每日邮件整理结束', { ...counts }) },
    ...(parts.openSocket ? { openSocket: parts.openSocket } : {}),
  })

  function applyAccount(lease: UiAccountLease | null): void {
    // 过期后密码输错了还没登上，继续停着，不能把同一个人的内存邮箱当成主动退出清掉。
    if (!lease && expired) return
    const skipMissed = expired !== null && lease?.siteId === expired.siteId && lease.userId === expired.userId
    expired = null
    void service.switchAccount(lease, skipMissed)
  }

  /** 打开软件、换好账号、没换成、没退成都叫它：按现在登录的是谁来。 */
  function followAccount(): void {
    // 正在换的时候问不出是谁，跟没登录分不开：那时叫下去，不能加密的电脑上会把邮箱忘掉。
    if (disposed || suspended || transitioning) return
    applyAccount(environment.captureAccount()?.lease ?? null)
  }

  const unsubscribeExpiry = hostOptions.realmAccounts?.onSessionExpired?.((owner) => {
    void service.pause('expired', owner)
  })
  void environment.accountSessionReady.then(followAccount, () => undefined)

  return {
    service,
    quiesce() {
      transitioning = true
      return service.pause()
    },
    accountChanged({ lease, previous, userChanged }) {
      if (disposed || transitioning) return
      // 请求遇到 401 时只有这次通知，不经过 quiesce，也不会再有 transitionSettled。
      if (!lease && userChanged) {
        expired = previous
        void service.pause('expired')
      } else if (lease && !suspended) {
        // 同一个人续期只换代次，不停在做的。
        applyAccount(lease)
      }
    },
    transitionSettled() {
      transitioning = false
      followAccount()
    },
    online: () => { service.wake() },
    resumed: () => { service.resumed() },
    messages: {
      read: async () => buildMailMessages(await service.readNotices()),
      subscribe: (listener) => service.subscribe((event) => { if (event.type === 'state') listener(null) }),
    },
    activeWork: () => [{ label: '邮件汇报', count: service.countRunning(), mayCost: service.mayHaveCharged() }],
    prepareToQuit() {
      suspended = true
      return service.pause()
    },
    quitAborted() {
      suspended = false
      followAccount()
    },
    dispose() {
      disposed = true
      unsubscribeExpiry?.()
      void service.dispose()
    },
  }
}

/** 登记到 registry.ts 的那一个。 */
export function createMailDomainRuntime(environment: UiDomainEnvironment): UiDomainRuntime<MailDomainService> {
  return createMailRuntime(environment, resolveUnattendedParts(environment))
}
