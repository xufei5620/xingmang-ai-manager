import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SafeStorageLike } from '../account-session-store'
import { createUnattendedRateLimiter } from '../automations/unattended-rate-limiter'
import type { UnattendedModelRequest } from '../unattended-model/client'
import { modelFamilies, modelFamilyName } from '../unattended-model/families'
import { until as untilDone } from '../until.test-support'
import { createBotStore } from './bot-store'
import { createBotsService, type BotAccount, type BotsServiceOptions } from './bots-service'
import type { CompanionDetail, UiResult } from './contract'

/** 看得见的“加密”：测试里要能认出写进去的不是原文。 */
export function createFakeStorage(): SafeStorageLike & { available: boolean } {
  return {
    available: true,
    isEncryptionAvailable() { return this.available },
    encryptString: (text) => Buffer.from([...Buffer.from(text)].map((byte) => byte ^ 0x5a)),
    decryptString: (bytes) => Buffer.from([...bytes].map((byte) => byte ^ 0x5a)).toString(),
  }
}

/** 手动拨的钟，定时器跟着它走。 */
export function createFakeClock(start: string) {
  let time = new Date(start).getTime()
  let busySteps = 0
  const working = new Set<Promise<unknown>>()
  let timers: { at: number; callback: () => void }[] = []
  return {
    now: () => new Date(time),
    timerCount: () => timers.length,
    /** 读写硬盘要真的花时间，拨钟的时候等它做完，不然一天过完了第一笔还没写上。 */
    async track<TResult>(work: Promise<TResult>): Promise<TResult> {
      working.add(work)
      try { return await work } finally { working.delete(work) }
    },
    noteChange() { busySteps = 2 },
    setTimer(callback: () => void, delayMs: number) {
      const timer = { at: time + delayMs, callback }
      timers.push(timer)
      return () => { timers = timers.filter(({ callback: other }) => other !== callback) }
    },
    async advance(milliseconds: number) {
      const end = time + milliseconds
      for (;;) {
        const next = timers.filter(({ at }) => at <= end).sort((first, second) => first.at - second.at)[0]
        if (!next) break
        timers = timers.filter((other) => other !== next)
        time = Math.max(time, next.at)
        next.callback()
        // 定时器每分钟响一次，拨一天就是一千多次。只有真在做事的时候才停下来等读写硬盘。
        await new Promise((resolve) => setImmediate(resolve))
        while (working.size > 0) {
          await Promise.allSettled(working)
          await new Promise((resolve) => setImmediate(resolve))
        }
        for (; busySteps > 0; busySteps -= 1) await settle()
      }
      time = end
    },
    /** 主进程没能执行回调，下一次 advance(0) 时补执行已经到期的定时器。 */
    elapseWithoutTimers(milliseconds: number) {
      time += milliseconds
    },
    /** 睡眠、改系统时间：钟跳过去，定时器该等多久还等多久。 */
    jump(to: string) {
      const moved = new Date(to).getTime() - time
      time += moved
      timers = timers.map((timer) => ({ ...timer, at: timer.at + moved }))
    },
  }
}

export function unwrap<TData>(result: UiResult<TData>): TData {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.customerMessage}`)
  return result.data
}

export function createBotsKit(start = '2026-12-24T10:00:00') {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), '.xm-bots-test-')))
  // 主目录里以点开头的不许整理，所以客户的主目录建在它里面一层。
  const customerHome = path.join(home, 'home')
  const downloads = path.join(customerHome, 'Downloads')
  fs.mkdirSync(downloads, { recursive: true })
  fs.mkdirSync(path.join(customerHome, 'Desktop'))
  const clock = createFakeClock(start)
  const storage = createFakeStorage()
  const requests: UnattendedModelRequest[] = []
  const logs: string[] = []
  const opened: string[] = []
  const printed: string[] = []
  const accountListeners = new Set<() => void>()
  let account: BotAccount | null = null
  let revision = 0
  const kit = {
    home: customerHome, downloads, clock, storage, requests, logs, opened, printed,
    /** 还有几份在听账号变化。 */
    watcherCount: () => accountListeners.size,
    userData: path.join(home, 'data'),
    elevated: false,
    /** 接下来几次从盘上读都读不出来。 */
    failingLoads: 0,
    chosen: null as string | null,
    /** 系统说不出在哪里时是 null，例如搬去的那个盘没接上。 */
    desktop: path.join(customerHome, 'Desktop') as string | null,
    documents: path.join(customerHome, 'Documents') as string | null,
    /** 弹选文件夹的窗口时，跟客户说的为什么要选。 */
    reasons: [] as string[],
    /** 每一次请求怎么回。默认先交出，再回一份什么都不整理的方案。 */
    answer: (async () => '{"folders":[]}') as (request: UnattendedModelRequest) => Promise<string>,
    signIn(userId: string) {
      revision += 1
      account = { owner: { realmId: 'xm-account', userId }, lease: { siteId: 'xm', userId: Number(userId), sessionRevision: revision } }
      for (const listener of accountListeners) listener()
    },
    signOut() {
      account = null
      for (const listener of accountListeners) listener()
    },
    write(name: string, content = name) {
      const file = path.join(downloads, name)
      fs.writeFileSync(file, content)
      const date = new Date('2026-12-01T00:00:00Z')
      fs.utimesSync(file, date, date)
    },
    createService(overrides: Partial<BotsServiceOptions> = {}) {
      const store = createBotStore({ userDataPath: kit.userData, storage })
      const service = createBotsService({
        store: {
          ...store,
          load: (owner) => clock.track((kit.failingLoads -= 1) >= 0 ? Promise.reject(new Error('读不出来')) : store.load(owner)),
          save: (owner, bot, isCurrent) => clock.track(store.save(owner, bot, isCurrent)),
          remove: (owner, botId) => clock.track(store.remove(owner, botId)),
        },
        model: {
          listOptions: async () => modelFamilies.map((family) => ({ family, displayName: modelFamilyName(family), available: true, unavailableReason: null })),
          async complete(request) {
            requests.push(request)
            return kit.answer(request)
          },
        },
        limiter: createUnattendedRateLimiter(),
        currentAccount: () => account,
        onAccountChanged(listener) {
          accountListeners.add(listener)
          return () => { accountListeners.delete(listener) }
        },
        folders: { platform: 'linux', home: customerHome, ownFolders: [kit.userData], ...(process.platform === 'win32' ? { platform: 'win32' } : {}) },
        findPlace: (place) => place === 'downloads' ? downloads : kit.desktop,
        isElevated: () => kit.elevated,
        chooseFolder: async (reason) => {
          if (reason !== undefined) kit.reasons.push(reason)
          return kit.chosen
        },
        openPath: async (target) => { opened.push(target) },
        openExternal: async (url) => { opened.push(url) },
        printHtml: async (html) => { printed.push(html) },
        findDocuments: () => kit.documents,
        web: { collect: async () => [], readPage: async () => { throw new Error('没有网') } },
        startsWithComputer: () => true,
        now: clock.now,
        timers: { setTimer: clock.setTimer, startDelay: () => 0 },
        log: ({ message }) => { logs.push(message) },
        ...overrides,
      })
      service.subscribe(clock.noteChange)
      return service
    },
    cleanup() { fs.rmSync(home, { recursive: true, force: true }) },
  }
  return kit
}

export async function settle(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) await new Promise((resolve) => setTimeout(resolve, 2))
}

/** 等到为止，不数次数：一次写盘被别的软件拖住几秒时，数到 400 次就红的是电脑慢。真等不到时说出最后停在哪一步。 */
export async function until(read: () => Promise<UiResult<CompanionDetail>>, matches: (detail: CompanionDetail) => boolean): Promise<CompanionDetail> {
  return untilDone(async () => {
    const detail = unwrap(await read())
    if (matches(detail)) return detail
    throw new Error(`等不到想要的状态，最后是 ${detail.state}「${detail.statusLabel}」`)
  })
}
