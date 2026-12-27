/**
 * 开机恢复登录联不上时，隔多久再试一次。前几次靠得近，是因为最常见的原因（刚开机
 * 网络还没连上、服务几分钟的维护）很快就会好；之后固定五分钟一次，一直到恢复成功、
 * 确认登录失效或用户自己登录 / 退出为止。每次只是一轮续期加一次个人信息读取。
 */
export const accountRestoreRetryDelaysMs = [30_000, 120_000, 300_000] as const

export function resolveAccountRestoreRetryDelay(attempt: number): number {
  const index = Math.min(Math.max(0, Math.floor(attempt)), accountRestoreRetryDelaysMs.length - 1)
  return accountRestoreRetryDelaysMs[index]
}

export interface AccountRestoreRetryOptions {
  /** realm 账号服务的 restoreActive()：成功 true，登录失效 false，其余抛错且登录保留。 */
  restore(): Promise<boolean>
  /** 还有没有一个「登录留着、等重试」的账号。登录、退出、切换账号后就没有了。 */
  stalled(): boolean
  onFailure?(error: unknown, attempt: number): void
  setTimer?(callback: () => void, ms: number): unknown
  clearTimer?(handle: unknown): void
}

export interface AccountRestoreRetry {
  /** 恢复没成且登录还留着时调用；已经排着一次就不再重复排。 */
  schedule(): void
  /** 网络恢复了，或客户点了「重试」：不等下一次，马上试。没有等重试的账号、正在退出时什么都不做。 */
  retryNow(): Promise<boolean>
  /** 退出准备期间不再动账号。安装器未能启动时，程序会撤回这次退出。 */
  suspendForQuit(): void
  resumeAfterAbortedQuit(): void
  /** 确定要退出时永久停下。 */
  dispose(): void
}

export function createAccountRestoreRetry(options: AccountRestoreRetryOptions): AccountRestoreRetry {
  const setTimer = options.setTimer ?? ((callback: () => void, ms: number) => setTimeout(callback, ms))
  const clearTimer = options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  let attempt = 0
  let timer: unknown = null
  let running: Promise<boolean> | null = null
  let state: 'active' | 'suspended' | 'disposed' = 'active'

  function schedule(): void {
    if (state !== 'active' || running || timer !== null || !options.stalled()) return
    timer = setTimer(() => { void run() }, resolveAccountRestoreRetryDelay(attempt))
  }
  function run(): Promise<boolean> {
    timer = null
    if (state !== 'active' || !options.stalled()) return Promise.resolve(false)
    const current = attempt
    attempt += 1
    const attempting = options.restore().catch((error: unknown) => {
      options.onFailure?.(error, current)
      return false
    }).then((restored) => {
      running = null
      schedule()
      return restored
    })
    running = attempting
    return attempting
  }
  async function retryNow(): Promise<boolean> {
    if (state !== 'active' || !options.stalled()) return false
    if (timer !== null) clearTimer(timer)
    const attempting = running ?? run()
    // 刚联上网时头一次常常还差一点，接着按最短的间隔试，不沿用断网时拉长的间隔。
    attempt = 0
    return attempting
  }
  function suspendForQuit(): void {
    if (state === 'disposed') return
    state = 'suspended'
    if (timer !== null) clearTimer(timer)
    timer = null
  }
  return {
    schedule,
    retryNow,
    suspendForQuit,
    resumeAfterAbortedQuit() {
      if (state !== 'suspended') return
      state = 'active'
      // 中途已登录或退出就不再重试；还有一次在跑时由它结束后接着排，沿用先前的退避间隔。
      schedule()
    },
    dispose() {
      suspendForQuit()
      state = 'disposed'
    },
  }
}
