import fs from 'node:fs'
import path from 'node:path'
import { net, shell } from 'electron'
import { createPagePictureMaker, type PagePictureMaker } from '../../group-chat/page-picture'
import { buildTeamworkMessages, unwrapMessages } from '../../message-center/source-messages'
import { createHostedAgents, createTeamworkService, type TeamworkService } from '../../orchestration'
import { createTaskRollbackService, type TaskRollbackService } from '../../task-rollback'
import { uiErr, type UiResult } from '../../ui-bridge/core/common'
import type { TaskRollbackDomainService, TaskRollbackErrorCode } from '../../ui-bridge/core/task-rollback-contract'
import type { TeamworkUiService } from '../../ui-bridge/core/teamwork-contract'
import { teamworkDomain } from '../../ui-bridge/domains/teamwork'
import { createFollowUpDraftStore } from './follow-up-draft-store'
import { createTeamworkStartDrafts } from './teamwork-start-draft'
import type { UiDomainAccountChange, UiDomainEnvironment, UiDomainRuntime } from './types'

const pruneIntervalMs = 24 * 60 * 60 * 1000

interface TeamworkParts {
  readonly teamwork: TeamworkService
  readonly rollback: TaskRollbackService
  readonly pictures: PagePictureMaker
  readonly startDrafts: ReturnType<typeof createTeamworkStartDrafts>
}

// 分工和撤销是两个领域，用的是同一份记录：谁先建，另一个就接着用。
const built = new WeakMap<UiDomainEnvironment, TeamworkParts | null>()

function createShowInFolder({ externalShell }: UiDomainEnvironment) {
  return async (folder: string, file: string | null): Promise<void> => {
    if (file !== null) return shell.showItemInFolder(file)
    // 遇到文件会直接运行它：交出去之前再看一眼，这个位置现在还是文件夹。
    if (!(await fs.promises.lstat(folder)).isDirectory()) throw new Error('这个位置已经不是文件夹。')
    await externalShell.openPath(folder)
  }
}

/** 登录过期、换人、同一个人重新登录都算换了一次；借用的旧登录这时已经用不了。 */
function isNewSession({ lease, previous }: UiDomainAccountChange): boolean {
  return lease?.siteId !== previous?.siteId || lease?.userId !== previous?.userId || lease?.sessionRevision !== previous?.sessionRevision
}

function buildParts(environment: UiDomainEnvironment): TeamworkParts | null {
  const chats = environment.hostedChats()?.port('teamwork')
  if (!chats) return null
  const getLease = () => environment.captureAccount()?.lease ?? null
  const rollback: TaskRollbackService = createTaskRollbackService({
    rootDirectory: path.join(environment.userDataDirectory, 'task-rollback'),
    getLease,
    onRecordSkipped: (message) => environment.runtimeLog.log('warn', 'main', 'task-rollback.record-skipped', message),
    trashItem: (file) => shell.trashItem(file),
    // 两边互相要用：真的有人点「由其他 AI 检查」时，分工那份早就建好了。
    reviewRunner: {
      listReviewers: (taskId) => teamwork.reviewRunner.listReviewers(taskId),
      start: (input) => teamwork.reviewRunner.start(input),
      stop: (reviewId) => teamwork.reviewRunner.stop(reviewId),
    },
  })
  const pictures = createPagePictureMaker()
  const startDrafts = createTeamworkStartDrafts(environment, chats)
  const teamwork: TeamworkService = createTeamworkService({
    rootDirectory: path.join(environment.userDataDirectory, 'teamwork'),
    getLease,
    agents: createHostedAgents({ chats, isOnline: () => net.isOnline(), getLease, platform: environment.platform }),
    recorder: rollback.recorder,
    readChanges: rollback.domain.getTaskSnapshot,
    drawResult: pictures.draw,
    async resolveProject(folderId) {
      const lease = getLease()
      const found = lease ? await chats.inspectFolder({ lease, folderId }) : null
      if (found?.ok) return { folder: found.data.projectPath, displayName: found.data.displayName }
      return folderId === null ? null : startDrafts.pickedFolder(folderId)
    },
    showInFolder: createShowInFolder(environment),
    onError: (event, error) => environment.runtimeLog.exception('main', `teamwork.${event}`, error),
  })
  return { teamwork, rollback, pictures, startDrafts }
}

function partsOf(environment: UiDomainEnvironment): TeamworkParts | null {
  const known = built.get(environment)
  if (known !== undefined) return known
  const parts = buildParts(environment)
  built.set(environment, parts)
  return parts
}

export function createTeamworkRuntime(environment: UiDomainEnvironment): UiDomainRuntime<TeamworkUiService> | null {
  const parts = partsOf(environment)
  if (!parts) return null
  const { teamwork, startDrafts } = parts
  const drafts = createFollowUpDraftStore(environment, 'teamwork', teamworkDomain.methods.saveFollowUpDraft.input)
  return {
    service: {
      ...teamwork.domain,
      readStartDraft: startDrafts.readStartDraft,
      saveStartDraft: startDrafts.saveStartDraft,
      async create(input) {
        const ticket = environment.captureAccount()
        const result = await teamwork.domain.create(input)
        if (result.ok) await startDrafts.started(ticket, input.clientRequestId)
        return result
      },
      listFollowUpDrafts: drafts.listFollowUpDrafts,
      saveFollowUpDraft: drafts.saveFollowUpDraft,
      async sendMessage(input) {
        const ticket = environment.captureAccount()
        const result = await teamwork.domain.sendMessage(input)
        if (result.ok) await drafts.forget(ticket, result.data.conversationId, input.clientRequestId)
        return result
      },
    },
    quiesce: () => teamwork.handleAccountChange(),
    // 登录过期不走上面那一段，只有这里知道。
    accountChanged(change) {
      if (isNewSession(change)) void teamwork.handleAccountChange()
    },
    messages: {
      read: async () => buildTeamworkMessages(unwrapMessages(await teamwork.domain.list())),
      subscribe: (listener) => teamwork.domain.subscribe((event) => { if (event.type === 'teamwork-updated') listener(null) }),
    },
    activeWork: () => [{ label: '多 AI 分工', count: teamwork.getActiveCount(), mayCost: true }],
    async prepareToQuit() {
      await teamwork.suspend()
      await Promise.all([drafts.flush(), startDrafts.flush()])
    },
    quitAborted: () => teamwork.resume(),
    dispose: () => {
      parts.pictures.dispose()
      void teamwork.dispose()
    },
  }
}

export function createTaskRollbackRuntime(environment: UiDomainEnvironment): UiDomainRuntime<TaskRollbackDomainService> | null {
  const parts = partsOf(environment)
  if (!parts) return null
  const { recorder, domain } = parts.rollback
  let timer: NodeJS.Timeout | undefined
  let disposed = false
  let quitting = false
  let switching = false
  const writes = new Set<Promise<unknown>>()

  // 从入队起算，直到文件和对应记录都写完。单次失败仍交给调用者，不让收尾漏等后面的操作。
  async function runWrite<T>(write: () => Promise<UiResult<T, TaskRollbackErrorCode>>): Promise<UiResult<T, TaskRollbackErrorCode>> {
    if (disposed || quitting) return uiErr('TASK_STILL_RUNNING', '星芒正在退出，暂时不能撤销或恢复文件。')
    if (switching) return uiErr('ACCOUNT_SWITCHED', '正在切换账号，请稍后再试。')
    const pending = write()
    writes.add(pending)
    try {
      return await pending
    } finally {
      writes.delete(pending)
    }
  }

  async function prune(): Promise<void> {
    if (disposed) return
    let delay = pruneIntervalMs
    try {
      delay = await recorder.prune() ?? pruneIntervalMs
    } catch (error) {
      environment.runtimeLog.exception('main', 'task-rollback.prune-failed', error)
    }
    if (disposed) return
    timer = setTimeout(prune, delay)
    timer.unref()
  }

  void Promise.all([environment.accountSessionReady, environment.hostOptions.startupQuiet?.whenOver()]).catch(() => undefined).then(prune)

  return {
    service: {
      ...domain,
      executeRollback: (input) => runWrite(() => domain.executeRollback(input)),
      undoRollback: (input) => runWrite(() => domain.undoRollback(input)),
    },
    async quiesce() {
      switching = true
      await Promise.allSettled(writes)
    },
    transitionSettled() {
      switching = false
    },
    async prepareToQuit() {
      quitting = true
      await Promise.allSettled(writes)
    },
    quitAborted() {
      quitting = false
    },
    accountChanged(change) {
      if (isNewSession(change)) recorder.handleAccountChange()
    },
    dispose() {
      disposed = true
      clearTimeout(timer)
    },
  }
}
