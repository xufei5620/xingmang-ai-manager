import type { UnattendedRateLimiter } from '../automations/unattended-rate-limiter'
import {
  remoteChannelIds, type RemoteChannelAdapter, type RemoteChannelDependencies, type RemoteChannelId, type RemoteChannelLogDetail,
  type RemoteChannelLogLevel,
} from '../codex-remote-channel'
import { FeishuAuthError, serializeFeishuCredential, validateFeishuCredentialInput, type FeishuCredential } from '../codex-remote-feishu'
import { collectCredentialSecrets, nextApprovalNumber } from '../codex-remote-service'
import type { WeixinLoginController, WeixinLoginDependencies } from '../codex-remote-weixin-login'
import { uiErr, uiOk, type UiAccountLease, type UiResult } from '../ui-bridge/core/common'
import type {
  RemoteControlChannelSnapshot, RemoteControlDomainService, RemoteControlErrorCode, RemoteControlEvent,
  RemoteControlPreferences, RemoteControlScanSession, RemoteControlSnapshot,
} from '../ui-bridge/core/remote-control-contract'
import { createChannelLink, type ChannelLink, type SetTimer } from './channel-link'
import type { ChannelVault } from './channel-vault'
import { phoneMessages } from './messages'
import { createPhoneDesk, type AccountBook, type PhoneChats, type PhoneDesk } from './phone-desk'
import { toPhoneText, type PhoneTextOptions } from './phone-text'
import {
  emptyAccountState, RemoteStateError, stateUnreadableMessage, type AccountState, type PhoneConversation, type RemoteControlState, type RemoteControlStateStore,
} from './state-store'
import type { RemoteSystemLock } from './system-lock'
import { createWeixinScan, type WeixinScan } from './weixin-scan'

export interface RemoteControlOptions {
  readonly vault: ChannelVault
  readonly state: RemoteControlStateStore
  readonly chats: PhoneChats
  readonly limiter: UnattendedRateLimiter
  readonly lock: RemoteSystemLock
  createAdapter(channel: RemoteChannelId, dependencies: RemoteChannelDependencies): RemoteChannelAdapter
  createWeixinLogin(dependencies: Pick<WeixinLoginDependencies, 'readCredential' | 'saveCredential' | 'reconnectIfLoggedOut'>): WeixinLoginController
  /** 拿去飞书换一次访问凭证。凭据不对抛 FeishuAuthError。 */
  verifyFeishuCredential(credential: FeishuCredential): Promise<void>
  openFeishuConsole(): Promise<boolean>
  /** 这台电脑现在不能开遥控的原因；能开是 null。 */
  unavailableReason(): string | null
  /** 有渠道收得到手机上的消息时挡住电脑自动睡眠，屏幕照样关。 */
  keepAwake(active: boolean): void
  readonly listComputerConversations?: (lease: UiAccountLease) => Promise<readonly PhoneConversation[]>
  readonly fetch: typeof fetch
  readonly appVersion: string
  readonly homeDirectory: string
  readonly platform: NodeJS.Platform
  readonly now: () => number
  readonly setTimer: SetTimer
  randomInt(maximumExclusive: number): number
  createNonce(): string
  log(level: RemoteChannelLogLevel, event: string, detail?: RemoteChannelLogDetail): void
}

export interface RemoteControl {
  readonly service: RemoteControlDomainService
  /** 登录好了、换好账号了、没换成又回来了都叫它；没登录给 null。同一个人续期时在做的不停。 */
  follow(lease: UiAccountLease | null): Promise<void>
  /** 登录代次变了、人没变：接下来几步用新的。换了人的不理，那要走 `follow`。 */
  renew(lease: UiAccountLease | null): void
  /** 要换账号、要退出登录了：先停收发，卡片作废，再停对话。 */
  leave(farewell?: string): Promise<void>
  /** 要退出软件了：跟 `leave` 一样停下，另外等手机上那句道别发完（最多 1.5 秒）。 */
  quit(): Promise<void>
  /** 电脑从睡眠醒来。 */
  woke(): void
  /** 能不能开变了（例如远程关掉了这个功能）。不能开时当场停下。 */
  availabilityChanged(): Promise<void>
  hasOpenChannel(): boolean
  runningCount(): number
  dispose(): Promise<void>
}

type Result<T> = UiResult<T, RemoteControlErrorCode>
type Failure = Extract<Result<never>, { readonly ok: false }>

interface Account {
  readonly key: string
  lease: UiAccountLease
  state: AccountState
  readonly desk: PhoneDesk
}

class Refused extends Error {
  constructor(readonly failure: Failure) {
    super('手机遥控没有执行这一步')
  }
}

const channelNames: Readonly<Record<RemoteChannelId, string>> = { feishu: '飞书', weixin: '微信' }
const storageMessage = '暂时无法保存或读取手机遥控设置，请稍后重试。'
const ownedByOtherMessage = '这台电脑上已由另一个账号连接，重新连接后对方需要再次配对'
const classicMessage = '经典界面的手机遥控正开着，请先在那里关闭。'
const networkMessage = '暂时无法连接，请检查网络后重试。'

function failure(code: RemoteControlErrorCode, message: string, retryable = false): Failure {
  return { ok: false, error: { code, customerMessage: message, retryable } }
}

function refuse(code: RemoteControlErrorCode, message: string, retryable = false): never {
  throw new Refused(failure(code, message, retryable))
}

function keyOf({ siteId, userId }: UiAccountLease): string {
  return `${siteId}:${userId}`
}

export function createRemoteControl(options: RemoteControlOptions): RemoteControl {
  const { vault, state: store, lock, now, setTimer, log } = options
  const listeners = new Set<(event: RemoteControlEvent) => void>()
  const secrets = new Map<RemoteChannelId, readonly string[]>()
  let account: Account | null = null
  let owners: RemoteControlState['owners'] = {}
  /** 设置读不出来：什么都不能开，也不拿空的盖回去。 */
  let unreadable = false
  /** 登录着，但还没读完盘。 */
  let entering: UiAccountLease | null = null
  let revision = 0
  let lastApprovalNumber = 0
  /** 每次进、出账号都加一：等着的旧活看到变了就不再往下做。 */
  let epoch = 0
  let queue: Promise<unknown> = Promise.resolve()
  let leaving: Promise<void> = Promise.resolve()
  let disposed = false
  /** 换账号没换成、又回到原来的人时接着开。 */
  let interrupted: { readonly key: string; readonly channels: readonly RemoteChannelId[] } | null = null

  const links: Readonly<Record<RemoteChannelId, ChannelLink>> = { feishu: createLink('feishu'), weixin: createLink('weixin') }

  function textOptions(): PhoneTextOptions {
    return { secrets: [...secrets.values()].flat(), homeDirectory: options.homeDirectory, platform: options.platform }
  }

  function createLink(channel: RemoteChannelId): ChannelLink {
    return createChannelLink({
      channel, vault, now, setTimer, log, platform: options.platform,
      createAdapter: () => options.createAdapter(channel, {
        fetch: options.fetch,
        readCredential: () => vault.readCredential(channel),
        writeCredential: (value) => vault.writeCredential(channel, value),
        log, now,
        appVersion: options.appVersion,
      }),
      randomInt: (maximum) => options.randomInt(maximum),
      toPhoneText: (text) => toPhoneText(text, textOptions()),
      onChanged: publish,
      onMessage: (message) => account?.desk.receive(channel, message),
      onRebound: () => account?.desk.phoneChanged(channel),
      onBound: () => notePerson(channel),
    })
  }

  // ---- 给界面看的 ----

  function isMine(channel: RemoteChannelId): boolean {
    const owner = owners[channel]
    return owner === undefined || owner.account === account?.key
  }

  /** 记着的那个人就是现在绑着的人。在别处换绑过的，不算这个账号点过头。 */
  function isSamePerson(channel: RemoteChannelId): boolean {
    const person = owners[channel]?.person ?? null
    return person !== null && person === links[channel].boundUserId()
  }

  function viewChannel(channel: RemoteChannelId): RemoteControlChannelSnapshot {
    if (account && isMine(channel)) {
      const view = links[channel].view()
      const activeTaskId = account.desk.activeTaskId(channel)
      return activeTaskId ? { ...view, activeTaskId } : view
    }
    return {
      channel, state: 'not-connected', boundPerson: null, pairing: null, pairingLocked: false,
      // 没读出来的不能说成没连过。
      customerMessage: account && links[channel].hasCredential() ? ownedByOtherMessage : null,
    }
  }

  function takeSnapshot(): RemoteControlSnapshot {
    revision += 1
    return {
      lease: account?.lease ?? entering,
      revision,
      unavailableReason: options.unavailableReason() ?? (lock.holder() === 'classic' ? classicMessage : null),
      channels: remoteChannelIds.map(viewChannel),
      preferences: account?.state.preferences ?? null,
      credentialsSessionOnly: vault.persistence() === 'session-only',
      feishuScanAvailable: false,
    }
  }

  function emit(event: RemoteControlEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event)
      } catch {
        // 一个界面出错不影响别的界面和正在做的事。
      }
    }
  }

  function publish(): void {
    if (disposed) return
    options.keepAwake(remoteChannelIds.some((channel) => links[channel].isWorking()))
    if (!account || listeners.size === 0) return
    emit({ type: 'snapshot-changed', sessionRevision: account.lease.sessionRevision, snapshot: takeSnapshot() })
  }

  // ---- 进出账号 ----

  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = queue.then(operation, operation)
    queue = next.catch(() => undefined)
    return next
  }

  async function readSecrets(channel: RemoteChannelId): Promise<void> {
    secrets.set(channel, collectCredentialSecrets(await vault.readCredential(channel).catch(() => null)))
  }

  async function takeApprovalNumber(): Promise<number> {
    try {
      lastApprovalNumber = await vault.takeApprovalNumber()
    } catch {
      // 编号存不下也要能问客户：接着这次用过的往下数。
      log('warn', 'remote.approval-number-failed')
      lastApprovalNumber = nextApprovalNumber(lastApprovalNumber)
    }
    return lastApprovalNumber
  }

  function createAccount(lease: UiAccountLease, state: AccountState): Account {
    const key = keyOf(lease)
    const book: AccountBook = {
      view: () => created.state,
      async update(mutate) {
        const next = await store.update((whole) => mutate(whole.accounts[key]), key)
        created.state = next.accounts[key]
      },
    }
    const desk = createPhoneDesk({
      chats: options.chats, limiter: options.limiter, lease, book, links,
      ...(options.listComputerConversations ? { listComputerConversations: options.listComputerConversations } : {}),
      takeApprovalNumber,
      createNonce: () => options.createNonce(),
      textOptions,
      toPhoneText: (text) => toPhoneText(text, textOptions()),
      now, setTimer, log,
      onCloseRequested: () => void closeAll(phoneMessages.closedOnPhone).catch(() => log('warn', 'remote.stop-failed')),
      onChanged: publish,
    })
    const created: Account = { key, lease, state, desk }
    return created
  }

  async function enter(lease: UiAccountLease, mine: number): Promise<void> {
    await leaving
    // 界面来问快照时可能已经先进来过了。
    if (mine !== epoch || account) return
    let state: RemoteControlState
    try {
      state = await store.read()
      for (const channel of remoteChannelIds) {
        await links[channel].load()
        await readSecrets(channel)
      }
      unreadable = false
    } catch (error) {
      if (mine !== epoch) return
      log('warn', 'remote.settings-unreadable', error instanceof Error ? { name: error.name } : {})
      unreadable = true
      return
    }
    if (mine !== epoch) return
    owners = state.owners
    entering = null
    const entered = createAccount(lease, state.accounts[keyOf(lease)] ?? emptyAccountState())
    account = entered
    const resumed = interrupted?.key === entered.key ? interrupted.channels : []
    interrupted = null
    for (const channel of remoteChannelIds) {
      const link = links[channel]
      const isResumed = resumed.includes(channel)
      // 只替他打开自己绑过、绑的还是那个人的：在经典界面绑的、换过人的，要他在电脑上点一次。
      const isBoundToMe = owners[channel]?.account === entered.key && link.hasCredential() && isSamePerson(channel)
      if (!isBoundToMe || !(entered.state.preferences.autoStart || isResumed)) continue
      if (options.unavailableReason() !== null || !acquireLock()) continue
      // 刚才跟手机说过「遥控已关闭」，自己又接回来的也要说一句。
      await link.open(() => mine === epoch, isResumed ? phoneMessages.opened : undefined)
      if (mine !== epoch) return
    }
    releaseWhenClosed()
    publish()
  }

  function acquireLock(): boolean {
    return lock.acquire('current', closeFromComputer)
  }

  function releaseWhenClosed(): void {
    if (remoteChannelIds.every((channel) => !links[channel].isOpen())) lock.release('current')
  }

  function leave(farewell: string | undefined, isQuitting = false): Promise<void> {
    epoch += 1
    entering = null
    unreadable = false
    scan.cancel()
    const left = account
    if (!left) return leaving
    interrupted = { key: left.key, channels: remoteChannelIds.filter((channel) => links[channel].isOpen()) }
    account = null
    // 先停收：从这一刻起手机上说什么都不算。
    for (const channel of remoteChannelIds) links[channel].stopReceiving()
    const stopped = left.desk.dispose()
    const settled = stopped.catch(() => log('warn', 'remote.stop-failed'))
    leaving = (async () => {
      // 退出只留 2 秒：停对话和道别一起做，先后做就来不及。
      if (!isQuitting) await settled
      await Promise.all([settled, ...remoteChannelIds.map((channel) => links[channel].close(farewell))])
      releaseWhenClosed()
      options.keepAwake(false)
    })()
    // 停对话要等着，道别不用让换账号等；退出时进程一没就发不出去了，要等。
    return isQuitting ? leaving : settled
  }

  // ---- 界面和手机上的操作 ----

  /** 刚登录还在读盘的，等它读完；读不出来的，每问一次再读一次。 */
  async function waitUntilRead(): Promise<void> {
    if (account || !entering) return
    const lease = entering
    const mine = epoch
    await enqueue(() => enter(lease, mine))
  }

  async function current(): Promise<Account> {
    // 点下去那一刻是谁就是谁：已经有账号的不能先等一拍再看。
    if (!account) await waitUntilRead()
    if (account) return account
    if (unreadable) return refuse('STORAGE_FAILED', stateUnreadableMessage, true)
    if (entering) return refuse('UNAVAILABLE', '正在读取手机遥控设置，请稍后重试。', true)
    return refuse('UNAUTHENTICATED', '请先登录。')
  }

  function check(mine: Account): void {
    if (account !== mine) refuse('ACCOUNT_SWITCHED', '账号已变化，请在原账号中核对操作结果。')
  }

  function requireClassicClosed(): void {
    if (lock.holder() === 'classic') refuse('UNAVAILABLE', classicMessage)
  }

  function requireAvailable(): void {
    const reason = options.unavailableReason()
    if (reason) refuse('UNAVAILABLE', reason)
    requireClassicClosed()
  }

  /** 一步一步来，两步不会互相看到做了一半的样子。换了账号的，做到哪停到哪，结果不给新账号。 */
  async function perform<T>(work: (mine: Account) => Promise<T>): Promise<Result<T>> {
    let asked: Account
    try {
      asked = await current()
    } catch (error) {
      return failureOf(error)
    }
    return enqueue(async () => {
      try {
        check(asked)
        const data = await work(asked)
        check(asked)
        return uiOk(data)
      } catch (error) {
        return failureOf(error)
      }
    })
  }

  function failureOf(error: unknown): Failure {
    if (error instanceof Refused) return error.failure
    if (error instanceof RemoteStateError) return failure('STORAGE_FAILED', error.message, true)
    log('warn', 'remote.operation-failed', error instanceof Error ? { name: error.name } : {})
    return failure('STORAGE_FAILED', storageMessage, true)
  }

  async function changeState(mine: Account, mutate: (state: RemoteControlState) => void): Promise<void> {
    const next = await store.update((state) => {
      check(mine)
      mutate(state)
    }, mine.key)
    owners = next.owners
    mine.state = next.accounts[mine.key]
  }

  async function recordOwner(mine: Account, channel: RemoteChannelId, person: string | null): Promise<void> {
    const known = owners[channel]
    if (known?.account === mine.key && known.person === person) return
    await changeState(mine, (state) => { state.owners[channel] = { account: mine.key, person } })
  }

  /** 配对成了：记下是谁。没记成的，下次不替他自动打开，在电脑上点一次就好。 */
  function notePerson(channel: RemoteChannelId): void {
    const mine = account
    if (!mine) return
    enqueue(async () => {
      const person = links[channel].boundUserId()
      if (account === mine && isMine(channel) && person !== null) await recordOwner(mine, channel, person)
    }).catch(() => log('warn', 'remote.owner-not-saved', { channel }))
  }

  async function openChannel(mine: Account, channel: RemoteChannelId): Promise<void> {
    requireAvailable()
    if (!acquireLock()) refuse('UNAVAILABLE', classicMessage)
    try {
      await recordOwner(mine, channel, links[channel].boundUserId())
      await links[channel].open(() => account === mine)
    } finally {
      releaseWhenClosed()
    }
  }

  async function closeChannel(mine: Account, channel: RemoteChannelId, farewell?: string): Promise<void> {
    links[channel].stopReceiving()
    await mine.desk.channelClosed(channel)
    await links[channel].close(farewell)
    releaseWhenClosed()
  }

  async function closeAll(farewell: string): Promise<void> {
    const mine = account
    if (!mine) return
    for (const channel of remoteChannelIds) links[channel].stopReceiving()
    await enqueue(async () => {
      if (account !== mine) return
      await Promise.all(remoteChannelIds.map((channel) => closeChannel(mine, channel, farewell)))
    })
  }

  function closeFromComputer(): Promise<void> {
    return closeAll(phoneMessages.closedOnComputer)
  }

  function requireOwn(channel: RemoteChannelId): void {
    if (!isMine(channel) || !links[channel].hasCredential()) refuse('INVALID_INPUT', `${channelNames[channel]}还没有连接。`)
  }

  /**
   * 新的凭据存好、打开。换了平台账号、换了星芒账号，或者没登录过的，原来绑的人一律作废：
   * 留着就等于让别人的手机管这台电脑。
   */
  async function attach(mine: Account, channel: RemoteChannelId, value: string, label: string, verifiedUserId: string | null): Promise<void> {
    const link = links[channel]
    const before = await vault.read(channel)
    const loggedIn = (await vault.readCredential(channel)) !== null
    check(mine)
    const wasMine = owners[channel]?.account === mine.key
    const isSameLogin = loggedIn && wasMine && before.accountLabel === label
    const keepsPerson = verifiedUserId === null ? isSameLogin : wasMine && before.boundPeer?.userId === verifiedUserId
    await closeChannel(mine, channel)
    check(mine)
    await vault.update(channel, (record) => {
      check(mine)
      if (!keepsPerson) record.boundPeer = null
      record.accountLabel = label
    })
    await recordOwner(mine, channel, keepsPerson ? before.boundPeer?.userId ?? null : null)
    await vault.writeCredential(channel, value)
    await link.load()
    await readSecrets(channel)
    check(mine)
    if (verifiedUserId !== null && !keepsPerson && !await link.bindVerifiedPerson(verifiedUserId)) refuse('STORAGE_FAILED', storageMessage, true)
    await openChannel(mine, channel)
    publish()
  }

  const scan: WeixinScan = createWeixinScan({
    setTimer,
    login: options.createWeixinLogin({
      // 别的账号连着的那份不拿去认：微信会说已经连着，新账号就永远连不上。
      readCredential: () => (isMine('weixin') ? vault.readCredential('weixin') : Promise.resolve(null)),
      async saveCredential(value, label, verifiedOwner) {
        const saved = await perform((mine) => attach(mine, 'weixin', value, label, verifiedOwner))
        if (!saved.ok) throw new Error(saved.error.customerMessage)
      },
      async reconnectIfLoggedOut() {
        await perform(async (mine) => {
          if (links.weixin.isWorking()) return
          await links.weixin.close()
          await openChannel(mine, 'weixin')
        })
      },
    }),
    onChanged(session: RemoteControlScanSession) {
      if (account) emit({ type: 'scan-changed', sessionRevision: account.lease.sessionRevision, scan: session })
    },
  })

  const service: RemoteControlDomainService = {
    async getSnapshot() {
      if (!account && !entering && !unreadable) return uiErr('UNAUTHENTICATED', '请先登录。', { actionHint: 'sign-in' })
      await waitUntilRead()
      return uiOk(takeSnapshot())
    },
    async startScan({ channel }) {
      if (channel !== 'weixin') return uiErr('UNAVAILABLE', '飞书请手动填写 App ID 和 App Secret。')
      try {
        const mine = await current()
        requireAvailable()
        const started = await scan.start()
        check(mine)
        return started.ok ? uiOk(started.scan) : uiErr('NETWORK_ERROR', started.message, { retryable: true })
      } catch (error) {
        return failureOf(error)
      }
    },
    async submitScanCode({ scanId, code }) {
      const digits = code.replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0)).replace(/\s+/g, '')
      if (!/^\d{1,8}$/.test(digits)) return uiErr('INVALID_INPUT', '请输入手机上显示的数字。')
      const next = scan.submitCode(scanId, digits)
      return next ? uiOk(next) : uiErr('LOGIN_EXPIRED', '这次扫码已经结束，请重新获取二维码。')
    },
    cancelScan: async ({ scanId }) => uiOk({ cancelled: scan.cancel(scanId) }),
    async connectFeishuManually({ appId, appSecret }) {
      let credential: FeishuCredential
      try {
        credential = validateFeishuCredentialInput(appId, appSecret)
      } catch (error) {
        return uiErr('INVALID_INPUT', error instanceof Error ? error.message : '请核对 App ID 和 App Secret。')
      }
      let asked: Account
      try {
        asked = await current()
        requireAvailable()
      } catch (error) {
        return failureOf(error)
      }
      try {
        // 要等飞书回话，不排进队里：等的时候还能关掉别的渠道。
        await options.verifyFeishuCredential(credential)
      } catch (error) {
        if (error instanceof FeishuAuthError) return failure('CREDENTIAL_INVALID', 'App ID 或 App Secret 不正确，请核对后重试。')
        return failure('NETWORK_ERROR', networkMessage, true)
      }
      return perform(async (mine) => {
        check(asked)
        await attach(mine, 'feishu', serializeFeishuCredential(credential), credential.appId, null)
        return takeSnapshot()
      })
    },
    async openFeishuConsole() {
      return uiOk({ opened: await options.openFeishuConsole().catch(() => false) })
    },
    setEnabled: ({ channel, enabled, confirmedTaskId }) => perform(async (mine) => {
      requireOwn(channel)
      if (enabled) await openChannel(mine, channel)
      else {
        // 弹窗显示的快照可能已经过时。紧挨着停收再核一次，不让旧确认打断新任务。
        if (mine.desk.activeTaskId(channel) !== confirmedTaskId) refuse('INVALID_INPUT', '手机任务已变化，请重新点击「暂时关闭」。')
        await closeChannel(mine, channel, phoneMessages.closedOnComputer)
      }
      return takeSnapshot()
    }),
    startPairing: ({ channel }) => perform(async () => {
      requireOwn(channel)
      requireAvailable()
      if (!links[channel].isOpen()) refuse('INVALID_INPUT', `请先开启${channelNames[channel]}。`)
      links[channel].startPairing()
      return takeSnapshot()
    }),
    cancelPairing: ({ channel }) => perform(async () => {
      requireOwn(channel)
      links[channel].cancelPairing()
      return takeSnapshot()
    }),
    disconnect: ({ channel }) => perform(async (mine) => {
      requireOwn(channel)
      requireClassicClosed()
      await closeChannel(mine, channel, phoneMessages.disconnected)
      // 先解绑再删凭据，删不掉也不留着一个能管这台电脑的人；两样都试过再说成没成。
      const steps = [
        () => vault.update(channel, (record) => {
          record.boundPeer = null
          record.accountLabel = null
        }),
        () => vault.writeCredential(channel, null),
        () => changeState(mine, (state) => { delete state.owners[channel] }),
      ]
      let failed = false
      for (const step of steps) {
        await step().catch((error: unknown) => {
          failed = true
          log('warn', 'remote.disconnect-failed', { channel, ...(error instanceof Error ? { name: error.name } : {}) })
        })
      }
      await links[channel].load()
      await readSecrets(channel)
      publish()
      if (failed) refuse('STORAGE_FAILED', '遥控已停止，但没有完全断开，请稍后再点一次「断开」。', true)
      return takeSnapshot()
    }),
    reconnect: ({ channel }) => perform(async (mine) => {
      requireOwn(channel)
      requireAvailable()
      await links[channel].close()
      await openChannel(mine, channel)
      return takeSnapshot()
    }),
    updatePreferences: (change) => perform(async (mine) => {
      await changeState(mine, (state) => {
        const target = state.accounts[mine.key]
        target.preferences = { ...target.preferences, ...pickPreferences(change) }
      })
      publish()
      return takeSnapshot()
    }),
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }

  function renew(lease: UiAccountLease | null): void {
    if (!lease || account?.key !== keyOf(lease)) return
    account.lease = lease
    account.desk.renewLease(lease)
  }

  return {
    service,
    renew,
    async follow(lease) {
      if (disposed) return
      if (!lease) {
        // 真的退出登录了，下次谁登录都从关着开始。
        const left = leave(phoneMessages.accountChanged)
        interrupted = null
        return left
      }
      if (account?.key === keyOf(lease)) {
        renew(lease)
        publish()
        return
      }
      const left = account || entering ? leave(phoneMessages.accountChanged) : null
      if (!left) epoch += 1
      const mine = epoch
      entering = lease
      await left
      // 等上一个人收尾的时候又退出了、又换了人：这一次不作数了。
      return enqueue(() => (mine === epoch ? enter(lease, mine) : Promise.resolve()))
    },
    leave: (farewell = phoneMessages.accountChanged) => leave(farewell),
    quit: () => leave(phoneMessages.quitting, true),
    woke() {
      for (const channel of remoteChannelIds) links[channel].ignoreEarlierMessages()
    },
    async availabilityChanged() {
      if (options.unavailableReason() !== null) {
        scan.cancel()
        await closeFromComputer()
      }
      publish()
    },
    hasOpenChannel: () => remoteChannelIds.some((channel) => links[channel].isOpen()),
    runningCount: () => account?.desk.runningCount() ?? 0,
    async dispose() {
      if (disposed) return leaving
      const left = leave(phoneMessages.quitting, true)
      disposed = true
      listeners.clear()
      await left
    },
  }
}

function pickPreferences(change: Partial<RemoteControlPreferences>): Partial<RemoteControlPreferences> {
  const { notifyOnRequest, notifyOnComplete, viewOnly, autoStart } = change
  return {
    ...(notifyOnRequest === undefined ? {} : { notifyOnRequest }),
    ...(notifyOnComplete === undefined ? {} : { notifyOnComplete }),
    ...(viewOnly === undefined ? {} : { viewOnly }),
    ...(autoStart === undefined ? {} : { autoStart }),
  }
}
