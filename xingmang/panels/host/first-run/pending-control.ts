import type { FirstRunDomainService, FirstRunInstallPhase, FirstRunPendingSendDraft, FirstRunPendingSendSnapshot, FirstRunSnapshot } from '../../../core/first-run-contract'
import { mergePendingText, readSendFailure } from '../../pages/first-run/pending-send'
import { findSendBlock } from '../../pages/home/composer-state'
import type { UiDomainApi } from '../bridge'
import { toComposerAttachment, type ChatSession } from '../chat/chat-session'
import { describeMissingProvider, emptyChoice, toExplicitOptions, toSelection, type ExplicitOptions } from '../chat/provider-options'

const waitingPhases: ReadonlySet<FirstRunInstallPhase> = new Set(['waiting-elevation', 'checking', 'queued', 'installing-runtime', 'installing-tool', 'verifying'])
const failedText = '操作未完成，请重试'

/** 首页选着的这一家还在装，或者一时没连上：点发送先交给主程序收着。没接通时一律照平常那样发。 */
export function sendsWhenReady(snapshot: FirstRunSnapshot | null, providerId: string): boolean {
  if (!snapshot || providerId === '' || snapshot.defaultTool.effectiveProviderId !== providerId) return false
  const { phase, retryable } = snapshot.installState
  return waitingPhases.has(phase) || (phase === 'idle' && retryable && !snapshot.defaultTool.showInstallAction)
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

  function chosenOptions(providerId: string): ExplicitOptions {
    return toExplicitOptions(chat.getState().choices[providerId] ?? emptyChoice)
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

  async function withdraw(): Promise<void> {
    const pendingSendId = current()?.pendingSendId
    if (!pendingSendId || returned.has(pendingSendId)) return
    returned.add(pendingSendId)
    const result = await ask(() => firstRun.withdrawPendingSend({ pendingSendId }))
    if (!result?.ok) {
      returned.delete(pendingSendId)
      return
    }
    const { text, folderId, skillIds } = result.data.returnedDraft
    chat.returnToHome(text, folderId, skillIds)
    if (result.data.snapshot.customerMessage) notify(result.data.snapshot.customerMessage)
    options.onLeavePending()
  }

  return {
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
      await commit(text)
    },

    /** 工具已经就绪时不能按原文存回去：存回去就会发，客户点的是取消，不能扣钱。 */
    async cancelEdit(): Promise<void> {
      const pending = current()
      if (!pending?.draft) return
      if (options.getSnapshot()?.installState.phase === 'ready') return withdraw()
      await commit(pending.draft.text)
    },

    withdraw,

    /** 等着的时候又补了一句，并进同一条，只算一次钱。 */
    async append(text: string): Promise<boolean> {
      const draft = current()?.draft
      return draft ? commit(mergePendingText(draft.text, text), chosenOptions(draft.providerId)) : false
    },

    /** 还在装的时候改了型号、权限：跟着改那一条。已经就绪时存回去就会发，留到客户点“重新发送”再带上。 */
    async changeOptions(): Promise<void> {
      const pending = current()
      if (!pending?.draft || pending.phase === 'editing' || !pending.canEdit || options.getSnapshot()?.installState.phase === 'ready') return
      await commit(pending.draft.text, chosenOptions(pending.draft.providerId))
    },

    /** 客户点了“重新发送”。型号、权限跟那一条不一样的，按现在界面上选好的交上去。 */
    async resend(): Promise<void> {
      const pending = current()
      if (!pending?.pendingSendId || !pending.draft) return
      const { pendingSendId, draft } = pending
      const failure = readSendFailure(pending)
      const chosen = chosenOptions(draft.providerId)
      if (failure === 'model' && chosen.modelId === undefined) return notify('请先选择模型')
      if (failure === 'permission' && chosen.permissionMode === undefined) return notify('请先选择权限')
      const changed = failure === 'model' || failure === 'permission' || !matchesDraft(draft, chosen)
      if (changed && pending.canEdit) {
        await commit(draft.text, chosen)
        return
      }
      await ask(() => firstRun.retryDispatchPendingSend({ pendingSendId }))
    },

    /** 说不准发没发出去：主程序用原来的编号去问，不会另外发一次。 */
    async recheck(): Promise<void> {
      const pendingSendId = current()?.pendingSendId
      if (pendingSendId) await ask(() => firstRun.retryDispatchPendingSend({ pendingSendId }))
    },

    async install(providerId?: string): Promise<void> {
      const state = options.getSnapshot()?.installState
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
      chat.returnToHome(draft.text, draft.folderId, draft.skillIds)
      if (pending.customerMessage) notify(pending.customerMessage)
      options.onLeavePending()
      await firstRun.withdrawPendingSend({ pendingSendId }).catch(() => undefined)
    },
  }
}

export type PendingControl = ReturnType<typeof createPendingControl>
