export interface InstallationQueueSnapshot {
  /** 正在做的那几项，按开始的先后。互不冲突的（见 resolveInstallationQueueClaims）可以同时做。 */
  activeKeys: string[]
  pendingKeys: string[]
}

export interface InstallationQueueEntryOptions {
  /**
   * 还在排队时这个信号被中止，这一项就直接出队，用信号的 reason 拒绝：任务一行都不跑，
   * 也不用等前面那项做完。已经轮到它的不归队列管，由任务自己看这个信号。
   */
  signal?: AbortSignal
  /** 这一项没能马上开始时告诉卡片（见 InstallationQueueWaitNotice）。 */
  waitNotice?: InstallationQueueWaitNotice
}

/**
 * 前面有跟它冲突的在做或在排，这一项只能等。以前卡片上照旧写「正在安装」，客户看不出是在等
 * （yoyo 2026-12-04）。waiting 在 enqueue 返回之前同步调一次，卡片改写「排队中」（那句在 installation-queue-copy.ts）；排过队的这一项
 * 轮到了、任务开始之前调 started，把那句换回正在做的样子。马上开始的、复用同 key 那一次的都不调。
 * 两个回调出错都不影响队列和任务本身。
 */
export interface InstallationQueueWaitNotice {
  waiting(): void
  started?(): void
}

/**
 * 一项任务要占的一样东西。两项任务占同一样东西、而且有一边是 exclusive，就得一前一后；
 * 两边都是 shared 的可以同时做。resource 为 '*' 的 exclusive 跟任何任务都冲突。
 */
export interface InstallationQueueClaim {
  resource: string
  mode: 'exclusive' | 'shared'
}

export interface InstallationQueueClaims {
  claims: readonly InstallationQueueClaim[]
  /**
   * 后台的事（清理以前没装完留下的下载）：跟它冲突的都做完才开始，开始以后照样挡住跟它冲突的；
   * 但排着队时不挡后来的，后来的不冲突就先做。所以它可能一直排到闲下来才轮到，正合适。
   */
  background?: boolean
}

export interface InstallationQueueOptions {
  /** 每个 key 要占的东西。缺省 = 每一项都跟所有项冲突，排成一条队（I11 原来的样子）。 */
  claimsOf?: (key: string) => InstallationQueueClaims
}

interface QueueEntry<T> {
  key: string
  claims: InstallationQueueClaims
  task: () => Promise<T> | T
  resolve: (value: T | PromiseLike<T>) => void
  reject: (reason?: unknown) => void
  promise: Promise<T>
  /** 轮到它时摘掉「排队时取消就出队」的监听；没传信号时什么都不做。 */
  detach: () => void
  waitNotice?: InstallationQueueWaitNotice
  /** 进队时没能马上开始、已经告诉过卡片在排队。 */
  waited: boolean
}

function exclusive(resource: string): InstallationQueueClaim {
  return { resource, mode: 'exclusive' }
}

function shared(resource: string): InstallationQueueClaim {
  return { resource, mode: 'shared' }
}

const everything: InstallationQueueClaims = { claims: [exclusive('*')] }

/** 卡片上的提示只是旁观，它出错不能让安装本身失败，也不能卡住队列。 */
function notifyQuietly(notice: () => void): void {
  try {
    notice()
  } catch {
    // Ignored on purpose: see above.
  }
}

function claimsConflict(left: InstallationQueueClaims, right: InstallationQueueClaims): boolean {
  for (const a of left.claims) {
    for (const b of right.claims) {
      if ((a.resource === '*' && a.mode === 'exclusive') || (b.resource === '*' && b.mode === 'exclusive')) return true
      if (a.resource === b.resource && (a.mode === 'exclusive' || b.mode === 'exclusive')) return true
    }
  }
  return false
}

// Harness 安装期间可能需要替换 Node.js，须和独立装运行环境一样独占 runtime、npm、setup。
const runtimeInstallKeys = new Set(['runtime:node', 'runtime:python', 'runtime:git', 'runtime:harness'])
const codexDesktopChangeKeys = new Set(['desktop:codex:install', 'desktop:codex:uninstall', 'desktop:codex:reset'])
const leftoverCleanupKeys = new Set(['maintenance:install-leftovers', 'maintenance:install-leftovers-manual'])
const extensionCommandKeyPattern = /^extension:([^:]+):\d+$/

/**
 * 插件页替某个命令行工具跑的一条命令在队列里的 key。每条带一个不重复的序号：队列把同 key 的合成一次，
 * 插件页先后两条不同的命令（装插件 A、再装插件 B）不能被当成同一件事。
 */
export function extensionCommandQueueKey(provider: string, sequence: number): string {
  return `extension:${provider}:${sequence}`
}

/**
 * 星芒自己那条安装队列里每一项要占的东西（I11）。以前所有装、卸、打开排成一条队：Codex 桌面端
 * 下十几分钟，别的工具既打不开也装不了（yoyo 2026-12-04 真机）。现在只让真会撞上的排队：
 *
 * - `tool:<工具>`：同一个工具的装、卸、打开一次只做一件，打开不会从换了一半的目录起。
 * - `program:<工具>`：这个命令行工具装好的那份程序。装、卸、清理它时独占；插件页替它跑的命令（列连接和插件、
 *   装卸插件和连接、加插件市场、登录连接）只是在用，几条可以同时跑，也不挡首页打开它。以前这些命令不进队列：
 *   首页正在更新 Claude Code 时插件页起一条 `claude …`，Windows 上程序文件开着就换不掉，更新可能失败；命令也
 *   可能从换了一半的目录起（C4-41）。它们不占 `npm`，理由同下面「打开」：管理员模式下整个托管目录一起换，
 *   别的工具装到换目录那一下也可能碰上，但插件页的命令只跑几秒，占 `npm` 就得等别的工具整个装完。
 * - `runtime`：命令行工具跑在上面的 Node.js、Git、Python。单独装它们时谁都不能用；装、卸命令行工具、
 *   打开命令行工具和插件页替它们跑的命令只是在用它（shared）。
 * - `npm`：星芒替命令行工具管的那份全局目录和缓存，外加装工具时可能顺手装、换 Node.js（同一个
 *   nodeRuntimeInstall 标记）。装、卸命令行工具和装运行环境一次只做一件：托管目录是整份复制、装好再
 *   整体改名换上，两边同时做后换的会把先换的冲掉。打开命令行工具不占它：只读，读到的是换之前或换之后
 *   完整的一份，别的工具原样复制过去；中间只隔两次改名。Windows 管理员模式下开着的会话本来就会让
 *   换目录那一下失败，打开那一两秒不另加风险。
 * - `setup`：交给系统安装程序的那一步（winget、msiexec、各家的安装程序）。Windows Installer 同一时刻
 *   只认一个 MSI，winget 并发也不稳，所以运行环境、Codex 桌面端、三个桌面客户端、Antigravity 桌面端的装
 *   一次只做一件，后点的自动排在后面。
 * - `downloads`：装工具时用的临时目录。清理以前没装完留下的那一步（后台）独占它，别的装、卸都只是在用。
 *
 * 认不出的 key 跟谁都冲突，跟以前一样排成一条队：新加一种任务忘了登记，最多是慢，不会撞。
 * WorkBuddy、Claude Desktop、OpenCode 的「打开」本来就不进这条队（I11 的登记例外）。
 */
export function resolveInstallationQueueClaims(key: string): InstallationQueueClaims {
  if (runtimeInstallKeys.has(key)) {
    return { claims: [exclusive('runtime'), exclusive('npm'), exclusive('setup'), shared('downloads')] }
  }
  const cliChange = /^cli:(?:install|uninstall|clean-leftovers):([^:]+)$/.exec(key)
  if (cliChange) {
    return {
      claims: [exclusive(`tool:${cliChange[1]}`), exclusive(`program:${cliChange[1]}`), exclusive('npm'), shared('runtime'), shared('downloads')],
    }
  }
  const extensionCommand = extensionCommandKeyPattern.exec(key)
  if (extensionCommand) return { claims: [shared(`program:${extensionCommand[1]}`), shared('runtime')] }
  if (key.startsWith('cli:configure:harness:')) return { claims: [exclusive('tool:harness'), shared('runtime')] }
  // 各家命令行工具、手机遥控起的 Codex、Antigravity 命令行的「打开」都是 cli:launch:<工具>:…。
  const cliLaunch = /^cli:launch:([^:]+)(?::|$)/.exec(key)
  if (cliLaunch) return { claims: [exclusive(`tool:${cliLaunch[1]}`), shared('runtime')] }
  if (codexDesktopChangeKeys.has(key)) {
    return { claims: [exclusive('tool:codexDesktop'), exclusive('setup'), shared('downloads')] }
  }
  if (key.startsWith('desktop:codex:launch:')) return { claims: [exclusive('tool:codexDesktop')] }
  if (key === 'desktop:deepseek:install' || key === 'desktop:deepseek:uninstall') {
    return { claims: [exclusive('tool:deepseekDesktop'), exclusive('setup'), shared('downloads')] }
  }
  if (key === 'desktop:deepseek:launch') return { claims: [exclusive('tool:deepseekDesktop')] }
  const externalClientInstall = /^external-client:install:([^:]+)$/.exec(key)
  if (externalClientInstall) {
    return { claims: [exclusive(`tool:${externalClientInstall[1]}`), exclusive('setup'), shared('downloads')] }
  }
  // Antigravity 命令行是一个下好、核过签名就放进去的程序，不经过系统安装程序；桌面端要跑谷歌的安装程序。
  // 命令行的「打开」是 cli:launch:antigravity:…，和这里的命令行占同一个 tool:antigravity。
  if (key === 'antigravity:install:cli') return { claims: [exclusive('tool:antigravity'), shared('downloads')] }
  if (key === 'antigravity:install:desktop') {
    return { claims: [exclusive('tool:antigravityDesktop'), exclusive('setup'), shared('downloads')] }
  }
  if (key === 'antigravity:launch:desktop') return { claims: [exclusive('tool:antigravityDesktop')] }
  if (leftoverCleanupKeys.has(key)) return { claims: [exclusive('downloads')], background: true }
  return everything
}

/**
 * Serializes machine-wide installation writes and operations that must not
 * observe an installation half-way through an atomic replacement. Entries
 * with the same key share one promise so double clicks cannot duplicate work.
 *
 * Entries whose claims do not conflict run side by side. An entry only starts
 * once it conflicts with nothing running and with no non-background entry
 * queued ahead of it, so conflicting entries keep their submission order and
 * an exclusive entry cannot be starved by a stream of shared ones.
 */
export class InstallationQueue {
  private readonly active: QueueEntry<unknown>[] = []
  private readonly pending: QueueEntry<unknown>[] = []
  private changes = 0
  private readonly listeners = new Set<(snapshot: InstallationQueueSnapshot) => void>()
  private readonly claimsOf: (key: string) => InstallationQueueClaims

  constructor(options: InstallationQueueOptions = {}) {
    this.claimsOf = options.claimsOf ?? (() => everything)
  }

  enqueue<T>(key: string, task: () => Promise<T> | T, options: InstallationQueueEntryOptions = {}): Promise<T> {
    if (!key.trim()) throw new TypeError('安装队列操作名不能为空')
    const existing = this.findExisting<T>(key)
    if (existing) return existing
    const { signal, waitNotice } = options
    // 进队之前就取消了的，和排着队时取消一样：不进队列，直接拒绝。
    if (signal?.aborted) return Promise.reject(signal.reason)

    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((promiseResolve, promiseReject) => {
      resolve = promiseResolve
      reject = promiseReject
    })
    const entry: QueueEntry<T> = {
      key, claims: this.claimsOf(key), task, resolve, reject, promise, detach: () => undefined, waitNotice, waited: false,
    }
    if (signal) {
      const leave = () => this.leave(entry as QueueEntry<unknown>, signal.reason)
      signal.addEventListener('abort', leave, { once: true })
      entry.detach = () => signal.removeEventListener('abort', leave)
    }
    this.pending.push(entry as QueueEntry<unknown>)
    this.startReady()
    if (waitNotice && this.pending.includes(entry as QueueEntry<unknown>)) {
      entry.waited = true
      notifyQuietly(() => waitNotice.waiting())
    }
    return promise
  }

  snapshot(): InstallationQueueSnapshot {
    return {
      activeKeys: this.active.map((entry) => entry.key),
      pendingKeys: this.pending.map((entry) => entry.key),
    }
  }

  /**
   * 每有一项开始或结束就加一。拿它判断「这段时间里机器上的安装状态有没有可能
   * 变过」：两次读数相同，中间就没有任何安装、卸载开始或结束。
   */
  get revision(): number {
    return this.changes
  }

  /**
   * 每有一项开始或结束就通知一次，带上那一刻的快照。监听方出错不影响队列本身。
   */
  onChange(listener: (snapshot: InstallationQueueSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  get busy(): boolean {
    return this.active.length > 0 || this.pending.length > 0
  }

  private findExisting<T>(key: string): Promise<T> | null {
    const entry = this.active.find((candidate) => candidate.key === key) ?? this.pending.find((candidate) => candidate.key === key)
    return entry ? entry.promise as Promise<T> : null
  }

  /** 排着的这一项现在能不能开始：跟正在做的都不冲突，也不越过排在它前面、跟它冲突的。 */
  private ready(entry: QueueEntry<unknown>, index: number): boolean {
    if (this.active.some((running) => claimsConflict(running.claims, entry.claims))) return false
    for (let ahead = 0; ahead < index; ahead++) {
      const earlier = this.pending[ahead]
      if (!earlier.claims.background && claimsConflict(earlier.claims, entry.claims)) return false
    }
    return true
  }

  /** 把现在能开始的都开始。挑完再统一通知、再交出任务，监听方看到的是挑完以后的样子。 */
  private takeReady(): QueueEntry<unknown>[] {
    const started: QueueEntry<unknown>[] = []
    let index = 0
    while (index < this.pending.length) {
      const entry = this.pending[index]
      if (!this.ready(entry, index)) {
        index++
        continue
      }
      this.pending.splice(index, 1)
      entry.detach()
      this.active.push(entry)
      this.changes++
      started.push(entry)
    }
    return started
  }

  private startReady(): void {
    const started = this.takeReady()
    if (started.length === 0) return
    this.notify()
    for (const entry of started) void this.run(entry)
  }

  private async run(entry: QueueEntry<unknown>): Promise<void> {
    if (entry.waited) notifyQuietly(() => entry.waitNotice?.started?.())
    try {
      entry.resolve(await entry.task())
    } catch (error) {
      entry.reject(error)
    } finally {
      this.changes++
      const index = this.active.indexOf(entry)
      if (index !== -1) this.active.splice(index, 1)
      // 先接上下一项再通知：一项接一项排着装时，中间不会出现一瞬间的「空了」。
      const started = this.takeReady()
      this.notify()
      for (const next of started) void this.run(next)
    }
  }

  /**
   * 排着队时取消的那一项出队。它没开始过，机器上什么都没动，所以 revision 不变，
   * 也不通知（通知只报开始和结束）。它出队以后，排在它后面、原来被它挡着的可能可以开始了。
   */
  private leave(entry: QueueEntry<unknown>, reason: unknown): void {
    const index = this.pending.indexOf(entry)
    if (index === -1) return
    this.pending.splice(index, 1)
    entry.reject(reason)
    this.startReady()
  }

  private notify(): void {
    if (this.listeners.size === 0) return
    const snapshot = this.snapshot()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // 监听方只是旁观，它的错误不能让安装本身失败。
      }
    }
  }
}
