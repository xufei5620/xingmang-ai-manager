import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import type { NativeChatService } from '../../native-chat/service'
import { attachUiCloseChoice, type UiCloseChoiceRequest } from '../../platform/close-choice-bridge'
import { automationDraftWork, chatDraftWork, describeNotKept, describeSettingsDraftLoss, mailDraftWork, settingsDraftLabels, supportDraftLabels, type UnfinishedDomainWork } from '../../quit-blocking-tasks'
import type { UiResult } from '../../ui-bridge/core/common'
import type { CloseWindowDomainService, PendingChatDraft, PendingSettingsDraft, PendingSupportDraft, UiCloseWindowErrorCode, UiCloseWindowEvent } from '../../ui-bridge/core/close-window-contract'
import type { WindowCloseChoice } from '../../window-lifecycle'
import type { UiDomainEnvironment, UiDomainRuntime } from './types'

/** 界面多久没说“画出来了”就不等它。 */
export const closePromptShownBudgetMs = 2_000

interface PendingClose {
  readonly requestId: string
  shown: boolean
  /** `answered` 是客户自己在界面上选的，界面已经收掉了那个框。 */
  settle(choice: WindowCloseChoice | null, answered?: boolean): void
}

const decisions = { background: 'hide', quit: 'quit', cancel: 'cancel' } as const

function expired<TData>(): UiResult<TData, UiCloseWindowErrorCode> {
  return { ok: false, error: { code: 'EXPIRED', customerMessage: '请重新点击关闭按钮', retryable: false } }
}

interface CloseWindowEnvironment extends Pick<UiDomainEnvironment, 'mainWindow' | 'showMainWindow'> {
  readonly nativeChat: Pick<NativeChatService, 'hasPendingAttachments'> | null
}

export function createCloseWindowRuntime(environment: CloseWindowEnvironment): UiDomainRuntime<CloseWindowDomainService> {
  const listeners = new Set<(event: UiCloseWindowEvent) => void>()
  let pending: PendingClose | null = null
  /** 界面报上来的、还没存上的画布。 */
  let unsavedBoards = 0
  let supportDraft: PendingSupportDraft | undefined
  let mailDraft = false
  let automationDraft = false
  let chatDraft: PendingChatDraft | undefined
  let settingsDraft: PendingSettingsDraft | undefined
  let watched: WebContents | null = null

  // 超长的文字不会交给主进程。附件刚好相反：界面可能只剩名称，主进程也可能还留着已关掉的对话选过的文件。
  function chatAtRisk(): PendingChatDraft | undefined {
    if (!chatDraft || chatDraft === 'text' || environment.nativeChat?.hasPendingAttachments()) return chatDraft
    return chatDraft === 'both' ? 'text' : undefined
  }

  /** 邮件、自动任务和对话里写了一半的字。只有种类，没有原文。 */
  function writtenDrafts(): UnfinishedDomainWork[] {
    const chat = chatAtRisk()
    return [
      ...(mailDraft ? [mailDraftWork()] : []),
      ...(automationDraft ? [automationDraftWork()] : []),
      ...(chat ? [chatDraftWork(chat)] : []),
    ]
  }

  /** 界面崩了、重新加载了，那几个画布已经没了，不能再拿它们问客户。 */
  function forgetUnsaved(): void {
    unsavedBoards = 0
    supportDraft = undefined
    mailDraft = false
    automationDraft = false
    chatDraft = undefined
    settingsDraft = undefined
    watched?.removeListener('render-process-gone', forgetUnsaved)
    watched?.removeListener('did-navigate', forgetUnsaved)
    watched = null
  }

  function noteUnsaved(input: Parameters<CloseWindowDomainService['reportUnsaved']>[0]): void {
    forgetUnsaved()
    unsavedBoards = input.boardCount
    supportDraft = input.supportDraft
    mailDraft = input.mailDraft ?? false
    automationDraft = input.automationDraft ?? false
    chatDraft = input.chatDraft
    settingsDraft = input.settingsDraft
    const window = environment.mainWindow()
    if ((!unsavedBoards && !supportDraft && !mailDraft && !automationDraft && !chatDraft && !settingsDraft) || !window || window.isDestroyed()) return
    watched = window.webContents
    watched.on('render-process-gone', forgetUnsaved)
    // 只认整页重新加载。页面里嵌的小窗口加载也会报 did-start-loading，那时画布还在。
    watched.on('did-navigate', forgetUnsaved)
  }

  function publish(event: UiCloseWindowEvent): void {
    for (const listener of listeners) listener(event)
  }

  function ask({ runningTaskCount, quitWarning }: UiCloseChoiceRequest): Promise<WindowCloseChoice | null> {
    // 主程序传来的是开框时的总数。重问时只更新草稿和画布，不能再从任务里减一遍。
    const tasks = runningTaskCount - unsavedBoards - (supportDraft ? 1 : 0) - writtenDrafts().length - (settingsDraft ? 1 : 0)
    return showPrompt(Math.max(0, tasks), quitWarning)
  }

  function showPrompt(runningTaskCount: number, quitWarning?: string): Promise<WindowCloseChoice | null> {
    const window = environment.mainWindow()
    if (!window || window.isDestroyed()) return Promise.resolve(null)
    const contents = window.webContents
    if (contents.isDestroyed() || contents.isCrashed() || listeners.size === 0) return Promise.resolve(null)
    pending?.settle(null)
    // 从任务栏右键关掉一个最小化的窗口，框画在里面看不见。
    if (window.isMinimized() || !window.isVisible()) environment.showMainWindow()
    return new Promise((resolve) => {
      const requestId = randomUUID()
      const warnedDraft = supportDraft
      const warnedMail = mailDraft
      const warnedAutomation = automationDraft
      const warnedChat = chatAtRisk()
      const warnedSettings = settingsDraft
      const warning = (quitWarning ?? '') + (describeNotKept(writtenDrafts(), '退出') ?? '')
      // 界面在问的时候崩了、重新加载了，那句话就没人答了，交还给系统询问框。
      const abandon = () => request.settle(null)
      const request: PendingClose = {
        requestId,
        shown: false,
        settle(choice, answered = false) {
          if (pending !== request) return
          pending = null
          clearTimeout(timer)
          contents.removeListener('render-process-gone', abandon)
          contents.removeListener('did-start-loading', abandon)
          if (!answered) publish({ type: 'close-withdrawn', requestId })
          // 截图可能在客户选退出时才回来。只为还没提醒过的内容重问，新编号让旧框的连点失效。
          const currentChat = chatAtRisk()
          const newChat = currentChat && currentChat !== warnedChat && warnedChat !== 'both'
          const newSupport = supportDraft && supportDraft !== warnedDraft && warnedDraft !== 'both'
          const newSettings = settingsDraft && settingsDraft !== warnedSettings && warnedSettings !== 'both'
          const newWrittenDraft = newChat || (mailDraft && !warnedMail) || (automationDraft && !warnedAutomation)
          if (choice?.decision === 'quit' && (newWrittenDraft || newSupport || newSettings)) {
            resolve(showPrompt(runningTaskCount, quitWarning))
            return
          }
          resolve(choice)
        },
      }
      const timer = setTimeout(() => { if (!request.shown) request.settle(null) }, closePromptShownBudgetMs)
      contents.on('render-process-gone', abandon)
      contents.on('did-start-loading', abandon)
      pending = request
      publish({
        type: 'close-asked', requestId, runningTaskCount, unsavedBoardCount: unsavedBoards,
        ...(warning && { quitWarning: warning }),
        ...(warnedDraft && { supportDraft: warnedDraft }),
        ...(warnedSettings && { settingsDraftWarning: describeSettingsDraftLoss(settingsDraftLabels[warnedSettings], '退出') }),
      })
    })
  }

  const detach = attachUiCloseChoice({
    ask,
    dismiss: () => pending?.settle({ decision: 'cancel' }),
    resumeSettingsDraft() {
      if (settingsDraft) publish({ type: 'resume-settings-draft' })
    },
  })
  const abandonPending = () => pending?.settle(null)
  // 已经在退出了，当成客户没选：回 null 的话主进程会再弹一个系统框。
  const cancelPending = () => pending?.settle({ decision: 'cancel' })

  return {
    service: {
      async confirmShown({ requestId }) {
        if (pending?.requestId !== requestId) return expired()
        pending.shown = true
        return { ok: true, data: { shown: true } }
      },
      async answer({ requestId, choice, remember }) {
        if (pending?.requestId !== requestId) return expired()
        pending.settle({ decision: decisions[choice], remember: remember && choice !== 'cancel' }, true)
        return { ok: true, data: { accepted: true } }
      },
      async reportUnsaved(input) {
        noteUnsaved(input)
        return { ok: true, data: { noted: true } }
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
    rendererReleased() {
      abandonPending()
      forgetUnsaved()
    },
    activeWork() {
      const work: UnfinishedDomainWork[] = [{ label: '画布', count: unsavedBoards, mayCost: false, unsaved: true }]
      if (supportDraft) work.push({ label: supportDraftLabels[supportDraft], count: 1, mayCost: false, unsaved: true })
      work.push(...writtenDrafts())
      if (settingsDraft) work.push({ label: settingsDraftLabels[settingsDraft], count: 1, mayCost: false, unsaved: true })
      return work
    },
    prepareToQuit: cancelPending,
    dispose() {
      detach()
      cancelPending()
      forgetUnsaved()
      listeners.clear()
    },
  }
}
