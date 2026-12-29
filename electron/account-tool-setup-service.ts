// 自动写密钥（M1-04e）动手的那一半：登录、开机、装完工具、换订阅、断网恢复、停用正在用的密钥以后，替客户把当前账号的
// 密钥写进工具。全在主进程做，窗口关着、缩在托盘里照样做完；失败留下原因，界面随时能读、能重试。
// 写不写由 account-tool-setup-plan.ts 定，真正落盘时 saveConfig 在同一把锁里再核一遍来源（I9）。
import { activeProviderIds, type ActiveProviderId, type ProviderId } from './catalog'
import type { ManagedCliConfigurationOutcome } from './account-cli-provisioner'
import type { AppConfigSummary, SystemSnapshot } from './system-service'
import type { ToolTemplateFillResult } from './tool-config-ownership'
import {
  blockedByNetwork,
  buildToolSetupPlan,
  configReadFailure,
  configRepairAttention,
  describeToolSetupFailure,
  describeToolSetupSkip,
  toolConnectionConfigured,
  verifyToolSetup,
  type ToolInstallState,
  type ToolSetupAttention,
  type ToolSetupMode,
} from './account-tool-setup-plan'

export type ToolSetupState =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'ready' }
  | { kind: 'not-installed' }
  | ({ kind: 'needs-attention' } & ToolSetupAttention)

export type ToolKeyReadiness = { status: 'ready' } | ({ status: 'needs-attention' } & ToolSetupAttention)

export interface ToolSetupConfigureRequest {
  provider: ActiveProviderId
  preferredModel?: string
  /** 客户在界面上点了「确认更换」：原来那把已经到期。 */
  confirmExpiredReplacement?: boolean
}

/** 注册 IPC 时交进来的几件要账号信息的事；撤通道时交 null，之后一概不写。 */
export interface AccountToolSetupPorts {
  /** 登录且已经恢复完才给；scope 含站点、账号和这次登录的代次，任何一样变了都算换了账号。 */
  account(): { scope: string } | null
  /**
   * 现在是谁（站点加账号，不带代次）。开机时登录还没连上也算这个人；没登录是 null；正在登录、退出、切换，说不准时是 undefined。
   * 同一个人只换了代次，接好的工具一个不动；换了人、重新登录才整轮重写。
   */
  person(): string | null | undefined
  readConfig(): Promise<AppConfigSummary>
  syncKeys(): Promise<{
    failed: readonly { provider: ProviderId; message: string }[]
  }>
  /** assertCurrent 在写文件前的最后一刻再叫一次：客户点了取消、换了账号就停。 */
  configure(request: ToolSetupConfigureRequest, assertCurrent: () => void): Promise<ManagedCliConfigurationOutcome>
  fillTemplates(retry: boolean): Promise<ToolTemplateFillResult>
}

export interface AccountToolSetupOptions {
  scanSystem(): Promise<Pick<SystemSnapshot, 'clis' | 'desktopApps'>>
  officialProviders(): readonly ProviderId[]
  /** 每一步都算账号工作：换账号时先等这一步做完或停下，再换。 */
  runAccountWork?<T>(task: () => Promise<T>): Promise<T>
  log?(level: 'info' | 'warn', event: string, message: string, detail?: Record<string, unknown>): void
}

export interface AccountToolSetup {
  bind(ports: AccountToolSetupPorts | null): void
  /** 新界面接好以后才开始；旧界面自己还在做这件事，两边不能同时写。 */
  start(): void
  readonly active: boolean
  accountChanged(): void
  toolInstalled(provider: ActiveProviderId): void
  subscriptionChanged(): void
  networkRecovered(): void
  keyRevoked(provider: ActiveProviderId): void
  foreground(): void
  /** 客户点「打开」「重新检测」时再补一次。只补没接好的，接好的一个不动，免得换掉客户自己挑的密钥。 */
  retry(provider?: ActiveProviderId): Promise<void>
  confirmReplacement(provider: ActiveProviderId): Promise<void>
  /** 客户点了取消：正在写的写到当前这一步为止，后面的不再写。 */
  cancel(): void
  states(): Readonly<Record<ActiveProviderId, ToolSetupState>>
  subscribe(listener: () => void): () => void
  /** 等这一家的密钥写好。正在写就等它写完；ready 才能发消息。 */
  whenReady(provider: ActiveProviderId): Promise<ToolKeyReadiness>
  dispose(): void
}

interface Round {
  mode: ToolSetupMode
  only?: ActiveProviderId[]
  confirm?: ActiveProviderId
  done: Promise<void>
  finish(): void
}

class SetupStopped extends Error {}

export const templateRetryIntervalMs = 10 * 60_000
export const templateRetryLimit = 6
export const templateForegroundGapMs = 2 * 60_000
/** 换账号最长要等在跑的事做完再联网，一分多钟；等过了还没有账号就当退出了登录。 */
export const accountSettleCheckMs = 3_000
export const accountSettleCheckLimit = 40
/** 联网事件不一定来（代理恢复、门户认证），断网那轮自己也隔一阵再试；签密钥跟登录共用限流，次数有限。 */
export const networkRetryDelaysMs: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 30 * 60_000, 30 * 60_000]

const signedOut: ToolKeyReadiness = { status: 'needs-attention', reason: '请先登录账号。', action: 'none' }
const cancelledAttention: ToolSetupState = { kind: 'needs-attention', reason: '已取消写入密钥。', action: 'retry' }

function installStateOf(system: Pick<SystemSnapshot, 'clis' | 'desktopApps'>, provider: ActiveProviderId): ToolInstallState {
  const cli = system.clis[provider]
  // Codex 命令行和桌面端共用一份配置，有一端装着就算。
  const desktop = provider === 'codex' ? system.desktopApps?.codex : undefined
  const installed = cli.installed || desktop?.installed === true
  return { installed, detectionFailed: !installed && (cli.detectionFailed === true || desktop?.detectionFailed === true) }
}

function idleStates(): Record<ActiveProviderId, ToolSetupState> {
  return Object.fromEntries(activeProviderIds.map((id) => [id, { kind: 'idle' }])) as Record<ActiveProviderId, ToolSetupState>
}

export function createAccountToolSetup(options: AccountToolSetupOptions): AccountToolSetup {
  const { log } = options
  const runAccountWork = options.runAccountWork ?? (<T>(task: () => Promise<T>) => task())
  const listeners = new Set<() => void>()
  let ports: AccountToolSetupPorts | null = null
  let started = false
  let disposed = false
  // 换账号、退出、取消都加一；跑到一半的那一轮每一步前后都拿它比。
  let epoch = 0
  let scope: string | null = null
  /** 上一次说得准的是谁。 */
  let person: string | null = null
  /** 登录后那一轮还没跑到底。中途换了代次，下一轮接着按登录做完。 */
  let loginUnfinished = false
  let states = idleStates()
  const queue: Round[] = []
  let running: Round | null = null
  let networkBlocked = false
  let networkAttempts = 0
  let networkTimer: ReturnType<typeof setTimeout> | undefined
  let templateTimer: ReturnType<typeof setTimeout> | undefined
  let templateAttempts = 0
  let templateAt = 0
  let templateRunning = false
  /** 这一轮开始前各家的样子：客户点了取消，原来接好的还是接好的。 */
  let beforeRound = states
  /** 正在换账号时停下来的那一轮。账号没换成（密码输错）的话要接着做完。 */
  let interrupted: Pick<Round, 'mode' | 'only'> | null = null
  let settleTimer: ReturnType<typeof setTimeout> | undefined
  let settleChecks = 0

  function notify(): void {
    for (const listener of [...listeners]) {
      try { listener() } catch { /* 一个订阅方出错不能挡住写密钥。 */ }
    }
  }
  function setStates(next: Partial<Record<ActiveProviderId, ToolSetupState>>): void {
    states = { ...states, ...next }
    notify()
  }
  function clearNetworkRetry(): void {
    if (networkTimer !== undefined) clearTimeout(networkTimer)
    networkTimer = undefined
  }
  function clearTemplateRetry(): void {
    if (templateTimer !== undefined) clearTimeout(templateTimer)
    templateTimer = undefined
    templateAttempts = 0
  }
  function stopRounds(): void {
    epoch++
    clearNetworkRetry()
    clearTemplateRetry()
    networkBlocked = false
    networkAttempts = 0
    interrupted = null
    for (const round of queue.splice(0)) round.finish()
  }

  function enqueue(input: Omit<Round, 'done' | 'finish'>): Promise<void> {
    if (!started || disposed || !ports || !scope) return Promise.resolve()
    // 还没开始的同一种合成一轮，连点几下、连来几个事件不会排成长队。
    const waiting = queue.find((round) => round.mode === input.mode && !round.confirm && !input.confirm)
    if (waiting) {
      waiting.only = waiting.only && input.only ? [...new Set([...waiting.only, ...input.only])] : undefined
      return waiting.done
    }
    let finish = (): void => undefined
    const done = new Promise<void>((resolve) => { finish = resolve })
    queue.push({ ...input, done, finish })
    void drain()
    return done
  }

  async function drain(): Promise<void> {
    if (running) return
    for (let round = queue.shift(); round; round = queue.shift()) {
      running = round
      await runRound(round)
      running = null
      round.finish()
    }
  }

  async function runRound(round: Round): Promise<void> {
    const bound = ports
    const mine = epoch
    const owner = scope
    function assertCurrent(): void {
      if (disposed || mine !== epoch || !bound || bound !== ports || bound.account()?.scope !== owner) throw new SetupStopped()
    }
    async function step<T>(task: () => Promise<T>): Promise<T> {
      assertCurrent()
      const value = await runAccountWork(task)
      assertCurrent()
      return value
    }
    clearNetworkRetry()
    const selected = round.only ?? activeProviderIds
    const previous = states
    beforeRound = previous
    setStates(Object.fromEntries(selected.map((id) => [id, { kind: 'working' }])))
    try {
      if (!bound) throw new SetupStopped()
      // 配置都读不出来就先停：签密钥会在账号里留下新的一把。
      await step(() => bound.readConfig())
      let syncError = ''
      let synced: Awaited<ReturnType<AccountToolSetupPorts['syncKeys']>> = { failed: [] }
      // 单独确认一把时只为它签发，不顺手替别的工具换。
      if (!round.confirm) {
        try {
          synced = await step(() => bound.syncKeys())
        } catch (error) {
          assertCurrent()
          syncError = messageOf(error)
        }
      }
      const [config, system] = await step(() => Promise.all([bound.readConfig(), options.scanSystem()]))
      // 账号这一刻说不准时，来源也判不准，一个字都不写。
      if (config.ownershipPending) throw new Error('账号状态尚未确认')
      const plan = buildToolSetupPlan({
        configs: config.providers,
        installs: Object.fromEntries(activeProviderIds.map((id) => [id, installStateOf(system, id)])) as Record<ActiveProviderId, ToolInstallState>,
        officialProviders: options.officialProviders(),
        mode: round.mode,
        ...(round.only ? { only: round.only } : {}),
      })
      const failures = new Map<ActiveProviderId, string>()
      const written: ActiveProviderId[] = []
      for (const provider of plan.targets) {
        try {
          const outcome = await step(() => bound.configure({
            provider,
            ...(plan.preferredModels[provider] ? { preferredModel: plan.preferredModels[provider] } : {}),
            ...(round.confirm === provider ? { confirmExpiredReplacement: true } : {}),
          }, assertCurrent))
          const failed = outcome.failed.find((entry) => entry.provider === provider)
          if (outcome.configured.includes(provider)) written.push(provider)
          else failures.set(provider, failed?.message ?? '工具没有返回写入结果')
        } catch (error) {
          assertCurrent()
          failures.set(provider, messageOf(error))
        }
      }
      const verified = written.length ? await step(() => bound.readConfig()) : config
      const next: Partial<Record<ActiveProviderId, ToolSetupState>> = {}
      for (const provider of selected) {
        const skip = plan.skipped[provider]
        const failure = failures.get(provider)
        const syncFailure = synced.failed.find((entry) => entry.provider === provider)?.message
        let attention: ToolSetupAttention | null
        if (failure !== undefined) attention = describeToolSetupFailure(failure, provider)
        else if (!skip) attention = verifyToolSetup(verified.providers[provider], provider)
        // 已经接好、这一轮却签不出新的：换了分组或停在到期确认，配置里还是旧那把。
        else if (skip === 'configured' && syncFailure) attention = describeToolSetupFailure(syncFailure, provider)
        else attention = describeToolSetupSkip(skip, verified.providers[provider], provider)
        next[provider] = skip === 'not-installed' ? { kind: 'not-installed' }
          : attention ? { kind: 'needs-attention', ...attention } : { kind: 'ready' }
      }
      const signals = [
        ...(syncError ? [syncError] : []),
        ...failures.values(),
        ...synced.failed.filter((entry) => plan.skipped[entry.provider as ActiveProviderId] === 'configured').map((entry) => entry.message),
      ]
      logRound(round, written, failures, signals)
      setStates(next)
      settleNetwork(blockedByNetwork(signals), mine)
      if (round.mode === 'restore' && !round.confirm) await runTemplateFill(false, bound, mine)
    } catch (error) {
      if (mine !== epoch || disposed) return
      if (error instanceof SetupStopped) {
        // 没人叫停、账号却读不到了：正在换账号。换成了由 accountChanged 从头来，没换成就接着做这一轮。
        log?.('info', 'tool-setup.stopped', '账号正在变化，先停下自动写密钥')
        interrupted = { mode: round.mode, ...(round.only ? { only: round.only } : {}) }
        settleChecks = 0
        checkAccountSettled()
        return
      }
      const message = messageOf(error)
      log?.('warn', 'tool-setup.failed', '自动写密钥没有完成', { reason: message })
      // 开始前就接好、这一轮又没碰到它的，不因为别处出错说成没接好。
      setStates(Object.fromEntries(selected.map((id) => [id, previous[id].kind === 'ready' ? previous[id] : { kind: 'needs-attention', ...describeToolSetupFailure(message, id) }])))
      settleNetwork(blockedByNetwork([message]), mine)
    }
  }

  function checkAccountSettled(): void {
    if (settleTimer !== undefined) clearTimeout(settleTimer)
    settleTimer = setTimeout(() => {
      settleTimer = undefined
      if (disposed || !interrupted) return
      if (ports?.account()) return accountChanged()
      if (++settleChecks < accountSettleCheckLimit) checkAccountSettled()
      else accountChanged()
    }, accountSettleCheckMs)
    settleTimer.unref?.()
  }

  function logRound(round: Round, written: readonly ActiveProviderId[], failures: ReadonlyMap<ActiveProviderId, string>, signals: readonly string[]): void {
    log?.(signals.length ? 'warn' : 'info', 'tool-setup.completed', '自动写密钥完成一轮', {
      mode: round.mode,
      written: [...written],
      failed: Object.fromEntries(failures),
      ...(signals.length > failures.size ? { signing: signals.slice(0, signals.length - failures.size) } : {}),
    })
  }

  function settleNetwork(blocked: boolean, mine: number): void {
    networkBlocked = blocked
    if (!blocked) {
      networkAttempts = 0
      return
    }
    const delay = networkRetryDelaysMs[networkAttempts]
    if (delay === undefined || mine !== epoch) return
    networkAttempts++
    networkTimer = setTimeout(() => {
      networkTimer = undefined
      void enqueue({ mode: 'restore' })
    }, delay)
    networkTimer.unref?.()
  }

  async function runTemplateFill(retry: boolean, bound: AccountToolSetupPorts, mine: number): Promise<void> {
    if (templateRunning) return
    templateRunning = true
    templateAt = Date.now()
    let result: ToolTemplateFillResult | null = null
    try {
      result = await runAccountWork(() => bound.fillTemplates(retry))
    } catch (error) {
      if (mine === epoch) log?.('warn', 'tool-setup.template-failed', '推荐设置这次没有补上', { reason: messageOf(error) })
    } finally {
      templateRunning = false
    }
    if (mine !== epoch || disposed) return
    if (result?.filled.length) notify()
    // 第一次出错不追着重试；已经在重试的，出错也算一次。
    if (result ? !result.pending?.length : !retry) return clearTemplateRetry()
    if (templateAttempts >= templateRetryLimit) return clearTemplateRetry()
    if (templateTimer !== undefined) return
    templateTimer = setTimeout(retryTemplates, templateRetryIntervalMs)
    templateTimer.unref?.()
  }
  function retryTemplates(): void {
    if (templateTimer !== undefined) clearTimeout(templateTimer)
    templateTimer = undefined
    if (!ports || !scope || disposed) return
    templateAttempts++
    void runTemplateFill(true, ports, epoch)
  }

  function startAccountRound(input: Pick<Round, 'mode' | 'only'>): void {
    if (input.mode === 'login') loginUnfinished = true
    const mine = epoch
    void enqueue(input).then(() => {
      if (input.mode === 'login' && mine === epoch && !interrupted) loginUnfinished = false
    })
  }

  function accountChanged(): void {
    if (!started || disposed) return
    const next = ports?.account()?.scope ?? null
    const who = ports?.person()
    const samePerson = who !== undefined && who === person
    // 正在换账号时说不准，留着上一次的：密码输错、没换成，还是同一个人。
    if (who === null || (next && who !== undefined)) person = who
    if (next === scope) {
      const resume = interrupted
      interrupted = null
      if (resume && scope) startAccountRound(resume)
      return
    }
    stopRounds()
    scope = next
    states = idleStates()
    notify()
    // 接好的里头有客户在密钥页自己挑的那把，来源记的也是当前账号，开机、续期时重写会把它换掉。
    if (scope) startAccountRound({ mode: samePerson && !loginUnfinished ? 'restore' : 'login' })
  }

  async function whenReady(provider: ActiveProviderId): Promise<ToolKeyReadiness> {
    for (;;) {
      if (disposed || !ports || !ports.account()) return signedOut
      const pending = running && (!running.only || running.only.includes(provider)) ? running
        : queue.find((round) => !round.only || round.only.includes(provider))
      if (pending) {
        await pending.done
        continue
      }
      const state = states[provider]
      // 选择来源后只读复核，不能重跑签发或把到期确认当作已经同意。
      const recheckSource = (provider === 'codex' || provider === 'claude') && state.kind === 'needs-attention' && state.action === 'switch-source'
      if (state.kind === 'needs-attention' && !state.blockLaunch && !recheckSource) return { status: 'needs-attention', reason: state.reason, action: state.action }
      // 客户可能刚在别处改过配置，发之前以文件里眼下的为准。
      const bound = ports
      const owner = bound.account()?.scope
      const config = await bound.readConfig()
      if (ports !== bound || bound.account()?.scope !== owner || states[provider] !== state) continue
      if (config.providers[provider].configReadFailed) return { status: 'needs-attention', ...configReadFailure }
      const repair = configRepairAttention(config.providers[provider])
      if (repair) return { status: 'needs-attention', ...repair }
      const ready = options.officialProviders().includes(provider) || toolConnectionConfigured(config.providers[provider], provider)
      if (recheckSource && (!ready || config.ownershipPending || config.providers[provider].configurationKeyReplaced)) {
        return { status: 'needs-attention', reason: state.reason, action: state.action }
      }
      if (ready) return { status: 'ready' }
      return { status: 'needs-attention', reason: '工具尚未接好账号，请重试。', action: 'retry' }
    }
  }

  return {
    bind(next) {
      ports = next
      if (!next) {
        stopRounds()
        scope = null
        person = null
        states = idleStates()
        return
      }
      accountChanged()
    },
    start() {
      if (started || disposed) return
      started = true
      // 打开软件时已经登录的（含还没连上、等着重试的）是恢复，不是登录。
      person = ports?.person() ?? null
      accountChanged()
    },
    get active() { return started && !disposed },
    accountChanged,
    toolInstalled(provider) { void enqueue({ mode: 'restore', only: [provider] }) },
    subscriptionChanged() { void enqueue({ mode: 'restore' }) },
    networkRecovered() {
      if (!networkBlocked) return
      networkBlocked = false
      void enqueue({ mode: 'restore' })
    },
    keyRevoked(provider) { void enqueue({ mode: 'restore', only: [provider] }) },
    foreground() {
      if (templateTimer !== undefined && Date.now() - templateAt >= templateForegroundGapMs) retryTemplates()
    },
    retry(provider) {
      networkAttempts = 0
      return enqueue({ mode: 'restore', ...(provider ? { only: [provider] } : {}) })
    },
    async confirmReplacement(provider) {
      const state = states[provider]
      if (state.kind !== 'needs-attention' || state.action !== 'confirm-key') throw new Error('此工具没有待确认的密钥。')
      await enqueue({ mode: 'login', only: [provider], confirm: provider })
    },
    cancel() {
      if (!running && !queue.length) return
      stopRounds()
      setStates(Object.fromEntries(activeProviderIds.filter((id) => states[id].kind === 'working')
        .map((id) => [id, beforeRound[id].kind === 'idle' || beforeRound[id].kind === 'working' ? cancelledAttention : beforeRound[id]])))
    },
    states: () => states,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    whenReady,
    dispose() {
      stopRounds()
      if (settleTimer !== undefined) clearTimeout(settleTimer)
      disposed = true
      listeners.clear()
    },
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
