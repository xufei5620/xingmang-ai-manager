import { ownerOfLease } from './conversation-port'
import { realmOwnerKey, type RealmAccountOwner } from '../realm-account'
import type { UiAccountLease, UiActionHint, UiResult } from '../ui-bridge/core/common'
import {
  countAttention, countBusy, createAutomationSession, AutomationError,
  type AutomationClose, type AutomationEnvironment, type AutomationQuit, type AutomationSession,
} from './session'
import { toRunView, toTaskView } from './run-state'
import { AutomationStoreError } from './account-file'
import type { AutomationDomainEvent, AutomationDomainService, AutomationErrorCode, AutomationOverview } from '../ui-bridge/core/automation-contract'

export interface AutomationMainService extends AutomationDomainService {
  /** 登录、续期、换账号、退出登录都叫它。换了人先把旧账号正在跑的停下、记好，再换。 */
  switchAccount(lease: UiAccountLease | null, transitionSettled?: Promise<void>): Promise<void>
  /** 开机或准备退出时可能没有正在运行的会话，仍要记住失效的是哪个账号。 */
  expireAccount(owner?: RealmAccountOwner): Promise<void>
  /** 退出软件前问客户用：还有几件在跑。等客户回答的不算。 */
  countRunning(): number
  /** 断网恢复以后叫一下，不叫也会在一分钟内发现错过的。 */
  wake(): void
  /** 电脑刚醒来时叫。错过的等半分钟再补，那时网多半连上了。 */
  resumed(): void
  /**
   * 准备退出，还不一定退得成：在跑的停下、记好，定时器也停，听消息的先留着。
   * 没退成时叫 `switchAccount` 就接着干活；真的退出再叫 `dispose`。可以连着叫。
   */
  suspend(quit?: AutomationQuit): Promise<void>
  dispose(): Promise<void>
}

const actionHints: Partial<Record<AutomationErrorCode, UiActionHint>> = { UNAUTHENTICATED: 'sign-in' }

export function createAutomationService(environment: AutomationEnvironment): AutomationMainService {
  const listeners = new Set<(event: AutomationDomainEvent) => void>()
  let session: AutomationSession | null = null
  let suspended: AutomationSession | null = null
  let switching: Promise<void> = Promise.resolve()
  let disposed = false
  let version = 0
  let target: UiAccountLease | null = null
  let switchCount = 0
  // 过期那次可能还没读完，或写盘暂时失败；本次打开期间仍不能在重登时补发。
  const expiredOwners = new Set<string>()

  function requireSession(): AutomationSession {
    if (!session) throw new AutomationError('UNAUTHENTICATED', '请先登录。')
    return session
  }

  async function answer<T>(
    work: (current: AutomationSession) => Promise<T>, options?: { waitForSwitch: boolean },
  ): Promise<UiResult<T, AutomationErrorCode>> {
    try {
      // 登录已切好，旧任务可能还在写盘。只让概览等这一次切换，绝不把操作带到下一个账号。
      if (options?.waitForSwitch && target && !session) {
        const own = switchCount
        await switching
        if (own !== switchCount) throw new AutomationError('ACCOUNT_SWITCHED', '账号刚刚切换，请重试。')
      }
      const current = requireSession()
      const data = await work(current)
      if (session !== current) throw new AutomationError('ACCOUNT_SWITCHED', '账号刚刚切换，请重试。')
      return { ok: true, data }
    } catch (error) {
      const known = error instanceof AutomationError || error instanceof AutomationStoreError
      if (!known) environment.onError(error)
      const code: AutomationErrorCode = known ? error.code : 'OPERATION_FAILED'
      return {
        ok: false,
        error: {
          code,
          customerMessage: known ? error.message : '操作未完成，请稍后重试。',
          retryable: code === 'STORAGE_FAILED' || code === 'OPERATION_FAILED',
          ...(actionHints[code] ? { actionHint: actionHints[code] } : {}),
        },
      }
    }
  }

  async function buildOverview(current: AutomationSession): Promise<AutomationOverview> {
    await current.ready()
    if (session !== current) throw new AutomationError('ACCOUNT_SWITCHED', '账号刚刚切换，请重试。')
    const bound = new Set(current.getState().tasks.flatMap(task => task.folder ? [task.folder.folderId] : []))
    const [aiOptions, launchAtLogin, folderIds] = await Promise.all([
      environment.conversations.listAiOptions(current.getLease()).catch((error: unknown) => {
        environment.onError(error)
        return []
      }),
      environment.host.readLaunchAtLogin().catch(() => null),
      // 清单暂时被占用、来自新版时，不把原授权说成丢了，也不让它挡住其他任务。
      bound.size ? environment.host.readFolderIds?.(current.getLease()).catch(() => null) : null,
    ])
    // 等上面两样的时候可能又变了，最后才取状态。
    const state = current.getState()
    const now = environment.now()
    return {
      tasks: state.tasks.map((task) => {
        const view = toTaskView(task, state, now)
        // 读清单期间刚选的文件夹不在这一批里。
        return task.folder && folderIds && bound.has(task.folder.folderId) && !folderIds.has(task.folder.folderId)
          ? { ...view, folderUnavailable: true }
          : view
      }),
      runs: state.runs.map(toRunView),
      attentionCount: countAttention(state),
      aiOptions,
      launchAtLogin,
      ...(current.wasRestored() ? { restored: true } : {}),
    }
  }

  async function publish(): Promise<void> {
    const current = session
    if (!current || listeners.size === 0) return
    version += 1
    const own = version
    const overview = await buildOverview(current)
    // 后来又变过的，由后来那一次发，不让旧的盖住新的。
    if (session !== current || own !== version) return
    for (const listener of [...listeners]) {
      try {
        listener({ type: 'overview-changed', sessionRevision: current.getLease().sessionRevision, overview })
      } catch (error) {
        environment.onError(error)
      }
    }
  }

  function announceChange(): void {
    const current = session
    void publish().catch((error: unknown) => {
      if (current === session) environment.onError(error)
    })
  }

  function replaceSession(lease: UiAccountLease | null, cause: AutomationClose): Promise<void> {
    switchCount += 1
    const own = switchCount
    target = lease
    const previous = session
    session = null
    const closing = previous?.close(cause).catch(environment.onError)
    switching = switching.then(() => closing).then(async () => {
      if (previous && cause.reason === 'app-restarted') suspended = previous
      if (suspended) {
        // 取消退出可能已经排在后面。只把原登录还在等的回执交给同一次登录。
        if (!disposed && cause.reason === 'app-restarted') return
        const original = suspended.getLease()
        if (disposed || own !== switchCount || !target || target.siteId !== original.siteId || target.userId !== original.userId
          || target.sessionRevision !== original.sessionRevision || expiredOwners.has(realmOwnerKey(suspended.owner))) {
          await suspended.disconnect()
          suspended = null
        }
      }
      // 旧的收好才开新的：换回同一个账号时，两份同时写一个文件会互相盖掉。
      if (disposed || !target || own !== switchCount) return
      const owner = ownerOfLease(target)
      const key = realmOwnerKey(owner)
      const current = createAutomationSession(environment, owner, target, announceChange, expiredOwners.has(key) ? () => {
        // 旧会话的写入可能晚于下一次过期，不能抹掉新标记。
        if (session === current) expiredOwners.delete(key)
      } : undefined, suspended)
      suspended = null
      session = current
      announceChange()
    })
    return switching
  }

  return {
    getOverview: () => answer(async (current) => {
      const overview = await buildOverview(current)
      // 先把看得到的给出去，不让页面等着；问出来有变化时再报一次。
      void current.refresh().catch(environment.onError)
      return overview
    }, { waitForSwitch: true }),
    startOver: () => answer(async (current) => {
      await current.startOver()
      return buildOverview(current)
    }),
    createTask: ({ draft }) => answer((current) => current.createTask(draft)),
    updateTask: ({ taskId, revision, draft }) => answer((current) => current.updateTask(taskId, revision, draft)),
    setEnabled: ({ taskId, enabled, resumePauseId }) => answer((current) => current.setEnabled(taskId, enabled, resumePauseId)),
    removeTask: ({ taskId }) => answer((current) => current.removeTask(taskId)),
    restoreTask: ({ taskId }) => answer((current) => current.restoreTask(taskId)),
    tryTask: ({ clientRequestId, taskId, draft }) => answer((current) => current.tryTask(clientRequestId, taskId, draft)),
    continueRun: ({ clientRequestId, runId }) => answer((current) => current.continueRun(clientRequestId, runId)),
    stopRun: ({ runId }) => answer((current) => current.stopRun(runId)),
    declineRequest: ({ runId, requestId }) => answer((current) => current.declineRequest(runId, requestId)),
    rememberAnswer: ({ runId, text }) => answer((current) => current.rememberAnswer(runId, text)),
    forgetAnswer: ({ runId, text }) => answer((current) => current.forgetAnswer(runId, text)),
    chooseFolder: () => answer((current) => environment.host.chooseFolder(current.getLease())),
    setLaunchAtLogin: ({ enabled }) => answer(async () => {
      await environment.host.writeLaunchAtLogin(enabled)
      announceChange()
      return null
    }),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    switchAccount(lease, transitionSettled) {
      // 同一个账号重新登录、续期，正在跑的不用停。
      if (lease && target && lease.siteId === target.siteId && lease.userId === target.userId) {
        target = lease
        session?.renew(lease)
        return switching
      }
      return replaceSession(lease, { reason: 'account-switched', transitionSettled })
    },
    expireAccount(owner) {
      const expired = owner ?? (target && ownerOfLease(target))
      if (!expired) return switching
      const key = realmOwnerKey(expired)
      expiredOwners.add(key)
      if (!target || realmOwnerKey(ownerOfLease(target)) !== key) return switching
      return replaceSession(null, { reason: 'account-expired' })
    },
    countRunning: () => (session ? countBusy(session.getState()) : 0),
    wake: () => session?.wake(),
    resumed: () => session?.resumed(),
    suspend: (quit) => replaceSession(null, { reason: 'app-restarted', quit }),
    dispose() {
      disposed = true
      listeners.clear()
      return replaceSession(null, { reason: 'app-restarted' })
    },
  }
}
