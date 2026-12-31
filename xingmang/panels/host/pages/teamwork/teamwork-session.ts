import type { TaskRollbackFailedFile, TaskRollbackPreviewResult, TaskRollbackSnapshot, TaskUndoRollbackResult } from '../../../../core/task-rollback-contract'
import type { TEAMWORK_LIMITS, TeamworkResultPreview, TeamworkSnapshot } from '../../../../core/teamwork-contract'
import type { UiDomainApis } from '../../bridge'
import { createLatestRequest } from '../../latest-request'
import { createObservable } from '../../observable'
import { teamworkDraftsOf, type TeamworkDraft } from './drafts'
import { failureName, findRestorable, teamworkRestore } from './to-teamwork'

export type TeamworkDomains = Pick<UiDomainApis, 'teamwork' | 'taskRollback'>

export interface TeamworkSessionState {
  readonly status: 'loading' | 'failed' | 'missing' | 'ready'
  readonly planPending: boolean
  readonly retryingSave: boolean
  readonly readError?: string
  readonly draft: TeamworkDraft
  readonly snapshot: TeamworkSnapshot | null
  readonly rollback: TaskRollbackSnapshot | null
  /** 打开撤销那张清单时定下的，照它撤，撤的就是客户看到的那几个。 */
  readonly preview: TaskRollbackPreviewResult | null
}

type Reply<TData> = Promise<{ readonly ok: true; readonly data: TData } | { readonly ok: false; readonly error: { readonly customerMessage: string } }>

const unfinishedText = '操作未完成，请重试'
const unconfirmedText = '未能确认是否已完成，请以页面显示为准'
// 界面只引入契约类型，借数字字面量核对两边的上限。
const maxTextPreviewBytes: typeof TEAMWORK_LIMITS.maxTextPreviewBytes = 131_072

export type TeamworkSession = ReturnType<typeof createTeamworkSession>

function restoreFailureNotice(failedFiles: readonly TaskRollbackFailedFile[], summary = `${failedFiles.length} 项未能恢复`): string {
  // 提示最多三行，留出文件名和同名受阻的原因，长路径只显示末尾。
  const names = failedFiles.slice(0, 3).map((file) => {
    const { reasonMessage } = file
    const chars = Array.from(failureName(file))
    const name = chars.length > 24 ? `…${chars.slice(-23).join('')}` : chars.join('')
    if (reasonMessage.includes('同名')) return `“${name}”有同名文件`
    if (reasonMessage.includes('回收站')) return `“${name}”请从回收站找回`
    return `“${name}”`
  })
  return `${summary}（${names.join('、')}${failedFiles.length > names.length ? '等' : ''}）`
}

function restoreNotice(result: TaskUndoRollbackResult, choices: number): string {
  // 提交保留选择后又有文件变动，主程序没有执行，不能把选择数当作已保留数。
  if (!result.executed) return '文件又有变动，本次未恢复。请核对文件后重试。'
  const { failedFiles, customerNotice } = result
  const kept = result.keptFileCount ?? result.skippedFileChangeIds?.length ?? choices
  if (!kept) return failedFiles.length ? restoreFailureNotice(failedFiles, customerNotice) : customerNotice

  const restored = result.restoredToPreRollbackFileChangeIds?.length
  const summary = [
    `${kept} 个文件在撤销后修改过，已保留您的版本`,
    restored ? `已恢复 ${restored} 项修改` : '',
    failedFiles.length ? `${failedFiles.length} 项未能恢复` : '',
  ].filter(Boolean).join('。')
  return failedFiles.length ? restoreFailureNotice(failedFiles, summary) : summary
}

/** 一组分工的画面背后那一份：读、跟着事件更新、把客户点的交出去。 */
export function createTeamworkSession({ accountScope, domains, conversationId, notify }: { readonly accountScope: object; readonly domains: TeamworkDomains; readonly conversationId: string; notify(text: string): void }) {
  const { teamwork, taskRollback } = domains
  const drafts = teamworkDraftsOf(accountScope)
  const store = createObservable<TeamworkSessionState>({ status: 'loading', planPending: false, retryingSave: false, draft: drafts.read(conversationId), snapshot: null, rollback: null, preview: null })
  let open = false
  const busy = new Set<string>()
  const latestRead = createLatestRequest()

  function showSnapshot(next: TeamworkSnapshot): void {
    if (!open || next.conversationId !== conversationId) return
    const previous = store.getState().snapshot
    if (previous?.teamworkId !== next.teamworkId) latestRead.invalidate()
    // 回复和事件谁先到都不一定，旧的不能盖掉新的。
    store.setState((current) => {
      const previous = current.snapshot
      if (previous?.teamworkId === next.teamworkId && previous.revision > next.revision) return current
      const sameTeam = previous?.teamworkId === next.teamworkId
      const sameList = sameTeam && previous.revision === next.revision && previous.status === next.status
      return { ...current, status: 'ready', snapshot: next, readError: undefined, preview: sameList ? current.preview : null, rollback: sameTeam ? current.rollback : null }
    })
  }

  function showRollback(next: TaskRollbackSnapshot): void {
    store.setState((current) => open && current.snapshot?.teamworkId === next.taskId ? { ...current, rollback: next } : current)
  }

  function canRestore(rollbackRecordId: string): boolean {
    const { snapshot, rollback } = store.getState()
    return open && (snapshot?.status === 'completed' || snapshot?.status === 'stopped')
      && snapshot.teamworkId === rollback?.taskId && findRestorable(rollback) === rollbackRecordId
  }

  async function ask<TData>(send: () => Reply<TData>, targetTeamId?: string): Promise<TData | undefined> {
    const reply = await send().catch(() => undefined)
    if (!open || (targetTeamId !== undefined && store.getState().snapshot?.teamworkId !== targetTeamId)) return undefined
    if (reply?.ok) return reply.data
    if (reply) {
      notify(reply.error.customerMessage)
      if (targetTeamId !== undefined) await read()
    } else {
      // 回复丢了，可能已经做了：先读一次最新的，免得拿着旧画面再点一次。
      await read()
      if (open) notify(unconfirmedText)
    }
    return undefined
  }

  /** 只看不改的，没回复就是没做成。 */
  async function look<TData>(send: () => Reply<TData>): Promise<TData | undefined> {
    const reply = await send().catch(() => undefined)
    if (!open) return undefined
    if (reply?.ok) return reply.data
    notify(reply?.error.customerMessage ?? unfinishedText)
    return undefined
  }

  async function readRollback(): Promise<void> {
    const { snapshot, rollback } = store.getState()
    const taskId = snapshot?.teamworkId
    if (taskId === undefined) return
    const current = latestRead.capture()
    const reply = await taskRollback.getTaskSnapshot({ taskId }).catch(() => undefined)
    // 读取期间已收到停止、撤销或恢复事件，不能把画面退回到原来的文件清单。
    if (!open || !current() || store.getState().rollback !== rollback) return
    if (reply?.ok) showRollback(reply.data)
    // 没动过文件时也没有撤销记录，只在主程序认出有一份读不懂的记录时提示。
    else if (reply?.error?.code === 'TASK_NOT_FOUND' && reply.error.actionHint === 'restart-app') notify(reply.error.customerMessage)
  }

  async function read(): Promise<void> {
    const currentRead = latestRead.begin()
    let reply
    try {
      reply = await teamwork.getByConversation({ conversationId })
    } catch {
      // 请求中断时只给页面的兜底文案。
      reply = undefined
    }
    if (!open || !currentRead()) return
    if (reply?.ok && reply.data) {
      showSnapshot(reply.data)
      await readRollback()
    } else {
      const failure = reply?.ok ? { status: 'missing' as const, readError: undefined } : { status: 'failed' as const, readError: reply?.error.customerMessage }
      store.setState((current) => current.snapshot ? current : { ...current, ...failure })
    }
  }

  /** 同一件事连点两下不会做两遍；别的事不用等它，要点头的更不能因为在等别的就白点。 */
  async function once<TData>(key: string, work: () => Promise<TData>): Promise<TData | undefined> {
    if (busy.has(key)) return undefined
    busy.add(key)
    try {
      return await work()
    } finally {
      busy.delete(key)
    }
  }

  /** 照最新的那一份去做；做成了回 true。 */
  function act(key: string, send: (snapshot: TeamworkSnapshot, api: TeamworkDomains['teamwork']) => Reply<TeamworkSnapshot>): Promise<boolean> {
    if (!open) return Promise.resolve(false)
    const { snapshot } = store.getState()
    if (!snapshot) return Promise.resolve(false)
    if (key === 'message') {
      if (busy.has('plan')) return Promise.resolve(false)
      // 追问的防连点和回执跟着这次登录的这条对话，原来的页面关掉也要处理。
      return drafts.send(conversationId, snapshot.teamworkId, () => send(snapshot, teamwork))
    }
    return once(key, async () => {
      const next = await ask(() => send(snapshot, teamwork))
      if (next) showSnapshot(next)
      return Boolean(next)
    }).then((done) => done === true)
  }

  return {
    getState: store.getState,
    subscribe: store.subscribe,
    act,
    canRestore,

    start(): () => void {
      open = true
      const stops = [
        drafts.connect(conversationId, teamwork, (draft, receipt) => {
          store.setState((current) => ({ ...current, draft }))
          if (receipt === null) void read()
          if (!receipt) return
          const shown = store.getState().snapshot
          if (shown && shown.teamworkId !== receipt.teamworkId) return
          showSnapshot(receipt)
          if (!shown) void readRollback()
        }),
        teamwork.subscribe((event) => {
          if (event.type !== 'teamwork-updated' || event.snapshot.conversationId !== conversationId) return
          showSnapshot(event.snapshot)
          // 事件带的是这轮开始时的名单。跟重新打开一样，只重读当前能选的 AI，不重新发消息。
          if (event.snapshot.status === 'plan-failed' && store.getState().snapshot === event.snapshot) void read()
        }),
        taskRollback.subscribe((event) => {
          if (event.type === 'account-scope-reset') latestRead.invalidate()
          if (event.type === 'task-updated') showRollback(event.snapshot)
        }),
      ]
      void read()
      return () => {
        open = false
        latestRead.invalidate()
        for (const stop of stops) stop()
        store.setState((current) => ({ ...current, preview: null, rollback: null }))
      }
    },

    reload(): void {
      store.setState((current) => current.snapshot ? current : { ...current, status: 'loading', readError: undefined })
      void read()
    },

    changeDraft(text: string): void {
      if (open) drafts.change(conversationId, text)
    },

    sendFollowUp(teamworkId: string, requestId: string): Promise<boolean> {
      const { snapshot, draft } = store.getState()
      if (snapshot?.teamworkId !== teamworkId || draft.requestId !== requestId) return Promise.resolve(false)
      if (snapshot.savePending || snapshot.coordinatorBusy || snapshot.status === 'stopped' || snapshot.status === 'planning' || snapshot.status === 'summarizing') return Promise.resolve(false)
      return act('message', (_, api) => api.sendMessage({ teamworkId, clientRequestId: requestId, text: draft.text.trim() }))
    },

    /** 「继续」会再次派发。不能把旧按钮上的版本换成刚刚收到的新版本。 */
    async resume({ teamworkId, revision }: TeamworkSnapshot): Promise<void> {
      const { snapshot } = store.getState()
      if (!open || snapshot?.status !== 'stopped' || snapshot.savePending || snapshot.teamworkId !== teamworkId || snapshot.revision !== revision) return
      await once('resume', async () => {
        const next = await ask(() => teamwork.resume({ teamworkId, revision }), teamworkId)
        if (next?.teamworkId === teamworkId) showSnapshot(next)
      })
    },

    /** 保存成功可能继续分派任务，只能重试客户刚刚看过的这一版。 */
    async retrySave({ teamworkId, revision }: TeamworkSnapshot): Promise<void> {
      const { snapshot } = store.getState()
      if (!open || !snapshot?.savePending || snapshot.teamworkId !== teamworkId || snapshot.revision !== revision) return
      await once('retry-save', async () => {
        store.setState((current) => ({ ...current, retryingSave: true }))
        try {
          const next = await ask(() => teamwork.resume({ teamworkId, revision, retrySave: true }), teamworkId)
          if (next?.teamworkId === teamworkId) showSnapshot(next)
        } finally {
          store.setState((current) => ({ ...current, retryingSave: false }))
        }
      })
    },

    /** 换主 AI 只对眼前这次失败生效。补发消息也会重新列清单，不能同时发两次。 */
    async regeneratePlan(shown: TeamworkSnapshot, coordinatorProviderId = shown.coordinatorProviderId): Promise<void> {
      const { snapshot } = store.getState()
      if (!open || store.getState().draft.sending || snapshot?.status !== 'plan-failed' || snapshot.savePending || snapshot.coordinatorBusy) return
      const { teamworkId, revision } = shown
      if (shown.status !== 'plan-failed' || shown.conversationId !== conversationId || snapshot.teamworkId !== teamworkId || snapshot.revision !== revision) return
      if (!snapshot.providers.some((provider) => provider.providerId === coordinatorProviderId && provider.available)) return
      await once('plan', async () => {
        store.setState((current) => ({ ...current, planPending: true }))
        try {
          const change = coordinatorProviderId === shown.coordinatorProviderId ? {} : { coordinatorProviderId }
          const next = await ask(() => teamwork.regeneratePlan({ teamworkId, revision, ...change }), teamworkId)
          if (next?.teamworkId === teamworkId && store.getState().snapshot?.teamworkId === teamworkId) showSnapshot(next)
        } finally {
          store.setState((current) => ({ ...current, planPending: false }))
        }
      })
    },

    async showInFolder(location: string | null): Promise<void> {
      const { snapshot } = store.getState()
      if (!snapshot) return
      const { teamworkId } = snapshot
      await once(`show:${JSON.stringify([teamworkId, location])}`, () => look(() => teamwork.showInFolder({ teamworkId, location })))
    },

    /** undefined 表示已经换了画面，null 表示这一版只能在文件夹里看。 */
    async readResultPicture(): Promise<TeamworkResultPreview | null | undefined> {
      const { snapshot, rollback } = store.getState()
      if (!open || snapshot?.status !== 'completed') return undefined
      const { teamworkId, revision } = snapshot
      const reply = await teamwork.getResultPicture({ teamworkId, revision }).catch(() => undefined)
      const latest = store.getState()
      if (!open || latest.snapshot?.teamworkId !== teamworkId || latest.snapshot.revision !== revision || latest.rollback?.updatedAt !== rollback?.updatedAt) return undefined
      const preview = reply?.ok ? reply.data : null
      if (!preview) return null
      if ('format' in preview) {
        if (preview.format !== 'markdown' && preview.format !== 'text') return null
        return typeof preview.text === 'string' && preview.text.length <= maxTextPreviewBytes
          && preview.text.trim() && new TextEncoder().encode(preview.text).length <= maxTextPreviewBytes ? preview : null
      }
      return preview.url.startsWith('data:image/webp;base64,') ? preview : null
    },

    async openUndo(): Promise<void> {
      await once('undo', async () => {
        const { snapshot } = store.getState()
        if (!open || !snapshot || snapshot.status !== 'stopped' && snapshot.status !== 'completed') return
        const preview = await look(() => taskRollback.previewRollback({ taskId: snapshot.teamworkId, scope: 'whole-task' }))
        if (!preview) return
        // 等预览时客户可能已经继续，甚至又停了一次。
        store.setState((current) => {
          if (current.snapshot?.teamworkId !== snapshot.teamworkId) return current
          if (current.snapshot.revision !== snapshot.revision || current.snapshot.status !== snapshot.status) return current
          return { ...current, preview }
        })
      })
    },

    closeUndo(): void {
      store.setState((current) => ({ ...current, preview: null }))
    },

    /** 清单里没选的一律不动。选上的，客户在清单里已经看到它后来又改过、会进回收站。 */
    async undo(chosenIds: ReadonlyArray<string>) {
      return once('undo', async () => {
        const { preview, rollback } = store.getState()
        if (!open || !preview) return undefined
        const chosen = new Set(chosenIds)
        const result = await ask(() => taskRollback.executeRollback({
          taskId: preview.taskId,
          previewId: preview.previewId,
          scope: 'whole-task',
          customerFileChoices: preview.rollbackableFiles.map(({ fileChangeId }) => ({ fileChangeId, decision: chosen.has(fileChangeId) ? 'overwrite' : 'skip' })),
          confirmCascadeLaterAiEdits: preview.rollbackableFiles.some((file) => chosen.has(file.fileChangeId) && file.subsequentAiEdits.length > 0),
          confirmRecycleBinDelete: preview.rollbackableFiles.some((file) => chosen.has(file.fileChangeId) && file.operation === 'created'),
        }))
        store.setState((current) => ({ ...current, preview: null }))
        if (!result || store.getState().snapshot?.teamworkId !== preview.taskId) return undefined
        // 回执之前可能已经收到这次撤销甚至下一次写入的快照，不能再退回旧清单。
        if (store.getState().rollback === rollback) showRollback(result.snapshot)
        const { rollbackRecordId } = result.record
        const restorable = result.outcome !== 'all-failed' && result.record.canUndoRollback && canRestore(rollbackRecordId)
        return { text: result.customerNotice, rollbackRecordId: restorable ? rollbackRecordId : undefined }
      })
    },

    async restore(rollbackRecordId: string): Promise<void> {
      await once('undo', async () => {
        const { rollback } = store.getState()
        if (!rollback || !canRestore(rollbackRecordId)) return
        const { failures, retryFileChangeIds, pending } = teamworkRestore(rollback)
        // 旧的「恢复」提示也可能还在，不能把不可重试的失败重新当作整批恢复。
        if (failures.length && !retryFileChangeIds.length && !pending.length) {
          notify(restoreFailureNotice(failures))
          return
        }
        // 指定重试只能选失败过的文件。还有没轮到的就由主进程继续这次撤销的剩余项。
        const retryOnly = !pending.length && retryFileChangeIds.length > 0
        const target = { taskId: rollback.taskId, rollbackRecordId, ...(retryOnly ? { retryFileChangeIds } : {}) }
        let result = await ask(() => taskRollback.undoRollback(target))
        let kept = 0
        if (result && !result.executed) {
          // 撤销以后客户自己又改过的，留着客户的，不盖掉。
          if (!canRestore(rollbackRecordId)) return
          const { customerModifiedFiles } = result
          kept = customerModifiedFiles.length
          result = await ask(() => taskRollback.undoRollback({ ...target, customerFileChoices: customerModifiedFiles.map(({ fileChangeId }) => ({ fileChangeId, decision: 'skip' })) }))
        }
        if (!result || store.getState().snapshot?.teamworkId !== rollback.taskId) return
        if (store.getState().rollback === rollback) showRollback(result.snapshot)
        notify(restoreNotice(result, kept))
      })
    },
  }
}
