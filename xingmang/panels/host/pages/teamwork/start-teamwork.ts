import { useEffect, useSyncExternalStore } from 'react'
import type { UiDomainApis } from '../../bridge'
import type { ChatSession } from '../../chat/chat-session'
import { createObservable } from '../../observable'

interface StartTeamworkOptions {
  readonly chat: Pick<ChatSession, 'getState' | 'setHomeText' | 'dropFolder'>
  notify(text: string): void
}

type Entrance = 'home' | 'teamwork'
type Creation =
  | { readonly phase: 'creating'; readonly from: Entrance }
  | { readonly phase: 'created'; readonly from: Entrance; readonly conversationId: string }
  | { readonly phase: 'failed'; readonly from: Entrance; readonly alternate?: string; readonly restored?: boolean }
export type TeamworkStarter = ReturnType<typeof createTeamworkStarter>

/** 首页和分工页共用输入框。等待创建和还没打开的结果也要跟着账号，不能跟着页面卸载。 */
export function createTeamworkStarter({ chat, notify }: StartTeamworkOptions) {
  const creation = createObservable<Creation | null>(null)
  // 开关和重试编号分开记。关掉分工后，即使原稿一字没变，也不能用它推翻客户的选择。
  let homeChoice: boolean | undefined
  /** 主程序按整份请求认重试。原样再点不重复扣费，换了文件夹或主 AI 设置就另开一组。 */
  let attempt: { readonly owner: string | null; readonly text: string; readonly settings: string; readonly conversationId: string; readonly clientRequestId: string } | null = null

  async function start(teamwork: UiDomainApis['teamwork'], owner: string | null, from: Entrance, coordinator?: string): Promise<string | undefined> {
    if (attempt?.owner === owner && creation.getState()?.phase === 'creating') return undefined
    const { homeText, providerId: homeId, choices, folderId, creating, homeMissing } = chat.getState()
    const text = homeText.trim()
    if (creating || homeMissing.length > 0 || !text) return undefined
    const providerId = coordinator ?? homeId
    const choice = choices[providerId]
    if (!choice?.permissionMode) {
      notify('请先选择权限')
      return undefined
    }
    const options = {
      projectId: folderId, coordinatorProviderId: providerId, permissionMode: choice.permissionMode,
      ...(choice.modelId ? { modelId: choice.modelId } : {}), ...(choice.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {}),
    }
    const settings = JSON.stringify(options)
    if (attempt?.owner !== owner || attempt.text !== text || attempt.settings !== settings) {
      attempt = { owner, text, settings, conversationId: crypto.randomUUID(), clientRequestId: crypto.randomUUID() }
    }
    const { conversationId, clientRequestId } = attempt
    const pending = { phase: 'creating', from } as const
    // 这次选择已经用于提交。之后没有再动开关，才按原稿恢复，避免把另写的问题也拿去分工。
    homeChoice = undefined
    creation.setState(() => pending)
    let result: Awaited<ReturnType<typeof teamwork.create>> | undefined
    try {
      result = await teamwork.create({ conversationId, clientRequestId, text, ...options })
    } catch {
      // 连回话都没收到，不知道主程序收下了没有。手动重试仍用原编号。
    }
    // 换人后的输入框即使恰好写了相同的字，也不能让上一笔回执清掉。
    if (creation.getState() !== pending) return undefined
    if (!result?.ok) {
      const current = chat.getState().homeText
      // 另写的和原来送出的绝不能拼在一起重发。没动过的原样留着，另写过的让客户自己选。
      if (!current.trim()) chat.setHomeText(homeText)
      const alternate = current.trim() && current !== homeText ? homeText : undefined
      creation.setState(() => ({ phase: 'failed', from, alternate }))
      notify(result?.error.customerMessage ?? '未能确认是否已开始。内容、文件夹和 AI 设置不变时，重试不会重复开始')
      return undefined
    }
    attempt = null
    // 只清掉这次交出去的字和文件夹，等待期间另写、另选的都留着。
    if (chat.getState().homeText === homeText) chat.setHomeText('')
    chat.dropFolder(folderId)
    creation.setState(() => ({ phase: 'created', from, conversationId }))
    return conversationId
  }

  return {
    start,
    getState: creation.getState,
    subscribe: creation.subscribe,
    setHomeTeamwork(enabled: boolean) {
      homeChoice = enabled
    },
    isHomeTeamworkEnabled() {
      return homeChoice ?? (creation.getState()?.from === 'home' && attempt?.text === chat.getState().homeText.trim())
    },
    swapDraft() {
      const current = creation.getState()
      if (current?.phase !== 'failed' || current.alternate === undefined) return
      const alternate = chat.getState().homeText
      chat.setHomeText(current.alternate)
      creation.setState(() => ({ ...current, alternate, restored: !current.restored }))
    },
    reset() {
      homeChoice = undefined
      attempt = null
      creation.setState(() => null)
    },
  }
}

function noSubscription() {
  return () => undefined
}

function idle() {
  return null
}

/** 只有入口在眼前时才打开一次。客户从分工页切到首页看别的，别拉回去。 */
export function useTeamworkCreation(starter: TeamworkStarter | undefined, entry: Entrance, open: (id: string) => void) {
  const current = useSyncExternalStore(starter?.subscribe ?? noSubscription, starter?.getState ?? idle, idle)
  useEffect(() => {
    if (current?.phase !== 'created' || starter?.getState() !== current) return
    if (entry === 'home' && current.from !== 'home') return
    starter.reset()
    open(current.conversationId)
  }, [starter, current, entry, open])
  const recovery = starter && current?.phase === 'failed' && current.alternate !== undefined && (entry === 'teamwork' || current.from === entry)
    ? { label: current.restored ? '撤销恢复' : '恢复原文', restore: starter.swapDraft }
    : undefined
  return { starting: current?.phase === 'creating', recovery }
}
