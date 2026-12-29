import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { safeStorage } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAccountWorkGate } from '../account-work-gate'
import { ownerOfLease } from '../automations/conversation-port'
import { createAutomationStore } from '../automations/store'
import type { BotsServiceOptions } from '../bots/bots-service'
import { createFakeMailbox } from '../mail/mailbox-server.test-support'
import { answerNormally, createFakeModel, credential, mailFrom } from '../mail/mail-service.test-support'
import { createFakeNativeChatAdapter } from '../native-chat/fake-adapter.test-support'
import { connectHostedChats } from '../native-chat/internal/hosted-chats'
import { createChatDomain } from '../native-chat/service'
import { createNativeChatIndexStore } from '../native-chat/service-index'
import type { AutomationTaskDraft } from '../ui-bridge/core/automation-contract'
import type { UiAccountLease, UiResult } from '../ui-bridge/core/common'
import { automationsDomain } from '../ui-bridge/domains/automations'
import { botsDomain } from '../ui-bridge/domains/bots'
import { mailDomain } from '../ui-bridge/domains/mail'
import { createUiChatHost } from './ui-chat'
import { createAutomationsRuntime } from './ui-domains/automations'
import { createBotsRuntime } from './ui-domains/bots'
import { createUiDomainsHost } from './ui-domains/host'
import { createMailRuntime } from './ui-domains/mail'
import { createUiServicesHost, resolveUiShellSelection, type UiServicesHostOptions, type UiWindowTarget } from './ui-services'

const system = vi.hoisted(() => ({
  home: '', folder: '', downloads: '', lastState: '',
  botRequest: vi.fn(async (): Promise<never> => { throw new Error('没有要求 Bot 运行') }),
}))
vi.mock('electron', () => ({
  app: { getPath: (name: string) => name === 'downloads' ? system.downloads : system.folder, getLoginItemSettings: () => ({ openAtLogin: false }) },
  ipcMain: { handle: () => undefined, removeHandler: () => undefined },
  dialog: {}, shell: {}, net: { isOnline: () => true },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => {
      if (text.includes('"tasks":') && text.includes('"runs":')) system.lastState = text
      return Buffer.from(Buffer.from(text).toString('hex'))
    },
    decryptString: (data: Buffer) => Buffer.from(data.toString(), 'hex').toString(),
  },
}))

// 外壳固定模拟 Linux，整理目录却要按跑测试这台机器的路径格式校验。
vi.mock('../bots/bots-service', async (original) => {
  const actual = await original<typeof import('../bots/bots-service')>()
  return {
    ...actual,
    createBotsService: (options: BotsServiceOptions) => actual.createBotsService({
      ...options,
      folders: { platform: process.platform, home: system.home, get ownFolders() { return options.folders.ownFolders } },
      isElevated: () => false,
      model: { ...createFakeModel(), complete: system.botRequest },
      web: { collect: system.botRequest, readPage: system.botRequest },
    }),
  }
})

const lease: UiAccountLease = { siteId: 'xm', userId: 7, sessionRevision: 1 }
const draft: AutomationTaskDraft = {
  templateId: null, title: '早报', content: '写早报', schedule: { frequency: 'daily', time: '09:00' },
  providerId: 'codex', folderId: null, notifyOnCompletion: true,
}
const cleanups: (() => Promise<void>)[] = []

beforeEach(() => {
  system.lastState = ''
  system.botRequest.mockClear()
  system.home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'xingmang-called-off-')))
  system.folder = path.join(system.home, 'data')
  system.downloads = path.join(system.home, 'Downloads')
  fs.mkdirSync(system.folder)
  fs.mkdirSync(system.downloads)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: new Date(2026, 11, 26, 8, 0) })
})

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0)) await cleanup()
  fs.rmSync(system.home, { recursive: true, force: true })
})

function data<TData>(result: UiResult<TData, string>): TData {
  if (!result.ok) throw new Error(`${result.error.code} ${result.error.customerMessage}`)
  return result.data
}

function waitUntil(check: () => unknown): Promise<unknown> {
  return vi.waitFor(check, { timeout: 5_000, interval: 5 })
}

/** 从 ui-services 一直到各领域、对话服务都用真的。系统目录、AI 工具、邮箱服务器和 Bot 的外部请求用模拟环境。 */
function openApp() {
  const sent: string[] = []
  function createDomain(folder: string) {
    return createChatDomain({
      currentLease: () => lease,
      store: createNativeChatIndexStore(path.join(system.folder, folder)),
      chooseFolder: async () => null,
      listAccountModels: async () => ['fake-model-standard'],
      defaultProjectPath: () => path.join(system.folder, 'workspace'),
      createRuntime({ providerId, conversationId }) {
        const adapter = createFakeNativeChatAdapter({
          providerId: providerId === 'dsh' ? 'deepseek' : providerId,
          onSendMessage({ text }) {
            sent.push(text)
            return { deltas: [], delayMs: 24 * 3_600_000 }
          },
        })
        const open = adapter.openOrResumeSession
        adapter.openOrResumeSession = async (request) => ({
          ...await open({ ...request, nativeSessionId: request.nativeSessionId ?? `native-${conversationId}` }), resumed: !!request.nativeSessionId,
        })
        return { adapter, beginTurn: async () => undefined, endTurn: () => undefined, hasForwarded: () => true, getSensitiveValues: () => [] }
      },
    })
  }
  const home = createDomain('home')
  const hostedChats = connectHostedChats({ currentLease: () => lease, home, hidden: createDomain('hidden') })
  const chat = createUiChatHost({ service: home, hostedChats, onInstallationQueueChange: () => () => undefined, onRouteChange: () => () => undefined, onError: vi.fn() })
  const mailbox = createFakeMailbox({ credential, mails: [mailFrom(1, new Date(Date.now() - 3_600_000))] })
  const model = createFakeModel()
  let automations!: ReturnType<typeof createAutomationsRuntime>
  let mail!: ReturnType<typeof createMailRuntime>
  let bots!: ReturnType<typeof createBotsRuntime>
  const runtimeLog = { log: vi.fn(), exception: vi.fn() }
  const accountWork = createAccountWorkGate({ assertReady: () => undefined, revision: () => lease.sessionRevision })
  const accountSessionReady = Promise.resolve()
  const host = createUiServicesHost({
    uiShell: {
      ...resolveUiShellSelection({ isPackaged: false, metadata: { xingmangUi: '1.0', xingmangLocalBuild: true }, env: {}, userDataDirectory: system.folder, appRootDirectory: system.folder, mainDirectory: system.folder }),
      activeUi: '1.0',
    },
    userDataDirectory: system.folder, urlPolicy: { rendererRoot: system.folder, packagedBaseUrl: 'xingmang://app/' }, runtimeLog,
    mainWindow: () => null, isRendererReleased: () => false, readTheme: () => 'light', platform: 'linux', accountWork, accountSessionReady, assertReady: () => undefined,
    accountClient: { getSessionState: () => ({ authenticated: true, account: { userId: lease.userId } }), getSessionRevision: () => lease.sessionRevision, getActiveSiteId: () => 'solov' },
    billingAdapterFactory: () => ({ service: { subscribe: () => () => undefined }, onSessionChanged() {}, suspendPayment() {}, resumePayment() {}, startBalanceRefresh() {}, setForeground() {}, onOnline() {}, dispose() {} }) as never,
    registerBridge: () => () => undefined, retrySignIn: async () => false, onAccountBalance() {}, onRendererActivity() {}, chat,
    domains: {
      runtimeLog, accountWork, accountSessionReady, userDataDirectory: system.folder, platform: 'linux', mainWindow: () => null as UiWindowTarget | null,
      readAccountLease: () => lease, hostedChats: () => hostedChats, whenChatReady: chat.whenReady, notifyCustomer: () => 'requested', unattendedModel: () => null,
      windowsExecution: { mode: 'same-user' }, hostOptions: { externalShell: {} }, remoteFeatures: { isOff: () => false, assertOn: () => undefined, subscribe: () => () => undefined },
    },
    createDomains: (options: Parameters<typeof createUiDomainsHost>[0]) => createUiDomainsHost({
      ...options,
      definitions: { automations: automationsDomain, mail: mailDomain, bots: botsDomain },
      factories: {
        automations: (environment) => automations = createAutomationsRuntime(environment),
        mail: (environment) => mail = createMailRuntime(environment, { model, limiter: { acquire: async () => undefined }, openSocket: (server) => mailbox.openSocket(server) }),
        bots: (environment) => bots = createBotsRuntime(environment),
      },
    }),
  } as unknown as UiServicesHostOptions)

  async function prepareToQuit(): Promise<void> {
    let done = false
    const quitting = host.prepareToQuit().finally(() => { done = true })
    await waitUntil(() => expect(done).toBe(true))
    await quitting
  }
  cleanups.push(async () => {
    await host.prepareToQuit()
    host.dispose()
    await chat.dispose()
  })
  return { host, sent, model, mailbox, prepareToQuit, automations: automations.service, mail: mail.service, bots: bots.service }
}

/**
 * 自动任务最近一次交去保存的那份里，最新这一次做到哪。页面上「发出去了还没回音」和「正在做」写的是同一个词，
 * 要在这里才分得出来。等的时候不能反复去读盘上那份：Windows 上文件正被读着就换不掉，而保存的重试用的是
 * 假时钟，偏偏每次都跟读撞在同一刻，五次全落空，那一次就真的没存上。
 */
function lastSavedStatus(): unknown {
  return system.lastState ? JSON.parse(system.lastState).runs[0]?.status : undefined
}

async function openReadyApp() {
  const app = openApp()
  await waitUntil(async () => {
    for (const result of [await app.automations.getOverview(), await app.mail.getState(), await app.bots.getOverview()]) expect(result).toMatchObject({ ok: true })
  })
  return app
}

// 点「重启并安装」，授权框点了「否」。以前自动任务、每日邮件、Bot 从这时起一直写「请先登录」，重开星芒才好。
describe('an update that did not install, from the shell down to the features', () => {
  it('brings automations, the daily mail and the bots back, and sends nothing by itself', async () => {
    const { host, sent, model, mailbox, prepareToQuit, automations, mail, bots } = await openReadyApp()
    data(await automations.createTask({ draft: { ...draft, schedule: { frequency: 'daily', time: '20:00' } } }))
    data(await automations.tryTask({ clientRequestId: '00000000-0000-4000-8000-000000000001', taskId: null, draft }))
    await waitUntil(() => expect(lastSavedStatus()).toBe('running'))
    data(await mail.connectMailbox({ providerId: 'qq', address: 'lin@qq.com', credential }))
    model.answer = () => new Promise(() => undefined)
    data(await mail.acceptAndStart({ clientRequestId: 'click-1', aiFamily: 'deepseek' }))
    await waitUntil(() => expect(model.calls).toHaveLength(1))
    const tidy = data(await bots.addPreset({ kind: 'tidy' }))
    data(await bots.chooseTidyFolder({ companionId: tidy.companionId, place: 'downloads', clientRequestId: 'choose-downloads' }))

    await prepareToQuit()
    // 等安装程序的这一会儿：谁都不开，也一条都不发。
    host.onOnline()
    host.onResumed()
    await vi.advanceTimersByTimeAsync(20_000)
    for (const result of [await automations.getOverview(), await mail.getState(), await bots.getOverview()]) expect(result).toMatchObject({ ok: false })
    expect([sent.length, model.calls.length]).toEqual([1, 1])

    model.answer = answerNormally
    host.resumeAfterAbortedQuit()
    await waitUntil(async () => {
      expect(data(await automations.getOverview())).toMatchObject({ tasks: [{ title: '早报' }], runs: [{ status: 'stopped', resume: 'continue' }] })
      expect(data(await mail.getState()).mailboxes).toHaveLength(1)
      expect(data(await bots.getOverview()).companions).toHaveLength(1)
    })
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect([sent.length, model.calls.length]).toEqual([1, 1])

    // 客户自己点的，照样能做。
    const [run] = data(await automations.getOverview()).runs
    data(await automations.continueRun({ clientRequestId: '00000000-0000-4000-8000-000000000002', runId: run.runId }))
    await waitUntil(() => expect(sent).toHaveLength(2))
    mailbox.options.mails.push(mailFrom(2, new Date()))
    data(await mail.runNow({ clientRequestId: 'click-2' }))
    await waitUntil(() => expect(model.calls.length).toBeGreaterThan(1))
    const news = data(await bots.addPreset({ kind: 'news' }))
    data(await bots.updateNewsSettings({ companionId: news.companionId, topics: ['天气'], addSite: 'example.com' }))
    expect(data(await bots.getOverview()).companions).toHaveLength(2)
    expect(system.botRequest).not.toHaveBeenCalled()
  })

  it('does not count a run it stopped itself as a failed one, however often the update is called off', async () => {
    const { host, sent, prepareToQuit, automations } = await openReadyApp()
    const statuses: unknown[] = []
    data(await automations.createTask({ draft }))
    for (let day = 0; day < 4; day++) {
      vi.setSystemTime(new Date(2026, 11, 26 + day, 8, 59))
      host.onResumed()
      await vi.advanceTimersByTimeAsync(6 * 60_000)
      await waitUntil(() => expect(sent).toHaveLength(day + 1))
      await waitUntil(() => expect(lastSavedStatus()).toBe('running'))
      await prepareToQuit()
      host.resumeAfterAbortedQuit()
      await waitUntil(async () => expect(await automations.getOverview()).toMatchObject({ ok: true }))
      const { status, failureReason, pauseReason, resume } = data(await automations.getOverview()).runs[0]
      statuses.push({ status, failureReason, pauseReason, resume })
    }
    // 算进「连着没做成」的话，第三次就会写「连续 3 次未完成，已暂停」，以后到点也不跑。
    expect(statuses).toEqual(Array.from({ length: 4 }, () => ({ status: 'stopped', failureReason: 'app-restarted', pauseReason: null, resume: 'continue' })))
    // 都存完了再读一次盘上那份。
    await prepareToQuit()
    const stored = await createAutomationStore({ userDataPath: system.folder, storage: safeStorage }).read(ownerOfLease(lease))
    expect(stored.tasks[0].failures).toBe(0)
  })
})
