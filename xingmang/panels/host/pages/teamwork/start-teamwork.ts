import { useEffect, useSyncExternalStore } from 'react'
import type { UiDomainApis } from '../../bridge'
import type { ChatSession } from '../../chat/chat-session'
import type { ChatChoice } from '../../chat/provider-options'
import { createObservable } from '../../observable'
import { teamworkChoice, type TeamworkStartDraftKeeper } from './start-draft'

interface StartTeamworkOptions {
  readonly chat: Pick<ChatSession, 'getState' | 'setHomeText' | 'dropFolder'>
  readonly draft: Pick<TeamworkStartDraftKeeper, 'getState' | 'setText' | 'submit' | 'accepted'>
  notify(text: string): void
}

type Entrance = 'home' | 'teamwork'
type Creation =
  | { readonly phase: 'creating' }
  | { readonly phase: 'created'; readonly conversationId: string }
  | { readonly phase: 'failed'; readonly alternate?: string; readonly restored?: boolean }
type Creations = Readonly<Record<Entrance, Creation | null>>

/** 主程序按整份请求认重试。原样再点不重复扣费，换了文件夹或主 AI 设置就另开一组。 */
interface Attempt {
  readonly owner: string | null
  readonly text: string
  readonly settings: string
  readonly conversationId: string
  readonly clientRequestId: string
}

/** 一处输入框里写着的。 */
interface DraftSource {
  read(providerId: string): { readonly text: string; readonly folderId: string | null; readonly choice?: ChatChoice; readonly ready: boolean }
  setText(text: string): void
  submit?(clientRequestId: string): void
  accepted(text: string, folderId: string | null): void
}

const noCreations: Creations = { home: null, teamwork: null }

export type TeamworkStarter = ReturnType<typeof createTeamworkStarter>

/** 首页和分工页各有各的输入框。等待创建和还没打开的结果要跟着账号，不能跟着页面卸载。 */
export function createTeamworkStarter({ chat, draft, notify }: StartTeamworkOptions) {
  const creations = createObservable(noCreations)
  // 开关和重试编号分开记。关掉分工后，即使原稿一字没变，也不能用它推翻客户的选择。
  let homeChoice: boolean | undefined
  let attempts: Partial<Record<Entrance, Attempt>> = {}
  const sources: Readonly<Record<Entrance, DraftSource>> = {
    home: {
      read(providerId) {
        const { homeText, homeMissing, folderId, creating, choices } = chat.getState()
        return { text: homeText, folderId, choice: choices[providerId], ready: !creating && homeMissing.length === 0 }
      },
      setText: chat.setHomeText,
      accepted(text, folderId) {
        if (chat.getState().homeText === text) chat.setHomeText('')
        chat.dropFolder(folderId)
      },
    },
    teamwork: {
      read(providerId) {
        const { text, folder, missingFolder, changes, reading } = draft.getState()
        const { providers, choices } = chat.getState()
        const provider = providers.find(({ id }) => id === providerId)
        return { text, folderId: folder?.folderId ?? null, choice: provider ? teamworkChoice(provider, choices[providerId], changes) : choices[providerId], ready: !reading && missingFolder === undefined }
      },
      setText: draft.setText,
      submit: draft.submit,
      accepted: draft.accepted,
    },
  }

  function settle(from: Entrance, creation: Creation | null): void {
    creations.setState((current) => ({ ...current, [from]: creation }))
  }

  async function start(teamwork: UiDomainApis['teamwork'], owner: string | null, from: Entrance, coordinator?: string): Promise<string | undefined> {
    const source = sources[from]
    if (attempts[from]?.owner === owner && creations.getState()[from]?.phase === 'creating') return undefined
    const providerId = coordinator ?? chat.getState().providerId
    const { text: written, folderId, choice, ready } = source.read(providerId)
    const text = written.trim()
    if (!ready || !text) return undefined
    if (!choice?.permissionMode) {
      notify('请先选择权限')
      return undefined
    }
    const options = {
      projectId: folderId, coordinatorProviderId: providerId, permissionMode: choice.permissionMode,
      ...(choice.modelId ? { modelId: choice.modelId } : {}), ...(choice.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {}),
    }
    const settings = JSON.stringify(options)
    const previous = attempts[from]
    const attempt = previous?.owner === owner && previous.text === text && previous.settings === settings
      ? previous : { owner, text, settings, conversationId: crypto.randomUUID(), clientRequestId: crypto.randomUUID() }
    attempts[from] = attempt
    const { conversationId, clientRequestId } = attempt
    const pending: Creation = { phase: 'creating' }
    // 这次选择已经用于提交。之后没有再动开关，才按原稿恢复，避免把另写的问题也拿去分工。
    if (from === 'home') homeChoice = undefined
    settle(from, pending)
    source.submit?.(clientRequestId)
    let result: Awaited<ReturnType<typeof teamwork.create>> | undefined
    try {
      result = await teamwork.create({ conversationId, clientRequestId, text, ...options })
    } catch {
      // 连回话都没收到，不知道主程序收下了没有。手动重试仍用原编号。
    }
    // 换人后的输入框即使恰好写了相同的字，也不能让上一笔回执清掉。
    if (creations.getState()[from] !== pending) return undefined
    if (!result?.ok) {
      const current = source.read(providerId).text
      // 另写的和原来送出的绝不能拼在一起重发。没动过的原样留着，另写过的让客户自己选。
      if (!current.trim()) source.setText(written)
      const alternate = current.trim() && current !== written ? written : undefined
      settle(from, { phase: 'failed', alternate })
      notify(result?.error.customerMessage ?? '未能确认是否已开始。内容、文件夹和 AI 设置不变时，重试不会重复开始')
      return undefined
    }
    delete attempts[from]
    // 只清掉这次交出去的字和文件夹，等待期间另写、另选的都留着。
    source.accepted(written, folderId)
    settle(from, { phase: 'created', conversationId })
    return conversationId
  }

  return {
    start,
    getState: creations.getState,
    subscribe: creations.subscribe,
    setHomeTeamwork(enabled: boolean) {
      homeChoice = enabled
    },
    isHomeTeamworkEnabled() {
      return homeChoice ?? (creations.getState().home !== null && attempts.home?.text === chat.getState().homeText.trim())
    },
    swapDraft(from: Entrance) {
      const current = creations.getState()[from]
      if (current?.phase !== 'failed' || current.alternate === undefined) return
      const alternate = sources[from].read('').text
      sources[from].setText(current.alternate)
      settle(from, { ...current, alternate, restored: !current.restored })
    },
    /** 已经打开了。 */
    opened(from: Entrance) {
      if (from === 'home') homeChoice = undefined
      settle(from, null)
    },
    reset() {
      homeChoice = undefined
      attempts = {}
      creations.setState(() => noCreations)
    },
  }
}

function noSubscription() {
  return () => undefined
}

function idle() {
  return noCreations
}

/** 只有入口在眼前时才打开一次。客户从分工页切到首页看别的，别拉回去；从首页切到分工页等的，照样打开。 */
export function useTeamworkCreation(starter: TeamworkStarter | undefined, entry: Entrance, open: (id: string) => void) {
  const current = useSyncExternalStore(starter?.subscribe ?? noSubscription, starter?.getState ?? idle, idle)
  useEffect(() => {
    for (const from of entry === 'home' ? ['home'] as const : ['teamwork', 'home'] as const) {
      const created = current[from]
      if (created?.phase !== 'created' || starter?.getState()[from] !== created) continue
      starter.opened(from)
      return open(created.conversationId)
    }
  }, [starter, current, entry, open])
  const own = current[entry]
  const recovery = starter && own?.phase === 'failed' && own.alternate !== undefined
    ? { label: own.restored ? '撤销恢复' : '恢复原文', restore: () => starter.swapDraft(entry) }
    : undefined
  return { starting: own?.phase === 'creating', recovery }
}
