import type { FirstRunDomainService, FirstRunInstallPhase, FirstRunPendingSendDraft, FirstRunPendingSendSnapshot, FirstRunSnapshot } from '../../../core/first-run-contract'
import { mergePendingText, readSendFailure } from '../../pages/first-run/pending-send'
import { findSendBlock } from '../../pages/home/composer-state'
import type { UiDomainApi } from '../bridge'
import { createObservable } from '../observable'
import { toComposerAttachment, type ChatSession } from '../chat/chat-session'
import { describeMissingProvider, emptyChoice, toExplicitOptions, toSelection, type ExplicitOptions } from '../chat/provider-options'

const waitingPhases: ReadonlySet<FirstRunInstallPhase> = new Set(['waiting-elevation', 'checking', 'queued', 'installing-runtime', 'installing-tool', 'verifying'])
const failedText = '操作未完成，请重试'

/** 只在默认工具还在准备时收下消息。断网的 idle 要先重读模型，不能当成正在安装。 */
export function sendsWhenReady(snapshot: FirstRunSnapshot | null, providerId: string): boolean {
  if (!snapshot || providerId === '' || snapshot.defaultTool.effectiveProviderId !== providerId) return false
  return waitingPhases.has(snapshot.installState.phase)
}

/** 还没发出去、客户还能看见的那一条。 */
export function hasWaitingMessage(pending: FirstRunPendingSendSnapshot | undefined): boolean {
  return pending !== undefined && pending.draft !== null && !['none', 'dispatched', 'withdrawn', 'discarded-on-account-change'].includes(pending.phase)
}

function matchesDraft(draft: FirstRunPendingSendDraft, chosen: ExplicitOptions): boolean {
  return (Object.keys(chosen) as Array<keyof ExplicitOptions>).every((name) => draft[name] === chosen[name])
}

export interface PendingControlOptions {
  readonly firstRun: UiDomainApi<FirstRunDomainService>
  readonly chat: Pick<ChatSession, 'getState' | 'sendFromHome' | 'reloadCatalog' | 'clearHome' | 'returnToHome'>
  isCurrentOwner?(): boolean
  getSnapshot(): FirstRunSnapshot | null
  notify(text: string): void
  onOpenConversation(id: string): void
  onOpenPending(): void
  onLeavePending(): void
}

interface Answer { readonly ok: boolean; readonly error?: { readonly code: string; readonly customerMessage: string } }

/** 装好之前点了发送的那一条：交进去、改、撤回、重新发。钱只跟着客户点的那一下走，这里不自己重发。 */
export function createPendingControl(options: PendingControlOptions) {
  const { firstRun, chat, notify } = options
  /** 已经退回输入框的，事件和返回值都会说一遍，只填一次。 */
  const returned = new Set<string>()
  // 首页和待发页共用这个控制器。未按回车的字只属于当前账号下的这一条，不提前提交。
  const addition = createObservable<{ id: string; text: string } | null>(null)
  let retrying = false
  let confirmed: { id: string; permission: ExplicitOptions['permissionMode'] } | undefined

  function readAddition(): string {
    const value = addition.getState()
    return value && value.id === current()?.pendingSendId ? value.text : ''
  }

  function setAddition(text: string): void {
    const id = current()?.pendingSendId
    if (id) addition.setState(() => text ? { id, text } : null)
  }

  function clearAddition(id: string | null, text: string): void {
    addition.setState(value => value?.id === id && value.text === text ? null : value)
  }

  async function ask<T extends Answer>(run: () => Promise<T>): Promise<T | undefined> {
    try {
      const result = await run()
      if (!result.ok) notify(result.error?.customerMessage || failedText)
      return result
    } catch {
      notify(failedText)
      return undefined
    }
  }

  function current(): FirstRunPendingSendSnapshot | undefined {
    const pending = options.getSnapshot()?.pendingSend
    return hasWaitingMessage(pending) ? pending : undefined
  }

  // 保存修改在工具就绪时会直接发出。失败后的改动只能在客户明确重发时提交。
  function waitingDraft(): FirstRunPendingSendDraft | null {
    const snapshot = options.getSnapshot()
    const pending = snapshot?.pendingSend
    if (!pending?.canEdit || pending.phase === 'dispatch-failed' || snapshot?.installState.phase === 'ready') return null
    return pending.draft
  }

  function chosenOptions(providerId: string): ExplicitOptions {
    return toExplicitOptions(chat.getState().choices[providerId] ?? emptyChoice)
  }

  function checkedOptions(draft: FirstRunPendingSendDraft): ExplicitOptions | null {
    const chosen = chosenOptions(draft.providerId)
    if (draft.providerId !== 'codex' && draft.providerId !== 'claude') return chosen
    const mode = chosen.permissionMode
    const shown = chat.getState().providers.find(({ id }) => id === draft.providerId)?.permissions
    const selectedHere = confirmed && confirmed.id === current()?.pendingSendId && confirmed.permission === mode
    // 名单刷新后可能换回「每次询问」，也可能读到另一份默认值。不能沿用已看不见的权限，
    // 也不能把新读到的较宽默认值当成客户刚在这条消息上点过的选择。
    if ((!mode && draft.permissionMode && draft.permissionMode !== 'ask')
      || (mode && mode !== 'ask' && (!shown?.some(item => item.id === mode) || (mode !== draft.permissionMode && !selectedHere)))) {
      notify('请重新选择这条消息的权限后再发送')
      options.onOpenPending()
      if (!shown?.length) void chat.reloadCatalog()
      return null
    }
    return chosen
  }

  async function sendNow(): Promise<void> {
    // 名单还是装好之前读的，先换成新的，不然会用空着的型号去发。
    await chat.reloadCatalog()
    const { providers, providerId, choices, homeAttachments } = chat.getState()
    const provider = providers.find(({ id }) => id === providerId) ?? describeMissingProvider(providerId)
    const blocked = findSendBlock(provider, toSelection(provider, choices[providerId] ?? emptyChoice, null), homeAttachments.map(toComposerAttachment))
    if (blocked !== undefined) return notify('AI 已就绪，请再次点击发送')
    const id = await chat.sendFromHome()
    if (id !== undefined) options.onOpenConversation(id)
  }

  async function commit(text: string, change: ExplicitOptions = {}): Promise<boolean> {
    const pending = current()
    if (!pending?.pendingSendId) return false
    const { pendingSendId } = pending
    if (pending.phase !== 'editing') {
      const begun = await ask(() => firstRun.beginEditPendingSend({ pendingSendId }))
      if (!begun?.ok) return false
    }
    return (await ask(() => firstRun.commitEditPendingSend({ pendingSendId, text, ...change })))?.ok ?? false
  }

  async function append(text: string): Promise<boolean> {
    const draft = waitingDraft()
    const chosen = draft && checkedOptions(draft)
    return draft && chosen ? commit(mergePendingText(draft.text, text), chosen) : false
  }

  /** 只有待发页能交补充要求。两处都要核对当前权限，提交失败、撤回或换人后不能只发原话。 */
  async function retrySetupWithAddition(text: string): Promise<boolean> {
    const pending = current()
    if (retrying || !pending?.pendingSendId || !pending.draft || pending.phase !== 'paused-on-install-failed') return false
    const { pendingSendId, draft } = pending
    const chosen = checkedOptions(draft)
    if (!chosen) return false
    retrying = true
    try {
      const updated = mergePendingText(draft.text, text)
      if (updated !== draft.text || !matchesDraft(draft, chosen)) {
        if (!pending.canEdit || !await commit(updated, chosen)) return false
        clearAddition(pendingSendId, text)
      }
      if (options.isCurrentOwner?.() === false || current()?.pendingSendId !== pendingSendId
        || options.getSnapshot()?.installState.actionHint !== 'configure-tool') return true
      // 保存到重试之间还可能改选或继续打字。已经存好的留着，等客户再次确认。
      const latest = checkedOptions(draft)
      if (!latest) return true
      if (latest.permissionMode !== chosen.permissionMode || readAddition().trim()) {
        notify('权限或补充要求已变更，请确认后重试')
        return true
      }
      await ask(() => firstRun.retryDefaultToolInstall({}))
      return true
    } finally {
      retrying = false
    }
  }

  async function withdraw(addition = ''): Promise<void> {
    const pendingSendId = current()?.pendingSendId
    if (!pendingSendId || returned.has(pendingSendId)) return
    returned.add(pendingSendId)
    const result = await ask(() => firstRun.withdrawPendingSend({ pendingSendId }))
    if (!result?.ok) {
      returned.delete(pendingSendId)
      return
    }
    if (options.isCurrentOwner?.() === false) return
    const { text, folderId, skillIds } = result.data.returnedDraft
    // 补充要求还没提交。只合进首页草稿，不能先保存修改（工具就绪时会发送）。
    chat.returnToHome(mergePendingText(text, addition), folderId, skillIds)
    if (result.data.snapshot.customerMessage) notify(result.data.snapshot.customerMessage)
    options.onLeavePending()
  }

  return {
    readAddition,
    setAddition,
    clearAddition,
    subscribeAddition: addition.subscribe,
    async send(): Promise<void> {
      const { homeText, homeSkills, providerId, folderId } = chat.getState()
      if (homeText.trim() === '') return
      let result
      try {
        result = await firstRun.enqueuePendingSend({
          providerId, text: homeText, ...chosenOptions(providerId),
          ...(homeSkills.length > 0 ? { skillIds: homeSkills.map(({ id }) => id) } : {}),
          ...(folderId === null ? {} : { folderId }),
        })
      } catch {
        return notify(failedText)
      }
      if (result.ok) {
        chat.clearHome(homeText, homeSkills)
        return options.onOpenPending()
      }
      if (result.error.code === 'TOOL_ALREADY_READY') return sendNow()
      notify(result.error.customerMessage || failedText)
      // 已经有一条在等，带客户去看那一条；刚写的这句还在首页。
      if (result.error.code === 'PENDING_SEND_SLOT_OCCUPIED') options.onOpenPending()
    },

    async edit(): Promise<void> {
      const pendingSendId = current()?.pendingSendId
      if (pendingSendId) await ask(() => firstRun.beginEditPendingSend({ pendingSendId }))
    },

    async saveEdit(text: string): Promise<void> {
      const pending = current()
      if (!pending?.draft) return
      const chosen = checkedOptions(pending.draft)
      const extra = readAddition()
      if (chosen && await commit(mergePendingText(text, extra), chosen)) clearAddition(pending.pendingSendId, extra)
    },

    /** 工具已经就绪时不能按原文存回去：存回去就会发，客户点的是取消，不能扣钱。 */
    async cancelEdit(addition = ''): Promise<void> {
      const pending = current()
      if (!pending?.draft) return
      if (options.getSnapshot()?.installState.phase === 'ready') return withdraw(addition)
      const chosen = checkedOptions(pending.draft)
      if (!chosen) return withdraw(addition)
      await commit(pending.draft.text, chosen)
    },

    withdraw,

    /** 等着的时候又补了一句，并进同一条，只算一次钱。 */
    append,

    retrySetupWithAddition,

    /** 还在装的时候改了型号、权限：跟着改那一条。 */
    async changeOptions(permissionChanged = false): Promise<void> {
      const pending = current()
      if (permissionChanged && pending?.pendingSendId && pending.draft) {
        confirmed = { id: pending.pendingSendId, permission: chosenOptions(pending.draft.providerId).permissionMode }
      }
      const draft = waitingDraft()
      const chosen = draft && checkedOptions(draft)
      if (draft && chosen) await commit(draft.text, chosen)
    },

    /** 客户点了“重新发送”。补充的字和新选的型号、权限一起交，只发一次。 */
    async resend(addition = ''): Promise<boolean> {
      const pending = current()
      if (!pending?.pendingSendId || !pending.draft || pending.phase !== 'dispatch-failed') return false
      const { pendingSendId, draft } = pending
      const failure = readSendFailure(pending)
      const chosen = checkedOptions(draft)
      if (!chosen) return false
      if (failure === 'model' && chosen.modelId === undefined) {
        notify('请先选择模型')
        return false
      }
      if (failure === 'permission' && chosen.permissionMode === undefined) {
        notify('请先选择权限')
        return false
      }
      const text = mergePendingText(draft.text, addition)
      if (text !== draft.text && !pending.canEdit) return false
      const changed = text !== draft.text || failure === 'model' || failure === 'permission' || !matchesDraft(draft, chosen)
      if (changed && pending.canEdit) return commit(text, chosen)
      return (await ask(() => firstRun.retryDispatchPendingSend({ pendingSendId })))?.ok ?? false
    },

    /** 说不准发没发出去：主程序用原来的编号去问，不会另外发一次。 */
    async recheck(): Promise<void> {
      const pendingSendId = current()?.pendingSendId
      if (pendingSendId) await ask(() => firstRun.retryDispatchPendingSend({ pendingSendId }))
    },

    async install(providerId?: string): Promise<void> {
      if (retrying) return
      const state = options.getSnapshot()?.installState
      if (providerId === undefined && state?.actionHint === 'configure-tool' && current()?.phase === 'paused-on-install-failed') {
        // 首页看不到还没提交的字。配置成功会自动发送，必须先回到看得见补充要求的地方。
        if (readAddition().trim()) {
          notify('补充要求还没提交，请核对后再重试')
          return options.onOpenPending()
        }
        await retrySetupWithAddition('')
        return
      }
      const elevationConfirmed = providerId === undefined && (state?.phase === 'waiting-elevation' || state?.failureKind === 'elevation-declined')
      await ask(() => firstRun.retryDefaultToolInstall({ ...(providerId === undefined ? {} : { providerId }), ...(elevationConfirmed ? { elevationConfirmed } : {}) }))
    },

    async dismissUpgradeNotice(): Promise<void> {
      await ask(() => firstRun.dismissUpgradeNotice())
    },

    /** 换了默认工具，主程序自动退回来的那一条：填回输入框，再告诉它收到了。 */
    async takeReturned(pending: FirstRunPendingSendSnapshot): Promise<void> {
      const { pendingSendId, draft } = pending
      if (!pending.restoreToComposer || !pendingSendId || !draft || returned.has(pendingSendId)) return
      returned.add(pendingSendId)
      const extra = addition.getState()
      chat.returnToHome(mergePendingText(draft.text, extra?.id === pendingSendId ? extra.text : ''), draft.folderId, draft.skillIds)
      if (pending.customerMessage) notify(pending.customerMessage)
      options.onLeavePending()
      await firstRun.withdrawPendingSend({ pendingSendId }).catch(() => undefined)
    },
  }
}

export type PendingControl = ReturnType<typeof createPendingControl>
