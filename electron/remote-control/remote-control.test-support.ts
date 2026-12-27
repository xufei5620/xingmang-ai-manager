import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SafeStorageLike } from '../account-session-store'
import { createUnattendedRateLimiter } from '../automations/unattended-rate-limiter'
import type {
  RemoteApprovalOutcome, RemoteChannelAdapter, RemoteChannelHandlers, RemoteChannelId, RemoteImageFetchResult, RemoteInbound, RemoteOutboundApproval,
  RemoteProgressCard,
} from '../codex-remote-channel'
import type { FeishuCredential } from '../codex-remote-feishu'
import { CodexRemoteStore } from '../codex-remote-store'
import type { WeixinLoginDependencies } from '../codex-remote-weixin-login'
import type { WeixinLoginSnapshot } from '../codex-remote-weixin-login-state'
import type { UiAccountLease } from '../ui-bridge/core/common'
import { createChannelVault } from './channel-vault'
import type {
  HostedApprovalDetails, HostedApprovalTargets, HostedChatError, HostedChatEvent, HostedChatFileChange, HostedChatOpenInput, HostedChatSendInput,
  HostedChatSendResult, HostedChatWriteTarget, HostedQuestion,
} from './hosted-chat-port'
import type { PhoneChats } from './phone-desk'
import { createRemoteControl, type RemoteControlOptions } from './service'
import { createRemoteControlStateStore } from './state-store'
import { createRemoteSystemLock } from './system-lock'

export const xiaoming: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
export const other: UiAccountLease = { siteId: 'xm', userId: 8, sessionRevision: 2 }

const storage: SafeStorageLike = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`locked:${value}`, 'utf8'),
  decryptString: (value) => value.toString('utf8').slice('locked:'.length),
}

/** 被测代码真的在等的定时器（换文件被占用时隔一会儿再试）。测试框架自己的不走这里，数总数分不清是谁的。 */
const realTimers = new Set<NodeJS.Timeout>()

function trackRealTimers(): void {
  const { setTimeout: start, clearTimeout: stop } = globalThis
  globalThis.setTimeout = Object.assign((callback: (...args: unknown[]) => void, delayMs?: number, ...args: unknown[]) => {
    const timer = start(() => {
      realTimers.delete(timer)
      callback(...args)
    }, delayMs)
    realTimers.add(timer)
    return timer
  }, { __promisify__: start.__promisify__ }) as typeof globalThis.setTimeout
  globalThis.clearTimeout = (timer) => {
    if (typeof timer === 'object' && timer !== null) realTimers.delete(timer as NodeJS.Timeout)
    stop(timer)
  }
}

let filesInUse = 0

function countWhileRunning<T extends object>(target: T, names: ReadonlyArray<keyof T>): void {
  for (const name of names) {
    const original = target[name] as unknown as (...args: unknown[]) => Promise<unknown>
    Object.assign(target, {
      async [name](this: unknown, ...args: unknown[]) {
        filesInUse += 1
        try {
          return await original.apply(this, args)
        } finally {
          filesInUse -= 1
        }
      },
    })
  }
}

/** 整份读、整份写的那几个，Node 列在用的东西时有时不算进去，只好自己数。 */
async function trackFiles(): Promise<void> {
  countWhileRunning(fs.promises, ['readFile', 'writeFile'])
  const handle = await fs.promises.open(__filename, 'r')
  const prototype = Object.getPrototypeOf(handle) as typeof handle
  await handle.close()
  countWhileRunning(prototype, ['read', 'readFile', 'write', 'writeFile'])
}

/** 被测代码手上还有几个真的定时器；vitest 自己的不算。 */
export function countRealTimers(): number {
  return realTimers.size
}

trackRealTimers()
const trackingFiles = trackFiles()

function isReadingOrWriting(): boolean {
  return filesInUse > 0 || process.getActiveResourcesInfo().some((name) => name.includes('Req'))
}

/** 自己拨的钟：定时器到点才响，响的先后跟真的一样。 */
export function createFakeClock(start = Date.parse('2026-12-26T12:00:00Z')) {
  let current = start
  const timers = new Set<{ readonly at: number; readonly callback: () => void }>()
  /** 用例里写的是真的盘：等到没有在读写的、连着几轮都没有新动静才算停当，不靠猜要等多久。 */
  async function settle(): Promise<void> {
    await trackingFiles
    let quiet = 0
    // 按时间算上限，不按圈数：电脑忙的时候，写一次盘就够转几万圈。
    const giveUpAt = performance.now() + 20_000
    while (quiet < 6 && performance.now() < giveUpAt) {
      await new Promise((resolve) => setImmediate(resolve))
      quiet = realTimers.size === 0 && !isReadingOrWriting() ? quiet + 1 : 0
    }
  }
  return {
    now: () => current,
    setTimer(callback: () => void, delayMs: number) {
      const timer = { at: current + Math.max(0, delayMs), callback }
      timers.add(timer)
      return () => { timers.delete(timer) }
    },
    pending: () => timers.size,
    settle,
    async pass(delayMs: number): Promise<void> {
      const end = current + delayMs
      await settle()
      for (;;) {
        const next = [...timers].filter(({ at }) => at <= end).sort((left, right) => left.at - right.at)[0]
        if (!next) break
        current = Math.max(current, next.at)
        timers.delete(next)
        next.callback()
        await settle()
      }
      current = end
      await settle()
    },
  }
}

export type FakeClock = ReturnType<typeof createFakeClock>

export interface SentCard {
  readonly handle: string
  readonly message: RemoteOutboundApproval
  outcome: RemoteApprovalOutcome | string | null
}

export function createFakeChannel(id: RemoteChannelId, options: { readonly buttons?: boolean } = {}) {
  let handlers: RemoteChannelHandlers | null = null
  const texts: Array<{ readonly to: string; readonly text: string }> = []
  const cards: SentCard[] = []
  const progress: Array<{ readonly handle: string; card: RemoteProgressCard }> = []
  const images = new Map<string, RemoteImageFetchResult>()
  const fetched: string[] = []
  const buttons = options.buttons ?? id === 'feishu'
  let messageNumber = 0
  const channel = {
    texts, cards, progress, images, fetched,
    failSending: false,
    failUpdating: false,
    beforeSending: null as (() => Promise<void>) | null,
    starts: 0,
    stops: 0,
    owner: 'ou_owner_7f3a',
    isRunning: () => handlers !== null,
    said: () => texts.map(({ text }) => text),
    create(): RemoteChannelAdapter {
      return {
        id,
        capabilities: { approvalButtons: buttons, maxTextLength: buttons ? 4000 : 1000 },
        async start(next) {
          handlers = next
          channel.starts += 1
          next.onStatus({ state: 'connected' })
        },
        async stop() {
          handlers = null
          channel.stops += 1
        },
        async send(peer, message) {
          if (channel.failSending) throw new Error('send failed')
          await channel.beforeSending?.()
          texts.push({ to: peer.userId, text: message.text })
        },
        ...(buttons ? {
          async sendApproval(_peer: unknown, message: RemoteOutboundApproval) {
            if (channel.failSending) throw new Error('send failed')
            const card = { handle: `om_card_${cards.length + 1}`, message, outcome: null }
            cards.push(card)
            return card.handle
          },
          async updateApproval(handle: string, _message: RemoteOutboundApproval, outcome: RemoteApprovalOutcome) {
            if (channel.failUpdating) throw new Error('update failed')
            const card = cards.find((entry) => entry.handle === handle)
            if (card) card.outcome = outcome
          },
          async sendProgress(_peer: unknown, card: RemoteProgressCard) {
            const handle = `om_progress_${progress.length + 1}`
            progress.push({ handle, card })
            return handle
          },
          async updateProgress(handle: string, card: RemoteProgressCard) {
            const approval = cards.find((entry) => entry.handle === handle)
            if (approval) approval.outcome = card.steps[0]?.text ?? card.state
            const shown = progress.find((entry) => entry.handle === handle)
            if (shown) shown.card = card
          },
        } : {}),
        async fetchImage(ref) {
          fetched.push(ref)
          return images.get(ref) ?? { ok: false, reason: 'failed' }
        },
      }
    },
    status: (status: Parameters<RemoteChannelHandlers['onStatus']>[0]) => handlers?.onStatus(status),
    receive(message: RemoteInbound) {
      handlers?.onInbound(message)
    },
    /** 绑定的人在私聊里发来一句。 */
    say(text: string, extra: { readonly from?: string; readonly direct?: boolean; readonly messageId?: string; readonly sentAt?: number } = {}) {
      messageNumber += 1
      channel.receive({
        kind: 'text', text, direct: extra.direct ?? true, messageId: extra.messageId ?? `m${messageNumber}`,
        peer: { channel: id, userId: extra.from ?? channel.owner, displayName: '林晓' },
        ...(extra.sentAt === undefined ? {} : { sentAt: extra.sentAt }),
      })
    },
    press(card: SentCard, decision: 'accept' | 'decline', nonce: string | null = card.message.request.nonce) {
      channel.receive({ kind: 'approval', approvalId: card.message.request.approvalId, nonce, decision, direct: true, peer: { channel: id, userId: channel.owner } })
    },
  }
  return channel
}

export type FakeChannel = ReturnType<typeof createFakeChannel>

export const plainApproval: HostedApprovalDetails = {
  kind: 'command', command: 'npm test', aiPurpose: '运行测试', files: [], trashDisposition: 'unknown', showCommandReasons: [],
  queuePosition: 1, queueTotal: 1, complete: true,
}

type StopReason = Extract<HostedChatEvent, { type: 'stopped' }>['reason']
type Decision = Parameters<PhoneChats['respondApproval']>[0]['decision']

function error(code: HostedChatError['code'], customerMessage = '电脑上的原因'): HostedChatError {
  return { code, customerMessage, retryable: false }
}

/** 照对话服务内部入口的说法做的假的：同一个编号只做一轮，换了登录就不认旧的。 */
export function createFakeChats(initial: UiAccountLease | null) {
  let lease = initial
  let count = 0
  const listeners = new Set<(event: HostedChatEvent) => void>()
  const opened: HostedChatOpenInput[] = []
  const resumed: string[] = []
  const sends: HostedChatSendInput[] = []
  const stops: string[] = []
  const responses: Array<{ readonly requestId: string; readonly decision: Decision }> = []
  const answers: Array<{ readonly answers: Readonly<Record<string, readonly string[]>>; readonly freeTextAnswers?: Readonly<Record<string, string>> }> = []
  const conversations = new Set<string>()
  const running = new Map<string, FakeTurn>()
  const receipts = new Map<string, HostedChatSendResult>()
  const latest = new Map<string, { readonly text: string; readonly turnId: string }>()

  interface FakeTurn {
    readonly input: HostedChatSendInput
    readonly turnId: string
    pending: string | null
    text(): void
    askApproval(approval?: Partial<HostedApprovalDetails>, targets?: { readonly write?: readonly HostedChatWriteTarget[]; readonly changes?: readonly HostedChatFileChange[] }): string
    ask(questions: readonly HostedQuestion[]): string
    /** 有人在电脑上先答了。 */
    answeredOnComputer(): void
    complete(answer?: string): void
    stop(reason?: StopReason, hasProgress?: boolean, toolClosed?: boolean): void
    fail(code?: HostedChatError['code'], message?: string, hasProgress?: boolean): void
  }

  const fake = {
    opened, resumed, sends, stops, responses, answers, conversations,
    turns: [] as FakeTurn[],
    providers: [
      { id: 'codex', displayName: 'Codex', availability: 'ready' },
      { id: 'claude', displayName: 'Claude', availability: 'ready' },
      { id: 'dsh', displayName: 'DeepSeek', availability: 'unavailable' },
    ],
    /** 下一次发送不真的发，按这个回。`arrives` 是其实已经到了。 */
    nextSend: null as { readonly outcome: 'not-sent' | 'unknown'; readonly code: HostedChatError['code']; readonly message?: string; readonly arrives?: boolean } | null,
    /** 换账号的通知比登录早到时，先说几次「账号已切换」。 */
    refusals: 0,
    respondFails: false,
    /** 叫停时怎么回：停干净了、停了但工具没确认关、没停成、一直不回。 */
    stopping: 'closed' as 'closed' | 'left-open' | 'refused' | 'silent',
    changeLease(next: UiAccountLease | null) {
      lease = next
    },
    reset() {
      running.clear()
      for (const listener of [...listeners]) listener({ type: 'account-reset', origin: 'remote', lease })
    },
    turn(index = -1): FakeTurn {
      const turn = fake.turns.at(index)
      if (!turn) throw new Error('还没有这一轮')
      return turn
    },
  }

  let muted = false

  function emit(event: HostedChatEvent): void {
    if (muted) return
    for (const listener of [...listeners]) listener(structuredClone(event))
  }

  function refusal(input: { readonly lease: UiAccountLease }): HostedChatError | null {
    if (fake.refusals > 0) {
      fake.refusals -= 1
      return error('ACCOUNT_SWITCHED')
    }
    if (!lease) return error('UNAUTHENTICATED')
    return lease.siteId === input.lease.siteId && lease.userId === input.lease.userId && lease.sessionRevision === input.lease.sessionRevision
      ? null : error('ACCOUNT_SWITCHED')
  }

  function begin(input: HostedChatSendInput): FakeTurn {
    count += 1
    const turnId = `turn-${count}`
    const scope = {
      origin: 'remote', sessionRevision: input.lease.sessionRevision, conversationId: input.conversationId, turnId, clientRequestId: input.clientRequestId,
    } as const
    const card = { conversationId: scope.conversationId, turnId, sessionRevision: scope.sessionRevision, createdAt: '2026-12-26T12:00:00.000Z' } as const
    function finish(event: HostedChatEvent): void {
      if (running.get(input.conversationId) !== turn) return
      if (turn.pending) turn.answeredOnComputer()
      running.delete(input.conversationId)
      emit(event)
    }
    const turn: FakeTurn = {
      input, turnId, pending: null,
      text: () => emit({ ...scope, type: 'text', messageId: 'message', delta: '正在看' }),
      askApproval(approval = {}, targets = {}) {
        const shown: HostedApprovalTargets = { writeTargets: targets.write ?? null, fileChanges: targets.changes ?? targets.write ?? null }
        turn.pending = `request-${count}-${Math.random().toString(16).slice(2)}`
        emit({
          ...scope, type: 'approval-opened', ...shown,
          request: { ...card, kind: 'permission', requestId: turn.pending, toolName: 'shell', allowAlwaysSupported: false, approval: { ...plainApproval, ...approval } },
        })
        return turn.pending
      },
      ask(questions) {
        turn.pending = `question-${count}-${Math.random().toString(16).slice(2)}`
        emit({ ...scope, type: 'question-opened', request: { ...card, kind: 'question', requestId: turn.pending, questions } })
        return turn.pending
      },
      answeredOnComputer() {
        const requestId = turn.pending
        turn.pending = null
        if (requestId) emit({ ...scope, type: 'request-closed', requestId })
      },
      complete(answer = '做好了') {
        latest.set(input.conversationId, { text: answer, turnId })
        finish({ ...scope, type: 'completed', toolClosed: true, answer, contextUsage: { status: 'unknown', reason: 'provider-unreported' } })
      },
      stop: (reason = 'user-stopped', hasProgress = false, toolClosed = true) => finish({ ...scope, type: 'stopped', toolClosed, reason, hasProgress }),
      fail: (code = 'PROVIDER_RESPONSE_FAILED', message, hasProgress = false) =>
        finish({ ...scope, type: 'failed', toolClosed: true, reason: null, hasProgress, error: error(code, message) }),
    }
    running.set(input.conversationId, turn)
    fake.turns.push(turn)
    queueMicrotask(() => emit({ ...scope, type: 'turn-started' }))
    return turn
  }

  function respond(input: { readonly lease: UiAccountLease; readonly conversationId: string; readonly requestId: string }): HostedChatError | null {
    const refused = refusal(input)
    if (refused) return refused
    if (fake.respondFails) return error('BACKEND_GUARD_BLOCKED')
    const turn = running.get(input.conversationId)
    return turn?.pending === input.requestId ? null : error('INTERACTIVE_REQUEST_EXPIRED')
  }

  const port: PhoneChats = {
    async listProviders(input) {
      const refused = refusal(input)
      return refused ? { ok: false, error: refused } : { ok: true, data: { providers: fake.providers } }
    },
    async open(input) {
      const refused = refusal(input)
      if (refused) return { ok: false, error: refused }
      opened.push(input)
      const conversationId = `conversation-${opened.length}`
      conversations.add(conversationId)
      return { ok: true, data: { conversationId } }
    },
    async resume(input) {
      const refused = refusal(input)
      if (refused) return { ok: false, error: refused }
      if (!conversations.has(input.conversationId)) return { ok: false, error: error('CONVERSATION_NOT_FOUND') }
      resumed.push(input.conversationId)
      return { ok: true, data: { conversationId: input.conversationId, lastStopReason: null, lastStopHasProgress: false } }
    },
    async send(input) {
      sends.push(input)
      const refused = refusal(input)
      if (refused) return { outcome: 'not-sent', error: refused }
      const known = receipts.get(input.clientRequestId)
      if (known) return known
      if (running.has(input.conversationId)) return { outcome: 'not-sent', error: error('TURN_ALREADY_RUNNING') }
      const planned = fake.nextSend
      fake.nextSend = null
      if (planned && !planned.arrives) return { outcome: planned.outcome, error: error(planned.code, planned.message) }
      const result: HostedChatSendResult = { outcome: 'accepted', turnId: begin(input).turnId }
      receipts.set(input.clientRequestId, result)
      return planned ? { outcome: planned.outcome, error: error(planned.code, planned.message) } : result
    },
    async stop(input) {
      const refused = refusal(input)
      if (refused) return { ok: false, error: refused }
      stops.push(input.conversationId)
      if (fake.stopping === 'silent') return new Promise<never>(() => undefined)
      if (fake.stopping === 'refused') return { ok: false, error: error('BACKEND_GUARD_BLOCKED') }
      const toolClosed = fake.stopping === 'closed'
      const turn = running.get(input.conversationId)
      turn?.stop('user-stopped', false, toolClosed)
      return { ok: true, data: { stoppedTurnId: turn?.turnId ?? null, toolClosed } }
    },
    async respondApproval(input) {
      const refused = respond(input)
      if (refused) return { ok: false, error: refused }
      responses.push({ requestId: input.requestId, decision: input.decision })
      running.get(input.conversationId)?.answeredOnComputer()
      return { ok: true, data: { requestId: input.requestId } }
    },
    async respondQuestion(input) {
      const refused = respond(input)
      if (refused) return { ok: false, error: refused }
      answers.push({ answers: input.answers, ...(input.freeTextAnswers ? { freeTextAnswers: input.freeTextAnswers } : {}) })
      running.get(input.conversationId)?.answeredOnComputer()
      return { ok: true, data: { requestId: input.requestId } }
    },
    async readLatestAnswer(input) {
      const refused = refusal(input)
      if (refused) return { ok: false, error: refused }
      const answer = latest.get(input.conversationId)
      return { ok: true, data: answer ? { status: 'found', ...answer } : { status: 'none' } }
    },
    getActiveTurnCount: () => running.size,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return Object.assign(fake, {
    port,
    listenerCount: () => listeners.size,
    /** 这一阵的消息都没送到。 */
    mute() {
      muted = true
      return { resume: () => { muted = false } }
    },
  })
}

export type FakeChats = ReturnType<typeof createFakeChats>

export interface Rig {
  readonly directory: string
  readonly clock: FakeClock
  readonly chats: FakeChats
  readonly feishu: FakeChannel
  readonly weixin: FakeChannel
  readonly remote: ReturnType<typeof createRemoteControl>
  readonly lock: ReturnType<typeof createRemoteSystemLock>
  readonly logs: Array<{ readonly event: string; readonly detail?: unknown }>
  readonly awake: boolean[]
  readonly verified: FeishuCredential[]
  readonly host: { unavailable: string | null; verifyError: Error | null; login: WeixinLoginDependencies | null; loginSteps: WeixinLoginSnapshot[]; polledCodes: Array<string | null | undefined> }
  readonly stateFile: string
  readonly settingsFile: string
  /** 软件重开：盘上的还在，内存里的都没了。 */
  reopen(): Rig
  cleanUp(): Promise<void>
}

export function createRig(existing?: { readonly directory: string; readonly clock: FakeClock; readonly chats: FakeChats }, overrides: Partial<RemoteControlOptions> = {}): Rig {
  const directory = existing?.directory ?? fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-remote-')))
  const clock = existing?.clock ?? createFakeClock()
  const chats = existing?.chats ?? createFakeChats(xiaoming)
  const feishu = createFakeChannel('feishu')
  const weixin = createFakeChannel('weixin')
  const lock = createRemoteSystemLock()
  const logs: Rig['logs'] = []
  const awake: boolean[] = []
  const verified: FeishuCredential[] = []
  const host: Rig['host'] = { unavailable: null, verifyError: null, login: null, loginSteps: [], polledCodes: [] }
  let code = 482912
  let nonce = 0
  const openStore = () => new CodexRemoteStore(path.join(directory, 'codex-remote'), storage, 'win32')
  const remote = createRemoteControl({
    vault: createChannelVault(openStore),
    state: createRemoteControlStateStore(path.join(directory, 'remote-control')),
    chats: chats.port,
    limiter: createUnattendedRateLimiter({ now: clock.now, setTimer: clock.setTimer }),
    lock,
    createAdapter: (channel) => (channel === 'feishu' ? feishu : weixin).create(),
    createWeixinLogin(dependencies) {
      host.login = { ...dependencies } as WeixinLoginDependencies
      let step = 0
      const next = (): WeixinLoginSnapshot => host.loginSteps[Math.min(step++, host.loginSteps.length - 1)]
      return {
        start: async () => next(),
        async poll(_loginId, verifyCode) {
          host.polledCodes.push(verifyCode)
          return next()
        },
        cancel() {},
      }
    },
    async verifyFeishuCredential(credential) {
      if (host.verifyError) throw host.verifyError
      verified.push(credential)
    },
    openFeishuConsole: async () => true,
    unavailableReason: () => host.unavailable,
    keepAwake: (active) => { if (awake.at(-1) !== active) awake.push(active) },
    fetch: async () => { throw new Error('用例里不许联网') },
    appVersion: '1.0.0',
    homeDirectory: process.platform === 'win32' ? 'C:\\Users\\sample' : '/home/sample',
    platform: process.platform,
    now: clock.now,
    setTimer: clock.setTimer,
    randomInt: () => (code += 1),
    createNonce: () => `nonce_${String(nonce += 1).padStart(8, '0')}`,
    log: (_level, event, detail) => { logs.push({ event, ...(detail ? { detail } : {}) }) },
    ...overrides,
  })
  return {
    directory, clock, chats, feishu, weixin, remote, lock, logs, awake, verified, host,
    stateFile: path.join(directory, 'remote-control', 'state.json'),
    settingsFile: path.join(directory, 'codex-remote', 'settings.json'),
    reopen: () => createRig({ directory, clock, chats }, overrides),
    async cleanUp() {
      await Promise.all([remote.dispose(), clock.pass(5000)])
      await fs.promises.rm(directory, { recursive: true, force: true })
    },
  }
}

export function take<T>(result: { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: { readonly code: string; readonly customerMessage: string } }): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.customerMessage}`)
  return result.data
}

/** 登录好、飞书连上、手机配对好。 */
export async function pairFeishu(rig: Rig): Promise<void> {
  await rig.remote.follow(xiaoming)
  const connected = take(await rig.remote.service.connectFeishuManually({ appId: 'cli_sample1234', appSecret: 'SampleSecret123456' }))
  await rig.clock.settle()
  const code = connected.channels[0].pairing?.code ?? take(await rig.remote.service.getSnapshot()).channels[0].pairing?.code
  if (!code) throw new Error('没有配对码')
  rig.feishu.say(code)
  await rig.clock.settle()
  rig.feishu.texts.splice(0)
}
