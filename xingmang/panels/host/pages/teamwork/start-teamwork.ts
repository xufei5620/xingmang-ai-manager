import type { UiDomainApis } from '../../bridge'
import type { ChatSession } from '../../chat/chat-session'

interface StartTeamworkOptions {
  readonly chat: Pick<ChatSession, 'getState' | 'setHomeText'>
  notify(text: string): void
}

/**
 * 从首页开一组分工。整个窗口只建一份，离开首页再回来还是它：编号跟着首页一起没了，
 * 客户回来重发同一句就会开出第二组。回对话编号；没开成、说不准开没开成都是 undefined，话已经告诉客户了。
 */
export function createTeamworkStarter({ chat, notify }: StartTeamworkOptions) {
  /** 结果不明时再点一次还是同一组，不会开出两组、付两次钱。换了话、换了账号才算新的。 */
  let attempt: { readonly owner: string | null; readonly text: string; readonly conversationId: string; readonly clientRequestId: string } | null = null

  return async function startTeamwork(teamwork: UiDomainApis['teamwork'], owner: string | null, coordinator?: string): Promise<string | undefined> {
    const { homeText, providerId: homeId, choices, folderId } = chat.getState()
    const providerId = coordinator ?? homeId
    const choice = choices[providerId]
    if (homeText.trim() === '') return undefined
    if (!choice?.permissionMode) {
      notify('请先选择权限')
      return undefined
    }
    if (attempt?.text !== homeText || attempt.owner !== owner) attempt = { owner, text: homeText, conversationId: crypto.randomUUID(), clientRequestId: crypto.randomUUID() }
    const { conversationId, clientRequestId } = attempt
    const input = {
      conversationId, clientRequestId, projectId: folderId, coordinatorProviderId: providerId, permissionMode: choice.permissionMode, text: homeText.trim(),
      ...(choice.modelId ? { modelId: choice.modelId } : {}), ...(choice.reasoningEffort ? { reasoningEffort: choice.reasoningEffort } : {}),
    }
    const result = await teamwork.create(input).catch(() => undefined)
    if (!result?.ok) {
      notify(result?.error.customerMessage ?? '未能确认是否已开始。再次发送同一内容，不会重复开始')
      return undefined
    }
    attempt = null
    // 等回复的时候又接着打了字的，留着。
    if (chat.getState().homeText === homeText) chat.setHomeText('')
    return conversationId
  }
}
